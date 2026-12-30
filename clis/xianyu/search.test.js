import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { ArgumentError } from '@jackwener/opencli/errors';

import { __test__ } from './search.js';
describe('xianyu search helpers', () => {
    it('normalizes limit into supported range', () => {
        expect(__test__.normalizeLimit(undefined)).toBe(20);
        expect(__test__.normalizeLimit(0)).toBe(1);
        expect(__test__.normalizeLimit(3.8)).toBe(3);
        expect(__test__.normalizeLimit(999)).toBe(__test__.MAX_LIMIT);
    });
    it('builds search URLs with encoded queries', () => {
        expect(__test__.buildSearchUrl('小鹏G9')).toBe('https://www.goofish.com/search?q=%E5%B0%8F%E9%B9%8FG9');
    });
});
describe('xianyu search sort and publish-days filters', () => {
    it('parses supported sort modes and rejects invalid ones', () => {
        expect(__test__.parseSortArg(undefined)).toEqual({ sortField: '', sortValue: '' });
        expect(__test__.parseSortArg('newest')).toEqual({ sortField: 'modify', sortValue: 'desc' });
        expect(__test__.parseSortArg('price-asc')).toEqual({ sortField: 'price', sortValue: 'asc' });
        expect(__test__.parseSortArg('price-desc')).toEqual({ sortField: 'price', sortValue: 'desc' });
        expect(__test__.parseSortArg('reduce')).toEqual({ sortField: 'reduce', sortValue: 'desc' });
        expect(__test__.parseSortArg('credit')).toEqual({ sortField: 'credit', sortValue: 'credit_desc' });
        expect(() => __test__.parseSortArg('hot')).toThrow(ArgumentError);
    });
    it('parses supported publish-days values and rejects invalid ones', () => {
        expect(__test__.parsePublishDaysArg(undefined)).toBeNull();
        expect(__test__.parsePublishDaysArg('')).toBeNull();
        expect(__test__.parsePublishDaysArg('3')).toBe(3);
        expect(__test__.parsePublishDaysArg(7)).toBe(7);
        expect(__test__.parsePublishDaysArg('14')).toBe(14);
        expect(() => __test__.parsePublishDaysArg('5')).toThrow(ArgumentError);
        expect(() => __test__.parsePublishDaysArg('abc')).toThrow(ArgumentError);
    });
});
describe('xianyu search price filter', () => {
    it('parses price arguments, returning null when omitted', () => {
        expect(__test__.parsePriceArg(undefined, 'min-price')).toBeNull();
        expect(__test__.parsePriceArg('', 'min-price')).toBeNull();
        expect(__test__.parsePriceArg('100000', 'min-price')).toBe(100000);
        expect(__test__.parsePriceArg(200000.5, 'max-price')).toBe(200000.5);
    });
    it('rejects negative or non-numeric price arguments', () => {
        expect(() => __test__.parsePriceArg('-1', 'min-price')).toThrow(ArgumentError);
        expect(() => __test__.parsePriceArg('abc', 'max-price')).toThrow(ArgumentError);
    });
    it('encodes priceRange and publishDays the way goofish expects', () => {
        expect(__test__.buildSearchFilter(null, null)).toBe('');
        expect(__test__.buildSearchFilter(100000, 200000)).toBe('priceRange:100000,200000;');
        expect(__test__.buildSearchFilter(100000, null)).toBe('priceRange:100000,99999999;');
        expect(__test__.buildSearchFilter(null, 200000)).toBe('priceRange:0,200000;');
        expect(__test__.buildSearchFilter(null, null, 3)).toBe('publishDays:3;');
        expect(__test__.buildSearchFilter(1000, 5000, 7)).toBe('priceRange:1000,5000;publishDays:7;');
    });
});
describe('xianyu search region filter', () => {
    it('returns {} when no region is requested', () => {
        expect(__test__.buildExtraFilterValue('', '')).toBe('{}');
    });
    it('encodes a city alone (empty province)', () => {
        expect(JSON.parse(__test__.buildExtraFilterValue('', '深圳'))).toEqual({
            divisionList: [{ province: '', city: '深圳' }],
            excludeMultiPlacesSellers: '0',
            extraDivision: '',
        });
    });
    it('encodes a province alone, and a province+city pair', () => {
        expect(JSON.parse(__test__.buildExtraFilterValue('广东', '')).divisionList).toEqual([{ province: '广东', city: '' }]);
        expect(JSON.parse(__test__.buildExtraFilterValue('广东', '湛江')).divisionList).toEqual([{ province: '广东', city: '湛江' }]);
    });
});
describe('xianyu search in-browser fishTags extraction and sort forwarding', () => {
    it('extracts real want count and badges from goofish object-shaped fishTags and forwards sort args', async () => {
        let capturedRequest = null;
        const dom = new JSDOM('<body></body>', { url: 'https://www.goofish.com/search?q=macbook', runScripts: 'outside-only' });
        dom.window.lib = {
            mtop: {
                request: async (req) => {
                    capturedRequest = req;
                    return {
                        ret: ['SUCCESS::调用成功'],
                        data: {
                            resultList: [
                                {
                                    data: {
                                        item: {
                                            main: {
                                                clickParam: {
                                                    args: {
                                                        item_id: '1107075687065',
                                                        price: '880',
                                                        wantNum: '0',
                                                    },
                                                },
                                                exContent: {
                                                    area: '内蒙古',
                                                    title: 'MacBook Pro 15',
                                                    want: '',
                                                    fishTags: {
                                                        r1: {
                                                            tagList: [
                                                                { data: { labelId: '472', content: '验货宝' } },
                                                                { data: { labelId: '1', content: 'freeShippingIcon' } },
                                                                { data: { labelId: '2', content: 'nfrIcon' } },
                                                            ],
                                                        },
                                                        r2: { tagList: [{ data: { labelId: '38', content: 'Apple/苹果' } }] },
                                                        r3: {
                                                            tagList: [
                                                                { data: { labelId: '10', content: '累计降价80.00元' } },
                                                                { data: { labelId: '9', content: '13人想要' } },
                                                            ],
                                                        },
                                                        r4: { tagList: [{ data: { labelId: '750', content: '百分百好评' } }] },
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                            ],
                        },
                    };
                },
            },
        };

        const script = __test__.buildSearchEvaluate({
            keyword: 'macbook',
            searchFilter: 'priceRange:500,2000;publishDays:3;',
            extraFilterValue: '{}',
            fromFilter: true,
            sortField: 'modify',
            sortValue: 'desc',
            maxItems: 5,
        });
        const result = await dom.window.eval(script);

        expect(capturedRequest.data.sortField).toBe('modify');
        expect(capturedRequest.data.sortValue).toBe('desc');
        expect(capturedRequest.data.fromFilter).toBe(true);
        expect(capturedRequest.data.propValueStr).toEqual({ searchFilter: 'priceRange:500,2000;publishDays:3;' });
        expect(result.items).toEqual([
            {
                item_id: '1107075687065',
                title: 'MacBook Pro 15',
                price: '¥880',
                condition: '',
                brand: '',
                location: '内蒙古',
                badge: '验货宝 | 包邮 | Apple/苹果 | 累计降价80.00元 | 百分百好评',
                want: '13',
                url: 'https://www.goofish.com/item?id=1107075687065',
            },
        ]);
    });
});
