import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';
import { ARXIV_ID, arxivFetch, parseEntries } from './utils.js';
cli({
    site: 'arxiv',
    domain: 'arxiv.org',
    name: 'paper',
    access: 'read',
    description: 'Get arXiv paper details by ID',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'id', positional: true, required: true, help: 'arXiv paper ID (e.g. 1706.03762)' },
    ],
    columns: ['id', 'title', 'authors', 'published', 'updated', 'primary_category', 'categories', 'abstract', 'comment', 'pdf', 'url'],
    func: async (args) => {
        const requestedId = String(args.id ?? '').trim().replace(/V(\d+)$/, 'v$1');
        if (!ARXIV_ID.test(requestedId)) throw new ArgumentError('Expected a paper ID such as 1706.03762v7 or hep-th/9901001');
        const xml = await arxivFetch(`id_list=${encodeURIComponent(requestedId)}`);
        const entries = parseEntries(xml, { requestedId });
        if (!entries.length)
            throw new EmptyResultError('arxiv paper', `Paper ${args.id} was not found. Check the arXiv ID format, e.g. 1706.03762`);
        return entries;
    },
});
