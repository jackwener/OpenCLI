import { cli, Strategy } from '@jackwener/opencli/registry';
import { CHOTOT_DOMAIN, loadRegions, resolveEntry } from './utils.js';

cli({
    site: 'chotot',
    name: 'regions',
    access: 'read',
    description: 'List Chợ Tốt provinces and cities, or the districts of one of them',
    domain: CHOTOT_DOMAIN,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'region', positional: true, help: 'Province or city, ID or name, to list its districts' },
    ],
    columns: ['id', 'name'],
    func: async (args) => {
        const regions = await loadRegions();
        if (args.region) return resolveEntry(regions, args.region, 'region', 'opencli chotot regions').areas;
        return regions.map(({ id, name }) => ({ id, name }));
    },
});
