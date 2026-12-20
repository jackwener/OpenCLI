import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import { steamFetch, priceCents, requireBoundedInt } from './utils.js';

cli({
    site: 'steam',
    name: 'top-sellers',
    access: 'read',
    description: 'Steam top selling games',
    domain: 'store.steampowered.com',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [{ name: 'limit', type: 'int', default: 10, help: 'Number of games (max 100)' }],
    columns: ['rank', 'name', 'price', 'currency', 'discount', 'url'],
    func: async (args) => {
        const limit = requireBoundedInt(args.limit, 10, 100, 'top-sellers limit');
        const data = await steamFetch('https://store.steampowered.com/api/featuredcategories/', 'steam top-sellers');
        const seen = new Set();
        const items = (Array.isArray(data?.top_sellers?.items) ? data.top_sellers.items : []).filter((item) => {
            if (!item?.id || seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
        });
        if (!items.length) {
            throw new EmptyResultError('steam top-sellers', 'Steam returned no top-selling items.');
        }
        return items.slice(0, limit).map((item, index) => ({
            rank: index + 1,
            name: item.name,
            price: priceCents(item.final_price),
            currency: item.currency || '',
            discount: item.discount_percent,
            url: `https://store.steampowered.com/app/${item.id}`,
        }));
    },
});
