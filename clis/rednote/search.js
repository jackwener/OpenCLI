/**
 * Rednote search — delegates to the shared search runner in
 * `../xiaohongshu/search.js`, pinned to www.rednote.com.
 *
 * Inherits in-site search entry + direct-URL fallback, 20s MutationObserver
 * wait with security-block & visible login-modal detection, scroll-time
 * virtualized masonry harvesting (#2349 / #2901), collapsed-tab recovery
 * (#2355), and typed empty/timeout/auth/security errors (#2903).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { runSearch } from '../xiaohongshu/search.js';

const REDNOTE_SEARCH_SITE = {
    site: 'rednote',
    displayName: 'Rednote',
    webHost: 'www.rednote.com',
    applyFilters: false,
    includeLoginModal: true,
};

export const command = cli({
    site: 'rednote',
    name: 'search',
    access: 'read',
    description: 'Search rednote notes',
    domain: 'www.rednote.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'query', required: true, positional: true, help: 'Search keyword' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of results' },
    ],
    columns: ['rank', 'title', 'author', 'likes', 'published_at', 'url', 'author_url'],
    func: async (page, kwargs) => runSearch(page, kwargs, REDNOTE_SEARCH_SITE),
});
