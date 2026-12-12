import { AuthRequiredError, CliError, CommandExecutionError, EXIT_CODES, getErrorMessage } from '@jackwener/opencli/errors';
import { unwrapEvaluateResult } from './evaluate-result.js';

const signatureRejection = /\b(?:sign(?:ature)? invalid|invalid (?:request )?signature|signature verification failed)\b|签名(?:无效|错误|校验失败)/i;
const verificationRequired = /\b(?:captcha|security verification|verification required|verify (?:that )?you(?: are|'re) human)\b|验证码|安全(?:验证|校验)|人机验证/i;
const loginRequired = /\b(?:(?:log[ _-]?in|sign[ _-]?in)[ _-](?:is )?required|(?:please|must|need to) (?:log[ -]?in|sign[ -]?in)|not (?:logged|signed) in)\b|(?:未|请(?:先|重新)?)(?:登录|登陆)|(?:登录|登陆)后/i;

function stripUrlQueries(text) {
    return text.replace(/(https?:\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/gi, '$1');
}

/**
 * Execute a fetch() call inside the Chrome browser context via page.evaluate.
 * This ensures a_bogus signing and cookies are handled automatically by the browser.
 */
export async function browserFetch(page, method, url, options = {}) {
    const request = `${method} ${url.split(/[?#]/, 1)[0]}`;
    const js = `
    (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ${Number(options.timeoutMs ?? 30000)});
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
        if (res.status === 429) response.retryAfter = res.headers.get('Retry-After');
        if (!text.trim()) return response;
        try {
          return { ...response, data: JSON.parse(text) };
        } catch {
          return { ...response, bodyPreview: text.slice(0, 500) };
        }
      } catch (error) {
        return { fetchError: String(error && error.message || error) };
      } finally {
        clearTimeout(timer);
      }
    })()
  `;
    let response;
    try {
        response = unwrapEvaluateResult(await page.evaluate(js));
    }
    catch (error) {
        throw new CommandExecutionError(`Douyin API request failed (${request}): ${stripUrlQueries(getErrorMessage(error))}`);
    }

    const { httpStatus, data, bodyPreview, retryAfter, fetchError } = response ?? {};
    if (fetchError !== undefined) {
        throw new CommandExecutionError(`Douyin API error -1 at ${request}: ${stripUrlQueries(fetchError)}`);
    }
    const httpOk = httpStatus >= 200 && httpStatus < 300;
    const businessCode = data?.status_code;
    const details = { httpStatus, ...(['number', 'string'].includes(typeof businessCode) ? { businessCode } : {}) };
    if (httpStatus === 429) {
        const hint = retryAfter ? `Wait before retrying (Retry-After: ${retryAfter}).` : 'Wait before retrying.';
        const error = new CliError('RATE_LIMITED', `Douyin API rate limited ${request} (HTTP 429)`, hint, EXIT_CODES.TEMPFAIL);
        throw Object.assign(error, { details: { ...details, ...(retryAfter ? { retryAfter } : {}) } });
    }

    // A retired or gated endpoint may still answer 200 with an empty body (#1405, #1587).
    if ((httpOk && data == null && bodyPreview === undefined) || response == null) {
        throw new CommandExecutionError(
            `Empty response from Douyin API (${request})`,
            'The endpoint may have been retired or may now require signed parameters.',
        );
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
        throw Object.assign(new AuthRequiredError('creator.douyin.com', `Douyin requires login for ${where}`), { details });
    }
    if (httpStatus === 401 || httpStatus === 403) {
        const error = new CommandExecutionError(`Douyin API refused access to ${where}`,
            'Check whether this endpoint is accessible in the current browser session.');
        throw Object.assign(error, { details });
    }
    // Do not echo HTTP error bodies or headers: they can include request data.
    if (!httpOk) {
        throw Object.assign(new CommandExecutionError(`Douyin API request failed for ${where}`), { details });
    }
    if (bodyPreview !== undefined) {
        throw new CommandExecutionError(`Douyin API error -2 at ${request}: JSON parse failed: ${stripUrlQueries(bodyPreview)}`);
    }
    const detail = stripUrlQueries(String(data.status_msg ?? data.message ?? 'unknown error'));
    throw Object.assign(new CommandExecutionError(`Douyin API error ${businessCode} at ${request}: ${detail}`), { details });
}
