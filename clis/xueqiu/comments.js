import { decimalId } from '../_shared/decimal-id.js';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
import { isRecord } from '@jackwener/opencli/utils';
import { fetchXueqiuResponse, requiresXueqiuLogin, responseSummary } from './utils.js';
const XUEQIU_SYMBOL_PATTERN = /^(?:[A-Z]{2}\d{5,6}|\d{4,6}|[A-Z]{1,5}(?:[.-][A-Z]{1,2})?)$/;
const FAILURE_REASON_BY_KIND = {
    auth: 'auth failure',
    argument: 'invalid symbol',
    empty: 'no more discussion data',
    incompatible: 'unexpected response shape',
};
function getCommentList(json) {
    if (Array.isArray(json.list))
        return json.list;
    if (isRecord(json.data) && Array.isArray(json.data.list))
        return json.data.list;
    return null;
}
function toFiniteCount(value) {
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function buildPaginationStopMessage(requestNumber, collected, target, reason) {
    return `xueqiu comments pagination stopped after request ${requestNumber}, `
        + `collected ${collected}/${target} items, `
        + `reason: ${reason}`;
}
function throwFirstPageFailure(kind, symbol, response) {
    if (kind === 'auth') {
        throw new AuthRequiredError('xueqiu.com', 'Stock discussions require login or challenge clearance');
    }
    if (kind === 'argument') {
        throw new ArgumentError(`xueqiu comments received an invalid symbol: ${symbol}`);
    }
    if (kind === 'empty') {
        throw new EmptyResultError(`xueqiu/comments ${symbol}`, `No discussion data found for ${symbol}`);
    }
    throw new CommandExecutionError(`Unexpected response while loading xueqiu comments for ${symbol} (${responseSummary(response)})`, 'Inspect /query/v1/symbol/search/status in browser Network; share a sanitized response shape without cookies or tokens.');
}
export function classifyXueqiuCommentsResponse(response) {
    const jsonRecord = isRecord(response.json) ? response.json : null;
    const commentList = jsonRecord ? getCommentList(jsonRecord) : null;
    const envelopeText = [
        jsonRecord?.error,
        jsonRecord?.errors,
        jsonRecord?.code,
        jsonRecord?.message,
        jsonRecord?.msg,
    ].filter(Boolean).join(' ').toLowerCase();
    if (requiresXueqiuLogin(response)) {
        return { kind: 'auth' };
    }
    if (response.status < 200 || response.status >= 300) return { kind: 'incompatible' };
    if (/login required|unauthorized|unauthorised|forbidden|not logged in|need login/.test(envelopeText)) {
        return { kind: 'auth' };
    }
    if (/invalid symbol|invalid code|bad symbol/.test(envelopeText)) {
        return { kind: 'argument' };
    }
    if (/no data|no result|not found|no matching/.test(envelopeText)) {
        return { kind: 'empty' };
    }
    if (jsonRecord?.success === false || jsonRecord?.error || jsonRecord?.errors?.length
        || (jsonRecord?.error_code != null && ![0, '0', ''].includes(jsonRecord.error_code))) {
        return { kind: 'incompatible' };
    }
    if (commentList && commentList.length === 0) {
        return { kind: 'empty' };
    }
    if (!commentList) return { kind: 'incompatible' };
    return { kind: 'ok', items: commentList };
}
export function normalizeCommentItem(item) {
    const text = String(item.description ?? '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim();
    const id = decimalId(item.id);
    const userId = decimalId(item.user?.id);
    const createdAtDate = item.created_at ? new Date(item.created_at) : null;
    const createdAt = createdAtDate && !Number.isNaN(createdAtDate.getTime())
        ? createdAtDate.toISOString()
        : null;
    return {
        id,
        author: String(item.user?.screen_name ?? ''),
        text,
        likes: toFiniteCount(item.fav_count),
        replies: toFiniteCount(item.reply_count),
        retweets: toFiniteCount(item.retweet_count),
        created_at: createdAt,
        url: userId && id ? `https://xueqiu.com/${userId}/${id}` : null,
    };
}
export async function fetchCommentsPage(page, symbol, pageNumber, pageSize) {
    const url = new URL('https://xueqiu.com/query/v1/symbol/search/status');
    url.searchParams.set('symbol', symbol);
    url.searchParams.set('count', String(pageSize));
    url.searchParams.set('page', String(pageNumber));
    url.searchParams.set('sort', 'time');
    return fetchXueqiuResponse(page, url.href, {
        headers: { accept: 'application/json, text/plain, */*', 'x-requested-with': 'XMLHttpRequest' },
        referrer: `https://xueqiu.com/S/${symbol}`,
        referrerPolicy: 'strict-origin-when-cross-origin',
    });
}

export async function collectCommentRows(options) {
    const warn = options.warn ?? log.warn;
    const rows = [];
    const seenIds = new Set();
    for (let requestNumber = 1; requestNumber <= options.maxRequests; requestNumber += 1) {
        let response;
        try {
            response = await options.fetchPage(requestNumber, options.pageSize);
        } catch (err) {
            if (!rows.length || !(err instanceof CommandExecutionError)) throw err;
            warn(buildPaginationStopMessage(requestNumber, rows.length, options.limit, 'request failed'));
            break;
        }
        const { kind, items } = classifyXueqiuCommentsResponse(response);
        if (kind !== 'ok') {
            if (!rows.length) throwFirstPageFailure(kind, options.symbol, response);
            if (kind !== 'empty') warn(buildPaginationStopMessage(requestNumber, rows.length, options.limit, FAILURE_REASON_BY_KIND[kind]));
            break;
        }
        const pageRows = items.filter(isRecord).map(normalizeCommentItem).filter(row => row.id);
        if (!pageRows.length) {
            if (!rows.length) throwFirstPageFailure('incompatible', options.symbol, response);
            warn(buildPaginationStopMessage(requestNumber, rows.length, options.limit, 'missing post IDs'));
            break;
        }
        let advanced = false;
        for (const row of pageRows) {
            if (seenIds.has(row.id))
                continue;
            seenIds.add(row.id);
            rows.push(row);
            advanced = true;
        }
        if (rows.length >= options.limit) {
            return rows.slice(0, options.limit);
        }
        if (items.length < options.pageSize) {
            break;
        }
        if (!advanced) {
            warn(buildPaginationStopMessage(requestNumber, rows.length, options.limit, 'pagination did not advance'));
            break;
        }
        if (requestNumber === options.maxRequests) {
            warn(buildPaginationStopMessage(requestNumber, rows.length, options.limit, 'reached safety cap'));
        }
    }
    return rows.slice(0, options.limit);
}
cli({
    site: 'xueqiu',
    name: 'comments',
    access: 'read',
    description: '获取单只股票的讨论动态',
    domain: 'xueqiu.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        {
            name: 'symbol',
            positional: true,
            required: true,
            help: 'Stock symbol, e.g. SH600519, AAPL, or 00700',
        },
        { name: 'limit', type: 'int', default: 20, help: 'Number of discussion posts to return' },
    ],
    columns: ['author', 'text', 'likes', 'replies', 'retweets', 'created_at', 'url', 'id'],
    func: async (page, args) => {
        const symbol = normalizeSymbolInput(args.symbol);
        const limit = Number(args.limit);
        if (!Number.isInteger(limit) || limit <= 0) {
            throw new ArgumentError('xueqiu comments requires --limit to be a positive integer');
        }
        if (limit > 100) {
            throw new ArgumentError('xueqiu comments supports --limit up to 100');
        }
        const pageSize = Math.min(limit, 20);
        await page.goto('https://xueqiu.com');
        return collectCommentRows({
            symbol,
            limit,
            pageSize,
            maxRequests: 5,
            fetchPage: (pageNumber, currentPageSize) => fetchCommentsPage(page, symbol, pageNumber, currentPageSize),
            warn: log.warn,
        });
    },
});
/**
 * Convert raw CLI input into a normalized stock symbol.
 *
 * @param raw User-provided CLI argument.
 * @returns Upper-cased symbol string.
 */
export function normalizeSymbolInput(raw) {
    const symbol = String(raw ?? '').trim().toUpperCase();
    if (!symbol)
        throw new ArgumentError('xueqiu comments requires a symbol');
    if (/^HTTPS?:\/\//.test(symbol)) {
        throw new ArgumentError('xueqiu comments only accepts a symbol, not a URL');
    }
    if (!XUEQIU_SYMBOL_PATTERN.test(symbol)) {
        throw new ArgumentError(`xueqiu comments received an invalid symbol: ${symbol}`);
    }
    return symbol;
}
