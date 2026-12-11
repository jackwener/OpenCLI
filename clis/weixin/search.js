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
    return normalizePositiveInteger(page, 'page', DEFAULT_PAGE);
}

function normalizeLimit(limit) {
    return normalizePositiveInteger(limit, 'limit', DEFAULT_LIMIT, MAX_LIMIT);
}

function unwrapEvaluatePayload(payload) {
    if (payload && typeof payload === 'object' && typeof payload.session === 'string' && Object.hasOwn(payload, 'data')) {
        return payload.data;
    }
    return payload;
}

function buildSearchUrl(query, pageNo) {
    const searchUrl = new URL('https://www.sogou.com/iweixin');
    searchUrl.searchParams.set('tab', 'weixin_vertical');
    searchUrl.searchParams.set('s_from', 'result_up');
    searchUrl.searchParams.set('query', query);
    if (pageNo > 1) {
        searchUrl.searchParams.set('page', String(pageNo));
    }
    return searchUrl.toString();
}

function buildExtractSearchResultsEvaluate() {
    return String.raw`(() => {
        const clean = (value) => {
            return (value || '')
                .replace(/\s+/g, ' ')
                .replace(/<!--red_beg-->|<!--red_end-->/g, '')
                .replace(/document\.write\(timeConvert\('\d+'\)\)/g, '')
                .trim();
        };

        const ALLOWED_HOSTS = new Set(['mp.weixin.qq.com', 'www.sogou.com', 'weixin.sogou.com']);
        const normalizeResultUrl = (href) => {
            if (!href) return '';
            try {
                const parsed = new URL(href, window.location.origin);
                if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
                if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return '';
                return parsed.toString();
            } catch {
                return '';
            }
        };

        const TIME_PATTERN = /(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d+\s*(?:分钟|小时|天)前|昨天|前天)/;

        const locationHref = String((window.location && window.location.href) || '');
        const locationPath = String((window.location && window.location.pathname) || '');
        const bodyText = clean(document.body && document.body.innerText);
        const blocked = /\/(?:captcha|antispider)(?:\/|$|\?)/i.test(locationPath || locationHref)
            || /验证码|安全验证|异常访问|访问过于频繁|请输入验证码/.test(bodyText);
        const empty = /没有找到相关的微信文章|未找到相关|暂无相关|没有找到/.test(bodyText)
            || Boolean(document.querySelector('.no-result, .no_result, .s-noresult'));

        // Primary: current www.sogou.com/iweixin result cards (#2957).
        // Exact CSS-module hashes on inner nodes rotate, so rely on stable card wrappers
        // and mp.weixin.qq.com / Sogou /link anchors; refine summary/time selectors if live DOM diverges.
        const modernWrappers = Array.from(
            document.querySelectorAll('ol.results li.result-card-wrap, li.js-result-card-data.result-card-wrap'),
        );
        const modernCards = modernWrappers.length > 0
            ? modernWrappers
            : Array.from(document.querySelectorAll('article.result-card'));

        if (modernCards.length > 0) {
            const seenUrls = new Set();
            const extracted = modernCards.map((card) => {
                const headingLink = card.querySelector(
                    'h1 a[href*="mp.weixin.qq.com"], h2 a[href*="mp.weixin.qq.com"], h3 a[href*="mp.weixin.qq.com"], h4 a[href*="mp.weixin.qq.com"], h3 a[href*="/link?url="]',
                );
                const candidateLinks = typeof card.querySelectorAll === 'function'
                    ? Array.from(card.querySelectorAll('a[href*="mp.weixin.qq.com"], a[href*="/link?url="]'))
                    : (headingLink ? [headingLink] : []);

                const primaryLink = (headingLink && clean(headingLink.textContent))
                    ? headingLink
                    : (candidateLinks.find((anchor) => clean(anchor.textContent).length > 0) || headingLink || candidateLinks[0] || null);

                const url = normalizeResultUrl(primaryLink && primaryLink.getAttribute('href'));
                let title = clean(primaryLink && primaryLink.textContent);
                if (!title && url) {
                    const sameUrlLink = candidateLinks.find((anchor) =>
                        normalizeResultUrl(anchor.getAttribute('href')) === url && clean(anchor.textContent).length > 0,
                    );
                    title = clean(sameUrlLink && sameUrlLink.textContent);
                }

                const summaryEl = card.querySelector('p.txt-info, [class*="summary"], [class*="abstract"], [class*="snippet"], p');
                let summary = clean(summaryEl && summaryEl.textContent);
                if (summary === title) summary = '';

                const timeEl = card.querySelector('time, .s-p .s2, [class*="time"], [class*="date"]');
                let publishTime = clean(timeEl && timeEl.textContent);
                if (!publishTime) {
                    const cardText = clean(card.textContent);
                    const match = cardText.match(TIME_PATTERN);
                    publishTime = match ? match[0] : '';
                }

                return {
                    title,
                    url,
                    summary,
                    publish_time: publishTime,
                };
            });

            const validRows = extracted.filter((row) => row.title && row.url);
            const rows = [];
            for (const row of validRows) {
                if (seenUrls.has(row.url)) continue;
                seenUrls.add(row.url);
                rows.push(row);
            }

            return {
                layout: 'iweixin',
                blocked,
                empty,
                cardCount: modernCards.length,
                invalidCount: extracted.length - validRows.length,
                rows,
            };
        }

        // Legacy fallback: historical weixin.sogou.com/weixin .news-list cards.
        const cards = Array.from(document.querySelectorAll('.news-list li'));
        const extracted = cards.map((item) => {
            const linkEl = item.querySelector('h3 a[href]');
            const summaryEl = item.querySelector('p.txt-info');
            const timeEl = item.querySelector('.s-p .s2');
            return {
                title: clean(linkEl && linkEl.textContent),
                url: normalizeResultUrl(linkEl && linkEl.getAttribute('href')),
                summary: clean(summaryEl && summaryEl.textContent),
                publish_time: clean(timeEl && timeEl.textContent),
            };
        });
        const rows = extracted.filter((row) => row.title && row.url);

        return {
            layout: 'legacy',
            blocked,
            empty,
            cardCount: cards.length,
            invalidCount: extracted.length - rows.length,
            rows,
        };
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

        let rawPayload;
        try {
            await page.goto(searchUrl);
            await page.wait(2);
            rawPayload = await page.evaluate(buildExtractSearchResultsEvaluate());
        }
        catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new CommandExecutionError('weixin search failed while loading Sogou results', detail);
        }

        const payload = unwrapEvaluatePayload(rawPayload);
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
            rank: (pageNo - 1) * 10 + index + 1,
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
    unwrapEvaluatePayload,
    buildSearchUrl,
    buildExtractSearchResultsEvaluate,
};
