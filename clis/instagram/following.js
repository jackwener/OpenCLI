import { cli } from '@jackwener/opencli/registry';
import { readInstagramFriendships } from './_shared/friendships.js';
cli({
    site: 'instagram',
    name: 'following',
    access: 'read',
    description: 'List accounts an Instagram user is following',
    domain: 'www.instagram.com',
    args: [
        { name: 'username', required: true, positional: true, help: 'Instagram username' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of accounts' },
    ],
    columns: ['rank', 'username', 'name', 'verified', 'private'],
    browser: true,
    navigateBefore: false,
    func: (page, kwargs) => readInstagramFriendships(page, 'following', kwargs),
});
