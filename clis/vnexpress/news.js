import { cli, Strategy } from '@jackwener/opencli/registry';
import { readNews } from './utils.js';

cli({
    site: 'vnexpress',
    name: 'news',
    access: 'read',
    description: 'Latest VnExpress headlines (RSS)',
    domain: 'vnexpress.net',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'limit', type: 'int', default: 20, help: 'Max headlines (1-50)' },
    ],
    columns: ['rank', 'title', 'description', 'published_at', 'url'],
    func: async (args) => readNews('tin-moi-nhat', args.limit),
});
