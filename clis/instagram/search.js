import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli } from '@jackwener/opencli/registry';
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
    browser: true,
    navigateBefore: false,
    func: async (page, kwargs) => {
        const rawUsers = await searchInstagramUsers(page, kwargs.query);
        if (!rawUsers.length) throw new EmptyResultError('instagram search', `Instagram found no accounts for "${kwargs.query}".`);
        const users = rawUsers.filter((user) => typeof user?.username === 'string' && user.username);
        if (!users.length) throw new CommandExecutionError('Instagram search returned malformed user rows (missing username)');
        return users.slice(0, Math.max(1, Number(kwargs.limit) || 10)).map(mapInstagramSearchRow);
    },
});
