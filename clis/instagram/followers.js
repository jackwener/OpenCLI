import { cli } from '@jackwener/opencli/registry';
import { readInstagramFriendships } from './_shared/friendships.js';
cli({
    site: 'instagram',
    name: 'followers',
    access: 'read',
    description: 'List followers of an Instagram user',
    domain: 'www.instagram.com',
    args: [
        { name: 'username', required: true, positional: true, help: 'Instagram username' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of followers' },
    ],
    columns: ['rank', 'username', 'name', 'verified', 'private'],
    browser: true,
    navigateBefore: false,
    func: (page, kwargs) => readInstagramFriendships(page, 'followers', kwargs),
});
