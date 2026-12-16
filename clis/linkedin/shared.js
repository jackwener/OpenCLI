import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';

export const LINKEDIN_DOMAIN = 'www.linkedin.com';

// This function is serialized into the browser. Validate both the live tab
// and the destination in the same evaluation that attaches the session header.
export function linkedInFetch(path, options) {
  const origin = 'https://www.linkedin.com';
  const target = new URL(path, origin);
  if (location.origin !== origin || target.origin !== origin || target.username || target.password
      || !(target.pathname.startsWith('/voyager/api/') || target.pathname.startsWith('/sales-api/'))) {
    throw new Error('Expected an API request from the LinkedIn tab to LinkedIn');
  }
  return fetch(target.href, { ...options, mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
}

export function unwrapEvaluateResult(payload) {
  if (payload && typeof payload === 'object' && 'data' in payload && 'session' in payload) return payload.data;
  return payload;
}

export function normalizeWhitespace(value) {
  return String(value ?? '').replace(/[\u00a0\u202f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Rest.li 2.0 treats ( ) , : ' as structure and % as its escape character, so
// free-text values (keywords, locations) must have them percent-escaped before
// they go into a Rest.li query. LinkedIn URL-decodes the query parameter before
// parsing Rest.li structure, so the escaped value must then be URL-encoded again
// (a comma ends up on the wire as %252C). See #2714.
export function escapeRestliValue(value) {
  return String(value ?? '').replace(/[%(),:']/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function isLinkedInHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'linkedin.com' || host.endsWith('.linkedin.com');
}

export function canonicalizeLinkedInThreadUrl(value) {
  const raw = normalizeWhitespace(value);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || !isLinkedInHost(url.hostname)) return '';
    const match = url.pathname.match(/^\/messaging\/thread\/([^/]+)\/?$/i);
    if (!match || !match[1]) return '';
    url.hostname = 'www.linkedin.com';
    url.hash = '';
    url.search = '';
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url.toString();
  } catch {
    return '';
  }
}

export function normalizeHttpUrl(value, base) {
  const raw = normalizeWhitespace(value);
  if (!raw) return '';
  try {
    const parsed = base ? new URL(raw, base) : new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

export function decodeLinkedInSafetyUrl(value) {
  const url = normalizeWhitespace(value);
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith('linkedin.com') && parsed.pathname === '/safety/go/') {
      return normalizeHttpUrl(parsed.searchParams.get('url') || '');
    }
  } catch {}
  return normalizeHttpUrl(url);
}

export function compactRepeatedText(value) {
  const text = normalizeWhitespace(value);
  if (!text) return '';
  if (text.length % 2 === 0) {
    const half = text.length / 2;
    const left = text.slice(0, half);
    if (left === text.slice(half)) return left;
  }
  const words = text.split(' ');
  if (words.length % 2 === 0) {
    const half = words.length / 2;
    const left = words.slice(0, half).join(' ');
    if (left === words.slice(half).join(' ')) return left;
  }
  return text;
}

export function looksLinkedInAuthWall(value) {
  const text = normalizeWhitespace(value).toLowerCase();
  if (!text) return false;
  return /linkedin\.com\/(?:login|checkpoint|authwall|uas)/i.test(text)
    || /\b(sign in|log in|join linkedin|captcha|verification required)\b/i.test(text)
    || /(请登录|登录领英|安全验证)/.test(text);
}

export function assertSafeLinkedinUrl(value, label, fallbackPath = '/') {
  const raw = normalizeWhitespace(value || `https://www.linkedin.com${fallbackPath}`);
  let parsed;
  try {
    parsed = new URL(raw, 'https://www.linkedin.com');
  } catch {
    throw new ArgumentError(`${label} must be a LinkedIn URL`);
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    throw new ArgumentError(`${label} must be an https LinkedIn URL without credentials or port`);
  }
  if (host !== 'linkedin.com' && host !== 'www.linkedin.com') {
    throw new ArgumentError(`${label} must point to linkedin.com`);
  }
  return parsed.toString();
}

export function requireStringArg(args, key, label = key) {
  const value = normalizeWhitespace(args?.[key]);
  if (!value) throw new ArgumentError(`${label} is required`);
  return value;
}

export function parseLimit(value, fallback, max, flag = '--limit') {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new ArgumentError(`${flag} must be an integer between 1 and ${max}`);
  }
  return parsed;
}

async function readLinkedInCookie(page, name) {
  const cookies = await page.getCookies({ url: 'https://www.linkedin.com' });
  if (!Array.isArray(cookies) || cookies.some(c => typeof c?.name !== 'string' || typeof c.value !== 'string')) {
    throw new CommandExecutionError('LinkedIn cookie lookup returned malformed payload');
  }
  const raw = cookies.find(c => c.name === name)?.value ?? '';
  const value = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
  if (!value.trim()) return '';
  if (/["\s\x00-\x1f\x7f]/.test(value)) throw new CommandExecutionError('LinkedIn returned an invalid session cookie');
  return value;
}

export async function hasLinkedInSession(page) {
  return Boolean(await readLinkedInCookie(page, 'li_at'));
}

export async function requireLinkedInCookie(page, context) {
  const csrf = await readLinkedInCookie(page, 'JSESSIONID');
  if (!csrf) {
    throw new AuthRequiredError(LINKEDIN_DOMAIN, `${context} requires an active signed-in LinkedIn browser session.`);
  }
  return csrf;
}

export function buildAuthProbeScript() {
  return String.raw`(() => {
    const text = [
      window.location.href || '',
      document.title || '',
      document.body ? (document.body.innerText || '').slice(0, 4000) : '',
    ].join('\n');
    return /linkedin\.com\/(?:login|checkpoint|authwall|uas)/i.test(text)
      || /\b(sign in|log in|join linkedin|captcha|verification required)\b/i.test(text)
      || /(请登录|登录领英|安全验证)/.test(text);
  })()`;
}

export async function assertLinkedInAuthenticated(page, context) {
  const authRequired = unwrapEvaluateResult(await page.evaluate(buildAuthProbeScript()));
  if (authRequired) {
    throw new AuthRequiredError(LINKEDIN_DOMAIN, `${context} requires an active signed-in LinkedIn browser session.`);
  }
}

export function splitVisibleLines(text) {
  return String(text || '').split(/\n+/).map(normalizeWhitespace).filter(Boolean);
}
