/**
 * Z-Library adapter utilities.
 *
 * Z-Library rotates mirrors and serves two different result markups
 * (a legacy `div.resItemBox` list and the newer `<z-bookcard>` custom elements).
 * This module keeps the verified mirror allowlist, page-wall detection, and
 * extraction logic in one place so `search` and `info` behave consistently.
 */

import { ArgumentError } from '@jackwener/opencli/errors';

/**
 * Verified official Z-Library mirrors, tried in order. Override with a
 * comma-separated list:
 *   OPENCLI_ZLIBRARY_MIRROR=https://z-library.sk,https://1lib.sk
 * Values may be bare hosts or full http(s) origins (the latter also makes the
 * adapter testable against a local fixture server).
 */
export const DEFAULT_MIRRORS = ['z-library.sk', '1lib.sk'];
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;

const CHALLENGE_PATH_RE = /\/(?:cdn-cgi\/challenge|challenge|captcha|diamwall)\b/i;
const CHALLENGE_TITLE_RE = /\b(?:just a moment|attention required|access denied|403 forbidden|513|ddos-?guard|diamwall|security check|captcha|verify you are human)\b/i;
const CHALLENGE_TEXT_RE = /\b(?:just a moment|checking your browser|ddos-?guard|diamwall|verify you are human|are you a robot|sorry, you have been blocked|enable javascript and cookies to continue|ray id:|cf-ray)\b/i;
const CHALLENGE_STATUS_RE = /\b(?:403|429|503|513)\b[^\n]{0,80}\b(?:blocked|forbidden|challenge|too many requests|diamwall|service unavailable)\b/i;

const LOGIN_PATH_RE = /^\/(?:login|signin|sign-in|auth|singlelogin)\b/i;
const LOGIN_HOST_RE = /(?:^|\.)singlelogin\./i;
const LOGIN_TEXT_RE = /\b(?:please\s+(?:log|sign)\s*in|login\s+required|sign\s+in\s+to\s+continue|daily\s+(?:download\s+)?limit|reached\s+your\s+daily\s+limit)\b/i;
const LOGIN_FORM_TEXT_RE = /\b(?:sign\s*in|log\s*in|login|authorization|password)\b/i;

function matchesAllowedHost(host, allowed) {
  if (!allowed) return false;
  if (host === allowed) return true;
  // Allow subdomains (e.g. www.z-library.sk, en.z-library.sk) of domain
  // mirrors, but never of IP literals or single-label hosts like localhost.
  if (!allowed.includes('.') || /^\d+(?:\.\d+){3}$/.test(allowed) || allowed.includes(':')) {
    return false;
  }
  return host.endsWith(`.${allowed}`);
}

export function resolveOrigin(mirror) {
  const value = String(mirror || '').trim().replace(/\/+$/, '');
  if (!value) return '';
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(withScheme);
    // Credentials in a mirror must never reach search URLs or error hints.
    url.username = '';
    url.password = '';
    return url.toString().replace(/\/+$/, '');
  } catch {
    return withScheme;
  }
}

function getConfiguredMirrors() {
  let raw = '';
  try {
    raw = (typeof process !== 'undefined' && process.env && process.env.OPENCLI_ZLIBRARY_MIRROR) || '';
  } catch {
    raw = '';
  }
  const text = String(raw).trim();
  const configured = text
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
  if (configured.length) return configured;
  // Blank means "no override"; a value made only of separators is a config
  // typo and must not silently fall back to the default list.
  if (text) {
    throw new ArgumentError('OPENCLI_ZLIBRARY_MIRROR is set but lists no mirrors');
  }
  return [];
}

export function getMirrors() {
  const configured = getConfiguredMirrors();
  return configured.length ? configured : [...DEFAULT_MIRRORS];
}

export function hostOf(mirror) {
  try {
    return new URL(resolveOrigin(mirror)).hostname;
  } catch {
    return '';
  }
}

/**
 * Validate `--mirror` instead of silently falling back to the default list when
 * the caller passed an empty value.
 */
export function readMirror(raw) {
  const value = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!value) throw new ArgumentError('zlibrary mirror cannot be empty');
  let parsed;
  try {
    parsed = new URL(resolveOrigin(value));
  } catch {
    parsed = null;
  }
  // A book URL, query string, or fragment pasted into --mirror builds a
  // nonsense search URL; reject it here.
  if (
    !parsed
    || !['http:', 'https:'].includes(parsed.protocol)
    || !parsed.hostname
    || parsed.pathname !== '/'
    || parsed.search
    || parsed.hash
    || value.includes('#')
  ) {
    throw new ArgumentError(
      `zlibrary mirror must be a host or origin, got: ${value}`,
      'Example: z-library.sk or https://z-library.sk',
    );
  }
  return value;
}

/**
 * Validate `--limit` instead of silently clamping it (repo convention: invalid
 * input raises a typed ArgumentError so agents can see it).
 */
export function readLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw new ArgumentError(`zlibrary limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return value;
}

/**
 * A host is an accepted Z-Library mirror ONLY if it matches the explicit
 * allowlist of verified official mirrors (`DEFAULT_MIRRORS`) or a mirror
 * explicitly provided by the user via `OPENCLI_ZLIBRARY_MIRROR` or `--mirror`.
 * Wildcard brand matching is deliberately avoided so phishing clones and
 * lookalike domains are never trusted by default.
 */
export function isZlibraryHost(hostname, extraMirrors = []) {
  // A trailing dot is DNS-equivalent to the bare name.
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  let configured = [];
  try {
    configured = getConfiguredMirrors();
  } catch {
    // A broken OPENCLI_ZLIBRARY_MIRROR must not break read-only URL checks.
    configured = [];
  }
  const allowed = [
    ...DEFAULT_MIRRORS,
    ...configured,
    ...(Array.isArray(extraMirrors) ? extraMirrors : []),
  ];
  return allowed.some((mirror) => {
    const allowedHost = hostOf(mirror).toLowerCase().replace(/\.$/, '');
    return matchesAllowedHost(host, allowedHost);
  });
}

/**
 * Z-Library accepts two search URL shapes: `/s?q=<query>` (canonical) and
 * `/s/<query>` (served by some mirrors).
 */
export function buildSearchUrls(query, mirror) {
  const normalized = String(query || '').trim();
  if (!normalized) {
    throw new ArgumentError('zlibrary search query cannot be empty');
  }
  const origin = resolveOrigin(mirror);
  if (!origin) {
    throw new ArgumentError('zlibrary mirror cannot be empty');
  }
  const encoded = encodeURIComponent(normalized);
  return [`${origin}/s?q=${encoded}`, `${origin}/s/${encoded}`];
}

export function normalizeZlibraryBookUrl(input, extraMirrors = []) {
  const raw = String(input || '').trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ArgumentError(
      'Z-Library book URL must be a valid http(s) URL',
      'Example: https://z-library.sk/book/...',
    );
  }
  // Never echo credentials back into the output columns.
  url.username = '';
  url.password = '';
  if (!['http:', 'https:'].includes(url.protocol) || !isZlibraryHost(url.hostname, extraMirrors)) {
    throw new ArgumentError(
      `Unsupported Z-Library URL host: ${url.hostname}`,
      'Pass a book URL on an official mirror (z-library.sk, 1lib.sk) or configure OPENCLI_ZLIBRARY_MIRROR',
    );
  }
  return url.toString();
}

export const PAGE_PROBE_SCRIPT = `
  JSON.stringify({
    url: location.href,
    title: document.title || '',
    text: ((document.body && (document.body.innerText || document.body.textContent)) || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
    hasPasswordInput: Boolean(document.querySelector('input[type="password"]')),
    hasChallengeWidget: Boolean(document.querySelector('#cf-challenge-running, .cf-browser-verification, #challenge-form, #challenge-running, [data-sitekey], iframe[src*="challenges.cloudflare.com"], iframe[src*="hcaptcha.com"], iframe[src*="recaptcha"]')),
    nodes: document.querySelectorAll('z-bookcard, div.resItemBox').length
  })
`;

export async function probePage(page) {
  const raw = await page.evaluate(PAGE_PROBE_SCRIPT);
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function classifyPageWall(probe, fallbackUrl = '') {
  if (!probe || typeof probe !== 'object') return null;
  const url = String(probe.url || fallbackUrl || '').trim();
  const title = String(probe.title || '').trim();
  const text = String(probe.text || '').trim();
  const combined = `${title}\n${text}`;
  const preview = (title || text).slice(0, 100);

  let parsed = null;
  try {
    if (url) parsed = new URL(url);
  } catch {
    parsed = null;
  }

  const pathname = parsed ? parsed.pathname : '';
  const hostname = parsed ? parsed.hostname.toLowerCase() : '';

  if (
    probe.hasChallengeWidget
    || CHALLENGE_PATH_RE.test(pathname)
    || CHALLENGE_TITLE_RE.test(title)
    || CHALLENGE_TEXT_RE.test(combined)
    || CHALLENGE_STATUS_RE.test(combined)
  ) {
    const summary = title || preview || 'WAF or bot challenge';
    return { kind: 'challenge', url: url || fallbackUrl, summary, preview };
  }

  if (
    LOGIN_HOST_RE.test(hostname)
    || LOGIN_PATH_RE.test(pathname)
    || (probe.hasPasswordInput && LOGIN_FORM_TEXT_RE.test(combined))
    || LOGIN_TEXT_RE.test(combined)
  ) {
    const domain = hostname || hostOf(fallbackUrl) || DEFAULT_MIRRORS[0];
    const summary = title || 'Login required';
    return { kind: 'auth', domain, url: url || fallbackUrl, summary, preview };
  }

  return null;
}

/**
 * Extraction script for a search results page.
 *
 * Runs inside the page (string, not a closure) because `page.evaluate` takes a
 * string here. It understands both result markups and returns a JSON array of
 * all candidate rows; host allowlist filtering and `--limit` slicing happen in
 * `search.js` so off-host ad cards never crowd out valid book results.
 */
export function buildSearchExtractScript() {
  return `
    JSON.stringify((() => {
      const rows = [];
      const text = (node) => (node && node.textContent ? node.textContent : '');
      const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();

      // Newer UI: <z-bookcard> custom elements, link may live in a shadow root.
      document.querySelectorAll('z-bookcard').forEach((card) => {
        let link = null;
        try {
          if (card.shadowRoot) link = card.shadowRoot.querySelector('a');
        } catch (e) {
          link = null;
        }
        if (!link && typeof card.querySelector === 'function') link = card.querySelector('a');
        const lines = String(card.textContent || '')
          .split('\\n')
          .map((line) => line.trim())
          .filter(Boolean);
        rows.push({
          title: lines[0] || '',
          author: lines[1] || '',
          url: link ? link.href : '',
          meta: clean(card.textContent),
        });
      });

      // Legacy UI: div.resItemBox blocks with h3[itemprop=name] and .authors.
      document.querySelectorAll('div.resItemBox').forEach((box) => {
        const anchor = box.querySelector('h3[itemprop="name"] a') || box.querySelector('h3 a');
        const authorBox = box.querySelector('.authors');
        const authors = authorBox
          ? clean(text(authorBox))
          : Array.from(box.querySelectorAll('a[itemprop="author"]'))
              .map((node) => clean(text(node)))
              .join(', ');
        rows.push({
          title: clean(text(anchor)),
          author: authors,
          url: anchor ? anchor.href : '',
          meta: clean(box.innerText || box.textContent),
        });
      });

      const pick = (meta, re) => {
        const match = meta.match(re);
        return match ? clean(match[1]) : '';
      };

      return rows
        .map((row) => ({
          title: clean(row.title),
          author: clean(row.author),
          url: row.url || '',
          year: pick(row.meta, /Year:\\s*([0-9]{4})/),
          language: pick(row.meta, /Language:\\s*([\\p{L}() ]{2,30}?)\\s*(?:File:|Publisher:|ISBN:|Year:|Your tags:|$)/u),
          format: pick(row.meta, /File:\\s*([A-Za-z0-9]{2,6})/),
        }))
        .filter((row) => row.title && row.url)
        .map((row, index) => ({ rank: index + 1, ...row }));
    })())
  `;
}

export async function extractBookTitle(page) {
  const title = await page.evaluate(`
      (() => {
        const card = document.querySelector('z-bookcard');
        if (card) {
          let el = null;
          try {
            if (card.shadowRoot) el = card.shadowRoot.querySelector('[class*="title"], h1, a');
          } catch (e) {
            el = null;
          }
          if (!el) el = card.querySelector('[class*="title"], h1, a');
          if (el && el.textContent) return el.textContent.trim().split('\\n')[0].trim();
        }
        const heading = document.querySelector('h1[itemprop="name"], h1');
        if (heading && heading.textContent) return heading.textContent.trim();
        return document.title.replace(/\\s*[-|].*$/, '').trim();
      })()
    `);
  return String(title || '').trim();
}

export async function extractFormats(page) {
  await page.evaluate(`
      (() => {
        const btn = document.querySelector(
          'button[aria-label*="more" i], [class*="dots" i], [class*="more" i]'
        );
        if (btn) btn.click();
      })()
    `);
  await page.wait({ time: 3 });

  const formats = await page.evaluate(`
      JSON.stringify((() => {
        const res = { pdf: '', epub: '' };
        document.querySelectorAll('a[href]').forEach(a => {
          const h = a.href || '';
          const t = (a.textContent || '').toUpperCase();
          if (h.includes('/dl/') && t.includes('PDF')) res.pdf = h;
          if (h.includes('/dl/') && t.includes('EPUB')) res.epub = h;
        });
        return res;
      })())
    `);
  return JSON.parse(formats);
}
