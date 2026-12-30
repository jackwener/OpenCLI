import { cli, Strategy } from '@jackwener/opencli/registry';
import { setTweetState } from './tweet-state.js';

cli({
    site: 'twitter',
    name: 'bookmark',
    access: 'write',
    description: 'Bookmark a tweet',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'url', type: 'string', positional: true, required: true, help: 'Tweet URL to bookmark' },
    ],
    columns: ['status', 'message'],
    func: (page, { url }) => setTweetState(page, url, {
        before: 'bookmark', after: 'removeBookmark',
        changed: 'Tweet successfully bookmarked.',
        already: 'Tweet is already bookmarked.',
    }),
});
