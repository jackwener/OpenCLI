import { cli, Strategy } from '@jackwener/opencli/registry';
import { ZENODO_API_BASE, normalizeRecordRow, requireRecordId, zenodoFetch } from './utils.js';

cli({
    site: 'zenodo',
    name: 'record',
    access: 'read',
    description: 'Get metadata for a Zenodo record by ID, DOI, or URL',
    domain: 'zenodo.org',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'id', positional: true, required: true, help: 'Zenodo record ID, DOI (10.5281/zenodo.<id>), or zenodo.org record URL' },
    ],
    columns: ['id', 'doi', 'title', 'authors', 'published', 'type', 'access', 'license', 'downloads', 'views', 'files_count', 'keywords', 'description', 'url'],
    func: async (args) => {
        const recordId = requireRecordId(args.id);
        const url = `${ZENODO_API_BASE}/records/${encodeURIComponent(recordId)}`;
        const body = await zenodoFetch(url, 'zenodo record');
        return [normalizeRecordRow(body)];
    },
});
