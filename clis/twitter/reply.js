import { cli, Strategy } from '@jackwener/opencli/registry';
import { publishTwitter } from './composer.js';

cli({
    site: 'twitter',
    name: 'reply',
    access: 'write',
    description: 'Reply to a specific tweet, optionally with up to four local images or one remote image',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'url', type: 'string', required: true, positional: true, help: 'The URL of the tweet to reply to' },
        { name: 'text', type: 'string', required: true, positional: true, help: 'The text content of your reply' },
        { name: 'image', help: 'Optional local image path to attach to the reply' },
        { name: 'images', type: 'string', help: 'One to four comma-separated local image paths (jpg/png/gif/webp)' },
        { name: 'image-url', help: 'Optional remote image URL to download and attach to the reply' },
    ],
    columns: ['status', 'message', 'text', 'url', 'id', 'image', 'images', 'image_url'],
    func: (page, args) => publishTwitter(page, 'reply', args),
});
