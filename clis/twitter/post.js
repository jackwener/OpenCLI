import { cli, Strategy } from '@jackwener/opencli/registry';
import { publishTwitter } from './composer.js';

cli({
    site: 'twitter',
    name: 'post',
    access: 'write',
    description: 'Publish a single post, optionally with up to four local images',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'text', type: 'string', required: true, positional: true, help: 'The text content of the tweet' },
        { name: 'images', type: 'string', required: false, help: 'Image paths, comma-separated, max 4 (jpg/png/gif/webp)' },
    ],
    columns: ['status', 'message', 'text', 'id', 'url'],
    func: (page, args) => publishTwitter(page, 'post', args),
});
