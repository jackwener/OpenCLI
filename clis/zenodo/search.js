import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import {
    ALLOWED_RESOURCE_TYPES,
    ALLOWED_SORTS,
    ZENODO_API_BASE,
    normalizeSearchRow,
    optionalEnum,
    requireBoundedInt,
    requireString,
    zenodoFetch,
} from './utils.js';

cli({
    site: 'zenodo',
    name: 'search',
    access: 'read',
    description: 'Search public Zenodo research records (datasets, software, publications)',
    domain: 'zenodo.org',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'query', positional: true, required: true, help: 'Search query (e.g. "gravitational waves", "machine learning")' },
        { name: 'limit', type: 'int', default: 10, help: 'Max records to return (1-50)' },
        { name: 'type', type: 'string', required: false, help: 'Resource type filter (publication, dataset, software, poster, presentation, image, video, lesson, physicalobject, other)' },
        { name: 'sort', type: 'string', default: 'bestmatch', help: 'Sort order (bestmatch or mostrecent)' },
    ],
    columns: ['rank', 'id', 'doi', 'title', 'authors', 'published', 'type', 'access', 'url'],
    func: async (args) => {
        const query = requireString(args.query, 'query');
        const limit = requireBoundedInt(args.limit, 10, 50);
        const type = optionalEnum(args.type, ALLOWED_RESOURCE_TYPES, 'type');
        const sort = optionalEnum(args.sort, ALLOWED_SORTS, 'sort') ?? 'bestmatch';

        const params = new URLSearchParams({
            q: query,
            size: String(limit),
            sort,
        });
        if (type) params.set('type', type);

        const url = `${ZENODO_API_BASE}/records?${params.toString()}`;
        const body = await zenodoFetch(url, 'zenodo search');
        const hits = Array.isArray(body?.hits?.hits) ? body.hits.hits : null;
        if (hits === null) {
            throw new CommandExecutionError('zenodo search returned an unexpected payload shape');
        }
        if (!hits.length) {
            throw new EmptyResultError('zenodo search', `No Zenodo records matched "${query}".`);
        }

        return hits.slice(0, limit).map((hit, i) => normalizeSearchRow(hit, i + 1));
    },
});
