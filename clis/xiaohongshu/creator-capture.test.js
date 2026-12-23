import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { withCreatorCapture } from './creator-capture.js';

const ACCOUNT_BASE_PATH = '/api/galaxy/v2/creator/datacenter/account/base';

describe('xiaohongshu creator-capture', () => {
    it('exercises observeCreator with custom route /new/home, scopes records to that route, and restores hooks', async () => {
        const dom = new JSDOM('', { url: 'https://creator.xiaohongshu.com/statistics', runScripts: 'outside-only' });
        const { window } = dom;
        const originalXhr = window.XMLHttpRequest;
        const originalOpen = originalXhr.prototype.open;
        const fetchMock = window.fetch = vi.fn(async (url) => ({
            ok: true,
            status: 200,
            url: String(url),
            clone() { return this; },
            text: async () => JSON.stringify({
                code: 0,
                success: true,
                data: url.includes('unrelated') ? { leaked: true } : { seven: { view_count: 42 } },
            }),
        }));
        const seenPathnames = [];
        window.addEventListener('popstate', () => {
            seenPathnames.push(window.location.pathname);
            void window.fetch('/api/galaxy/unrelated');
            void window.fetch(ACCOUNT_BASE_PATH);
        });
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: async (source) => window.eval(source),
        };
        try {
            const captured = await withCreatorCapture(page, [ACCOUNT_BASE_PATH], null, async (read) => {
                await new Promise((resolve) => setImmediate(resolve));
                return await read();
            }, { route: '/new/home' });

            expect(seenPathnames).toEqual(['/new/home']);
            expect(window.location.pathname).toBe('/new/home');
            expect(Object.keys(captured)).toEqual([ACCOUNT_BASE_PATH]);
            expect(JSON.parse(captured[ACCOUNT_BASE_PATH].body)).toMatchObject({ data: { seven: { view_count: 42 } } });
            expect(window.fetch).toBe(fetchMock);
            expect(window.XMLHttpRequest).toBe(originalXhr);
            expect(originalXhr.prototype.open).toBe(originalOpen);
            expect(window.__opencliCreatorCapture).toBeUndefined();
        } finally {
            dom.window.close();
        }
    });

    it('invalidates captured records if location drifts away from the custom route /new/home', async () => {
        const dom = new JSDOM('', { url: 'https://creator.xiaohongshu.com/statistics', runScripts: 'outside-only' });
        const { window } = dom;
        const fetchMock = window.fetch = vi.fn();
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: async (source) => window.eval(source),
        };
        try {
            await expect(withCreatorCapture(page, [ACCOUNT_BASE_PATH], null, async (read) => {
                window.history.replaceState({}, '', '/statistics/other');
                return await read();
            }, { route: '/new/home' })).rejects.toBeInstanceOf(CommandExecutionError);

            expect(window.fetch).toBe(fetchMock);
            expect(window.__opencliCreatorCapture).toBeUndefined();
        } finally {
            dom.window.close();
        }
    });

    it.each([
        'https://evil.example/new/home',
        '//evil.example/new/home',
        'javascript:alert(1)',
    ])('rejects cross-origin or invalid custom route %s before installing hooks or pushing history', async (badRoute) => {
        const dom = new JSDOM('', { url: 'https://creator.xiaohongshu.com/statistics', runScripts: 'outside-only' });
        const { window } = dom;
        const originalOpen = window.XMLHttpRequest.prototype.open;
        const fetchMock = window.fetch = vi.fn();
        const pushStateSpy = vi.spyOn(window.history, 'pushState');
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: async (source) => window.eval(source),
        };
        try {
            await expect(withCreatorCapture(page, [ACCOUNT_BASE_PATH], null, async () => 'unexpected', { route: badRoute }))
                .rejects.toBeInstanceOf(CommandExecutionError);

            expect(pushStateSpy).not.toHaveBeenCalled();
            expect(window.location.pathname).toBe('/statistics');
            expect(window.fetch).toBe(fetchMock);
            expect(window.XMLHttpRequest.prototype.open).toBe(originalOpen);
            expect(window.__opencliCreatorCapture).toBeUndefined();
        } finally {
            dom.window.close();
        }
    });
});
