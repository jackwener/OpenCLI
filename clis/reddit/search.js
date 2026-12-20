import { pageReadError } from '../_shared/browser-errors.js';
import { fetchRankedRedditSearch } from './web-search.js';
import { log } from '@jackwener/opencli/logger';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { throwIfLoginWall } from '@jackwener/opencli/utils';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { rankedPost, redditFetchJson, throwRedditFetchFailure, unwrapEvaluateResult } from './api.js';

function buildRedditSearchPath(kwargs) {
    const query = String(kwargs.query ?? '');
    const subreddit = String(kwargs.subreddit ?? '').trim();
    const sort = String(kwargs.sort ?? 'relevance');
    const time = String(kwargs.time ?? 'all');
    const limit = Number(kwargs.limit ?? 15);
    const basePath = subreddit
        ? `/r/${encodeURIComponent(subreddit)}/search.json`
        : '/search.json';
    const params = new URLSearchParams({
        q: query,
        sort,
        t: time,
        limit: String(limit),
        restrict_sr: subreddit ? 'on' : 'off',
        raw_json: '1',
    });
    return `${basePath}?${params.toString()}`;
}

function mapSearchResult(result) {
    if (result?.kind === 'fetch-failed') {
        throwRedditFetchFailure(result.failure, result.where);
    }
    if (result?.kind === 'auth') {
        throw new AuthRequiredError('reddit.com', result.detail);
    }
    if (result?.kind === 'http') {
        const status = result.status;
        if (typeof status !== 'number') {
            throw new CommandExecutionError('Reddit search HTTP result was missing a numeric status.');
        }
        if (status === 401 || status === 403) {
            throw new AuthRequiredError('reddit.com', `Reddit search returned HTTP ${status}`);
        }
        const hint = status === 429
            ? 'Reddit rate limited this request. Stop retrying and wait for the channel cooldown.'
            : undefined;
        throw new CommandExecutionError(
            `Reddit search returned HTTP ${status}.`,
            hint,
        );
    }
    if (result?.kind === 'malformed') {
        throw new CommandExecutionError(`Reddit search returned a malformed listing: ${result.detail}`);
    }
    if (result?.kind === 'exception') {
        throw new CommandExecutionError('Reddit search failed.', 'Check the browser connection.');
    }
    if (result?.kind !== 'ok' || !Array.isArray(result.rows)) {
        throw new CommandExecutionError('Unexpected Reddit search result.');
    }
    return result.rows.map(rankedPost);
}

cli({
    site: 'reddit',
    name: 'search',
    access: 'read',
    description: 'Search Reddit Posts',
    domain: 'www.reddit.com',
    navigateBefore: false,
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'query', type: 'string', required: true, positional: true, help: 'Reddit search query' },
        { name: 'subreddit', type: 'string', default: '', help: 'Search within a specific subreddit' },
        { name: 'sort', type: 'string', default: 'relevance', help: 'Sort order: relevance, hot, top, new, comments' },
        { name: 'time', type: 'string', default: 'all', help: 'Time filter: hour, day, week, month, year, all' },
        { name: 'limit', type: 'int', default: 15 },
    ],
    columns: ['id', 'title', 'subreddit', 'author', 'score', 'comments', 'url', 'created_utc', 'selftext', 'post_hint', 'url_overridden_by_dest', 'preview_image_url', 'gallery_urls'],
    func: async (page, kwargs) => {
        if (!page) throw new CommandExecutionError('Browser session required for Reddit search');
        const limit = Number(kwargs.limit ?? 15);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new ArgumentError('Reddit search limit must be an integer from 1 to 1000.');
        const query = String(kwargs.query ?? '').trim();
        const subreddit = String(kwargs.subreddit ?? '').trim();
        const sort = kwargs.sort ?? 'relevance';
        const time = kwargs.time ?? 'all';
        if (!query) throw new ArgumentError('Reddit search requires a non-empty query.');
        if (!['relevance', 'hot', 'top', 'new', 'comments'].includes(sort)) {
            throw new ArgumentError('Use one of relevance, hot, top, new or comments for --sort.');
        }
        if (!['hour', 'day', 'week', 'month', 'year', 'all'].includes(time)) {
            throw new ArgumentError('Use one of hour, day, week, month, year or all for --time.');
        }
        const requestPath = buildRedditSearchPath({ query, subreddit, sort, time, limit });
        await page.goto('https://www.reddit.com');
        const rawResult = await page.evaluate(`(async () => {
      const redditFetchJson = ${redditFetchJson.toString()};
      try {
        const fetchRankedRedditSearch = ${fetchRankedRedditSearch.toString()};
        return await fetchRankedRedditSearch(...${JSON.stringify([query, subreddit, sort, time, limit, requestPath])});
      } catch {
        return { kind: 'exception' };
      }
    })()`).catch(error => {
            throw pageReadError(error, 'Reddit search unavailable.', 'Check the browser connection.');
        });
        const result = unwrapEvaluateResult(rawResult);
        if (result?.kind === 'login-wall') {
            throwIfLoginWall(result.sentinel, { url: '/search/' });
        }
        const rows = mapSearchResult(result).slice(0, limit);
        if (result.fallback) log.warn('Reddit web-search markup was unavailable; using legacy search ranking.');
        if (result.listingFallback) log.warn('SECURITY_BLOCK on post details. Returning ranked search cards where details are unavailable. Body and media may be missing.');
        if (result.missing) log.warn(`Reddit did not return details for ${result.missing} ranked posts; preserving the remaining web-search order.`);
        if (result.capped) log.warn('Reddit search reached its 10-page pagination limit.');
        return rows;
    },
});

export const __test__ = {
    buildRedditSearchPath,
    mapSearchResult,
    unwrapEvaluateResult,
};
