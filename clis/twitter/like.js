import { cli, Strategy } from '@jackwener/opencli/registry';
import { setTweetState } from './tweet-state.js';

cli({
    site: 'twitter',
    name: 'like',
    access: 'write',
    description: 'Like a specific tweet',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'url', type: 'string', required: true, positional: true, help: 'The URL of the tweet to like' },
    ],
    columns: ['status', 'message'],
    func: (page, { url }) => setTweetState(page, url, {
        before: 'like', after: 'unlike',
        changed: 'Tweet successfully liked.',
        already: 'Tweet is already liked.',
    }),
});
