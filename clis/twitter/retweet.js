import { cli, Strategy } from '@jackwener/opencli/registry';
import { setTweetState } from './tweet-state.js';

cli({
    site: 'twitter',
    name: 'retweet',
    access: 'write',
    description: 'Retweet a specific tweet',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'url', type: 'string', required: true, positional: true, help: 'The URL of the tweet to retweet' },
    ],
    columns: ['status', 'message'],
    func: (page, { url }) => setTweetState(page, url, {
        before: 'retweet', after: 'unretweet', confirm: 'retweetConfirm',
        changed: 'Tweet successfully retweeted.',
        already: 'Tweet is already retweeted.',
    }),
});
