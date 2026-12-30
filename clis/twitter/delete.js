import { cli, Strategy } from '@jackwener/opencli/registry';
import { buildMenuScript, runTweetMenu } from './tweet-menu.js';

cli({
    site: 'twitter',
    name: 'delete',
    access: 'write',
    description: 'Delete a specific tweet by URL',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'url', type: 'string', required: true, positional: true, help: 'The URL of the tweet to delete' },
    ],
    columns: ['status', 'message'],
    func: (page, { url }) => runTweetMenu(page, url, 'delete'),
});

export const __test__ = { buildDeleteScript: id => buildMenuScript(id, 'delete') };
