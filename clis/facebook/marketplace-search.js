import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';

// Buyer-side Facebook Marketplace search: browse listings for sale near a
// location. Complements the seller-side `marketplace-listings` /
// `marketplace-inbox` commands.
//
// Strategy: UI_SELECTOR (visible-ui contract). Every result card on
// /marketplace/<location>/search is an <a href="/marketplace/item/<id>/…">
// whose aria-label carries the whole row in a fixed, comma-separated shape:
//
//   "<title>, <price>[, reduced from <price>], <city>, <state>, listing <id>"
//
// Location is empty for shipped-only items ("…, $40, , listing 123"). The
// aria-label is Facebook's own accessibility contract and survived every DOM
// class reshuffle observed so far; the inner <span>s are used only as a
// fallback when the label is missing or unparseable.

const MAX_LIMIT = 100;
const PAGE_SIZE = 24; // cards Facebook renders per scroll batch
const MAX_SCROLL_ROUNDS = 12;
const HYDRATE_POLL_INTERVAL_S = 2;
const HYDRATE_POLL_ATTEMPTS = 15;
const HYDRATE_STABLE_POLLS = 2;
const SORT_MAP = {
  best: null,
  newest: 'creation_time_descend',
  'price-asc': 'price_ascend',
  'price-desc': 'price_descend',
  distance: 'distance_ascend',
};
const DAYS_CHOICES = [1, 7, 30];

function requireQuery(value) {
  const q = String(value ?? '').trim();
  if (!q) throw new ArgumentError('facebook marketplace-search requires a non-empty query');
  return q;
}

function requireLimit(value) {
  const raw = value ?? 20;
  if (typeof raw === 'boolean' || (typeof raw === 'string' && !raw.trim())) {
    throw new ArgumentError(`facebook marketplace-search --limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
    throw new ArgumentError(`facebook marketplace-search --limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return n;
}

function optionalPrice(value, flag) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) {
    throw new ArgumentError(`facebook marketplace-search ${flag} must be a non-negative number`);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new ArgumentError(`facebook marketplace-search ${flag} must be a non-negative number`);
  }
  return n;
}

function optionalLocation(value) {
  const slug = String(value ?? '').trim().toLowerCase();
  if (!slug) return null;
  if (!/^[a-z0-9]+$/.test(slug)) {
    throw new ArgumentError(
      'facebook marketplace-search --location must be a Marketplace city slug or numeric city id (letters/digits only), e.g. chicago, nyc, 108659242498155',
    );
  }
  return slug;
}

function requireSort(value) {
  const key = String(value ?? 'best').trim().toLowerCase();
  if (!(key in SORT_MAP)) {
    throw new ArgumentError(`facebook marketplace-search --sort must be one of: ${Object.keys(SORT_MAP).join(', ')}`);
  }
  return key;
}

function optionalDays(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) {
    throw new ArgumentError(`facebook marketplace-search --days must be one of: ${DAYS_CHOICES.join(', ')}`);
  }
  const n = Number(value);
  if (!DAYS_CHOICES.includes(n)) {
    throw new ArgumentError(`facebook marketplace-search --days must be one of: ${DAYS_CHOICES.join(', ')}`);
  }
  return n;
}

function buildSearchUrl(opts) {
  const base = opts.location
    ? `https://www.facebook.com/marketplace/${opts.location}/search`
    : 'https://www.facebook.com/marketplace/category/search/';
  const params = new URLSearchParams();
  params.set('query', opts.query);
  if (opts.minPrice !== null && opts.minPrice !== undefined) params.set('minPrice', String(opts.minPrice));
  if (opts.maxPrice !== null && opts.maxPrice !== undefined) params.set('maxPrice', String(opts.maxPrice));
  const sortBy = SORT_MAP[opts.sort ?? 'best'];
  if (sortBy) params.set('sortBy', sortBy);
  if (opts.days) params.set('daysSinceListed', String(opts.days));
  if (opts.exact) params.set('exact', 'true');
  return `${base}?${params.toString()}`;
}

// "$1,234" / "CA$80" / "€50" / "£9.99" / "Free" → { price, currency }
const PRICE_RE = /^(?:(free)|([A-Z]{0,3}[$€£¥₹])\s?(\d[\d.,]*))$/i;

function parsePrice(text) {
  const m = String(text ?? '').trim().match(PRICE_RE);
  if (!m) return null;
  if (m[1]) return { price: 0, currency: null };
  const n = Number(m[3].replace(/,/g, ''));
  if (!Number.isFinite(n)) return null;
  return { price: n, currency: m[2] };
}

// Parse Facebook's card aria-label. Returns null when the label does not have
// the expected shape so the caller can fall back to the span-based reading.
function parseListingLabel(label) {
  const text = String(label ?? '').replace(/\s+/g, ' ').trim();
  const idMatch = text.match(/, listing (\d+)$/);
  if (!idMatch) return null;
  const parts = text.slice(0, -idMatch[0].length).split(', ');
  // Walk from the right: [title…, price, (reduced from X)?, location…]
  let priceIdx = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parsePrice(parts[i])) { priceIdx = i; break; }
  }
  if (priceIdx < 1) return null; // no price, or nothing left for a title
  const priced = parsePrice(parts[priceIdx]);
  const title = parts.slice(0, priceIdx).join(', ');
  const rest = parts.slice(priceIdx + 1);
  let original_price = null;
  if (rest.length && /^reduced from /i.test(rest[0])) {
    const orig = parsePrice(rest.shift().replace(/^reduced from /i, ''));
    original_price = orig ? orig.price : null;
  }
  const location = rest.join(', ').trim();
  return {
    id: idMatch[1],
    title,
    price: priced.price,
    currency: priced.currency,
    original_price,
    location: location || null,
  };
}

// Fallback for cards without a usable aria-label: inner spans are
// [badge?, price, title, location?] with each repeated for a11y.
function parseListingSpans(spans) {
  const uniq = [];
  for (const s of spans || []) {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    if (t && !uniq.includes(t)) uniq.push(t);
  }
  const priceIdx = uniq.findIndex((t) => parsePrice(t));
  if (priceIdx < 0) return null;
  const priced = parsePrice(uniq[priceIdx]);
  const after = uniq.slice(priceIdx + 1);
  if (!after.length) return null;
  return {
    title: after[0],
    price: priced.price,
    currency: priced.currency,
    original_price: null,
    location: after[1] || null,
  };
}

function unwrapBrowserResult(value) {
  if (value && typeof value === 'object' && 'data' in value) return value.data;
  return value;
}

function isLocationRedirected(location, href) {
  return Boolean(
    location
    && typeof href === 'string'
    && href
    && !href.toLowerCase().includes(`/marketplace/${location}/`),
  );
}

function assertValidPayload(payload, location) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.rows)) {
    throw new CommandExecutionError('facebook marketplace-search returned malformed extraction payload');
  }
  if (payload.status === 'auth') {
    throw new AuthRequiredError('www.facebook.com', 'Open Chrome and log in to Facebook before retrying.');
  }
  // Facebook silently drops an unknown city slug and redirects to
  // /marketplace/category/search/ (the account's saved location). Surface
  // that instead of returning results for the wrong place.
  if (isLocationRedirected(location, payload.href)) {
    throw new ArgumentError(
      `Facebook did not recognize --location "${location}" and fell back to your saved location. ` +
      'Use the city slug or numeric city id from a Marketplace URL (e.g. chicago, nyc, 108659242498155); only major cities have a named slug. Omit --location to use your saved location.',
    );
  }
}

function isAuthPageJs() {
  return `
    function isAuthPage() {
      const path = window.location && window.location.pathname ? window.location.pathname : '';
      const body = String(document.body && document.body.textContent || '').replace(/\\s+/g, ' ').trim();
      return /^\\/(login|checkpoint)(\\/|$|\\.php)/.test(path)
        || /^(Log in to Facebook|Facebook登录|登录 Facebook)/i.test(body)
        || /You must log in to continue/i.test(body);
    }`;
}

// Scroll to the bottom, give Facebook a moment to append the next batch, and
// report how many unique listing IDs are present so duplicate card anchors do
// not prematurely stop scrolling.
function buildScrollScript(delayMs = 1200) {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    window.scrollTo(0, document.body.scrollHeight);
    await sleep(${delayMs});
    const ids = new Set();
    for (const a of document.querySelectorAll('a[href*="/marketplace/item/"]')) {
      const href = a.getAttribute('href') || '';
      const idMatch = href.match(/\\/marketplace\\/item\\/(\\d+)/);
      if (idMatch) ids.add(idMatch[1]);
    }
    return ids.size;
  })()`;
}

function buildExtractScript(limit) {
  return `(() => {
    const limit = ${limit};
    ${isAuthPageJs()}
    const clean = (v) => String(v || '').replace(/[\\u200b-\\u200f\\u202a-\\u202e\\u2060\\ufeff]/g, '').replace(/\\s+/g, ' ').trim();
    if (isAuthPage()) return { status: 'auth', href: location.href, rows: [], diagnostics: {} };

    const anchors = Array.from(document.querySelectorAll('a[href*="/marketplace/item/"]'));
    const seen = new Set();
    const rows = [];
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const idMatch = href.match(/\\/marketplace\\/item\\/(\\d+)/);
      if (!idMatch) continue;
      const id = idMatch[1];
      if (seen.has(id)) continue;
      seen.add(id);
      const spans = Array.from(a.querySelectorAll('span')).map((s) => clean(s.textContent)).filter(Boolean);
      const img = a.querySelector('img');
      rows.push({
        itemId: id,
        ariaLabel: clean(a.getAttribute('aria-label')),
        spanTexts: spans,
        imgSrc: img ? (img.currentSrc || img.src || '') : '',
      });
      if (rows.length >= limit) break;
    }
    return {
      status: rows.length ? 'ok' : 'no_rows',
      href: location.href,
      rows,
      diagnostics: {
        anchorCount: anchors.length,
        mainTextLength: clean((document.querySelector('[role="main"]') || {}).textContent).length,
        hasMarketplaceNav: /Marketplace/i.test(clean(document.body && document.body.textContent).slice(0, 4000)),
      },
    };
  })()`;
}

// Marketplace SPA cards can stream in after the initial settle window. Poll
// with a bounded deadline (matching facebook/search.js) until enough cards for
// the first batch appear, the count holds steady, or an auth wall / location
// redirect short-circuits immediately.
async function extractMarketplaceRows(page, limit, location) {
  const stopTarget = limit > PAGE_SIZE ? PAGE_SIZE : limit;
  let payload;
  let previousCount = -1;
  let stablePolls = 0;
  for (let attempt = 0; attempt < HYDRATE_POLL_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await page.sleep(HYDRATE_POLL_INTERVAL_S);
    payload = unwrapBrowserResult(await page.evaluate(buildExtractScript(limit)));
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.rows)) return payload;
    if (payload.status === 'auth' || isLocationRedirected(location, payload.href)) return payload;
    const count = payload.rows.length;
    if (count >= stopTarget) return payload;
    stablePolls = count === previousCount ? stablePolls + 1 : 0;
    if (count > 0 && stablePolls >= HYDRATE_STABLE_POLLS) return payload;
    previousCount = count;
  }
  return payload;
}

const BADGE_RE = /^(Just listed|Pending|Sold|Free shipping|Ships to you|Sponsored)$/i;

function normalizeRows(rawRows, limit) {
  const out = [];
  for (const raw of rawRows) {
    const itemId = raw.itemId ?? raw.id;
    const ariaLabel = raw.ariaLabel ?? raw.label;
    const spanTexts = raw.spanTexts ?? raw.spans;
    const imgSrc = raw.imgSrc ?? raw.image;
    const parsed = parseListingLabel(ariaLabel) || parseListingSpans(spanTexts);
    if (!parsed || !parsed.title) continue;
    const badge = (spanTexts || []).find((s) => BADGE_RE.test(String(s).trim())) || null;
    out.push({
      index: out.length + 1,
      id: String(itemId),
      title: parsed.title,
      price: parsed.price,
      currency: parsed.currency,
      original_price: parsed.original_price,
      location: parsed.location,
      badge: badge ? String(badge).trim() : null,
      image: imgSrc || null,
      url: `https://www.facebook.com/marketplace/item/${itemId}/`,
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function searchMarketplace(page, kwargs) {
  if (!page) throw new CommandExecutionError('Browser session required for facebook marketplace-search');
  const query = requireQuery(kwargs.query);
  const limit = requireLimit(kwargs.limit);
  const location = optionalLocation(kwargs.location);
  const minPrice = optionalPrice(kwargs['min-price'] ?? kwargs.minPrice, '--min-price');
  const maxPrice = optionalPrice(kwargs['max-price'] ?? kwargs.maxPrice, '--max-price');
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
    throw new ArgumentError('facebook marketplace-search --min-price cannot exceed --max-price');
  }
  const sort = requireSort(kwargs.sort);
  const days = optionalDays(kwargs.days);
  const exact = kwargs.exact === true || kwargs.exact === 'true';

  const url = buildSearchUrl({ query, location, minPrice, maxPrice, sort, days, exact });
  try {
    await page.goto(url, { settleMs: 4000 });
  } catch (err) {
    throw new CommandExecutionError(
      `Failed to open Facebook Marketplace search: ${err instanceof Error ? err.message : err}`,
      'Check that facebook.com is reachable and the browser extension is connected.',
    );
  }

  let payload;
  try {
    payload = await extractMarketplaceRows(page, limit, location);
  } catch (err) {
    throw new CommandExecutionError(
      `Failed to read Facebook Marketplace results: ${err instanceof Error ? err.message : err}`,
      'Facebook may not have rendered or the Marketplace markup may have changed.',
    );
  }
  // Validate auth wall and --location redirect BEFORE scrolling.
  assertValidPayload(payload, location);

  // Facebook renders ~24 cards per batch; scroll for more when asked for more.
  if (limit > PAGE_SIZE && payload.rows.length > 0 && payload.rows.length < limit) {
    let prev = payload.rows.length;
    let stalled = 0;
    for (let i = 0; i < MAX_SCROLL_ROUNDS; i += 1) {
      let count = 0;
      try { count = Number(unwrapBrowserResult(await page.evaluate(buildScrollScript()))) || 0; } catch { break; }
      if (count >= limit) break;
      if (count <= prev) {
        stalled += 1;
        if (stalled >= 2) break;
      } else {
        stalled = 0;
      }
      prev = count;
    }

    try {
      payload = unwrapBrowserResult(await page.evaluate(buildExtractScript(limit)));
    } catch (err) {
      throw new CommandExecutionError(
        `Failed to read Facebook Marketplace results: ${err instanceof Error ? err.message : err}`,
        'Facebook may not have rendered or the Marketplace markup may have changed.',
      );
    }
    assertValidPayload(payload, location);
  }

  const rows = normalizeRows(payload.rows, limit);
  if (rows.length > 0) return rows;

  const d = payload.diagnostics || {};
  if (d.anchorCount) {
    throw new CommandExecutionError(
      'Facebook Marketplace rendered listing cards but none could be parsed',
      `Diagnostics: anchors=${d.anchorCount}, mainTextLength=${d.mainTextLength || 0}. The card aria-label format may have changed.`,
    );
  }
  throw new EmptyResultError(
    'facebook marketplace-search',
    `No Marketplace listings were visible for "${query}"${location ? ` near ${location}` : ''}. Try a broader query, a wider price range, or a different --location.`,
  );
}

const command = {
  site: 'facebook',
  name: 'marketplace-search',
  access: 'read',
  description: 'Search Facebook Marketplace listings for sale (buyer side)',
  domain: 'www.facebook.com',
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    { name: 'query', type: 'str', required: true, positional: true, help: 'What to search for, e.g. "road bike"' },
    { name: 'location', type: 'str', help: 'City slug or numeric city id from a Marketplace URL (chicago, nyc, 108659242498155). Defaults to your saved location' },
    { name: 'limit', type: 'int', default: 20, help: `Number of listings (1-${MAX_LIMIT}); scrolls for more than ${PAGE_SIZE}` },
    { name: 'min-price', type: 'int', help: 'Minimum price' },
    { name: 'max-price', type: 'int', help: 'Maximum price' },
    { name: 'sort', type: 'str', default: 'best', choices: Object.keys(SORT_MAP), help: 'Sort order' },
    { name: 'days', type: 'int', help: 'Only listings posted within the last N days (1, 7, 30)' },
    { name: 'exact', type: 'boolean', default: false, help: 'Require an exact phrase match' },
  ],
  columns: ['index', 'id', 'title', 'price', 'currency', 'original_price', 'location', 'badge', 'image', 'url'],
  func: searchMarketplace,
};

cli(command);

export const __test__ = {
  buildExtractScript,
  buildScrollScript,
  buildSearchUrl,
  command,
  normalizeRows,
  optionalDays,
  optionalLocation,
  optionalPrice,
  parseListingLabel,
  parseListingSpans,
  parsePrice,
  requireLimit,
  requireQuery,
  requireSort,
  searchMarketplace,
};
