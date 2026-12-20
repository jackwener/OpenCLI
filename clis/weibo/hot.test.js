import { describe, expect, it, vi } from 'vitest';

import { HOT_SEARCH_SCRIPT, testInternals } from './hot.js';

describe('weibo hot', () => {
    it('uses /ajax/side/hotSearch realtime list when non-empty', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                ok: 1,
                data: {
                    realtime: [
                        { realpos: 1, word: '热搜一', num: 123456, category: '社会', label_name: '热' },
                    ],
                },
            }),
        });
        const fn = new Function('fetch', `return ${HOT_SEARCH_SCRIPT}`);
        const raw = await fn(fetchMock);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith('/ajax/side/hotSearch', { credentials: 'include' });
        expect(testInternals.mapHotItems(raw)).toEqual([
            {
                rank: 1,
                word: '热搜一',
                hot_value: 123456,
                category: '社会',
                label: '热',
                url: 'https://s.weibo.com/weibo?q=' + encodeURIComponent('#热搜一#'),
            },
        ]);
    });

    it('falls back to /ajax/statuses/hot_band when /ajax/side/hotSearch is empty or errors', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ ok: 1, data: { realtime: [] } }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({
                    ok: 1,
                    data: {
                        band_list: [{ word: '回退词条', num: 42 }],
                    },
                }),
            });
        const fn = new Function('fetch', `return ${HOT_SEARCH_SCRIPT}`);
        const raw = await fn(fetchMock);
        expect(fetchMock).toHaveBeenNthCalledWith(1, '/ajax/side/hotSearch', { credentials: 'include' });
        expect(fetchMock).toHaveBeenNthCalledWith(2, '/ajax/statuses/hot_band', { credentials: 'include' });
        expect(testInternals.mapHotItems(raw)).toEqual([
            {
                rank: 1,
                word: '回退词条',
                hot_value: 42,
                category: '',
                label: '',
                url: 'https://s.weibo.com/weibo?q=' + encodeURIComponent('#回退词条#'),
            },
        ]);
    });

    it('returns fallback error object when both endpoints fail', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({ ok: false, status: 404 })
            .mockResolvedValueOnce({ ok: false, status: 404 });
        const fn = new Function('fetch', `return ${HOT_SEARCH_SCRIPT}`);
        await expect(fn(fetchMock)).resolves.toEqual({ error: 'HTTP 404' });
    });
});
