import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './search.js';

const command = getRegistry().get('tokopedia/search');
const defaults = { query: 'iphone 15', sort: 'relevance', page: 1, limit: 20 };
const product = {
    id: 102400000001,
    name: 'iPhone 15 128GB',
    price: 'Rp14.720.000',
    originalPrice: 'Rp16.000.000',
    ratingAverage: '4.9',
    url: 'https://www.tokopedia.com/example-shop/iphone-15?extParam=tracking',
    labelGroups: [
        { position: 'ri_ribbon', title: '8%' },
        { position: 'ri_product_credibility', title: '250+ terjual' },
    ],
    shop: { name: 'Example Shop', city: 'Bandung' },
};

function mockFetch(body, init) {
    const fetchMock = vi.fn().mockResolvedValue(new Response(typeof body === 'string' ? body : JSON.stringify(body), init));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

const withProducts = (...products) => ({ data: { ace_search_product_v4: { data: { products } } } });

function sentParams(fetchMock) {
    return Object.fromEntries(new URLSearchParams(JSON.parse(fetchMock.mock.calls[0][1].body).variables.params));
}

afterEach(() => vi.unstubAllGlobals());

describe('tokopedia search', () => {
    it('maps a product to the declared columns', async () => {
        mockFetch(withProducts(product));
        const rows = await command.func(defaults);
        expect(rows).toEqual([{
            rank: 1,
            id: '102400000001',
            title: 'iPhone 15 128GB',
            price: 14720000,
            original_price: 16000000,
            rating: 4.9,
            sold: '250+',
            shop: 'Example Shop',
            city: 'Bandung',
            url: 'https://www.tokopedia.com/example-shop/iphone-15',
        }]);
        expect(Object.keys(rows[0])).toEqual(command.columns);
    });

    it('leaves missing optional values empty', async () => {
        mockFetch(withProducts({ ...product, originalPrice: '', ratingAverage: '', labelGroups: [], shop: null }));
        const [row] = await command.func(defaults);
        expect(row).toMatchObject({ original_price: null, rating: null, sold: null, shop: null, city: null });
    });

    it('sends filters, sort and paging', async () => {
        const fetchMock = mockFetch(withProducts(product));
        const [row] = await command.func({ ...defaults, 'min-price': 9000000, 'max-price': 15000000, condition: 'used', sort: 'price-asc', page: 3, limit: 10 });
        expect(sentParams(fetchMock)).toMatchObject({ q: 'iphone 15', pmin: '9000000', pmax: '15000000', condition: '2', ob: '3', page: '3', rows: '10', start: '20' });
        expect(row.rank).toBe(21);
    });

    it('omits filters that were not given', async () => {
        const fetchMock = mockFetch(withProducts(product));
        await command.func(defaults);
        const params = sentParams(fetchMock);
        for (const name of ['pmin', 'pmax', 'condition']) expect(params).not.toHaveProperty(name);
    });

    it.each([
        [{ query: '  ' }],
        [{ limit: 0 }],
        [{ limit: 201 }],
        [{ page: 0 }],
        [{ 'min-price': -1 }],
        [{ 'min-price': 200, 'max-price': 100 }],
    ])('rejects %j before any request', async (override) => {
        const fetchMock = mockFetch(withProducts(product));
        await expect(command.func({ ...defaults, ...override })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
        ['no results', withProducts(), {}, 'EMPTY_RESULT'],
        ['an HTTP error', 'denied', { status: 403 }, 'COMMAND_EXEC'],
        ['an HTML page', '<html></html>', {}, 'COMMAND_EXEC'],
        ['a GraphQL error', { errors: [{ message: 'bad field' }] }, {}, 'COMMAND_EXEC'],
        ['a missing product list', { data: {} }, {}, 'COMMAND_EXEC'],
        ['an unknown price format', withProducts({ ...product, price: 'Rp14,7 jt' }), {}, 'COMMAND_EXEC'],
    ])('reports %s', async (_name, body, init, code) => {
        mockFetch(body, init);
        await expect(command.func(defaults)).rejects.toMatchObject({ code });
    });

    it('reports a stalled request as a timeout', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('timed out', 'TimeoutError')));
        await expect(command.func(defaults)).rejects.toMatchObject({ code: 'TIMEOUT' });
    });
});
