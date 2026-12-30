import { cli, Strategy } from '@jackwener/opencli/registry';
import { setTweetState } from './tweet-state.js';

cli({
    site: 'twitter',
    name: 'unbookmark',
    access: 'write',
    description: 'Remove a tweet from bookmarks',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'url', type: 'string', positional: true, required: true, help: 'Tweet URL to unbookmark' },
    ],
    columns: ['status', 'message'],
    func: (page, { url }) => setTweetState(page, url, {
        name: 'unbookmark', before: 'removeBookmark', after: 'bookmark',
        changed: 'Tweet successfully removed from bookmarks.',
        already: 'Tweet is not bookmarked (already removed).',
    }),
});
