import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { log } from '@jackwener/opencli/logger';
import { fetchPrivateApi } from './utils.js';
import './shelf.js';
import './ai-outline.js';
describe('weread private API regression', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });
    it.each([
        ['/book/info', 'https://weread.qq.com/web/book/info'],
        ['/book/bookmarklist', 'https://weread.qq.com/web/book/bookmarklist'],
        ['/review/list', 'https://weread.qq.com/web/review/list'],
        ['/user/notebooks', 'https://i.weread.qq.com/user/notebooks'],
    ])('uses only the browser cookies for the actual %s URL', async (path, endpoint) => {
        const page = { getCookies: vi.fn(async ({ url }) => url ? [{ name: 'scope', value: 'matched' }] : [{ name: 'other', value: 'unrelated' }]) };
        const fetchMock = vi.fn(async () => Response.json({ errcode: 0 }));
        vi.stubGlobal('fetch', fetchMock);
        await fetchPrivateApi(page, path, { bookId: 'a b' });
        const url = endpoint + '?bookId=a+b';
        expect(page.getCookies.mock.calls).toEqual([[{ url }]]);
        expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({
            headers: expect.objectContaining({ Cookie: 'scope=matched' }),
            redirect: 'error',
        }));
    });
    it('uses the session for chapter metadata only, keeping the public outline request anonymous', async () => {
        const page = { getCookies: vi.fn().mockResolvedValue([{ name: 'scope', value: 'matched' }]) };
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(Response.json({ data: [{ updated: [{ chapterUid: 2 }] }] }))
            .mockResolvedValueOnce(Response.json({ itemsArray: [] }));
        vi.stubGlobal('fetch', fetchMock);
        await expect(getRegistry().get('weread/ai-outline').func(page, { 'book-id': '1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(page.getCookies.mock.calls).toEqual([[{ url: 'https://weread.qq.com/web/book/chapterInfos' }]]);
        const [[, chapters], [, outline]] = fetchMock.mock.calls;
        expect(chapters.method).toBe('POST');
        expect(chapters.headers.Cookie).toBe('scope=matched');
        expect(outline.headers).not.toHaveProperty('Cookie');
        expect(JSON.parse(outline.body)).toEqual({ bookId: '1', chapterUids: [2] });
    });
    it('maps unauthenticated private API responses to AUTH_REQUIRED', async () => {
        const mockPage = {
            getCookies: vi.fn().mockResolvedValue([]),
            evaluate: vi.fn(),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ errcode: -2010, errmsg: '用户不存在' }),
        }));
        await expect(fetchPrivateApi(mockPage, '/book/info')).rejects.toThrow('Not logged in');
    });
    it('maps auth-expired API error codes to AUTH_REQUIRED even on HTTP 200', async () => {
        const mockPage = {
            getCookies: vi.fn().mockResolvedValue([]),
            evaluate: vi.fn(),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ errcode: -2012, errmsg: '登录超时' }),
        }));
        await expect(fetchPrivateApi(mockPage, '/book/info')).rejects.toMatchObject({
            code: 'AUTH_REQUIRED',
            message: 'Not logged in to WeRead',
        });
    });
    it('maps non-auth API errors to API_ERROR', async () => {
        const mockPage = {
            getCookies: vi.fn().mockResolvedValue([]),
            evaluate: vi.fn(),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ errcode: -1, errmsg: 'unknown error' }),
        }));
        await expect(fetchPrivateApi(mockPage, '/book/info')).rejects.toThrow('unknown error');
    });
    it('maps non-401 HTTP failures to FETCH_ERROR', async () => {
        const mockPage = {
            getCookies: vi.fn().mockResolvedValue([]),
            evaluate: vi.fn(),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 403,
            json: () => Promise.resolve({ errmsg: 'forbidden' }),
        }));
        await expect(fetchPrivateApi(mockPage, '/book/info')).rejects.toThrow('HTTP 403');
    });
    it('maps invalid JSON to PARSE_ERROR', async () => {
        const mockPage = {
            getCookies: vi.fn().mockResolvedValue([]),
            evaluate: vi.fn(),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: () => Promise.reject(new SyntaxError('Unexpected token <')),
        }));
        await expect(fetchPrivateApi(mockPage, '/book/info')).rejects.toThrow('Invalid JSON');
    });
    it('routes weread shelf through the private API helper path', async () => {
        const command = getRegistry().get('weread/shelf');
        expect(command?.func).toBeTypeOf('function');
        const mockPage = {
            getCookies: vi.fn().mockResolvedValue([{ name: 'wr_vid', value: 'vid123', domain: 'weread.qq.com' }]),
            evaluate: vi.fn(),
        };
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: () => Promise.resolve({
                books: [{
                        title: 'Deep Work',
                        author: 'Cal Newport',
                        readingProgress: 42,
                        bookId: 'abc123',
                    }],
            }),
        });
        vi.stubGlobal('fetch', fetchMock);
        const result = await command.func(mockPage, { limit: 1 });
        expect(mockPage.evaluate).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledWith('https://weread.qq.com/web/shelf/sync?synckey=0&lectureSynckey=0', expect.any(Object));
        expect(mockPage.getCookies).toHaveBeenCalledTimes(1);
        expect(mockPage.getCookies).toHaveBeenCalledWith({
            url: 'https://weread.qq.com/web/shelf/sync?synckey=0&lectureSynckey=0',
        });
        expect(result).toEqual([
            {
                title: 'Deep Work',
                author: 'Cal Newport',
                progress: '42%',
                bookId: 'abc123',
            },
        ]);
    });
    it('falls back to structured shelf cache when the private API reports AUTH_REQUIRED', async () => {
        const command = getRegistry().get('weread/shelf');
        expect(command?.func).toBeTypeOf('function');
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => { });
        const mockPage = {
            getCookies: vi.fn()
                .mockResolvedValueOnce([{ name: 'wr_skey', value: 'skey123', domain: '.weread.qq.com' }])
                // loadWebShelfSnapshot: current browser identity
                .mockResolvedValueOnce([{ name: 'wr_vid', value: 'vid-current', domain: '.weread.qq.com' }]),
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockImplementation(async (source) => {
                expect(source).toContain('shelf:rawBooks:vid-current');
                expect(source).toContain('shelf:shelfIndexes:vid-current');
                return {
                    cacheFound: true,
                    rawBooks: [
                        {
                            bookId: '40055543',
                            title: '置身事内：中国政府与经济发展',
                            author: '兰小欢',
                        },
                        {
                            bookId: '29196155',
                            title: '文明、现代化、价值投资与中国',
                            author: '李录',
                        },
                    ],
                    shelfIndexes: [
                        { bookId: '29196155', idx: 0, role: 'book' },
                        { bookId: '40055543', idx: 1, role: 'book' },
                    ],
                    lastChapters: {
                        '29196155': 40,
                        '40055543': 60,
                    },
                };
            }),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ errcode: -2012, errmsg: '登录超时' }),
        }));
        const result = await command.func(mockPage, { limit: 1 });
        expect(mockPage.goto).toHaveBeenCalledWith('https://weread.qq.com/web/shelf');
        expect(mockPage.getCookies).toHaveBeenCalledWith({ url: 'https://weread.qq.com/web/shelf' });
        expect(mockPage.evaluate).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith('WeRead private API auth expired; showing cached shelf data from localStorage. Results may be stale, and detail commands may still require re-login.');
        expect(result).toEqual([
            {
                title: '文明、现代化、价值投资与中国',
                author: '李录',
                progress: '-',
                bookId: '29196155',
            },
        ]);
    });
    it('rethrows AUTH_REQUIRED when the current session has no structured shelf cache', async () => {
        const command = getRegistry().get('weread/shelf');
        expect(command?.func).toBeTypeOf('function');
        const mockPage = {
            getCookies: vi.fn()
                .mockResolvedValueOnce([{ name: 'wr_skey', value: 'skey123', domain: '.weread.qq.com' }])
                // loadWebShelfSnapshot: current browser identity
                .mockResolvedValueOnce([{ name: 'wr_vid', value: 'vid-current', domain: '.weread.qq.com' }]),
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockResolvedValue({
                cacheFound: false,
                rawBooks: [],
                shelfIndexes: [],
                lastChapters: {},
            }),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ errcode: -2012, errmsg: '登录超时' }),
        }));
        await expect(command.func(mockPage, { limit: 20 })).rejects.toMatchObject({
            code: 'AUTH_REQUIRED',
            message: 'Not logged in to WeRead',
        });
        expect(mockPage.goto).toHaveBeenCalledWith('https://weread.qq.com/web/shelf');
        expect(mockPage.getCookies).toHaveBeenCalledWith({ url: 'https://weread.qq.com/web/shelf' });
    });
    it('returns an empty list when the current session cache is confirmed but empty', async () => {
        const command = getRegistry().get('weread/shelf');
        expect(command?.func).toBeTypeOf('function');
        const mockPage = {
            getCookies: vi.fn()
                .mockResolvedValueOnce([{ name: 'wr_skey', value: 'skey123', domain: '.weread.qq.com' }])
                // loadWebShelfSnapshot: current browser identity
                .mockResolvedValueOnce([{ name: 'wr_vid', value: 'vid-current', domain: '.weread.qq.com' }]),
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockResolvedValue({
                cacheFound: true,
                rawBooks: [],
                shelfIndexes: [],
                lastChapters: {},
            }),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ errcode: -2012, errmsg: '登录超时' }),
        }));
        const result = await command.func(mockPage, { limit: 20 });
        expect(mockPage.goto).toHaveBeenCalledWith('https://weread.qq.com/web/shelf');
        expect(mockPage.getCookies).toHaveBeenCalledWith({ url: 'https://weread.qq.com/web/shelf' });
        expect(result).toEqual([]);
    });
    it('falls back to raw book cache order when shelf indexes are unavailable', async () => {
        const command = getRegistry().get('weread/shelf');
        expect(command?.func).toBeTypeOf('function');
        const mockPage = {
            getCookies: vi.fn()
                .mockResolvedValueOnce([{ name: 'wr_skey', value: 'skey123', domain: '.weread.qq.com' }])
                // loadWebShelfSnapshot: current browser identity
                .mockResolvedValueOnce([{ name: 'wr_vid', value: 'vid-current', domain: '.weread.qq.com' }]),
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockResolvedValue({
                cacheFound: true,
                rawBooks: [
                    {
                        bookId: '40055543',
                        title: '置身事内：中国政府与经济发展',
                        author: '兰小欢',
                    },
                    {
                        bookId: '29196155',
                        title: '文明、现代化、价值投资与中国',
                        author: '李录',
                    },
                ],
                shelfIndexes: [],
            }),
        };
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ errcode: -2012, errmsg: '登录超时' }),
        }));
        const result = await command.func(mockPage, { limit: 2 });
        expect(mockPage.getCookies).toHaveBeenCalledWith({ url: 'https://weread.qq.com/web/shelf/sync?synckey=0&lectureSynckey=0' });
        expect(mockPage.getCookies).toHaveBeenCalledWith({ url: 'https://weread.qq.com/web/shelf' });
        expect(result).toEqual([
            {
                title: '置身事内：中国政府与经济发展',
                author: '兰小欢',
                progress: '-',
                bookId: '40055543',
            },
            {
                title: '文明、现代化、价值投资与中国',
                author: '李录',
                progress: '-',
                bookId: '29196155',
            },
        ]);
    });
});
