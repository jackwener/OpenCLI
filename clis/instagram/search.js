import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { mapInstagramSearchRow, searchInstagramUsers } from './_shared/search-web-client.js';
cli({
    site: 'instagram',
    name: 'search',
    access: 'read',
    description: 'Search Instagram users',
    domain: 'www.instagram.com',
    args: [
        { name: 'query', required: true, positional: true, help: 'Search query' },
        { name: 'limit', type: 'int', default: 10, help: 'Number of results (the search box returns about 5)' },
    ],
    columns: ['rank', 'username', 'name', 'verified', 'private', 'url', 'avatar_url'],
    strategy: Strategy.INTERCEPT,
    browser: true,
    navigateBefore: false,
    func: async (page, kwargs) => {
        const limit = kwargs.limit ?? 10;
        if (!Number.isSafeInteger(limit) || limit < 1) throw new ArgumentError('--limit must be a positive integer.');
        const users = await searchInstagramUsers(page, kwargs.query);
        if (!users.length) throw new EmptyResultError('instagram search', 'Instagram found no matching accounts.');
        return users.slice(0, limit).map(mapInstagramSearchRow);
    },
});
