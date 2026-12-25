import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { AD_TYPE_CODES, CHOTOT_DOMAIN, chototFetch, loadCategories, resolveEntry } from './utils.js';

// `chotot search` has named options for these: --min-price / --max-price and --seller.
const NAMED_OPTION_KEYS = new Set(['price', 'f']);

cli({
    site: 'chotot',
    name: 'filters',
    access: 'read',
    description: 'List the extra filters of one Chợ Tốt category (keys and option IDs for search --param)',
    domain: CHOTOT_DOMAIN,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'category', positional: true, required: true, help: 'Category ID or name, e.g. 5010 or "Điện thoại"' },
        { name: 'ad-type', default: 'sale', choices: ['sale', 'rent'], help: 'Filters differ for sale and rent' },
    ],
    columns: ['key', 'label', 'type', 'options'],
    func: async (args) => {
        const category = resolveEntry(await loadCategories(), args.category, 'category', 'opencli chotot categories');
        const adType = args['ad-type'] ?? 'sale';
        const emptyHint = `Category ${category.id} (${category.name}) has no extra filters for --ad-type ${adType}.`;
        const data = await chototFetch(`/v3/public/nav-conf/advance-filter?cg=${category.id}&st=${AD_TYPE_CODES[adType]}`, 'chotot filters', emptyHint);
        if (!Array.isArray(data.data)) {
            throw new CommandExecutionError('chotot filters payload has no "data" list', 'The Chợ Tốt API may have changed.');
        }
        const rows = data.data
            .flatMap((group) => group.params ?? [])
            .filter((p) => !NAMED_OPTION_KEYS.has(p.key))
            .map((p) => ({
                key: p.key,
                label: p.label ?? null,
                type: p.ux_type ?? null,
                options: p.options?.map((o) => `${o.id}=${o.value}`).join(', ') || null,
            }));
        if (rows.length === 0) throw new EmptyResultError('chotot filters', emptyHint);
        return rows;
    },
});
