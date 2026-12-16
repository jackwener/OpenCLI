// ohpm dependents — list packages that depend on an OHPM package.
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
    packageDetail,
    normalizeText,
    requireRows,
    packageUrl,
    requireBoundedInt,
} from './utils.js';

cli({
    site: 'ohpm',
    name: 'dependents',
    access: 'read',
    description: 'List packages that depend on an OHPM package',
    domain: 'ohpm.openharmony.cn',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'name', positional: true, required: true, help: 'OHPM package name (e.g. "@ohos/axios")' },
        { name: 'version', type: 'string', required: false, help: 'Package version; omit for latest' },
        { name: 'limit', type: 'int', default: 20, help: 'Max dependents (1-50)' },
    ],
    columns: ['rank', 'name', 'version', 'dependent', 'total', 'truncated', 'url'],
    func: async (args) => {
        const limit = requireBoundedInt(args.limit, 20, 50);
        const item = await packageDetail(args, 'ohpm dependents');
        const rows = requireRows(item.dependent?.rows, 'ohpm dependents');
        const total = item.dependent.total ?? null;
        const shown = rows.slice(0, limit);
        return shown.map((dependent, i) => ({
            rank: i + 1,
            name: item.name,
            version: item.version,
            dependent: normalizeText(dependent),
            total,
            truncated: rows.length > shown.length || (total == null ? null : total > shown.length),
            url: packageUrl(dependent),
        }));
    },
});
