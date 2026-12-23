import { evaluateOnce, pageLifetimeCode } from '@jackwener/opencli/browser/utils';
import { preserveLargeId } from '../../_shared/decimal-id.js';
import { pageReadError } from '../../_shared/browser-errors.js';
import { AuthRequiredError, CliError, CommandExecutionError, EXIT_CODES } from '@jackwener/opencli/errors';
import { unwrapEvaluateResult } from './evaluate-result.js';

const signatureRejection = /\b(?:sign(?:ature)? invalid|invalid (?:request )?signature|signature verification failed)\b|签名(?:无效|错误|校验失败)/i;
const verificationRequired = /\b(?:captcha|security verification|verification required|verify (?:that )?you(?: are|'re) human)\b|验证码|安全(?:验证|校验)|人机验证/i;
const loginRequired = /\b(?:(?:log[ _-]?in|sign[ _-]?in)[ _-](?:is )?required|(?:please|must|need to) (?:log[ -]?in|sign[ -]?in)|not (?:logged|signed) in)\b|(?:未|请(?:先|重新)?)(?:登录|登陆)|(?:登录|登陆)后/i;

function stripUrlQueries(text) {
    return text.replace(/(https?:\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/gi, '$1');
}

/**
 * Execute a fetch() call inside the Chrome browser context via evaluateOnce.
 * This ensures a_bogus signing and cookies are handled automatically by the browser.
 *
 * When Douyin shows a verification (captcha) prompt, its page JS holds signed
 * requests open and ignores AbortController, so the fetch is also raced against
 * a stall timer (~1.1x timeoutMs) and fails with SECURITY_BLOCK instead of hanging.
 *
 * Writes (POST/non-GET) are never retried. Read-only GET requests may opt into
 * a single retry on tab detach via `{ retryRead: true }`.
 */
export async function browserFetch(page, method, url, options = {}) {
    const target = new URL(url);
    const normalizedMethod = String(method ?? '').toUpperCase();
    const request = `${method} ${target.origin}${target.pathname}`;
    const timeoutMs = Number(options.timeoutMs ?? 30000);
    const stallMs = Math.round(timeoutMs * 1.1) + 50;
    const js = `
    (() => {
      let stallTimer;
      const stall = new Promise((resolve) => {
        stallTimer = setTimeout(() => resolve({ failure: 'stalled' }), ${stallMs});
      });
      const work = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ${timeoutMs});
        try {
          const res = await fetch(${JSON.stringify(url)}, {
            method: ${JSON.stringify(method)},
            credentials: 'include',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/json',
              ...${JSON.stringify(options.headers ?? {})}
            },
            ${options.body ? `body: JSON.stringify(${JSON.stringify(options.body)}),` : ''}
          });
          const text = await res.text();
          const response = { httpStatus: res.status };
          if (res.status === 429) response.retryAfter = res.headers?.get('Retry-After');
          if (!text.trim()) return response;
          try {
            return { ...response, data: JSON.parse(text, ${preserveLargeId.toString()}) };
          } catch {
            return { ...response, bodyPreview: text.slice(0, 500) };
          }
        } catch (error) {
          return { failure: controller.signal.aborted ? 'timeout' : 'network' };
        } finally {
          clearTimeout(timer);
        }
      })();
      return Promise.race([work, stall]).finally(() => clearTimeout(stallTimer));
    })()
  `;
    const canRetryDetach = options.retryRead === true && normalizedMethod === 'GET';
    let response;
    for (let attempt = 1; ; attempt++) {
        try {
            response = unwrapEvaluateResult(await evaluateOnce(page, js));
            break;
        }
        catch (error) {
            const lifetimeCode = pageLifetimeCode(error);
            const message = error instanceof Error ? error.message : String(error);
            const isDetach = lifetimeCode === 'detached_mid_command' || (!lifetimeCode && /detached/i.test(message));
            // Only opt-in read-only GET requests retry once when a tab detaches mid-command.
            if (attempt === 1 && canRetryDetach && isDetach) {
                await page.wait?.({ time: 1 });
                continue;
            }
            if (error instanceof CliError) throw error;
            throw pageReadError(error, `Douyin API request failed (${request})`, 'Check the active Douyin page and browser connection.');
        }
    }

    const { httpStatus, data, bodyPreview, failure } = response ?? {};
    if (failure === 'stalled') {
        const error = new CliError(
            'SECURITY_BLOCK',
            `Douyin request did not settle within ${Math.round(timeoutMs / 1000)}s (${request})`,
            'Douyin may be showing a verification (captcha) prompt in your browser. Complete the verification in Chrome before retrying.',
        );
        throw Object.assign(error, { details: { reason: 'stalled' } });
    }
    if (failure === 'timeout' || failure === 'network') {
        const error = new CommandExecutionError(`Douyin API ${failure} failure at ${request}`, 'Check the connection before retrying.');
        throw Object.assign(error, { details: { reason: failure } });
    }
    if (!Number.isInteger(httpStatus)) {
        throw new CommandExecutionError(`Missing HTTP status from Douyin API (${request})`);
    }
    const httpOk = httpStatus >= 200 && httpStatus < 300;
    const details = { httpStatus };
    const businessCode = data?.status_code;
    if (Number.isSafeInteger(businessCode) || (typeof businessCode === 'string' && /^-?\d{1,10}$/.test(businessCode))) {
        details.businessCode = businessCode;
    }
    if (httpStatus === 429) {
        const value = response.retryAfter;
        const retryAfter = typeof value === 'string' && (/^\d{1,10}$/.test(value)
            || (Number.isFinite(Date.parse(value)) && new Date(value).toUTCString() === value)) ? value : undefined;
        const hint = retryAfter ? `Wait before retrying (Retry-After: ${retryAfter}).` : 'Wait before retrying.';
        const error = new CliError('RATE_LIMITED', `Douyin API rate limited ${request} (HTTP 429)`, hint, EXIT_CODES.TEMPFAIL);
        throw Object.assign(error, { details: { ...details, ...(retryAfter ? { retryAfter } : {}) } });
    }

    // A retired or gated endpoint may still answer 200 with an empty body (#1405, #1587).
    if (httpOk && data == null && bodyPreview === undefined) {
        const error = new CommandExecutionError(
            `Empty response from Douyin API (${request})`,
            'Check whether this endpoint still returns data on the Douyin page.',
        );
        throw Object.assign(error, { details: { ...details, reason: 'empty' } });
    }
    if (httpOk && bodyPreview === undefined) {
        if (Array.isArray(data) || typeof data !== 'object') {
            throw new CommandExecutionError(`Malformed response from Douyin API (${request})`);
        }
        if (!('status_code' in data) || businessCode === 0) return data;
    }

    // Do not treat scripts, comments or link attributes as explicit page messages.
    const pageText = bodyPreview?.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
    const title = pageText?.match(/<title[^>]*>\s*([^<]*?)\s*<\/title>/i)?.[1] ?? '';
    const bodyMessage = typeof data === 'string' ? data : pageText?.replace(/<[^>]+>/g, ' ');
    const message = stripUrlQueries([data?.status_msg, data?.message, bodyMessage]
        .filter(value => typeof value === 'string').join(' ').replace(/\s+/g, ' '));
    const where = `${request} (HTTP ${httpStatus})`;
    // Security responses can mention signing in; prefer the more specific evidence.
    if (signatureRejection.test(message)) {
        const error = new CliError('SECURITY_BLOCK', `Douyin rejected the request signature for ${where}`,
            'Signing in again will not fix a rejected request signature.');
        throw Object.assign(error, { details: { ...details, reason: 'signature_rejected' } });
    }
    if (verificationRequired.test(message) || /^verification$/i.test(title)) {
        const error = new CliError('SECURITY_BLOCK', `Douyin requires verification for ${where}`,
            'Complete the verification in your browser before retrying.');
        throw Object.assign(error, { details: { ...details, reason: 'verification_required' } });
    }
    if (loginRequired.test(message) || /^(?:log[ -]?in|sign[ -]?in|登录|登陆)$/i.test(title)) {
        throw Object.assign(new AuthRequiredError(target.hostname, `Douyin requires login for ${where}`), { details });
    }
    if (httpStatus === 401 || httpStatus === 403) {
        const error = new CommandExecutionError(`Douyin API refused access to ${where}`,
            'Check whether this endpoint is accessible in the current browser session.');
        throw Object.assign(error, { details });
    }
    // Do not echo HTTP error bodies or headers: they can include request data.
    if (!httpOk) {
        throw Object.assign(new CommandExecutionError(`Douyin API request failed for ${where}`), { details: { ...details, reason: 'http' } });
    }
    if (bodyPreview !== undefined) {
        throw Object.assign(new CommandExecutionError(`JSON parse failed for ${where}`), { details: { ...details, reason: 'parse' } });
    }
    const label = details.businessCode === undefined ? 'Douyin API returned an invalid status' : `Douyin API error ${details.businessCode}`;
    throw Object.assign(new CommandExecutionError(`${label} at ${where}`), { details });
}
