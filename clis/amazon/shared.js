import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
export const SITE = 'amazon';
export const DOMAIN = 'amazon.com';
export const HOME_URL = 'https://www.amazon.com/';
export const BESTSELLERS_URL = 'https://www.amazon.com/Best-Sellers/zgbs';
export const NEW_RELEASES_URL = 'https://www.amazon.com/gp/new-releases';
export const MOVERS_SHAKERS_URL = 'https://www.amazon.com/gp/movers-and-shakers';
export const SEARCH_URL_PREFIX = 'https://www.amazon.com/s?k=';
export const PRODUCT_URL_PREFIX = 'https://www.amazon.com/dp/';
export const DISCUSSION_URL_PREFIX = 'https://www.amazon.com/product-reviews/';
export const STRATEGY = 'cookie';
export const PRIMARY_PRICE_SELECTORS = [
    '#corePrice_feature_div .a-offscreen',
    '#corePriceDisplay_desktop_feature_div .a-offscreen',
    '#corePrice_desktop .a-offscreen',
    '#apex_desktop .a-offscreen',
    '#newAccordionRow_0 .a-offscreen',
    '#price_inside_buybox',
    '#priceblock_ourprice',
    '#priceblock_dealprice',
    '#tp_price_block_total_price_ww',
];
// The rating label is localized ("4.5 out of 5 stars", "4,5 von 5 Sternen",
// "5つ星のうち4.5"), so match the locale-specific aria-label and fall back to the
// icon's text alternative. Read the label with getAttribute('aria-label') first,
// then textContent, because the icon element carries the aria-label.
export const RATING_SELECTOR = [
    '[aria-label*="out of 5 stars"]',
    '[aria-label*="5つ星"]',
    '[aria-label*="von 5"]',
    '[aria-label*="sur 5"]',
    '[aria-label*="de 5"]',
    '[aria-label*="su 5"]',
    '[aria-label*="van 5"]',
    '[aria-label*="av 5"]',
    '.a-icon-star-small .a-icon-alt',
    '.a-icon-star .a-icon-alt',
].join(', ');
// Keep this explicit because these hosts are navigation targets in the user's
// signed-in browser. A shape-only `amazon.<tld>` pattern also accepts unrelated
// registrable domains such as amazon.shop or amazon.zip.
const MARKETPLACE_DOMAINS = new Set([
    'amazon.com',
    'amazon.ca',
    'amazon.com.mx',
    'amazon.com.br',
    'amazon.co.uk',
    'amazon.de',
    'amazon.fr',
    'amazon.it',
    'amazon.es',
    'amazon.nl',
    'amazon.pl',
    'amazon.se',
    'amazon.com.be',
    'amazon.ie',
    'amazon.com.tr',
    'amazon.ae',
    'amazon.sa',
    'amazon.eg',
    'amazon.co.za',
    'amazon.in',
    'amazon.co.jp',
    'amazon.com.au',
    'amazon.sg',
]);
function isAmazonMarketplaceHost(hostname) {
    const normalized = cleanText(hostname).toLowerCase().replace(/\.$/, '');
    for (const domain of MARKETPLACE_DOMAINS) {
        if (normalized === domain || normalized.endsWith(`.${domain}`))
            return true;
    }
    return false;
}
const ROBOT_TEXT_PATTERNS = [
    'Sorry, we just need to make sure you\'re not a robot',
    'Enter the characters you see below',
    'Type the characters you see in this image',
    'To discuss automated access to Amazon data please contact',
];
const AMAZON_RANKING_SPECS = {
    bestsellers: {
        commandName: 'bestsellers',
        rootUrl: BESTSELLERS_URL,
        pathPattern: /(?:^|\/)zgbs(?:\/|$)/i,
        invalidInputMessage: 'amazon bestsellers expects a best sellers URL or /zgbs path',
        invalidInputHint: 'Example: opencli amazon bestsellers https://www.amazon.com/Best-Sellers/zgbs',
    },
    new_releases: {
        commandName: 'new-releases',
        rootUrl: NEW_RELEASES_URL,
        pathPattern: /\/gp\/new-releases(?:\/|$)/i,
        invalidInputMessage: 'amazon new-releases expects a new releases URL or /gp/new-releases path',
        invalidInputHint: 'Example: opencli amazon new-releases https://www.amazon.com/gp/new-releases',
    },
    movers_shakers: {
        commandName: 'movers-shakers',
        rootUrl: MOVERS_SHAKERS_URL,
        pathPattern: /\/gp\/movers-and-shakers(?:\/|$)/i,
        invalidInputMessage: 'amazon movers-shakers expects a movers-and-shakers URL or /gp/movers-and-shakers path',
        invalidInputHint: 'Example: opencli amazon movers-shakers https://www.amazon.com/gp/movers-and-shakers',
    },
};
export function cleanText(value) {
    return typeof value === 'string'
        ? value.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
        : '';
}
export function cleanMultilineText(value) {
    return typeof value === 'string'
        ? value
            .replace(/\u00a0/g, ' ')
            .split('\n')
            .map((line) => line.replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .join('\n')
        : '';
}
export function uniqueNonEmpty(values) {
    return [...new Set(values.map((value) => cleanText(value)).filter(Boolean))];
}
export function buildProvenance(sourceUrl) {
    return {
        source_url: sourceUrl,
        fetched_at: new Date().toISOString(),
        strategy: STRATEGY,
    };
}
export function buildSearchUrl(query) {
    const normalized = cleanText(query);
    if (!normalized) {
        throw new ArgumentError('amazon search query cannot be empty');
    }
    return `${SEARCH_URL_PREFIX}${encodeURIComponent(normalized)}`;
}
export function extractAsin(input) {
    const normalized = cleanText(input);
    if (!normalized)
        return null;
    if (/^[A-Z0-9]{10}$/i.test(normalized)) {
        return normalized.toUpperCase();
    }
    const match = normalized.match(/\/(?:dp|gp\/product|product-reviews)\/([A-Z0-9]{10})/i);
    return match ? match[1].toUpperCase() : null;
}
export function amazonHostFromInput(input) {
    const normalized = cleanText(input);
    if (!normalized)
        return null;
    try {
        const url = new URL(normalized);
        return isAmazonMarketplaceHost(url.hostname) ? url.hostname : null;
    }
    catch {
        return null;
    }
}
export function buildProductUrl(input) {
    const asin = extractAsin(input);
    if (!asin) {
        throw new ArgumentError('amazon product expects an ASIN or product URL', 'Example: opencli amazon product B0FJS72893');
    }
    const host = amazonHostFromInput(input);
    return host ? `https://${host}/dp/${asin}` : `${PRODUCT_URL_PREFIX}${asin}`;
}
export function buildDiscussionUrl(input) {
    const asin = extractAsin(input);
    if (!asin) {
        throw new ArgumentError('amazon discussion expects an ASIN or product URL', 'Example: opencli amazon discussion B0FJS72893');
    }
    const host = amazonHostFromInput(input);
    return host ? `https://${host}/product-reviews/${asin}` : `${DISCUSSION_URL_PREFIX}${asin}`;
}
// Cards that link through a redirect (for example sponsored /sspa/click slots) still
// carry the ASIN, so rebuild the canonical product URL on the marketplace of the page
// the card was read from instead of dropping the row.
export function buildProductUrlForSource(asin, sourceUrl) {
    const normalizedAsin = extractAsin(asin);
    if (!normalizedAsin)
        return null;
    const host = amazonHostFromInput(sourceUrl);
    return host ? `https://${host}/dp/${normalizedAsin}` : `${PRODUCT_URL_PREFIX}${normalizedAsin}`;
}
function getRankingSpec(listType) {
    return AMAZON_RANKING_SPECS[listType];
}
export function isSupportedRankingPath(listType, inputUrl) {
    try {
        const url = new URL(inputUrl);
        return getRankingSpec(listType).pathPattern.test(url.pathname);
    }
    catch {
        return false;
    }
}
export function resolveRankingUrl(listType, input) {
    const spec = getRankingSpec(listType);
    const normalized = cleanText(input);
    if (!normalized || normalized === 'root')
        return spec.rootUrl;
    let candidateUrl;
    if (normalized.startsWith('/')) {
        candidateUrl = new URL(normalized, HOME_URL).toString();
    }
    else if (/^https?:\/\//i.test(normalized)) {
        candidateUrl = canonicalizeAmazonUrl(normalized);
    }
    else if (normalized.includes('amazon.') && normalized.includes('/')) {
        candidateUrl = canonicalizeAmazonUrl(`https://${normalized.replace(/^\/+/, '')}`);
    }
    else {
        throw new ArgumentError(spec.invalidInputMessage, spec.invalidInputHint);
    }
    if (!isSupportedRankingPath(listType, candidateUrl)) {
        throw new ArgumentError(spec.invalidInputMessage, spec.invalidInputHint);
    }
    return normalizeRankingInputUrl(candidateUrl);
}
function normalizeRankingInputUrl(inputUrl) {
    try {
        const url = new URL(inputUrl);
        const normalizedPathSegments = url.pathname
            .split('/')
            .filter(Boolean)
            .filter((segment) => !/^ref=/i.test(segment));
        url.pathname = `/${normalizedPathSegments.join('/')}`;
        url.hash = '';
        // Ranking pages are frequently shared with tracking refs that can land on unstable variants.
        // Dropping ref keeps the canonical ranking path while preserving useful params (for example pg=2).
        url.searchParams.delete('ref');
        return url.toString();
    }
    catch {
        return inputUrl;
    }
}
export function isRankingPaginationUrl(listType, inputUrl) {
    const absolute = toAbsoluteAmazonUrl(inputUrl);
    if (!absolute || !isSupportedRankingPath(listType, absolute))
        return false;
    try {
        const url = new URL(absolute);
        const ref = cleanText(url.searchParams.get('ref')).toLowerCase();
        // pg= query param is the most reliable pagination indicator across all ranking lists
        return url.searchParams.has('pg')
            || /(?:^|_)pg(?:_|$)/.test(ref)
            // Amazon ranking pagination refs: zg_bs_pg_ (bestsellers), zg_bsnr_pg_ (new releases), zg_bsms_pg_ (movers & shakers)
            || /zg_bs(?:nr|ms)?_pg_/.test(ref);
    }
    catch {
        return false;
    }
}
export function extractCategoryNodeId(inputUrl) {
    const absolute = toAbsoluteAmazonUrl(inputUrl);
    if (!absolute)
        return null;
    try {
        const url = new URL(absolute);
        for (const key of ['node', 'nodeid', 'nodeId', 'browseNode']) {
            const value = cleanText(url.searchParams.get(key));
            if (/^\d{4,}$/.test(value))
                return value;
        }
        const rhValue = cleanText(url.searchParams.get('rh'));
        const rhMatch = decodeURIComponent(rhValue).match(/(?:^|,)\s*n:(\d{4,})(?:,|$)/i);
        if (rhMatch)
            return rhMatch[1];
        const pathMatches = [...url.pathname.matchAll(/\/(\d{4,})(?=\/|$)/g)];
        if (pathMatches.length > 0) {
            return pathMatches[pathMatches.length - 1][1];
        }
    }
    catch {
        return null;
    }
    return null;
}
export function resolveBestsellersUrl(input) {
    return resolveRankingUrl('bestsellers', input);
}
export function canonicalizeAmazonUrl(input) {
    try {
        const url = new URL(input);
        if (!isAmazonMarketplaceHost(url.hostname)) {
            throw new Error('not-amazon');
        }
        return url.toString();
    }
    catch {
        throw new ArgumentError('Invalid Amazon URL');
    }
}
export function toAbsoluteAmazonUrl(value) {
    const normalized = cleanText(value);
    if (!normalized)
        return null;
    try {
        return new URL(normalized, HOME_URL).toString();
    }
    catch {
        return null;
    }
}
export function normalizeProductUrl(value) {
    const normalized = cleanText(value);
    const asin = extractAsin(normalized);
    if (asin)
        return buildProductUrl(normalized);
    return toAbsoluteAmazonUrl(normalized);
}
// Amazon renders the same price in the visitor's currency and locale, for example
// "$34.11", "￥1,527", "1,527円" or "JPY 3,093". Currency is matched as a symbol,
// a localized prefix/suffix, or an ISO code so non-US marketplaces stay parseable.
const CURRENCY_CODES = [
    'USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'INR', 'BRL', 'MXN', 'SEK',
    'PLN', 'TRY', 'AED', 'SAR', 'SGD', 'EGP', 'ZAR', 'CHF', 'NZD', 'DKK', 'NOK',
].join('|');
const CURRENCY_TOKENS = `US\\$|CA\\$|AU\\$|NZ\\$|R\\$|[$€£¥￥₹₺₩]|(?:${CURRENCY_CODES})\\b`;
const PRICE_AMOUNT = '\\d+(?:[.,]\\d{3})*(?:[.,]\\d+)?';
const PREFIXED_PRICE_RE = new RegExp(`(${CURRENCY_TOKENS})\\s*(${PRICE_AMOUNT})`, 'i');
const SUFFIXED_PRICE_RE = new RegExp(`(${PRICE_AMOUNT})\\s*(円|${CURRENCY_TOKENS})`, 'i');
const CURRENCY_SYMBOL_MAP = {
    '$': 'USD',
    'US$': 'USD',
    'CA$': 'CAD',
    'AU$': 'AUD',
    'NZ$': 'NZD',
    'R$': 'BRL',
    '€': 'EUR',
    '£': 'GBP',
    '¥': 'JPY',
    '￥': 'JPY',
    '円': 'JPY',
    '₹': 'INR',
    '₺': 'TRY',
    '₩': 'KRW',
};
function currencyFromToken(token) {
    const normalized = cleanText(token);
    if (/^[a-z]{3}$/i.test(normalized))
        return normalized.toUpperCase();
    return CURRENCY_SYMBOL_MAP[normalized] ?? null;
}
// Separators differ by locale: "1,527" and "1.527" are both 1527, while
// "1,527.00" and "1.234,56" use the last separator as the decimal mark.
function parsePriceAmount(raw) {
    const compact = cleanText(raw).replace(/\s/g, '');
    const lastComma = compact.lastIndexOf(',');
    const lastDot = compact.lastIndexOf('.');
    if (lastComma >= 0 && lastDot >= 0) {
        const decimalSeparator = lastComma > lastDot ? ',' : '.';
        const thousandsSeparator = decimalSeparator === ',' ? '.' : ',';
        return Number.parseFloat(compact.split(thousandsSeparator).join('').replace(decimalSeparator, '.'));
    }
    const separator = lastComma >= 0 ? ',' : (lastDot >= 0 ? '.' : null);
    if (!separator) {
        return Number.parseFloat(compact);
    }
    const parts = compact.split(separator);
    if (parts.length > 1 && parts.slice(1).every((part) => part.length === 3)) {
        return Number.parseFloat(parts.join(''));
    }
    return Number.parseFloat(compact.replace(separator, '.'));
}
function joinPriceText(token, amount, tokenFirst) {
    const separator = /^[a-z]/i.test(token) ? ' ' : '';
    return tokenFirst ? `${token}${separator}${amount}` : `${amount}${separator}${token}`;
}
export function parsePriceText(text) {
    const normalized = cleanText(text);
    const prefixed = normalized.match(PREFIXED_PRICE_RE);
    const suffixed = prefixed ? null : normalized.match(SUFFIXED_PRICE_RE);
    if (!prefixed && !suffixed) {
        return {
            price_text: normalized || null,
            price_value: null,
            currency: null,
        };
    }
    const token = prefixed ? prefixed[1] : suffixed[2];
    const amount = prefixed ? prefixed[2] : suffixed[1];
    const priceValue = parsePriceAmount(amount);
    return {
        price_text: joinPriceText(token, amount, Boolean(prefixed)),
        price_value: Number.isFinite(priceValue) ? priceValue : null,
        currency: currencyFromToken(token),
    };
}
// Rating labels are localized too: "3.9 out of 5 stars", "4,5 von 5 Sternen",
// "4,5 sur 5 étoiles" and "5つ星のうち4.5" all describe the same 0-5 scale.
export function parseRatingValue(text) {
    const normalized = cleanText(text);
    const outOfFive = normalized.match(/(\d+(?:[.,]\d+)?)\s*(?:out of|von|sur|de|su|van|av|z)\s*5\b/i);
    const japanese = outOfFive ? null : normalized.match(/5つ星のうち\s*(\d+(?:[.,]\d+)?)/);
    const fraction = outOfFive || japanese ? null : normalized.match(/(\d+(?:[.,]\d+)?)\s*\/\s*5\b/);
    const raw = outOfFive?.[1] ?? japanese?.[1] ?? fraction?.[1];
    if (!raw)
        return null;
    const value = Number.parseFloat(raw.replace(',', '.'));
    return Number.isFinite(value) ? value : null;
}
export function parseReviewCount(text) {
    const normalized = cleanText(text);
    const compactMatch = normalized.match(/(\d+(?:\.\d+)?)\s*([kKmM])/);
    if (compactMatch) {
        const value = Number.parseFloat(compactMatch[1]);
        const multiplier = /m/i.test(compactMatch[2]) ? 1_000_000 : 1_000;
        return Number.isFinite(value) ? Math.round(value * multiplier) : null;
    }
    const match = normalized.match(/([\d,]+)/);
    return match ? Number.parseInt(match[1].replace(/,/g, ''), 10) : null;
}
export function extractReviewCountFromCardText(text) {
    const normalized = cleanMultilineText(text);
    const match = normalized.match(/out of 5 stars(?:, rating details)?\s*([\d,]+)/i)
        ?? normalized.match(/5つ星のうち\s*\d+(?:[.,]\d+)?(?:、評価詳細)?\s*\(?([\d,]+)\)?/);
    if (match)
        return match[1];
    const numericLine = normalized
        .split('\n')
        .map((line) => cleanText(line))
        .find((line) => /^[\d,]+$/.test(line) || /^\([\d,]+\)$/.test(line));
    return numericLine ? numericLine.replace(/[()]/g, '') : null;
}
export function isAmazonEntity(text) {
    const normalized = cleanText(text).toLowerCase();
    return normalized.includes('amazon');
}
export function firstMeaningfulLine(text) {
    return cleanMultilineText(text)
        .split('\n')
        .map((line) => cleanText(line))
        .find(Boolean)
        ?? '';
}
export function trimRatingPrefix(text) {
    const normalized = cleanText(text);
    if (!normalized)
        return null;
    return normalized
        .replace(/^\d+(?:[.,]\d+)?\s*(?:out of|von|sur|de|su|van|av|z)\s*5(?:\s*stars?)?\s*/i, '')
        .replace(/^5つ星のうち\s*\d+(?:[.,]\d+)?\s*/, '')
        .trim() || normalized;
}
export function isRobotState(state) {
    const title = cleanText(state.title);
    const bodyText = cleanMultilineText(state.body_text);
    return ROBOT_TEXT_PATTERNS.some((pattern) => title.includes(pattern) || bodyText.includes(pattern));
}
export function buildChallengeHint(action) {
    return [
        `Open a clean Amazon ${action} page in the shared Chrome profile and clear any robot check first.`,
        'If you are using CDP, set OPENCLI_CDP_TARGET=amazon.com and avoid parallel Amazon commands against the same browser target.',
    ].join(' ');
}
export async function readPageState(page) {
    const result = await page.evaluate(`
    (() => ({
      href: window.location.href,
      title: document.title || '',
      body_text: document.body ? document.body.innerText || '' : '',
    }))()
  `);
    return {
        href: cleanText(result.href),
        title: cleanText(result.title),
        body_text: cleanMultilineText(result.body_text),
    };
}
export async function gotoAndReadState(page, url, settleMs = 2500, action = 'page') {
    try {
        await page.goto(url, { settleMs });
        await page.wait(1.5);
        return await readPageState(page);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('Inspected target navigated or closed')
            || message.includes('Cannot find context with specified id')
            || message.includes('Target closed')) {
            throw new CommandExecutionError(`amazon ${action} navigation lost the current browser target`, `${buildChallengeHint(action)} If CDP is attached to a stale tab, open a fresh Amazon tab and retry.`);
        }
        throw error;
    }
}
export function assertUsableState(state, action) {
    if (!isRobotState(state))
        return;
    throw new CommandExecutionError(`amazon ${action} hit a robot check`, buildChallengeHint(action));
}
export const __test__ = {
    buildSearchUrl,
    extractAsin,
    amazonHostFromInput,
    buildProductUrl,
    buildProductUrlForSource,
    buildDiscussionUrl,
    normalizeProductUrl,
    canonicalizeAmazonUrl,
    resolveBestsellersUrl,
    resolveRankingUrl,
    isSupportedRankingPath,
    isRankingPaginationUrl,
    extractCategoryNodeId,
    parsePriceText,
    parseRatingValue,
    parseReviewCount,
    extractReviewCountFromCardText,
    isAmazonEntity,
    trimRatingPrefix,
    isRobotState,
    PRIMARY_PRICE_SELECTORS,
};
