import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { createPageMock } from '../test-utils.js';
import './search.js';
import { extractShopFromCardText } from './search.js';
import { detectJdGate, jdGateError } from './page-state.js';

const LOGIN_URL = 'https://passport.jd.com/new/login.aspx?ReturnUrl=https%3A%2F%2Fsearch.jd.com%2FSearch%3Fkeyword%3D%25E8%258B%25B1%25E5%258F%2591';
const RISK_URL = 'https://cfe.m.jd.com/privatedomain/risk_handler/03101900/';
const SEARCH_URL = 'https://search.jd.com/Search?keyword=%E8%8B%B1%E5%8F%91&enc=utf-8';

const originalDocument = globalThis.document;
const originalLocation = globalThis.location;

function installDom(html, url) {
    const dom = new JSDOM(html, { url });
    globalThis.document = dom.window.document;
    globalThis.location = dom.window.location;
}

function restoreDom() {
    globalThis.document = originalDocument;
    globalThis.location = originalLocation;
}

// Runs the adapter's real in-page script against the installed JSDOM, with
// fake timers so the selector poll does not cost real seconds.
function createDomPage() {
    return createPageMock([], {
        evaluate: vi.fn(async (script) => {
            const pending = (0, eval)(script);
            await vi.advanceTimersByTimeAsync(15_000);
            return pending;
        }),
    });
}

describe('jd page-state gate detection', () => {
    afterEach(restoreDom);

    it('flags the passport login redirect by host', () => {
        installDom('<html><head><title>京东-欢迎登录</title></head><body>请登录</body></html>', LOGIN_URL);
        expect(detectJdGate()).toMatchObject({ isLoginPage: true });
    });

    it('flags a login page served under another host by its title', () => {
        installDom('<html><head><title>京东登录</title></head><body></body></html>', SEARCH_URL);
        expect(detectJdGate()).toMatchObject({ isLoginPage: true });
    });

    it('flags a JD security verification page', () => {
        installDom('<html><head><title>京东验证</title></head><body>请完成安全验证</body></html>', RISK_URL);
        expect(detectJdGate()).toMatchObject({ isLoginPage: false, isRateLimited: false, hasSecurityChallenge: true });
    });

    it('flags JD search rate-limit pages with 访问频繁', () => {
        installDom('<html><head><title>机械键盘 - 商品搜索 - 京东</title></head><body>抱歉由于访问频繁导致无法搜索，请稍后再试！</body></html>', SEARCH_URL);
        expect(detectJdGate()).toMatchObject({ isLoginPage: false, isRateLimited: true, hasSecurityChallenge: true });
        expect(jdGateError(detectJdGate(), 'JD search')).toMatchObject({ code: 'RATE_LIMITED' });
    });

    it('does not flag an ordinary search page with no products', () => {
        installDom('<html><head><title>英发 - 商品搜索 - 京东</title></head><body>抱歉，没有找到相关的商品 你好，请登录 免费注册</body></html>', SEARCH_URL);
        expect(detectJdGate()).toMatchObject({ isLoginPage: false, hasSecurityChallenge: false });
    });

    it('maps gates to typed errors and leaves clean pages alone', () => {
        expect(jdGateError({ isLoginPage: true, href: LOGIN_URL }, 'JD search')).toMatchObject({
            code: 'AUTH_REQUIRED',
            message: 'JD search was redirected to the JD login page (passport.jd.com/new/login.aspx)',
        });
        expect(jdGateError({ hasSecurityChallenge: true, href: RISK_URL }, 'JD search')).toMatchObject({ code: 'SECURITY_BLOCK' });
        expect(jdGateError({ isLoginPage: false, hasSecurityChallenge: false }, 'JD search')).toBeNull();
        expect(jdGateError(undefined, 'JD search')).toBeNull();
    });
});

describe('jd search command', () => {
    const command = getRegistry().get('jd/search');

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        restoreDom();
    });

    it('throws AUTH_REQUIRED instead of returning [] when search redirects to passport login', async () => {
        installDom('<html><head><title>京东-欢迎登录</title></head><body>请登录</body></html>', LOGIN_URL);
        const page = createDomPage();
        await expect(command.func(page, { query: '英发游泳板', limit: 5 })).rejects.toMatchObject({
            code: 'AUTH_REQUIRED',
            message: expect.stringContaining('passport.jd.com/new/login.aspx'),
        });
    });

    it('throws SECURITY_BLOCK when JD shows a verification page instead of results', async () => {
        installDom('<html><head><title>京东验证</title></head><body>请完成安全验证</body></html>', RISK_URL);
        const page = createDomPage();
        await expect(command.func(page, { query: '英发游泳板', limit: 5 })).rejects.toMatchObject({
            code: 'SECURITY_BLOCK',
        });
    });

    it('reports EMPTY_RESULT for a genuine zero-result search page', async () => {
        installDom('<html><head><title>英发 - 商品搜索 - 京东</title></head><body>抱歉，没有找到相关的商品 你好，请登录</body></html>', SEARCH_URL);
        const page = createDomPage();
        await expect(command.func(page, { query: '英发游泳板', limit: 5 })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    });

    it.each([
        ['https://plogin.m.jd.com/login/login', 'AUTH_REQUIRED'],
        ['https://safe.jd.com/verify', 'SECURITY_BLOCK'],
    ])('detects the JD redirect at %s without a rendered title', async (url, code) => {
        installDom('<body></body>', url);
        const page = createDomPage();
        await expect(command.func(page, { query: '鞋' })).rejects.toMatchObject({ code });
        expect(page.goto).toHaveBeenCalledTimes(1);
    });

    it.each(['', '<div data-sku="1001">loading</div>'])('reports a failed extraction after the bounded retry (%s)', async html => {
        installDom('<body>' + html + '</body>', SEARCH_URL);
        const page = createDomPage();
        await expect(command.func(page, { query: '鞋' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(page.goto).toHaveBeenCalledTimes(2);
    });

    it('does not extract cached cards from a login redirect', async () => {
        installDom('<body><div data-sku="1001">有库存的商品标题¥100.00</div></body>', LOGIN_URL);
        const page = createDomPage();
        await expect(command.func(page, { query: '鞋', limit: 1 })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
        expect(page.goto).toHaveBeenCalledTimes(1);
    });

    it('distinguishes a search for sliders from an interactive verification prompt', async () => {
        installDom('<title>滑块 - 商品搜索 - 京东</title><body>抱歉，没有找到相关的商品</body>', SEARCH_URL);
        await expect(command.func(createDomPage(), { query: '滑块' })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    });

    it('does not accept cards from an unrelated search redirect', async () => {
        installDom('<body><div data-sku="1001">有库存的商品标题¥100.00</div></body>', 'https://other.test/Search');
        const page = createDomPage();
        await expect(command.func(page, { query: '鞋', limit: 1 })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(page.goto).toHaveBeenCalledTimes(1);
    });

    it('keeps the query out of gate detection', () => {
        installDom('<body></body>', 'https://search.jd.com/Search?keyword=captcha&next=passport.jd.com');
        expect(detectJdGate()).toMatchObject({ isLoginPage: false, hasSecurityChallenge: false });
    });

    it.each(['3万+人复购', '带票10万+好评', '好评率99%', '已售3万+1万+人复购99%好评品牌超级店'])(
        'separates adjacent shop badges from the shop name (%s)', badge => {
            expect(extractShopFromCardText('键盘 ¥138.16' + badge + '银轴官方旗舰店')).toBe('银轴官方旗舰店');
        },
    );

    it('rejects unsupported limits before loading the page', async () => {
        const page = createDomPage();
        await expect(command.func(page, { query: '鞋', limit: 31 })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('extracts product rows from a populated results page', async () => {
        installDom(`<html><head><title>英发 - 商品搜索 - 京东</title></head><body>
            <a>你好，请登录</a>
            <div data-sku="100226966445">英发 A型 游泳浮板 成人儿童 ¥53.10 英发京东自营旗舰店</div>
            <div data-sku="10161519329190">英发 游泳板 打水板 初学者 ¥39.90 英发官方旗舰店</div>
        </body></html>`, SEARCH_URL);
        const page = createDomPage();
        const rows = await command.func(page, { query: '英发游泳板', limit: 5 });
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({
            rank: 1,
            price: '¥53.10',
            sku: '100226966445',
            url: 'https://item.jd.com/100226966445.html',
        });
    });

    it('rejects a malformed page payload with a typed error', async () => {
        const page = createPageMock([null]);
        await expect(command.func(page, { query: '英发游泳板', limit: 5 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
        });
    });

    it('throws RATE_LIMITED when JD rate-limits search with 访问频繁 and no cards render', async () => {
        installDom('<html><head><title>机械键盘 - 商品搜索 - 京东</title></head><body>抱歉由于访问频繁导致无法搜索，请稍后再试！</body></html>', SEARCH_URL);
        const page = createDomPage();
        await expect(command.func(page, { query: '机械键盘', limit: 5 })).rejects.toMatchObject({
            code: 'RATE_LIMITED',
        });
        expect(page.goto).toHaveBeenCalledTimes(1);
    });

    it('extracts clean shop names from dedicated DOM nodes and strips marketing badges in text fallback', async () => {
        expect(extractShopFromCardText('机械键盘 ¥138.16 带票已售7万+惠普（HP）影音京东自营旗舰店'))
            .toBe('惠普（HP）影音京东自营旗舰店');
        expect(extractShopFromCardText('机械键盘 ¥199.00 补贴到手价¥138.16 正品行货带票已售300万+雷柏京东自营旗舰店'))
            .toBe('雷柏京东自营旗舰店');
        expect(extractShopFromCardText('机械键盘 ¥99.00 万+30天加购飙升5倍狼蛛外设京东自营旗舰店'))
            .toBe('狼蛛外设京东自营旗舰店');

        installDom(`<html><head><title>机械键盘 - 商品搜索 - 京东</title></head><body>
            <div data-sku="100162456608">
                <div class="_goods_title_container_abc"><span title="惠普（HP）机械键盘 有线青轴">广告惠普（HP）机械键盘 有线青轴</span></div>
                <div class="_price_xyz">¥138.16</div>
                <div>带票已售7万+</div>
                <div class="_name_def"><span class="_limit_3z0zc_23">惠普（HP）影音京东自营旗舰店</span></div>
            </div>
            <div data-sku="100162456609">广告雷柏机械键盘 无线双模 ¥199.00 正品行货带票已售300万+雷柏京东自营旗舰店</div>
        </body></html>`, SEARCH_URL);
        const page = createDomPage();
        const rows = await command.func(page, { query: '机械键盘', limit: 5 });
        expect(rows).toEqual([
            {
                rank: 1,
                title: '惠普（HP）机械键盘 有线青轴',
                price: '¥138.16',
                shop: '惠普（HP）影音京东自营旗舰店',
                sku: '100162456608',
                url: 'https://item.jd.com/100162456608.html',
            },
            {
                rank: 2,
                title: '雷柏机械键盘 无线双模',
                price: '¥199.00',
                shop: '雷柏京东自营旗舰店',
                sku: '100162456609',
                url: 'https://item.jd.com/100162456609.html',
            },
        ]);
    });

    it('retries once when the first navigation lands on an unpopulated cold/interstitial page', async () => {
        let navCount = 0;
        const page = createPageMock([], {
            goto: vi.fn(async () => {
                navCount += 1;
                if (navCount === 1) {
                    installDom('<html><head><title>京东搜索</title></head><body>再来一次看看...</body></html>', SEARCH_URL);
                } else {
                    installDom(`<html><head><title>机械键盘 - 商品搜索 - 京东</title></head><body>
                        <div data-sku="100162456608">惠普（HP）机械键盘 有线青轴 ¥138.16 带票已售7万+惠普（HP）影音京东自营旗舰店</div>
                    </body></html>`, SEARCH_URL);
                }
            }),
            evaluate: vi.fn(async (script) => {
                const pending = (0, eval)(script);
                await vi.advanceTimersByTimeAsync(15_000);
                return pending;
            }),
        });

        const rows = await command.func(page, { query: '机械键盘', limit: 5 });
        expect(page.goto).toHaveBeenCalledTimes(2);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            sku: '100162456608',
            shop: '惠普（HP）影音京东自营旗舰店',
        });
    });

    it('does not retry a genuine zero-result search page', async () => {
        installDom('<html><head><title>英发 - 商品搜索 - 京东</title></head><body>抱歉，没有找到相关的商品</body></html>', SEARCH_URL);
        const page = createDomPage();
        await expect(command.func(page, { query: '不存在的商品xyz', limit: 5 })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
        expect(page.goto).toHaveBeenCalledTimes(1);
    });
});
