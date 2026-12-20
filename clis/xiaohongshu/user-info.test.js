import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { fetchXhsUserInfo, hasUserPageData, mapXhsUserInfo, USER_INFO_SNAPSHOT_JS, XHS_USER_INFO_COLUMNS } from './user-info.js';

const userId = '566cd048b8ce1a0981cb1846';

/** userPageData as the profile page's Pinia `user` store exposes it. */
function pageData(overrides = {}) {
    return {
        basicInfo: {
            desc: '📍深圳20年品牌全案实战顾问\n只做可变现的商业品牌',
            gender: 0,
            imageb: 'https://sns-avatar-qc.xhscdn.com/avatar/x?imageView2/2/w/540/format/webp',
            images: 'https://sns-avatar-qc.xhscdn.com/avatar/x?imageView2/2/w/360/format/webp',
            ipLocation: '广东',
            nickname: '老鬼',
            redId: 'w30230110',
        },
        extraInfo: { blockType: 'DEFAULT', fstatus: 'none' },
        interactions: [
            { count: '209', i18nCount: '209', name: '关注', type: 'follows' },
            { count: '581', i18nCount: '581', name: '粉丝', type: 'fans' },
            { count: '9776', i18nCount: '9.8K', name: '获赞与收藏', type: 'interaction' },
        ],
        result: { code: 0, message: 'success', success: true },
        ...overrides,
    };
}

function snapshot(overrides = {}) {
    return {
        storePresent: true,
        pageData: pageData(),
        fetchingStatus: 'resolved',
        loginWall: false,
        pathName: `/user/profile/${userId}`,
        href: `https://www.xiaohongshu.com/user/profile/${userId}`,
        ...overrides,
    };
}

function makePage(evaluateResults = []) {
    const evaluate = vi.fn();
    for (const r of evaluateResults) evaluate.mockResolvedValueOnce(r);
    evaluate.mockResolvedValue(undefined);
    return { goto: vi.fn().mockResolvedValue(undefined), wait: vi.fn().mockResolvedValue(undefined), evaluate };
}

describe('xiaohongshu user-info', () => {
    it('maps the profile store into the documented row with numeric counts', () => {
        expect(mapXhsUserInfo(pageData(), userId)).toEqual({
            user_id: userId,
            nickname: '老鬼',
            red_id: 'w30230110',
            desc: '📍深圳20年品牌全案实战顾问\n只做可变现的商业品牌',
            fans: 581,
            follows: 209,
            likes_collects: 9776,
            notes_count: null,
            following: false,
            follow_status: 'none',
            ip_location: '广东',
            avatar: 'https://sns-avatar-qc.xhscdn.com/avatar/x?imageView2/2/w/540/format/webp',
            url: `https://www.xiaohongshu.com/user/profile/${userId}`,
        });
    });

    it('declares every emitted key in columns', () => {
        expect(Object.keys(mapXhsUserInfo(pageData(), userId)).sort()).toEqual([...XHS_USER_INFO_COLUMNS].sort());
    });

    it('reports following=true for follows / both and null when fstatus is absent', () => {
        expect(mapXhsUserInfo(pageData({ extraInfo: { fstatus: 'follows' } }), userId).following).toBe(true);
        expect(mapXhsUserInfo(pageData({ extraInfo: { fstatus: 'both' } }), userId).following).toBe(true);
        expect(mapXhsUserInfo(pageData({ extraInfo: { fstatus: 'fans' } }), userId).following).toBe(false);
        expect(mapXhsUserInfo(pageData({ extraInfo: {} }), userId)).toMatchObject({ following: null, follow_status: null });
    });

    it('emits null for missing optional fields and parses 万 counts', () => {
        const row = mapXhsUserInfo(pageData({
            basicInfo: { nickname: 'x', desc: '', redId: '', images: '' },
            interactions: [{ type: 'fans', count: '1.2万' }],
        }), userId);
        expect(row).toMatchObject({ desc: null, red_id: null, avatar: null, ip_location: null, fans: 12000, follows: null, likes_collects: null });
    });

    it('rejects snapshots without basicInfo', () => {
        expect(() => mapXhsUserInfo({}, userId)).toThrow(CommandExecutionError);
        expect(hasUserPageData(snapshot())).toBe(true);
        expect(hasUserPageData(snapshot({ pageData: {} }))).toBe(false);
    });

    it('fetchXhsUserInfo navigates, reads the store and maps', async () => {
        const page = makePage([snapshot()]);
        const row = await fetchXhsUserInfo(page, userId);
        expect(page.goto).toHaveBeenCalledWith(`https://www.xiaohongshu.com/user/profile/${userId}`);
        expect(row.nickname).toBe('老鬼');
        expect(page.wait).not.toHaveBeenCalled();
    });

    it('retries while the store is still hydrating and unwraps bridge envelopes', async () => {
        const page = makePage([
            { session: 's', data: snapshot({ pageData: {} }) },
            { session: 's', data: snapshot({ pageData: {} }) },
            { session: 's', data: snapshot() },
        ]);
        const row = await fetchXhsUserInfo(page, userId);
        expect(row.fans).toBe(581);
        expect(page.wait).toHaveBeenCalledTimes(2);
    });

    it('maps login walls to AuthRequiredError without waiting out the retries', async () => {
        const page = makePage([snapshot({ pageData: {}, loginWall: true })]);
        await expect(fetchXhsUserInfo(page, userId)).rejects.toBeInstanceOf(AuthRequiredError);
        expect(page.wait).not.toHaveBeenCalled();
    });

    it('maps rejected / missing profiles to EmptyResultError only when not-found, and classifies auth/block/API errors strictly', async () => {
        const notFound = makePage([snapshot({ pageData: { result: { code: 300031, message: '用户不存在' } }, fetchingStatus: 'rejected' })]);
        await expect(fetchXhsUserInfo(notFound, userId)).rejects.toBeInstanceOf(EmptyResultError);

        for (const code of [-100, 401, '-100', '401']) {
            const authPage = makePage([snapshot({ pageData: { result: { code, message: '请先登录', success: false } }, fetchingStatus: 'rejected' })]);
            await expect(fetchXhsUserInfo(authPage, userId)).rejects.toBeInstanceOf(AuthRequiredError);
        }

        for (const code of [300015, 300017, 429, 461]) {
            const blockedPage = makePage([snapshot({ pageData: { result: { code, message: '浏览器运行环境异常', success: false } }, fetchingStatus: 'rejected' })]);
            const err = await fetchXhsUserInfo(blockedPage, userId).catch((e) => e);
            expect(err).toBeInstanceOf(CliError);
            expect(err).not.toBeInstanceOf(EmptyResultError);
            expect(err.code).toBe('SECURITY_BLOCK');
        }

        const apiErrorPage = makePage([snapshot({ pageData: { result: { code: 500, message: 'internal error', success: false } }, fetchingStatus: 'rejected' })]);
        const apiErr = await fetchXhsUserInfo(apiErrorPage, userId).catch((e) => e);
        expect(apiErr).toBeInstanceOf(CommandExecutionError);
        expect(apiErr).not.toBeInstanceOf(EmptyResultError);

        const rejectedNoReason = makePage([snapshot({ pageData: {}, fetchingStatus: 'rejected' })]);
        await expect(fetchXhsUserInfo(rejectedNoReason, userId)).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('waits while userFetchingStatus is pending/loading so stale cached profile data is not returned', async () => {
        const staleData = pageData({ basicInfo: { nickname: '上一个用户', redId: 'stale', desc: '', imageb: '', ipLocation: '' } });
        const freshData = pageData({ basicInfo: { nickname: '目标用户', redId: 'fresh', desc: '', imageb: '', ipLocation: '' } });
        const page = makePage([
            snapshot({ pageData: staleData, fetchingStatus: 'pending' }),
            snapshot({ pageData: staleData, fetchingStatus: 'loading' }),
            snapshot({ pageData: freshData, fetchingStatus: 'resolved' }),
        ]);
        const row = await fetchXhsUserInfo(page, userId);
        expect(row.nickname).toBe('目标用户');
        expect(row.red_id).toBe('fresh');
        expect(page.wait).toHaveBeenCalledTimes(2);

        const stuckPending = makePage(Array.from({ length: 9 }, () => snapshot({ pageData: staleData, fetchingStatus: 'loading' })));
        await expect(fetchXhsUserInfo(stuckPending, userId)).rejects.toBeInstanceOf(TimeoutError);
    });

    it('surfaces a missing store as CommandExecutionError after retries', async () => {
        const page = makePage(Array.from({ length: 9 }, () => snapshot({ storePresent: false, pageData: null })));
        await expect(fetchXhsUserInfo(page, userId)).rejects.toThrowError(/user store was not found/);
    });

    it('enforces non-bypassable https host checks and profile path checks', async () => {
        const otherProfile = makePage([snapshot({ pathName: '/user/profile/5d8f88dc0000000001005d4b', href: 'https://www.xiaohongshu.com/user/profile/5d8f88dc0000000001005d4b' })]);
        await expect(fetchXhsUserInfo(otherProfile, userId)).rejects.toThrowError(/expected profile/);

        const exploreRedirect = makePage([snapshot({ pathName: '/explore', href: 'https://www.xiaohongshu.com/explore' })]);
        await expect(fetchXhsUserInfo(exploreRedirect, userId)).rejects.toThrowError(/expected profile/);

        const evilHost = makePage([snapshot({ href: `https://evil.example/user/profile/${userId}` })]);
        await expect(fetchXhsUserInfo(evilHost, userId)).rejects.toThrowError(/expected Xiaohongshu profile host/);

        const lookalikeHost = makePage([snapshot({ href: `https://xiaohongshu.com.evil.com/user/profile/${userId}` })]);
        await expect(fetchXhsUserInfo(lookalikeHost, userId)).rejects.toThrowError(/expected Xiaohongshu profile host/);

        const httpHost = makePage([snapshot({ href: `http://www.xiaohongshu.com/user/profile/${userId}` })]);
        await expect(fetchXhsUserInfo(httpHost, userId)).rejects.toThrowError(/expected Xiaohongshu profile host/);

        const missingHref = makePage([snapshot({ href: '' })]);
        await expect(fetchXhsUserInfo(missingHref, userId)).rejects.toBeInstanceOf(CommandExecutionError);

        const undefinedHref = makePage([snapshot({ href: undefined })]);
        await expect(fetchXhsUserInfo(undefinedHref, userId)).rejects.toBeInstanceOf(CommandExecutionError);

        const rednoteOk = makePage([snapshot({ href: `https://www.rednote.com/user/profile/${userId}` })]);
        const rednoteRow = await fetchXhsUserInfo(rednoteOk, userId, 'www.rednote.com');
        expect(rednoteRow.url).toBe(`https://www.rednote.com/user/profile/${userId}`);

        const wrongRednoteHost = makePage([snapshot({ href: `https://www.xiaohongshu.com/user/profile/${userId}` })]);
        await expect(fetchXhsUserInfo(wrongRednoteHost, userId, 'www.rednote.com')).rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('reads Pinia store and userFetchingStatus in JSDOM', () => {
        const dom = new JSDOM('<div id="app"></div>', { url: `https://www.xiaohongshu.com/user/profile/${userId}`, runScripts: 'outside-only' });
        const stores = new Map([['user', { userPageData: pageData(), userFetchingStatus: 'loading', loggedIn: true }]]);
        dom.window.document.querySelector('#app').__vue_app__ = { config: { globalProperties: { $pinia: { _s: stores } } } };
        const snap = dom.window.eval(USER_INFO_SNAPSHOT_JS);
        expect(snap.storePresent).toBe(true);
        expect(snap.fetchingStatus).toBe('loading');
        expect(snap.href).toBe(`https://www.xiaohongshu.com/user/profile/${userId}`);
        expect(snap.loginWall).toBe(false);
        dom.window.close();
    });

    it('registers the command with positional user-id validation', async () => {
        const command = getRegistry().get('xiaohongshu/user-info');
        expect(command.columns).toEqual(XHS_USER_INFO_COLUMNS);
        await expect(command.func(makePage(), { 'user-id': 'nope' })).rejects.toBeInstanceOf(ArgumentError);
        const page = makePage([snapshot()]);
        await expect(command.func(page, { 'user-id': `https://www.xiaohongshu.com/user/profile/${userId}` })).resolves.toHaveLength(1);
    });

    it('snapshot script is a valid expression that reads the Pinia user store', () => {
        expect(USER_INFO_SNAPSHOT_JS).toContain("__xhsStore('user')");
        expect(() => new Function(`return (${USER_INFO_SNAPSHOT_JS});`)).not.toThrow();
    });
});
