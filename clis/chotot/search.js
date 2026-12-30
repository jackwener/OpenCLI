import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { AD_TYPE_CODES, CHOTOT_DOMAIN, adToRow, chototFetch, loadCategories, loadRegions, parsePrice, resolveEntry } from './utils.js';

// The API returns at most 50 rows per request, even for limit=100.
const MAX_LIMIT = 50;
// `sp` codes of the listing API; 4 is what chotot.com sends with a keyword.
const SORT_CODES = { relevance: '4', newest: '0', 'price-asc': '1', 'price-desc': '6' };
const SELLER_CODES = { personal: 'p', shop: 'c' };
// API parameters that a named option already controls.
const RESERVED_PARAMS = new Set(['q', 'limit', 'o', 'sp', 'st', 'f', 'cg', 'price', 'region_v2', 'area_v2', 'key_param_included']);

function parseFilterParams(value) {
    const pairs = [...new URLSearchParams(String(value ?? ''))];
    const seen = new Set();
    for (const [key, val] of pairs) {
        if (!key || !val) {
            throw new ArgumentError(`chotot search --param has an empty key or value in "${value}"`, 'Use key=value pairs joined by &, e.g. --param "mobile_brand=1&mobile_capacity=5"');
        }
        if (RESERVED_PARAMS.has(key)) {
            throw new ArgumentError(`chotot search --param cannot set "${key}"`, 'Use the named option for it (see: opencli chotot search --help).');
        }
        if (seen.has(key)) {
            throw new ArgumentError(`chotot search --param repeats "${key}"`, `Join the values with a comma: ${key}=1,2`);
        }
        seen.add(key);
    }
    return pairs;
}

cli({
    site: 'chotot',
    name: 'search',
    access: 'read',
    description: 'Search Chợ Tốt listings by keyword, region, category, price, seller and category filters',
    domain: CHOTOT_DOMAIN,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'query', positional: true, help: 'Keyword (optional when --category is given)' },
        { name: 'region', help: 'Province or city, ID or name, e.g. 13000 or "Hồ Chí Minh" (see: chotot regions)' },
        { name: 'area', help: 'District inside --region, ID or name, e.g. "Quận 1"' },
        { name: 'category', help: 'Category ID or name, e.g. 5010 or "Điện thoại" (see: chotot categories)' },
        { name: 'min-price', help: 'Minimum price in VND' },
        { name: 'max-price', help: 'Maximum price in VND' },
        { name: 'ad-type', default: 'sale', choices: Object.keys(AD_TYPE_CODES), help: 'For sale, for rent, wanted ads, or all of them' },
        { name: 'seller', choices: Object.keys(SELLER_CODES), help: 'Only private sellers or only shops' },
        { name: 'param', help: 'Category filters as key=value&key=value (see: chotot filters <category>)' },
        { name: 'sort', choices: Object.keys(SORT_CODES), help: 'Default: relevance with a keyword, newest without' },
        { name: 'limit', type: 'int', default: 20, help: `Results per page (1-${MAX_LIMIT})` },
        { name: 'page', type: 'int', default: 1, help: 'Page number, starting at 1' },
    ],
    columns: ['rank', 'id', 'ad_type', 'title', 'price', 'price_text', 'area', 'region', 'seller', 'seller_type', 'posted_at', 'details', 'url'],
    func: async (args) => {
        const limit = Number(args.limit ?? 20);
        const page = Number(args.page ?? 1);
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
            throw new ArgumentError(`chotot search --limit must be an integer between 1 and ${MAX_LIMIT}`, 'Use --page for more results.');
        }
        if (!Number.isInteger(page) || page < 1) throw new ArgumentError('chotot search --page must be a positive integer');
        const query = String(args.query ?? '').trim();
        if (!query && !args.category) throw new ArgumentError('chotot search needs a keyword or --category');
        if (args.area && !args.region) throw new ArgumentError('chotot search --area needs --region');
        const minPrice = parsePrice(args['min-price'], 'min-price');
        const maxPrice = parsePrice(args['max-price'], 'max-price');
        if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
            throw new ArgumentError('chotot search --min-price cannot be greater than --max-price');
        }
        const filterParams = parseFilterParams(args.param);

        const offset = (page - 1) * limit;
        const params = new URLSearchParams({ limit: String(limit), o: String(offset), key_param_included: 'true' });
        if (query) params.set('q', query);
        if (args.region) {
            const region = resolveEntry(await loadRegions(), args.region, 'region', 'opencli chotot regions');
            params.set('region_v2', region.id);
            if (args.area) params.set('area_v2', resolveEntry(region.areas, args.area, 'area', `opencli chotot regions ${region.id}`).id);
        }
        if (args.category) {
            params.set('cg', resolveEntry(await loadCategories(), args.category, 'category', 'opencli chotot categories').id);
        }
        if (minPrice !== null || maxPrice !== null) params.set('price', `${minPrice ?? 0}-${maxPrice ?? ''}`);
        params.set('st', AD_TYPE_CODES[args['ad-type'] ?? 'sale']);
        if (args.seller) params.set('f', SELLER_CODES[args.seller]);
        params.set('sp', SORT_CODES[args.sort ?? (query ? 'relevance' : 'newest')]);
        for (const [key, value] of filterParams) params.set(key, value);

        const data = await chototFetch(`/v1/public/ad-listing?${params}`, 'chotot search');
        if (!Array.isArray(data.ads)) {
            throw new CommandExecutionError('chotot search payload has no "ads" list', 'The Chợ Tốt API may have changed.');
        }
        if (data.ads.length === 0) throw new EmptyResultError('chotot search', 'No listing matched. Remove a filter or try another keyword.');
        return data.ads.map((ad, index) => ({ rank: offset + index + 1, ...adToRow(ad, ad.params) }));
    },
});
