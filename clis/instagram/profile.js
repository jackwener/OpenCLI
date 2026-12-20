import { cli, Strategy } from '@jackwener/opencli/registry';
import { readInstagramProfile } from './_shared/profile-web-client.js';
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
    strategy: Strategy.INTERCEPT,
    browser: true,
    navigateBefore: false,
    func: (page, kwargs) => readInstagramProfile(page, kwargs.username),
});
