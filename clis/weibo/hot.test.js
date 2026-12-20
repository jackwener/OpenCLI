import { describe, expect, it, vi } from 'vitest';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';

import { HOT_SEARCH_SCRIPT, testInternals } from './hot.js';

function runHotScript(fetchMock) {
    const fn = new Function('fetch', `return ${HOT_SEARCH_SCRIPT}`);
    return fn(fetchMock);
}

function makePageWithFetch(fetchMock) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn(async (script) => {
            const fn = new Function('fetch', `return ${script}`);
            return fn(fetchMock);
        }),
    };
}

describe('weibo hot', () => {
    it('uses /ajax/side/hotSearch realtime list when non-empty', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
                ok: 1,
                data: {
                    realtime: [
                        { realpos: 1, word: '热搜一', num: 123456, category: '社会', label_name: '热' },
                    ],
                },
            }),
        });
        const raw = await runHotScript(fetchMock);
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
                status: 200,
                json: async () => ({ ok: 1, data: { realtime: [] } }),
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    ok: 1,
                    data: {
                        band_list: [{ word: '回退词条', num: 42 }],
                    },
                }),
            });
        const raw = await runHotScript(fetchMock);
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

    it('preserves primary error instead of masking it behind retired 404 fallback or empty array', async () => {
        const rateLimitFetch = vi.fn()
            .mockResolvedValueOnce({ ok: false, status: 429 })
            .mockResolvedValueOnce({ ok: false, status: 404 });
        await expect(runHotScript(rateLimitFetch)).resolves.toEqual({ error: 'HTTP 429' });

        const rateLimitCommandFetch = vi.fn()
            .mockResolvedValueOnce({ ok: false, status: 429 })
            .mockResolvedValueOnce({ ok: false, status: 404 });
        await expect(
            getRegistry().get('weibo/hot').func(makePageWithFetch(rateLimitCommandFetch), { limit: 10 }),
        ).rejects.toThrow(/HTTP 429/);

        const apiErrorFetch = vi.fn()
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 0, msg: 'rate limited' }) })
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1, data: { band_list: [] } }) });
        await expect(runHotScript(apiErrorFetch)).resolves.toEqual({ error: 'API error: rate limited' });

        const apiErrorCommandFetch = vi.fn()
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 0, msg: 'rate limited' }) })
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1, data: { band_list: [] } }) });
        await expect(
            getRegistry().get('weibo/hot').func(makePageWithFetch(apiErrorCommandFetch), { limit: 10 }),
        ).rejects.toThrow(/API error: rate limited/);

        const unusableFallbackFetch = vi.fn()
            .mockResolvedValueOnce({ ok: false, status: 503 })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ ok: 1, data: { band_list: [{ is_ad: 1, word: '推广' }, {}] } }),
            });
        await expect(runHotScript(unusableFallbackFetch)).resolves.toEqual({ error: 'HTTP 503' });
    });

    it('returns empty array when primary succeeds with empty list and retired fallback returns 404', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1, data: { realtime: [] } }) })
            .mockResolvedValueOnce({ ok: false, status: 404 });
        await expect(runHotScript(fetchMock)).resolves.toEqual([]);
    });

    it('treats missing or non-array realtime field as a malformed schema error, not empty array', async () => {
        const missingListFetch = vi.fn()
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1, data: {} }) })
            .mockResolvedValueOnce({ ok: false, status: 404 });
        await expect(runHotScript(missingListFetch)).resolves.toEqual({
            error: 'Malformed API response: expected array list',
        });

        const nonArrayFetch = vi.fn()
            .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: 1, data: { realtime: { bad: true } } }) })
            .mockResolvedValueOnce({ ok: false, status: 404 });
        const command = getRegistry().get('weibo/hot');
        await expect(command.func(makePageWithFetch(nonArrayFetch), { limit: 10 }))
            .rejects.toThrow(CommandExecutionError);
    });

    it('maps HTTP 401, HTTP 403, and HTML/login redirects to AuthRequiredError with login hint', async () => {
        const command = getRegistry().get('weibo/hot');

        const cases = [
            vi.fn()
                .mockResolvedValueOnce({ ok: false, status: 401 })
                .mockResolvedValueOnce({ ok: false, status: 404 }),
            vi.fn()
                .mockResolvedValueOnce({ ok: false, status: 403 })
                .mockResolvedValueOnce({ ok: false, status: 404 }),
            vi.fn()
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    headers: { get: () => 'text/html; charset=utf-8' },
                    text: async () => '<!DOCTYPE html><html><title>微博登录</title></html>',
                })
                .mockResolvedValueOnce({ ok: false, status: 404 }),
            vi.fn()
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    url: 'https://passport.weibo.com/sso/signin?entry=miniblog',
                    text: async () => '<html><body>Sign in</body></html>',
                })
                .mockResolvedValueOnce({ ok: false, status: 404 }),
            vi.fn()
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    json: async () => {
                        throw new SyntaxError("Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON");
                    },
                })
                .mockResolvedValueOnce({ ok: false, status: 404 }),
        ];

        for (const fetchMock of cases) {
            let caught;
            try {
                await command.func(makePageWithFetch(fetchMock), { limit: 10 });
            } catch (err) {
                caught = err;
            }
            expect(caught).toBeInstanceOf(AuthRequiredError);
            expect(caught.domain).toBe('weibo.com');
            expect(caught.hint).toBe('Run: opencli weibo login');
        }
    });

    it('filters out items missing word and ad entries so #undefined# is never emitted', () => {
        const rows = testInternals.mapHotItems([
            { realpos: 1, word: '有效热搜', num: 999, category: '科技', label_name: '新' },
            { realpos: 2, num: 888 },
            { realpos: 3, word: '   ', num: 777 },
            { realpos: 4, word: '广告一', is_ad: 1, num: 666 },
            { realpos: 5, word: '广告二', ad_channel: 1, num: 555 },
            null,
            { word: '无位置有效词条', num: 123 },
        ]);

        expect(rows).toEqual([
            {
                rank: 1,
                word: '有效热搜',
                hot_value: 999,
                category: '科技',
                label: '新',
                url: 'https://s.weibo.com/weibo?q=' + encodeURIComponent('#有效热搜#'),
            },
            {
                rank: 2,
                word: '无位置有效词条',
                hot_value: 123,
                category: '',
                label: '',
                url: 'https://s.weibo.com/weibo?q=' + encodeURIComponent('#无位置有效词条#'),
            },
        ]);
        expect(rows.some((row) => row.url.includes('undefined'))).toBe(false);
    });

    it('validates --limit bounds with ArgumentError before opening the browser', async () => {
        const command = getRegistry().get('weibo/hot');
        const page = { goto: vi.fn(), evaluate: vi.fn() };

        for (const invalidLimit of [0, -1, 51, 1.5, 'abc', true]) {
            await expect(command.func(page, { limit: invalidLimit })).rejects.toBeInstanceOf(ArgumentError);
        }
        expect(page.goto).not.toHaveBeenCalled();

        expect(testInternals.readLimit(undefined)).toBe(30);
        expect(testInternals.readLimit(1)).toBe(1);
        expect(testInternals.readLimit(50)).toBe(50);
    });
});
