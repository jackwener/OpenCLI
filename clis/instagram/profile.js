import { cli } from '@jackwener/opencli/registry';
import { fetchInstagramProfile, mapInstagramProfileRow } from './_shared/profile-web-client.js';

cli({
    site: 'instagram',
    name: 'profile',
    access: 'read',
    description: 'Get Instagram user profile info',
    domain: 'www.instagram.com',
    args: [
        { name: 'username', required: true, positional: true, help: 'Instagram username' },
    ],
    columns: ['username', 'name', 'followers', 'following', 'posts', 'verified', 'bio', 'avatar_url'],
    browser: true,
    navigateBefore: false,
    func: async (page, kwargs) => {
        const user = await fetchInstagramProfile(page, kwargs.username);
        return [mapInstagramProfileRow(user, String(kwargs.username ?? ''))];
    },
});
