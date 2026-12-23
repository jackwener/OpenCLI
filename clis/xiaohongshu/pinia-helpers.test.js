import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { ArgumentError } from '@jackwener/opencli/errors';
import { buildWaitForStoreJs, normalizeXhsAvatar, parseXhsCount, PINIA_ACCESS_JS, requireXhsUserId, xhsProfileUrl } from './pinia-helpers.js';

const validId = '5d8f88dc0000000001005d3a';

describe('xiaohongshu pinia-helpers', () => {
    describe('parseXhsCount', () => {
        it('parses plain digits, 万 / 亿 and K / M suffixes into integers', () => {
            expect(parseXhsCount('9776')).toBe(9776);
            expect(parseXhsCount('1.2万')).toBe(12000);
            expect(parseXhsCount('3亿')).toBe(300000000);
            expect(parseXhsCount('9.8K')).toBe(9800);
            expect(parseXhsCount('1.5M')).toBe(1500000);
            expect(parseXhsCount('1,234')).toBe(1234);
            expect(parseXhsCount(42)).toBe(42);
        });

        it('returns null for anything it cannot read, never a fake 0', () => {
            expect(parseXhsCount('')).toBeNull();
            expect(parseXhsCount(undefined)).toBeNull();
            expect(parseXhsCount(null)).toBeNull();
            expect(parseXhsCount('未知')).toBeNull();
            expect(parseXhsCount(Number.NaN)).toBeNull();
        });
    });

    describe('requireXhsUserId', () => {
        it('accepts bare ids and profile URLs', () => {
            expect(requireXhsUserId(validId)).toBe(validId);
            expect(requireXhsUserId(`https://www.xiaohongshu.com/user/profile/${validId}?xsec_token=t`)).toBe(validId);
            expect(requireXhsUserId(`https://www.xiaohongshu.com/user/profile/${validId}/`)).toBe(validId);
        });

        it('rejects short ids, foreign hosts and non-profile paths', () => {
            expect(() => requireXhsUserId('')).toThrow(ArgumentError);
            expect(() => requireXhsUserId('abc')).toThrow(ArgumentError);
            expect(() => requireXhsUserId(`https://evil.example/user/profile/${validId}`)).toThrow(ArgumentError);
            expect(() => requireXhsUserId(`http://www.xiaohongshu.com/user/profile/${validId}`)).toThrow(ArgumentError);
            expect(() => requireXhsUserId(`https://www.xiaohongshu.com/explore/${validId}`)).toThrow(ArgumentError);
        });
    });

    it('normalizes avatars to https and maps empty to null', () => {
        expect(normalizeXhsAvatar('http://sns-avatar-qc.xhscdn.com/a.jpg')).toBe('https://sns-avatar-qc.xhscdn.com/a.jpg');
        expect(normalizeXhsAvatar('  ')).toBeNull();
        expect(normalizeXhsAvatar(undefined)).toBeNull();
    });

    it('builds profile urls', () => {
        expect(xhsProfileUrl(validId)).toBe(`https://www.xiaohongshu.com/user/profile/${validId}`);
        expect(xhsProfileUrl(validId, 'www.rednote.com')).toBe(`https://www.rednote.com/user/profile/${validId}`);
    });

    it('exposes a Pinia access prelude and a store wait poller that reference __vue_app__.$pinia', () => {
        expect(PINIA_ACCESS_JS).toContain('__vue_app__');
        expect(PINIA_ACCESS_JS).toContain('$pinia');
        const wait = buildWaitForStoreJs('search', 1234);
        expect(wait).toContain("__xhsStore(\"search\")");
        expect(wait).toContain('1234');
        // Must be a syntactically valid expression.
        expect(() => new Function(`return (${wait});`)).not.toThrow();
        expect(() => new Function(`${PINIA_ACCESS_JS}`)).not.toThrow();
    });

    describe('buildWaitForStoreJs in JSDOM', () => {
        it('fails fast with login_wall when on /login or when user.loggedIn is false', async () => {
            const loginDom = new JSDOM('<div id="app"></div>', { url: 'https://www.xiaohongshu.com/login', runScripts: 'outside-only' });
            const startedAt = Date.now();
            const loginResult = await loginDom.window.eval(buildWaitForStoreJs('search', 5000));
            expect(loginResult).toBe('login_wall');
            expect(Date.now() - startedAt).toBeLessThan(1500);
            loginDom.window.close();

            const loggedOutDom = new JSDOM('<div id="app"></div>', { url: 'https://www.xiaohongshu.com/search_result?keyword=ml', runScripts: 'outside-only' });
            const stores = new Map([['user', { loggedIn: false }]]);
            loggedOutDom.window.document.querySelector('#app').__vue_app__ = { config: { globalProperties: { $pinia: { _s: stores } } } };
            const loggedOutResult = await loggedOutDom.window.eval(buildWaitForStoreJs('search', 5000));
            expect(loggedOutResult).toBe('login_wall');
            loggedOutDom.window.close();
        });

        it('rejects untrusted hosts or http protocol with wrong_host and stays host-aware for rednote', async () => {
            const evilDom = new JSDOM('<div id="app"></div>', { url: 'https://evil.example/search_result?keyword=ml', runScripts: 'outside-only' });
            expect(await evilDom.window.eval(buildWaitForStoreJs('search', 5000))).toBe('wrong_host');
            evilDom.window.close();

            const httpDom = new JSDOM('<div id="app"></div>', { url: 'http://www.xiaohongshu.com/search_result?keyword=ml', runScripts: 'outside-only' });
            expect(await httpDom.window.eval(buildWaitForStoreJs('search', 5000))).toBe('wrong_host');
            httpDom.window.close();

            const rednoteDom = new JSDOM('<div id="app"></div>', { url: 'https://www.rednote.com/search_result?keyword=ml', runScripts: 'outside-only' });
            const stores = new Map([['search', { getUserLists: () => {} }]]);
            rednoteDom.window.document.querySelector('#app').__vue_app__ = { config: { globalProperties: { $pinia: { _s: stores } } } };
            expect(await rednoteDom.window.eval(buildWaitForStoreJs('search', 5000, 'www.rednote.com'))).toBe('ready');
            expect(await rednoteDom.window.eval(buildWaitForStoreJs('search', 5000, 'www.xiaohongshu.com'))).toBe('wrong_host');
            rednoteDom.window.close();
        });
    });
});
