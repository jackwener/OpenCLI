import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError } from '@jackwener/opencli/errors';
import { steamFetch, priceCents } from './utils.js';

cli({
    site: 'steam',
    name: 'top-sellers',
    access: 'read',
    description: 'Steam top selling games',
    domain: 'store.steampowered.com',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [{ name: 'limit', type: 'int', default: 10, help: 'Number of games' }],
    columns: ['rank', 'name', 'price', 'currency', 'discount', 'url'],
    func: async (args) => {
        const limit = Number(args.limit ?? 10);
        if (!Number.isInteger(limit) || limit < 1) throw new ArgumentError('steam top-sellers limit must be a positive integer');
        const data = await steamFetch('https://store.steampowered.com/api/featuredcategories/', 'steam top-sellers');
        const seen = new Set();
        return (data?.top_sellers?.items || []).filter((item) => {
            if (seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
        }).slice(0, limit).map((item, index) => ({
            rank: index + 1,
            name: item.name,
            price: priceCents(item.final_price),
            currency: item.currency || '',
            discount: item.discount_percent,
            url: `https://store.steampowered.com/app/${item.id}`,
        }));
    },
});
