import { cli, Strategy } from '@jackwener/opencli/registry';
import { setTweetState } from './tweet-state.js';

cli({
    site: 'twitter',
    name: 'unretweet',
    access: 'write',
    description: 'Undo a retweet on a specific tweet',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'url', type: 'string', required: true, positional: true, help: 'The URL of the tweet to unretweet' },
    ],
    columns: ['status', 'message'],
    func: (page, { url }) => setTweetState(page, url, {
        before: 'unretweet', after: 'retweet', confirm: 'unretweetConfirm',
        changed: 'Tweet successfully unretweeted.',
        already: 'Tweet is not retweeted (already removed).',
    }),
});
