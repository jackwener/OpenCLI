import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { __test__, collectFollowingFromCapture, mapXhsFollowing, parseLimit } from './user-following.js';

const selfId = '68c89a50000000001901a64d';
const otherId = '566cd048b8ce1a0981cb1846';

function imEntry(page, list) {
    return {
        kind: 'cdp',
        url: `https://edith.xiaohongshu.com/api/im/web/users/following/all?page=${page}&size=200`,
        method: 'GET',
        responseStatus: 200,
        responsePreview: JSON.stringify({ code: 0, success: true, msg: '成功', data: { follow_user_d_t_o_list: list } }),
    };
}

function rawFollowing(id, nick = 'n') {
    return { verify_type: 0, limit_msg_status: 0, user_id: id, nick_name: nick, avatar: 'https://sns-avatar-qc.xhscdn.com/avatar/a?imageView2/2/w/80/format/jpg', status: 2 };
}

function makePage({
    self = { storePresent: true, loggedOut: false, userId: selfId, guest: false, pathName: '/explore', href: 'https://www.xiaohongshu.com/explore' },
    selfSequence = null,
    captures = [],
} = {}) {
    const evaluate = vi.fn();
    if (Array.isArray(selfSequence)) {
        for (const item of selfSequence) evaluate.mockResolvedValueOnce(item);
        evaluate.mockResolvedValue(selfSequence[selfSequence.length - 1]);
    }
    else {
        evaluate.mockResolvedValue(self);
    }
    const readNetworkCapture = vi.fn();
    for (const batch of captures) readNetworkCapture.mockResolvedValueOnce(batch);
    readNetworkCapture.mockResolvedValue([]);
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate,
        startNetworkCapture: vi.fn().mockResolvedValue(true),
        readNetworkCapture,
    };
}

describe('xiaohongshu user-following', () => {
    it('maps IM entries with null desc / fans (the IM payload has neither)', () => {
        expect(mapXhsFollowing(rawFollowing(otherId, '老鬼'))).toEqual({
            user_id: otherId,
            nickname: '老鬼',
            desc: null,
            fans: null,
            avatar: 'https://sns-avatar-qc.xhscdn.com/avatar/a?imageView2/2/w/80/format/jpg',
            url: `https://www.xiaohongshu.com/user/profile/${otherId}`,
        });
        expect(mapXhsFollowing({})).toBeNull();
    });

    it('collects pages once, dedupes users and marks completion on the empty page', () => {
        const acc = new Map();
        const seen = new Set();
        const first = collectFollowingFromCapture([imEntry(1, [rawFollowing('a'.repeat(24)), rawFollowing('b'.repeat(24))])], seen, acc);
        expect(first.rows).toHaveLength(2);
        expect(first.complete).toBe(false);
        const again = collectFollowingFromCapture([imEntry(1, [rawFollowing('a'.repeat(24))]), imEntry(2, [])], seen, acc);
        expect(again.rows).toHaveLength(2);
        expect(again.complete).toBe(true);
        // Non-matching / malformed / non-Xiaohongshu entries are ignored.
        expect(collectFollowingFromCapture([
            { url: 'https://x/other' },
            { url: `https://evil.example${__test__.IM_FOLLOWING_PATH}?page=1`, responsePreview: imEntry(1, [rawFollowing('c'.repeat(24))]).responsePreview },
            { url: imEntry(3, []).url, responsePreview: 'not json' },
        ], seen, acc).complete).toBe(false);
        expect(acc.has('c'.repeat(24))).toBe(false);
    });

    it('parses --limit within bounds', () => {
        expect(parseLimit(undefined)).toBe(200);
        expect(parseLimit(5)).toBe(5);
        expect(() => parseLimit(0)).toThrow(ArgumentError);
        expect(() => parseLimit(99999)).toThrow(ArgumentError);
    });

    it('returns the own list when no user id is given, via extension network capture', async () => {
        const command = getRegistry().get('xiaohongshu/user-following');
        const page = makePage({ captures: [[imEntry(1, [rawFollowing('a'.repeat(24), 'A')])], [imEntry(2, [])]] });
        const rows = await command.func(page, { limit: 200 });
        expect(rows).toEqual([expect.objectContaining({ user_id: 'a'.repeat(24), nickname: 'A' })]);
        expect(page.startNetworkCapture).toHaveBeenCalledWith(__test__.IM_FOLLOWING_PATH);
        expect(page.goto).toHaveBeenLastCalledWith(`https://www.xiaohongshu.com/user/profile/${selfId}`);
    });

    it('treats the logged-in user id like the no-argument form and honours --limit', async () => {
        const command = getRegistry().get('xiaohongshu/user-following');
        const page = makePage({ captures: [[imEntry(1, [rawFollowing('a'.repeat(24)), rawFollowing('b'.repeat(24)), rawFollowing('c'.repeat(24))])]] });
        const rows = await command.func(page, { 'user-id': selfId, limit: 2 });
        expect(rows).toHaveLength(2);
    });

    it('rejects any other user id before starting capture (xhs web has no endpoint)', async () => {
        const command = getRegistry().get('xiaohongshu/user-following');
        const page = makePage();
        await expect(command.func(page, { 'user-id': otherId, limit: 200 })).rejects.toThrow(ArgumentError);
        expect(page.startNetworkCapture).not.toHaveBeenCalled();
    });

    it('maps a logged-out session or /login redirect to AuthRequiredError without waiting out hydration', async () => {
        const command = getRegistry().get('xiaohongshu/user-following');
        const loggedOut = makePage({ self: { storePresent: true, loggedOut: true, userId: '', guest: false, pathName: '/explore', href: 'https://www.xiaohongshu.com/explore' } });
        await expect(command.func(loggedOut, { limit: 10 })).rejects.toBeInstanceOf(AuthRequiredError);
        expect(loggedOut.wait).not.toHaveBeenCalled();

        const loginRedirect = makePage({ self: { storePresent: false, loggedOut: false, userId: '', guest: false, pathName: '/login', href: 'https://www.xiaohongshu.com/login?redirect=/explore' } });
        await expect(command.func(loginRedirect, { limit: 10 })).rejects.toBeInstanceOf(AuthRequiredError);
        expect(loginRedirect.wait).not.toHaveBeenCalled();

        const profileLoginRedirect = makePage({
            selfSequence: [
                { storePresent: true, loggedOut: false, userId: selfId, guest: false, pathName: '/explore', href: 'https://www.xiaohongshu.com/explore' },
                { loggedOut: false, pathName: '/login', href: 'https://www.xiaohongshu.com/login' },
            ],
            captures: [[]],
        });
        await expect(command.func(profileLoginRedirect, { limit: 10 })).rejects.toBeInstanceOf(AuthRequiredError);
        expect(profileLoginRedirect.wait).not.toHaveBeenCalled();
    });

    it('waits for Pinia hydration on /explore before reading self identity', async () => {
        const command = getRegistry().get('xiaohongshu/user-following');
        const page = makePage({
            selfSequence: [
                { storePresent: false, loggedOut: false, userId: '', guest: false, pathName: '/explore', href: 'https://www.xiaohongshu.com/explore' },
                { storePresent: true, loggedOut: false, userId: '', guest: false, pathName: '/explore', href: 'https://www.xiaohongshu.com/explore' },
                { storePresent: true, loggedOut: false, userId: selfId, guest: false, pathName: '/explore', href: 'https://www.xiaohongshu.com/explore' },
            ],
            captures: [[imEntry(1, [rawFollowing('a'.repeat(24), 'A')])], [imEntry(2, [])]],
        });
        const rows = await command.func(page, { limit: 200 });
        expect(rows).toHaveLength(1);
        expect(page.wait).toHaveBeenCalledTimes(3); // 2 hydration waits + 1 capture poll wait
    });

    it('surfaces auth and non-zero IM API errors instead of timing out', async () => {
        const acc = new Map();
        const seen = new Set();
        expect(() => collectFollowingFromCapture([{
            url: 'https://edith.xiaohongshu.com/api/im/web/users/following/all?page=1&size=200',
            responseStatus: 200,
            responsePreview: JSON.stringify({ code: -100, success: false, msg: '登录已过期' }),
        }], seen, acc)).toThrow(AuthRequiredError);

        expect(() => collectFollowingFromCapture([{
            url: 'https://edith.xiaohongshu.com/api/im/web/users/following/all?page=1&size=200',
            responseStatus: 401,
            responsePreview: JSON.stringify({ code: 401, msg: 'unauthorized' }),
        }], seen, acc)).toThrow(AuthRequiredError);

        expect(() => collectFollowingFromCapture([{
            url: 'https://edith.xiaohongshu.com/api/im/web/users/following/all?page=1&size=200',
            responseStatus: 401,
            responsePreview: '',
        }], seen, acc)).toThrow(AuthRequiredError);

        expect(() => collectFollowingFromCapture([{
            url: 'https://edith.xiaohongshu.com/api/im/web/users/following/all?page=1&size=200',
            responseStatus: 200,
            responsePreview: JSON.stringify({ code: 300015, success: false, msg: '浏览器运行环境异常' }),
        }], seen, acc)).toThrow(CommandExecutionError);

        expect(() => collectFollowingFromCapture([{
            url: 'https://edith.xiaohongshu.com/api/im/web/users/following/all?page=1&size=200',
            responseStatus: 500,
            responsePreview: 'Server Error',
        }], seen, acc)).toThrow(CommandExecutionError);

        const command = getRegistry().get('xiaohongshu/user-following');
        const authErrPage = makePage({
            captures: [[{
                url: 'https://edith.xiaohongshu.com/api/im/web/users/following/all?page=1&size=200',
                responseStatus: 200,
                responsePreview: JSON.stringify({ code: -100, success: false, msg: '请先登录' }),
            }]],
        });
        await expect(command.func(authErrPage, { limit: 10 })).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('reads SELF_ID_JS in JSDOM across SSR fallback and /login redirect', () => {
        const ssrDom = new JSDOM('<div id="app"></div>', { url: 'https://www.xiaohongshu.com/explore', runScripts: 'outside-only' });
        const stores = new Map([['user', { userInfo: {}, loggedIn: true }]]);
        ssrDom.window.document.querySelector('#app').__vue_app__ = { config: { globalProperties: { $pinia: { _s: stores } } } };
        ssrDom.window.__INITIAL_STATE__ = { user: { userInfo: { _value: { userId: selfId, guest: false } } } };
        const ssrResult = ssrDom.window.eval(__test__.SELF_ID_JS);
        expect(ssrResult).toMatchObject({ storePresent: true, loggedOut: false, userId: selfId, guest: false, pathName: '/explore' });
        ssrDom.window.close();

        const loginDom = new JSDOM('<div id="app"></div>', { url: 'https://www.xiaohongshu.com/login', runScripts: 'outside-only' });
        const loginResult = loginDom.window.eval(__test__.SELF_ID_JS);
        expect(loginResult.loggedOut).toBe(true);
        expect(loginResult.pathName).toBe('/login');
        loginDom.window.close();
    });

    it('fails with TimeoutError when the page never finishes the IM capture', async () => {
        const command = getRegistry().get('xiaohongshu/user-following');
        const page = makePage();
        const realNow = Date.now;
        let now = 1_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => { now += 7_000; return now; });
        try {
            await expect(command.func(page, { limit: 10 })).rejects.toBeInstanceOf(TimeoutError);

            // Page 1 arrived, but page 2 never completed before timeout: must reject truncated list.
            now = 1_000_000;
            const partialPage = makePage({ captures: [[imEntry(1, [rawFollowing('a'.repeat(24))])]] });
            await expect(command.func(partialPage, { limit: 200 })).rejects.toBeInstanceOf(TimeoutError);
        } finally {
            Date.now = realNow;
        }
    });

    it('throws EmptyResultError when the following list is genuinely empty', async () => {
        const command = getRegistry().get('xiaohongshu/user-following');
        const page = makePage({ captures: [[imEntry(1, [])]] });
        await expect(command.func(page, { limit: 200 })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('requires extension network capture support', async () => {
        const command = getRegistry().get('xiaohongshu/user-following');
        const page = makePage();
        page.startNetworkCapture = vi.fn().mockResolvedValue(false);
        await expect(command.func(page, { limit: 10 })).rejects.toBeInstanceOf(CommandExecutionError);
        const bare = makePage();
        delete bare.startNetworkCapture;
        await expect(command.func(bare, { limit: 10 })).rejects.toThrowError(/network capture/);
    });
});
