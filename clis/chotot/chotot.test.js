import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import './search.js';
import './item.js';
import './regions.js';
import './categories.js';
import './filters.js';

// Shapes captured from gateway.chotot.com; seller, address and text values are made up.
const REGIONS = {
    regionFollowId: {
        entities: {
            regions: {
                12000: { id: '12000', name: 'Hà Nội', area: { 12055: { id: '12055', name: 'Quận Cầu Giấy' } } },
                13000: { id: '13000', name: 'Tp Hồ Chí Minh', area: { 13096: { id: '13096', name: 'Quận 1' }, 13105: { id: '13105', name: 'Quận 10' } } },
                1002: { id: '1002', name: 'Hà Nam', area: {} },
            },
        },
    },
};
const CATEGORIES = {
    allCategoryFollowUrl: {
        entities: { 'do-dien-tu': { id: '5000', name: 'Đồ điện tử', subCategories: { entities: { 'dien-thoai': { id: '5010', name: 'Điện thoại' } } } } },
    },
};
const SHOP_AD = {
    list_id: 100000001, type: 's', subject: 'iPhone 64GB', price: 1150000, price_string: '1.150.000 đ', area_name: 'Quận 1',
    region_name: 'Tp Hồ Chí Minh', account_name: 'Seller A', company_ad: true, list_time: 1797987402674, date: '2 ngày trước',
    params: [{ id: 'mobile_capacity', label: 'Dung lượng', value: '64 GB' }],
};
const WANTED_AD = { list_id: 100000002, type: 'k', subject: 'Cần mua iPhone' };

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

/** Stub fetch by gateway path and return the listing/filter URLs that were requested. */
function stubApi(answer) {
    const requested = [];
    vi.stubGlobal('fetch', vi.fn(async (input) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/loadRegionsV2')) return json(REGIONS);
        if (url.pathname.endsWith('/loadC2CCategories')) return json(CATEGORIES);
        requested.push(url);
        return answer(url);
    }));
    return requested;
}

const command = (name) => getRegistry().get(`chotot/${name}`);
const run = (name, args = {}) => command(name).func(args);

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('chotot search', () => {
    it('maps names, prices and options to the API parameters', async () => {
        const requested = stubApi(() => json({ ads: [SHOP_AD] }));
        await run('search', {
            query: 'iphone', region: 'ho chi minh', area: 'quan 1', category: 'dien thoai', 'min-price': '5.000.000', 'max-price': '10000000',
            seller: 'personal', sort: 'price-asc', param: 'mobile_capacity=5,6', limit: 10, page: 3,
        });
        expect(Object.fromEntries(requested[0].searchParams)).toEqual({
            q: 'iphone', region_v2: '13000', area_v2: '13096', cg: '5010', price: '5000000-10000000', st: 's', f: 'p', sp: '1',
            mobile_capacity: '5,6', limit: '10', o: '20', key_param_included: 'true',
        });
    });

    it('returns every declared column, keeps missing values null and labels wanted ads', async () => {
        const requested = stubApi(() => json({ ads: [SHOP_AD, WANTED_AD] }));
        const rows = await run('search', { query: 'iphone', 'ad-type': 'all', limit: 2, page: 2 });
        expect(requested[0].searchParams.get('st')).toBe('s,u,k,h');
        for (const row of rows) expect(Object.keys(row)).toEqual(command('search').columns);
        expect(rows[0]).toMatchObject({
            rank: 3, id: '100000001', ad_type: 'sale', price: 1150000, seller_type: 'shop', posted_at: '2026-12-23T00:56:42.674Z',
            details: { 'Dung lượng': '64 GB' }, url: 'https://www.chotot.com/100000001.htm',
        });
        expect(rows[1]).toMatchObject({ rank: 4, ad_type: 'wanted_buy', price: null, price_text: null, area: null, seller: null, seller_type: 'personal', posted_at: null });
    });

    it.each([
        ['no keyword and no category', {}],
        ['limit above the API page size', { query: 'x', limit: 51 }],
        ['page 0', { query: 'x', page: 0 }],
        ['area without region', { query: 'x', area: 'Quận 1' }],
        ['a decimal price that would lose its separator', { query: 'x', 'min-price': '5.5' }],
        ['min above max', { query: 'x', 'min-price': '9', 'max-price': '1' }],
        ['unknown region', { query: 'x', region: 'atlantis' }],
        ['ambiguous region', { query: 'x', region: 'ha n' }],
        ['a --param that a named option controls', { query: 'x', param: 'limit=500' }],
        ['a repeated --param key', { query: 'x', param: 'mobile_capacity=5&mobile_capacity=6' }],
        ['an empty --param value', { query: 'x', param: 'mobile_brand=' }],
    ])('rejects %s before it searches', async (_label, args) => {
        const requested = stubApi(() => json({ ads: [SHOP_AD] }));
        await expect(run('search', args)).rejects.toBeInstanceOf(ArgumentError);
        expect(requested).toHaveLength(0);
    });

    it('separates an empty result from a failure', async () => {
        stubApi(() => json({ ads: [] }));
        await expect(run('search', { query: 'x' })).rejects.toBeInstanceOf(EmptyResultError);
        stubApi(() => json({ total: 0 }));
        await expect(run('search', { query: 'x' })).rejects.toBeInstanceOf(CommandExecutionError);
        stubApi(() => new Response('<html></html>'));
        await expect(run('search', { query: 'x' })).rejects.toThrow('non-JSON');
        stubApi(() => json({ message: 'invalid input - reach max search window size' }, 400));
        await expect(run('search', { query: 'x', page: 9999 })).rejects.toThrow('HTTP 400: invalid input - reach max search window size');
        stubApi(() => { throw new TypeError('fetch failed'); });
        await expect(run('search', { query: 'x' })).rejects.toBeInstanceOf(CommandExecutionError);
    });
});

describe('chotot item', () => {
    const DETAIL = {
        ad: { ...SHOP_AD, category_name: 'Điện thoại', ward_name: 'Phường A', status: 'active', body: 'Mô tả', images: ['https://cdn.chotot.com/a.jpg'], phone: '090000****' },
        ad_params: { address: { id: 'address', label: 'Địa chỉ', value: '1 Đường A' } },
        parameters: [{ id: 'mobile_brand', label: 'Hãng', value: 'Apple' }],
    };

    it.each(['100000001', 'https://www.chotot.com/mua-ban-dien-thoai-quan-1/100000001.htm?ref=a#b', 'https://www.nhatot.com/100000001.htm'])('reads %s', async (id) => {
        const requested = stubApi(() => json(DETAIL));
        const row = await run('item', { id });
        expect(requested[0].pathname).toBe('/v1/public/ad-listing/100000001');
        expect(Object.keys(row)).toEqual(command('item').columns);
        expect(row).toMatchObject({ id: '100000001', details: { 'Hãng': 'Apple' }, address: '1 Đường A', description: 'Mô tả' });
    });

    it.each(['abc', 'https://example.com/100000001.htm', 'https://www.chotot.com/mua-ban'])('rejects %s', async (id) => {
        const requested = stubApi(() => json(DETAIL));
        await expect(run('item', { id })).rejects.toBeInstanceOf(ArgumentError);
        expect(requested).toHaveLength(0);
    });

    it('reports a removed listing as an empty result', async () => {
        stubApi(() => json({ message: 'entity not found' }, 404));
        await expect(run('item', { id: '100000001' })).rejects.toBeInstanceOf(EmptyResultError);
    });
});

describe('chotot lookups', () => {
    it('lists regions, districts and categories', async () => {
        stubApi(() => json({}));
        expect(await run('regions')).toContainEqual({ id: '12000', name: 'Hà Nội' });
        expect(await run('regions', { region: 'Hà Nội' })).toEqual([{ id: '12055', name: 'Quận Cầu Giấy' }]);
        expect(await run('categories')).toEqual([
            { id: '5000', name: 'Đồ điện tử', parent_id: null },
            { id: '5010', name: 'Điện thoại', parent_id: '5000' },
        ]);
    });

    it('lists only the filters that have no named search option', async () => {
        const requested = stubApi(() => json({
            data: [{
                params: [
                    { key: 'price', label: 'Giá', ux_type: 'range' },
                    { key: 'mobile_brand', label: 'Hãng', ux_type: 'single_choice', options: [{ id: '1', value: 'Apple' }, { id: '2', value: 'Samsung' }] },
                    { key: 'size', label: 'Diện tích', ux_type: 'range' },
                ],
            }],
        }));
        expect(await run('filters', { category: '5010', 'ad-type': 'rent' })).toEqual([
            { key: 'mobile_brand', label: 'Hãng', type: 'single_choice', options: '1=Apple, 2=Samsung' },
            { key: 'size', label: 'Diện tích', type: 'range', options: null },
        ]);
        expect(requested[0].searchParams.get('st')).toBe('u');
    });

    it('reports a category without filters as an empty result', async () => {
        stubApi(() => json({ message: 'Not found' }, 404));
        await expect(run('filters', { category: '5010', 'ad-type': 'rent' })).rejects.toBeInstanceOf(EmptyResultError);
    });
});
