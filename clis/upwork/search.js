/**
 * Upwork job search.
 *
 * Drives the public `/nx/search/jobs/?q=` page through a real browser
 * session. Prefer Nuxt results, then map rendered cards into the same job shape.
 */

import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    CommandExecutionError,
    EmptyResultError,
    AuthRequiredError,
} from '@jackwener/opencli/errors';
import {
    buildSearchUrl,
    isPlainObject,
    jobsToListRows,
    LIST_COLUMNS,
    READ_SEARCH_RESULTS,
    requireBoundedInt,
    requirePositiveInt,
    requireQuery,
    requireSort,
    unwrapBrowserResult,
} from './utils.js';

cli({
    site: 'upwork',
    name: 'search',
    access: 'read',
    description: 'Upwork keyword job search (logged-in browser session, US site)',
    domain: 'www.upwork.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'query', positional: true, required: true, help: 'Job keyword (skill / title / company)' },
        { name: 'location', type: 'string', default: '', help: 'Country/city filter (e.g. "United States", "Remote")' },
        { name: 'category', type: 'string', default: '', help: 'Category uid filter (advanced; from job detail `category` slug)' },
        { name: 'sort', type: 'string', default: 'recency', help: 'Sort: recency | relevance | client_total_charge | client_total_reviews' },
        { name: 'page', type: 'int', default: 1, help: 'Page number (1-based)' },
        { name: 'per_page', type: 'int', default: 10, help: 'Rows per page (10-50, capped at one page)' },
    ],
    columns: LIST_COLUMNS,
    func: async (page, kwargs) => {
        const query = requireQuery(kwargs.query);
        const location = String(kwargs.location ?? '').trim();
        const category = String(kwargs.category ?? '').trim();
        const sort = requireSort(kwargs.sort);
        const pageNum = requirePositiveInt(kwargs.page, 1, 'page');
        const perPage = requireBoundedInt(kwargs.per_page, 10, 10, 50, 'per_page');

        const url = buildSearchUrl({ query, location, category, sort, page: pageNum, perPage });
        await page.goto(url);
        await page.wait(4);

        let payload;
        try {
            payload = unwrapBrowserResult(await page.evaluate(READ_SEARCH_RESULTS));
        } catch {
            throw new CommandExecutionError('Could not read Upwork search results', 'Check the search page in the connected browser and retry.');
        }

        if (payload?.onLogin) {
            throw new AuthRequiredError('upwork.com', 'Upwork redirected to login. Open https://www.upwork.com in the connected browser and sign in, then retry.');
        }
        if (payload?.challenge) {
            throw new CommandExecutionError('Upwork served a Cloudflare challenge page', 'Open https://www.upwork.com in the connected browser and clear the challenge, then retry.');
        }
        if (payload?.redirected) {
            throw new CommandExecutionError('Upwork redirected away from the job search page', 'Check the current tab and retry the search.');
        }
        if (!payload?.ready) {
            throw new CommandExecutionError('No readable Upwork search results appeared within 15s', 'The page may not have finished hydrating, or the SSR state shape may have changed.');
        }
        if (!isPlainObject(payload)) {
            throw new CommandExecutionError('Upwork search returned an unexpected Browser Bridge payload shape');
        }
        if (!Array.isArray(payload.jobs)) {
            throw new CommandExecutionError('Upwork search returned an unexpected jobs shape.');
        }

        const jobs = payload.jobs;
        if (jobs.length === 0) {
            throw new EmptyResultError('upwork search', `No Upwork jobs matched "${query}"${location ? ` in ${location}` : ''}`);
        }

        const offset = (pageNum - 1) * perPage;
        return jobsToListRows(jobs, { offset, limit: perPage });
    },
});
