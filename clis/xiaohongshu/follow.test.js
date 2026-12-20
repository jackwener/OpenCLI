import { describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';

import { __test__ } from './follow.js';
import './unfollow.js';

function runPiniaScript(script, { userStore = null, pathname = '/user/profile/5d8f88dc0000000001005d3a' } = {}) {
    const stores = new Map();
    if (userStore) stores.set('user', userStore);
    const appEl = {
        __vue_app__: {
            config: {
                globalProperties: {
                    $pinia: { _s: stores },
                },
            },
        },
    };
    return vm.runInNewContext(script, {
        document: {
            querySelector: (selector) => (selector === '#app' ? appEl : null),
        },
        location: { pathname },
    });
}

function makePage(evaluateResults = [], evaluateOnceResults = []) {
    const evaluate = vi.fn();
    for (const r of evaluateResults) evaluate.mockResolvedValueOnce(r);
    evaluate.mockResolvedValue(undefined);
    const evaluateOnce = vi.fn();
    for (const r of evaluateOnceResults) evaluateOnce.mockResolvedValueOnce(r);
    evaluateOnce.mockResolvedValue(undefined);
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate,
        evaluateOnce,
    };
}

describe('xiaohongshu follow', () => {
    const getCommand = () => getRegistry().get('xiaohongshu/follow');
    const validId = '5d8f88dc0000000001005d3a';
    const profileUrl = `https://www.xiaohongshu.com/user/profile/${validId}`;
    const notFollowing = { ok: true, fstatus: 'none', hydrated: true };
    const following = { ok: true, fstatus: 'follows', hydrated: true };

    it('trusts the fstatus the follow API returns without re-reading the page', async () => {
        const page = makePage(
            [profileUrl, notFollowing],
            [{ ok: true, state: 'followed', fstatus: 'follows', response: {} }],
        );
        const result = await getCommand().func(page, { 'user-id': validId });
        expect(result).toEqual([{
            ok: true,
            user_id: validId,
            already_following: false,
            status: 'followed',
            verified: true,
            url: profileUrl,
        }]);
        // No verification round-trip needed when the API already answered.
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
        const followScript = String(page.evaluateOnce.mock.calls[0][0]);
        expect(followScript).toContain('store.toFollow({ targetUserId })');
        expect(followScript).toContain(JSON.stringify(validId));
    });

    it('re-reads through /explore when the API response carries no fstatus', async () => {
        const page = makePage(
            [profileUrl, notFollowing, profileUrl, following],
            [{ ok: true, state: 'followed', response: {} }],
        );
        const result = await getCommand().func(page, { 'user-id': validId });
        expect(result[0]).toMatchObject({ ok: true, status: 'followed', verified: true });
        // A same-URL goto is a soft nav in this SPA, so the profile is only
        // re-fetched after leaving for /explore first.
        expect(page.goto.mock.calls.map((c) => c[0])).toEqual([
            profileUrl,
            'https://www.xiaohongshu.com/explore',
            profileUrl,
        ]);
    });

    it('returns already_following without issuing a write when fstatus is follows / both', async () => {
        for (const fstatus of ['follows', 'both']) {
            const page = makePage([profileUrl, { ok: true, fstatus, hydrated: true }]);
            const result = await getCommand().func(page, { 'user-id': validId });
            expect(result).toEqual([{
                ok: true,
                user_id: validId,
                already_following: true,
                status: 'already-following',
                verified: true,
                url: profileUrl,
            }]);
            // href + status read only — no follow action, no reload.
            expect(page.evaluate).toHaveBeenCalledTimes(2);
            expect(page.goto).toHaveBeenCalledTimes(1);
        }
    });

    it('waits for the store to hydrate before reading the relation', async () => {
        const page = makePage([
            profileUrl,
            { ok: true, fstatus: null, hydrated: false },
            { ok: true, fstatus: null, hydrated: false },
            following,
        ]);
        const result = await getCommand().func(page, { 'user-id': validId });
        expect(result[0].already_following).toBe(true);
        expect(page.wait).toHaveBeenCalledTimes(3); // settle + 2 hydration retries
        expect(result[0].verified).toBe(true);
    });

    it('accepts a full profile URL and extracts the user id', async () => {
        const page = makePage([profileUrl, following]);
        await getCommand().func(page, {
            'user-id': `${profileUrl}?xsec_token=abc&xsec_source=pc`,
        });
        expect(page.goto).toHaveBeenCalledWith(profileUrl);
    });

    it('unwraps browser bridge envelopes at every evaluate boundary', async () => {
        const page = makePage(
            [{ session: 's', data: profileUrl }, { session: 's', data: notFollowing }],
            [{ session: 's', data: { ok: true, state: 'followed', fstatus: 'follows' } }],
        );
        const result = await getCommand().func(page, { 'user-id': validId });
        expect(result[0].status).toBe('followed');
    });

    it('requires page.evaluateOnce before navigating', async () => {
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn(),
        };
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toBeInstanceOf(CommandExecutionError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('rejects malformed user ids before navigation', async () => {
        const page = makePage();
        await expect(getCommand().func(page, { 'user-id': '' })).rejects.toBeInstanceOf(ArgumentError);
        await expect(getCommand().func(page, { 'user-id': 'short' })).rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('throws AuthRequiredError when xhs redirects to /login', async () => {
        const page = makePage([
            'https://www.xiaohongshu.com/login?redirectPath=/user/profile/' + validId,
        ]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('throws AuthRequiredError when the store reports a login wall', async () => {
        const page = makePage([profileUrl, { ok: false, reason: 'login_wall' }]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('throws CommandExecutionError when navigation lands on a different profile', async () => {
        const page = makePage([
            'https://www.xiaohongshu.com/user/profile/5d8f88dc0000000001005d4b',
        ]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toThrowError(/expected profile/);
    });

    it('throws CommandExecutionError when navigation lands on a non-Xiaohongshu host', async () => {
        const page = makePage([`https://evil.example/user/profile/${validId}`]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toThrowError(/expected Xiaohongshu profile host/);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
    });

    it('surfaces the store being unavailable as a CommandExecutionError', async () => {
        const page = makePage([profileUrl, { ok: false, reason: 'store_unavailable' }]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toThrowError(/user store unavailable \(store_unavailable\)/);
    });

    it('surfaces follow API errors with code and message', async () => {
        const page = makePage(
            [profileUrl, notFollowing],
            [{ ok: false, state: 'failed', reason: 'api_error', code: 300011, message: '当前账号存在异常' }],
        );
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toThrowError(/当前账号存在异常 \(code 300011\)/);
        expect(page.goto).toHaveBeenCalledTimes(1);
    });

    it('reports an accepted follow as ok:true with verified:false when the read-back stays stale', async () => {
        // Regression: a follow that had actually landed was reported as a
        // failure because the SPA kept serving the pre-follow profile. This
        // command is not idempotent, so a retry would double-follow.
        const page = makePage(
            [
                profileUrl,
                notFollowing,
                profileUrl,
                ...Array.from({ length: 5 }, () => notFollowing),
                profileUrl,
                ...Array.from({ length: 5 }, () => notFollowing),
            ],
            [{ ok: true, state: 'followed' }],
        );
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
            const result = await getCommand().func(page, { 'user-id': validId });
            expect(result[0]).toMatchObject({
                ok: true,
                already_following: false,
                status: 'followed-unverified',
                verified: false,
            });
            expect(page.goto).toHaveBeenCalledTimes(5);
            expect(stderr.mock.calls[0][0]).toBe('FOLLOW_UNVERIFIED\n');
        } finally {
            stderr.mockRestore();
        }
    });

    it('rejects resolved 2xx API error envelopes instead of reporting followed-unverified', async () => {
        const userStore = {
            loggedIn: true,
            userFetchingStatus: 'success',
            userPageData: { basicInfo: { nickname: 'target' }, extraInfo: { fstatus: 'none' } },
            toFollow: vi.fn().mockResolvedValue({ success: false, code: 300011, msg: '当前账号存在异常' }),
        };
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn(async (script) => (
                String(script).includes('location.href')
                    ? profileUrl
                    : runPiniaScript(String(script), { userStore })
            )),
            evaluateOnce: vi.fn(async (script) => runPiniaScript(String(script), { userStore })),
        };
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toSatisfy((err) => (
            err instanceof CommandExecutionError && /当前账号存在异常 \(code 300011\)/.test(err.message)
        ));
        expect(userStore.toFollow).toHaveBeenCalledTimes(1);
        expect(page.goto).toHaveBeenCalledTimes(1);
    });

    it('maps resolved and thrown auth error codes (-100 and 401) to AuthRequiredError', async () => {
        for (const authResponse of [
            { success: false, code: -100, msg: '无登录信息' },
            { data: { success: false, code: -100, msg: '无登录信息' } },
            { success: false, code: 401, msg: 'Unauthorized' },
        ]) {
            const userStore = {
                loggedIn: true,
                userFetchingStatus: 'success',
                userPageData: { basicInfo: { nickname: 'target' }, extraInfo: { fstatus: 'none' } },
                toFollow: vi.fn().mockResolvedValue(authResponse),
            };
            const page = {
                goto: vi.fn().mockResolvedValue(undefined),
                wait: vi.fn().mockResolvedValue(undefined),
                evaluate: vi.fn(async (script) => (
                    String(script).includes('location.href')
                        ? profileUrl
                        : runPiniaScript(String(script), { userStore })
                )),
                evaluateOnce: vi.fn(async (script) => runPiniaScript(String(script), { userStore })),
            };
            await expect(getCommand().func(page, { 'user-id': validId })).rejects.toBeInstanceOf(AuthRequiredError);
            expect(page.goto).toHaveBeenCalledTimes(1);
        }

        const pageThrownAuth = makePage(
            [profileUrl, notFollowing],
            [{ ok: false, state: 'failed', reason: 'api_error', code: -100, message: '无登录信息' }],
        );
        await expect(getCommand().func(pageThrownAuth, { 'user-id': validId })).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('does not read stale userPageData when refetchFollowStatus redirects away from target profile', async () => {
        let hrefCalls = 0;
        let statusCalls = 0;
        const otherProfileUrl = 'https://www.xiaohongshu.com/user/profile/5d8f88dc0000000001005d4b';
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn(async (script) => {
                if (String(script).includes('location.href')) {
                    hrefCalls += 1;
                    return hrefCalls === 1 ? profileUrl : otherProfileUrl;
                }
                statusCalls += 1;
                // Initial read sees notFollowing; any post-redirect read would
                // see stale/other-profile `following` if href were not rechecked.
                return statusCalls === 1 ? notFollowing : following;
            }),
            evaluateOnce: vi.fn().mockResolvedValue({ ok: true, state: 'followed', fstatus: null }),
        };
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
            const result = await getCommand().func(page, { 'user-id': validId });
            expect(result[0]).toMatchObject({
                ok: true,
                already_following: false,
                status: 'followed-unverified',
                verified: false,
            });
            expect(hrefCalls).toBe(2);
            expect(statusCalls).toBe(1);
            expect(stderr.mock.calls[0][0]).toBe('FOLLOW_UNVERIFIED\n');
        } finally {
            stderr.mockRestore();
        }
    });

    it('waits when store.userFetchingStatus is pending/loading instead of reading previous profile fstatus', async () => {
        const userStore = {
            loggedIn: true,
            userFetchingStatus: 'pending',
            // Reused tab still holds a previously visited followed profile.
            userPageData: { basicInfo: { nickname: 'previous-user' }, extraInfo: { fstatus: 'follows' } },
            toFollow: vi.fn().mockResolvedValue({ code: 0, success: true, data: { fstatus: 'follows' } }),
        };
        let statusReads = 0;
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn(async () => {
                // After the first hydration wait, the target profile finishes fetching.
                if (statusReads >= 1) {
                    userStore.userFetchingStatus = 'success';
                    userStore.userPageData = { basicInfo: { nickname: 'target-user' }, extraInfo: { fstatus: 'none' } };
                }
            }),
            evaluate: vi.fn(async (script) => {
                if (String(script).includes('location.href')) return profileUrl;
                statusReads += 1;
                return runPiniaScript(String(script), { userStore });
            }),
            evaluateOnce: vi.fn(async (script) => runPiniaScript(String(script), { userStore })),
        };
        const result = await getCommand().func(page, { 'user-id': validId });
        expect(statusReads).toBe(2);
        expect(userStore.toFollow).toHaveBeenCalledTimes(1);
        expect(result[0]).toMatchObject({
            ok: true,
            already_following: false,
            status: 'followed',
            verified: true,
        });
    });

    it('still reports followed-unverified when post-write refetch throws', async () => {
        const page = makePage(
            [profileUrl, notFollowing],
            [{ ok: true, state: 'followed', fstatus: null }],
        );
        page.goto
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('network blip during refetch'));
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        try {
            const result = await getCommand().func(page, { 'user-id': validId });
            expect(result).toEqual([{
                ok: true,
                user_id: validId,
                already_following: false,
                status: 'followed-unverified',
                verified: false,
                url: profileUrl,
            }]);
            expect(stderr.mock.calls[0][0]).toBe('FOLLOW_UNVERIFIED\n');
        } finally {
            stderr.mockRestore();
        }
    });

    it('throws CommandExecutionError for malformed evaluate payloads', async () => {
        const page1 = makePage([{ not: 'a string' }]);
        await expect(getCommand().func(page1, { 'user-id': validId })).rejects.toThrowError(/malformed current-url payload/);

        const page2 = makePage([profileUrl, { fstatus: 'none' }]);
        await expect(getCommand().func(page2, { 'user-id': validId })).rejects.toThrowError(/malformed follow-status payload/);

        const page3 = makePage([profileUrl, notFollowing], [{ ok: 'yes', state: 'followed' }]);
        await expect(getCommand().func(page3, { 'user-id': validId })).rejects.toThrowError(/malformed follow-action payload/);
    });

    describe('__test__.assertUserId', () => {
        it('normalizes raw user ids and URL forms', () => {
            expect(__test__.assertUserId(validId)).toBe(validId);
            expect(__test__.assertUserId(profileUrl)).toBe(validId);
            expect(__test__.assertUserId(`${profileUrl}?xsec_token=t`)).toBe(validId);
            expect(__test__.assertUserId(`${profileUrl}/`)).toBe(validId);
        });
        it('rejects too-short or non-alphanumeric ids', () => {
            expect(() => __test__.assertUserId('')).toThrow(ArgumentError);
            expect(() => __test__.assertUserId('abc')).toThrow(ArgumentError);
            expect(() => __test__.assertUserId('!!!')).toThrow(ArgumentError);
            expect(() => __test__.assertUserId(`https://evil.example/user/profile/${validId}`)).toThrow(ArgumentError);
            expect(() => __test__.assertUserId(`${profileUrl}/note123`)).toThrow(ArgumentError);
        });
    });

    describe('injected scripts', () => {
        it('read the relation and call toFollow through the Pinia user store', () => {
            const status = __test__.buildReadStatusScript();
            expect(status).toContain("__xhsStore('user')");
            expect(status).toContain('fstatus');
            expect(status).toContain('userFetchingStatus');
            const follow = __test__.buildFollowScript(validId);
            expect(follow).toContain('__vue_app__');
            expect(follow).toContain('$pinia');
            expect(follow).toContain('toFollow');
        });

        it('buildReadStatusScript treats pending/loading userFetchingStatus as unhydrated with null fstatus', () => {
            for (const fetchingStatus of ['pending', 'loading']) {
                const res = runPiniaScript(__test__.buildReadStatusScript(), {
                    userStore: {
                        loggedIn: true,
                        userFetchingStatus: fetchingStatus,
                        userPageData: { basicInfo: { nickname: 'stale' }, extraInfo: { fstatus: 'follows' } },
                    },
                });
                expect(res).toMatchObject({ ok: true, fstatus: null, hydrated: false, fetchingStatus });
            }
            const ready = runPiniaScript(__test__.buildReadStatusScript(), {
                userStore: {
                    loggedIn: true,
                    userFetchingStatus: 'success',
                    userPageData: { basicInfo: { nickname: 'target' }, extraInfo: { fstatus: 'none' } },
                },
            });
            expect(ready).toMatchObject({ ok: true, fstatus: 'none', hydrated: true, fetchingStatus: 'success' });
        });

        it('buildFollowScript detects resolved rejection envelopes and preserves valid responses', async () => {
            const rejected = await runPiniaScript(__test__.buildFollowScript(validId), {
                userStore: {
                    loggedIn: true,
                    toFollow: async () => ({ success: false, code: 300011, msg: '风控限制' }),
                },
            });
            expect(rejected).toEqual({
                ok: false,
                state: 'failed',
                reason: 'api_error',
                code: 300011,
                message: '风控限制',
            });

            const authRejected = await runPiniaScript(__test__.buildFollowScript(validId), {
                userStore: {
                    loggedIn: true,
                    toFollow: async () => ({ success: false, code: -100 }),
                },
            });
            expect(authRejected).toEqual({
                ok: false,
                state: 'failed',
                reason: 'api_error',
                code: -100,
                message: 'follow rejected',
            });

            const okWithData = await runPiniaScript(__test__.buildFollowScript(validId), {
                userStore: {
                    loggedIn: true,
                    toFollow: async () => ({ code: 0, success: true, data: { fstatus: 'follows' } }),
                },
            });
            expect(okWithData).toMatchObject({ ok: true, state: 'followed', fstatus: 'follows' });
        });
    });
});

describe('xiaohongshu unfollow', () => {
    const getCommand = () => getRegistry().get('xiaohongshu/unfollow');
    const validId = '5d8f88dc0000000001005d3a';

    it('returns unfollowed when click, confirm, and state verification succeed', async () => {
        const page = makePage([
            `https://www.xiaohongshu.com/user/profile/${validId}`,
            { ok: true, state: 'unfollow-clicked' },
            { ok: true },
            { ok: true },
        ]);
        const result = await getCommand().func(page, { 'user-id': validId });
        expect(result).toEqual([{
            status: 'unfollowed',
            user_id: validId,
            url: `https://www.xiaohongshu.com/user/profile/${validId}`,
        }]);
        expect(page.goto).toHaveBeenCalledWith(`https://www.xiaohongshu.com/user/profile/${validId}`);
    });

    it('returns not-following without modal confirmation when already unfollowed', async () => {
        const page = makePage([
            `https://www.xiaohongshu.com/user/profile/${validId}`,
            { ok: true, state: 'not-following' },
        ]);
        const result = await getCommand().func(page, { 'user-id': validId });
        expect(result[0].status).toBe('not-following');
        expect(page.evaluate).toHaveBeenCalledTimes(2);
    });

    it('throws AuthRequiredError when xhs redirects unfollow to /login', async () => {
        const page = makePage([
            'https://www.xiaohongshu.com/login?redirectPath=/user/profile/' + validId,
        ]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('throws CommandExecutionError when unfollow navigation lands on a different profile', async () => {
        const page = makePage([
            'https://www.xiaohongshu.com/user/profile/5d8f88dc0000000001005d4b',
        ]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toThrowError(/expected profile/);
    });

    it('throws CommandExecutionError when unfollow navigation lands on a non-Xiaohongshu host', async () => {
        const page = makePage([
            `https://evil.example/user/profile/${validId}`,
        ]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toThrowError(/expected Xiaohongshu profile host/);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
    });

    it('throws CommandExecutionError when modal confirmation is missing', async () => {
        const page = makePage([
            `https://www.xiaohongshu.com/user/profile/${validId}`,
            { ok: true, state: 'unfollow-clicked' },
            { ok: false, kind: 'no_modal' },
        ]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toThrowError(/confirmation modal/);
    });

    it('throws CommandExecutionError when final unfollow verification fails', async () => {
        const page = makePage([
            `https://www.xiaohongshu.com/user/profile/${validId}`,
            { ok: true, state: 'unfollow-clicked' },
            { ok: true },
            { ok: false, reason: 'still following' },
        ]);
        await expect(getCommand().func(page, { 'user-id': validId })).rejects.toThrowError(/still following/);
    });
});
