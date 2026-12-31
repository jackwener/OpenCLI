import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { ZENODO_API_BASE, normalizeFileRow, requireRecordId, zenodoFetch } from './utils.js';

cli({
    site: 'zenodo',
    name: 'files',
    access: 'read',
    description: 'List downloadable files attached to a Zenodo record',
    domain: 'zenodo.org',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'id', positional: true, required: true, help: 'Zenodo record ID, DOI (10.5281/zenodo.<id>), or zenodo.org record URL' },
    ],
    columns: ['index', 'filename', 'size', 'size_bytes', 'checksum', 'url'],
    func: async (args) => {
        const recordId = requireRecordId(args.id);
        const url = `${ZENODO_API_BASE}/records/${encodeURIComponent(recordId)}`;
        const body = await zenodoFetch(url, 'zenodo files');
        if (!Array.isArray(body.files)) {
            throw new CommandExecutionError('zenodo files returned an unexpected payload shape');
        }
        if (!body.files.length) {
            throw new EmptyResultError('zenodo files', `Zenodo record ${recordId} has no public files listed.`);
        }
        return body.files.map((file, i) => normalizeFileRow(file, i));
    },
});
