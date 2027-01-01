import { preserveLargeId } from '../_shared/decimal-id.js';
import { pageReadError } from '../_shared/browser-errors.js';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';

import { unwrapBrowserResult } from '../_shared/search-adapter.js';

const CHINA_DATE_FORMATTER = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

/** Format a Unix ms timestamp as the matching `YYYY-MM-DD` in Asia/Shanghai (xueqiu's canonical user timezone for all markets). */
export function formatChinaDate(ts) {
    if (ts == null) return null;
    const parts = Object.fromEntries(
        CHINA_DATE_FORMATTER.formatToParts(new Date(ts))
            .filter((part) => part.type !== 'literal')
            .map((part) => [part.type, part.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
}

export function stripHtml(html) {
    return (html || '')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .trim();
}

export function responseSummary(response) {
    const json = response?.json;
    const keys = json && typeof json === 'object' && !Array.isArray(json)
        ? Object.keys(json).slice(0, 12).map(key => key.replace(/[^a-zA-Z0-9_]/g, '?').slice(0, 40)).join(',') : '';
    const type = String(response?.contentType ?? '').split(';')[0].replace(/[^a-zA-Z0-9/+.-]/g, '').slice(0, 80);
    return `HTTP ${Number(response?.status) || 0}; content-type=${type || 'unknown'}; JSON=${json === null ? 'null' : Array.isArray(json) ? 'array' : typeof json}; keys=[${keys}]`;
}

const XUEQIU_PAGE_ORIGIN = /^https?:\/\/(?:www\.)?xueqiu\.com(?=[/?#]|$)/i;

/**
 * Convert an apex/www xueqiu.com URL to a same-origin relative path.
 * `page.goto('https://xueqiu.com')` lands on `https://www.xueqiu.com`, so an
 * absolute apex fetch from the page context is cross-origin and fails. Relative
 * paths resolve against the document's actual origin; other hosts (e.g.
 * stock.xueqiu.com) keep their absolute URL.
 */
export function sameOriginXueqiuUrl(url) {
    const raw = String(url);
    if (!XUEQIU_PAGE_ORIGIN.test(raw)) return raw;
    const rest = raw.replace(XUEQIU_PAGE_ORIGIN, '');
    return rest.startsWith('/') ? rest : `/${rest}`;
}

// Comments can report partial progress after a failed later page. Keep the
// transport shared and leave the per-page decision to the consumer.
export async function fetchXueqiuResponse(page, url, init = {}) {
    const targetUrl = sameOriginXueqiuUrl(url);
    let result;
    try {
        result = await page.evaluate(`(async () => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 30000);
            try {
                const res = await fetch(${JSON.stringify(targetUrl)}, { ...${JSON.stringify(init)}, credentials: 'include', signal: controller.signal });
                const text = await res.text();
                let json = null;
                try { json = JSON.parse(text, ${preserveLargeId.toString()}); } catch {}
                const contentType = res.headers.get('content-type') || '';
                const html = json === null && (/text\\/html/i.test(contentType) || /^\\s*</.test(text));
                const challenge = html && /captcha|challenge|_waf_|aliyun_waf|renderData|安全验证|验证码|请登录|login required/i.test(text);
                return { status: res.status, contentType, json, challenge };
            } finally { clearTimeout(timer); }
        })()`);
    } catch (error) {
        throw pageReadError(error, 'Xueqiu page request failed (network, CSP or timeout)', 'Check the browser page and network; a working whoami does not prove this route is reachable.');
    }
    const response = unwrapBrowserResult(result);
    if (!Number.isInteger(response?.status)) {
        throw new CommandExecutionError('Xueqiu browser returned no HTTP status', 'Check the Browser Bridge connection.');
    }
    return response;
}

export function requiresXueqiuLogin(response) {
    const { status, challenge } = response;
    return status === 401 || status === 403 || (challenge && status < 400);
}

export async function fetchXueqiuJson(page, url) {
    const result = await fetchXueqiuResponse(page, url);
    const summary = responseSummary(result);
    if (requiresXueqiuLogin(result)) {
        throw new AuthRequiredError('xueqiu.com', `Route requires login or challenge clearance (${summary})`);
    }
    if (result.status < 200 || result.status >= 300) {
        throw new CommandExecutionError(`Xueqiu request failed (${summary})`, 'For HTTP 429, wait before retrying.');
    }
    if (!result.json || typeof result.json !== 'object' || Array.isArray(result.json)) {
        throw new CommandExecutionError(`Xueqiu response is not a JSON object (${summary})`, 'Inspect this request in browser Network; share only a sanitized response shape, without cookies or tokens.');
    }
    return result.json;
}
