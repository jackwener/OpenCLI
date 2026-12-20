import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './top-sellers.js';

import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';
import { decodeHtmlEntities, requireCountryCode } from './utils.js';

describe('steam adapter helpers', () => {
    it('decodes Steam HTML entities from API strings', () => {
        expect(decodeHtmlEntities('&quot;Perpetual Testing Initiative&quot; &amp; Co-op')).toBe('"Perpetual Testing Initiative" & Co-op');
        expect(decodeHtmlEntities('Portal &#x32;')).toBe('Portal 2');
    });

    it('validates storefront country code without silent fallback', () => {
        expect(requireCountryCode(undefined)).toBe('us');
        expect(requireCountryCode(' CN ')).toBe('cn');
        expect(() => requireCountryCode('')).toThrow(ArgumentError);
        expect(() => requireCountryCode('usd')).toThrow(ArgumentError);
        expect(() => requireCountryCode('$$')).toThrow(ArgumentError);
    });
});

describe('steam top-sellers', () => {
    afterEach(() => vi.unstubAllGlobals());
    it('de-duplicates items and reports price in currency units with the currency code', async () => {
        const item = { id: 10, name: 'Game', final_price: 1999, currency: 'USD', discount_percent: 20 };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
            top_sellers: { items: [item, item, { ...item, id: 20, name: 'Other', final_price: 0, discount_percent: 0 }] },
        }), { status: 200 })));
        const rows = await getRegistry().get('steam/top-sellers').func({ limit: 10 });
        expect(rows).toEqual([
            { rank: 1, name: 'Game', price: 19.99, currency: 'USD', discount: 20, url: 'https://store.steampowered.com/app/10' },
            { rank: 2, name: 'Other', price: 0, currency: 'USD', discount: 0, url: 'https://store.steampowered.com/app/20' },
        ]);
    });

    it('throws EmptyResultError when top_sellers items are empty', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ top_sellers: { items: [] } }), { status: 200 })));
        await expect(getRegistry().get('steam/top-sellers').func({ limit: 10 })).rejects.toThrow(EmptyResultError);
    });
});
