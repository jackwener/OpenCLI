import { cli, Strategy } from '@jackwener/opencli/registry';
import { setTweetState } from './tweet-state.js';

cli({
    site: 'twitter',
    name: 'unlike',
    access: 'write',
    description: 'Remove a like from a specific tweet',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'url', type: 'string', required: true, positional: true, help: 'The URL of the tweet to unlike' },
    ],
    columns: ['status', 'message'],
    func: (page, { url }) => setTweetState(page, url, {
        before: 'unlike', after: 'like',
        changed: 'Tweet successfully unliked.',
        already: 'Tweet is not liked (already unliked).',
    }),
});
