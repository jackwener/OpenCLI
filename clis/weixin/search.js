import { pageReadError } from '../_shared/browser-errors.js';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';

const SOGOU_WEIXIN_DOMAIN = 'www.sogou.com';
const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 10;

function normalizePositiveInteger(value, name, defaultValue, maxValue) {
    if (value === undefined || value === null)
        return defaultValue;
    const text = String(value).trim();
    if (!/^\d+$/.test(text)) {
        throw new ArgumentError(`weixin search --${name} must be a positive integer`, `Pass --${name} as a whole number${maxValue ? ` from 1 to ${maxValue}` : ' greater than 0'}.`);
    }
    const parsed = Number(text);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || (maxValue && parsed > maxValue)) {
        throw new ArgumentError(`weixin search --${name} is out of range`, `Pass --${name} as a whole number${maxValue ? ` from 1 to ${maxValue}` : ' greater than 0'}.`);
    }
    return parsed;
}

function normalizePage(page) {
    return normalizePositiveInteger(page, 'page', DEFAULT_PAGE, Math.floor(Number.MAX_SAFE_INTEGER / MAX_LIMIT));
}

function normalizeLimit(limit) {
    return normalizePositiveInteger(limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
}

function buildSearchUrl(query, pageNo) {
    const searchUrl = new URL(`https://${SOGOU_WEIXIN_DOMAIN}/iweixin`);
    searchUrl.searchParams.set('tab', 'weixin_vertical');
    searchUrl.searchParams.set('s_from', 'result_up');
    searchUrl.searchParams.set('query', query);
    if (pageNo > 1) {
        searchUrl.searchParams.set('page', String(pageNo));
    }
    return searchUrl.toString();
}

function buildExtractSearchResultsEvaluate(query, pageNo) {
    return String.raw`(() => {
        const clean = (value) => {
            return (value || '')
                .replace(/\s+/g, ' ')
                .replace(/<!--red_beg-->|<!--red_end-->/g, '')
                .replace(/document\.write\(timeConvert\('\d+'\)\)/g, '')
                .trim();
        };

        const articleUrl = (anchor) => {
            try {
                const url = new URL(anchor.getAttribute('href'), window.location.origin);
                if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return '';
                if (url.hostname === 'mp.weixin.qq.com' && /^\/s(?:\/|$)/.test(url.pathname)) return url.href;
                if (['www.sogou.com', 'weixin.sogou.com'].includes(url.hostname)
                    && url.pathname === '/link' && url.searchParams.get('url')) return url.href;
            } catch {}
            return '';
        };

        // Use outer cards once. Inner CSS-module class suffixes rotate.
        let cards = document.querySelectorAll('ol.results li.result-card-wrap, li.js-result-card-data.result-card-wrap');
        if (!cards.length) cards = document.querySelectorAll('article.result-card');
        const modern = cards.length > 0;
        if (!modern) cards = document.querySelectorAll('.news-list li');

        const bodyText = cards.length ? '' : clean(document.body?.innerText || document.body?.textContent);
        const blocked = /^\/(?:captcha|antispider)(?:\/|$)/i.test(window.location.pathname)
            || /验证码|安全验证|异常访问|访问过于频繁/.test(bodyText);
        const empty = /没有找到相关的微信文章|未找到相关|暂无相关|没有找到/.test(bodyText)
            || Boolean(document.querySelector('.no-result, .no_result, .s-noresult'));
        const expected = ${JSON.stringify(query ?? null)};
        const url = new URL(location.href);
        const route = (url.origin === 'https://www.sogou.com' && url.pathname === '/iweixin')
            || (url.origin === 'https://weixin.sogou.com' && url.pathname === '/weixin');
        if (!blocked && expected != null && (!route || url.searchParams.get('query') !== expected
            || (url.searchParams.get('page') ?? '1') !== ${JSON.stringify(String(pageNo))})) return { changed: true };
        const rows = [];
        const seen = new Set();
        let invalidCount = 0;
        for (const card of cards) {
            let link;
            for (const anchor of card.querySelectorAll('a[href]')) {
                const title = clean(anchor.textContent);
                const url = title && articleUrl(anchor);
                if (!url) continue;
                const heading = anchor.closest('h1,h2,h3,h4');
                if (!link || heading) link = { title, url };
                if (heading) break;
            }
            if (!link) {
                invalidCount++;
                continue;
            }
            if (seen.has(link.url)) continue;
            seen.add(link.url);
            const summary = clean(card.querySelector('p.txt-info, [class*="summary"], [class*="abstract"], [class*="snippet"], p')?.textContent);
            const time = clean(card.querySelector('time, .s-p .s2, [class*="time"], [class*="date"]')?.textContent);
            const meta = clean(card.querySelector('[class*="meta"]')?.textContent);
            const date = meta.match(/(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d+\s*(?:分钟|小时|天)前|昨天|前天)/);
            rows.push({
                title: link.title,
                url: link.url,
                summary: summary === link.title ? '' : summary,
                publish_time: time || date?.[0] || '',
            });
        }
        return { layout: modern ? 'iweixin' : 'legacy', blocked, empty, cardCount: cards.length, invalidCount, rows };
    })()`;
}

cli({
    site: 'weixin',
    name: 'search',
    access: 'read',
    description: '使用搜狗微信搜索公众号文章；如需导出正文 Markdown，请使用 weixin download 处理公众号文章链接',
    domain: SOGOU_WEIXIN_DOMAIN,
    strategy: Strategy.PUBLIC,
    browser: true,
    args: [
        { name: 'query', positional: true, required: true, help: '搜索关键词；如需正文 Markdown，请使用 weixin download 处理公众号文章链接' },
        { name: 'page', type: 'int', default: 1, help: '结果页码，从 1 开始' },
        { name: 'limit', type: 'int', default: 10, help: '返回条数，最大 10' },
    ],
    columns: ['rank', 'page', 'title', 'url', 'summary', 'publish_time'],
    func: async (page, kwargs) => {
        const query = String(kwargs.query ?? '').trim();
        if (!query) {
            throw new ArgumentError('A search query is required.', 'Pass a non-empty keyword to search Weixin articles via Sogou.');
        }

        const pageNo = normalizePage(kwargs.page);
        const limit = normalizeLimit(kwargs.limit);
        const searchUrl = buildSearchUrl(query, pageNo);

        let payload;
        try {
            await page.goto(searchUrl);
            await page.wait(2);
            payload = await page.evaluate(buildExtractSearchResultsEvaluate(query, pageNo));
        }
        catch (error) {
            throw pageReadError(error, 'weixin search failed while loading Sogou results', 'Check the selected page in Sogou and retry.');
        }

        if (payload?.changed) {
            throw new CommandExecutionError('Sogou did not open the requested Weixin results.', 'Verify the search query and page number in Sogou.');
        }
        if (!payload || typeof payload !== 'object' || !Array.isArray(payload.rows)) {
            throw new CommandExecutionError('weixin search returned an unreadable browser payload', 'Sogou Weixin may have changed its result page structure.');
        }
        if (payload.blocked) {
            throw new CommandExecutionError('Sogou Weixin blocked this search request', 'Open https://www.sogou.com/iweixin in Chrome and complete any verification before retrying.');
        }
        if (payload.invalidCount > 0) {
            throw new CommandExecutionError('Sogou Weixin returned article cards without required title or URL', 'The result page structure may have changed; refusing to return a partial result set.');
        }

        const rows = payload.rows;
        if (rows.length === 0 && payload.empty) {
            throw new EmptyResultError('weixin search', 'Try a different keyword or a different page number.');
        }
        if (rows.length === 0) {
            throw new CommandExecutionError('weixin search did not expose article result cards', 'Sogou Weixin may have changed its selectors or returned a transient shell page.');
        }

        return rows.slice(0, limit).map((row, index) => ({
            rank: (pageNo - 1) * MAX_LIMIT + index + 1,
            page: pageNo,
            title: row.title,
            url: row.url,
            summary: row.summary,
            publish_time: row.publish_time,
        }));
    },
});

export const __test__ = {
    MAX_LIMIT,
    normalizePage,
    normalizeLimit,
    buildSearchUrl,
    buildExtractSearchResultsEvaluate,
};
