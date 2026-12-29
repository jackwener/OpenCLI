import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { __test__ } from './item.js';
import './item.js';
const originalPerformance = globalThis.performance;
const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
function restoreGlobals() {
    globalThis.performance = originalPerformance;
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
}
describe('jd item adapter', () => {
    const command = getRegistry().get('jd/item');

    it('opens the product page directly, without a pre-navigation to the item.jd.com root', () => {
        expect(command.navigateBefore).toBe(false);
    });

    it.each([
        ['https://passport.jd.com/new/login.aspx?ReturnUrl=https://item.jd.com/100328272886.html', '请登录', 'AUTH_REQUIRED'],
        ['https://safe.jd.com/captcha', '安全验证', 'SECURITY_BLOCK'],
        ['https://item.jd.com/100328272886.html', '访问过于频繁', 'RATE_LIMITED'],
    ])('stops before price and image requests on %s', async (url, text, code) => {
        const dom = new JSDOM(`<body>${text}</body>`, { url, runScripts: 'outside-only' });
        const request = vi.fn(async () => { throw new Error('unexpected request'); });
        dom.window.fetch = request;
        try {
            const page = { evaluate: async script => dom.window.eval(script), goto: vi.fn(), wait: vi.fn() };
            const error = await command.func(page, { sku: '100328272886', images: 5 }).catch(e => e);
            expect(request).not.toHaveBeenCalled();
            expect(error).toMatchObject({ code });
            if (url.includes('ReturnUrl')) expect(page.goto).toHaveBeenCalledTimes(1);
        } finally {
            dom.window.close();
        }
    });

    it.each([{ sku: '../other' }, { sku: 'https://other.test/item.jd.com/123.html' },
        { sku: '123', images: -1 }, { sku: '123', images: 1.5 }])('rejects invalid input %j before opening a page', async args => {
        const page = { evaluate: vi.fn(), goto: vi.fn() };
        await expect(command.func(page, args)).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.evaluate).not.toHaveBeenCalled();
    });

    it('stops before clicking or scrolling a different listing', async () => {
        const dom = new JSDOM('<button id="SPXQ-tab-column">Details</button><div class="sku-title">Other item</div>',
            { url: 'https://item.jd.com/999.html', runScripts: 'outside-only' });
        const click = vi.fn();
        dom.window.document.querySelector('button').onclick = click;
        dom.window.scrollBy = vi.fn();
        dom.window.setTimeout = fn => fn();
        dom.window.fetch = vi.fn(() => { throw new Error('Unexpected request'); });
        try {
            const page = { evaluate: async script => dom.window.eval(script), goto: vi.fn(), wait: vi.fn() };
            await expect(command.func(page, { sku: '123', images: 2 })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(click).not.toHaveBeenCalled();
            expect(dom.window.scrollBy).not.toHaveBeenCalled();
        } finally { dom.window.close(); }
    });

    it('reads a slider listing without inventing a shop, price or security gate', async () => {
        const dom = new JSDOM('<title>直线滑块</title><div class="sku-title">直线滑块</div>',
            { url: 'https://item.jd.com/123.html', runScripts: 'outside-only' });
        dom.window.fetch = vi.fn(async () => ({ ok: false }));
        try {
            const page = { evaluate: async script => dom.window.eval(script), wait: vi.fn() };
            await expect(command.func(page, { sku: '123', images: 0 })).resolves.toMatchObject([
                { title: '直线滑块', shop: '', price: '', detailImages: [] },
            ]);
        } finally { dom.window.close(); }
    });

    it('only uses the requested SKU and anonymous JD data files for image fallbacks', async () => {
        const urls = ['https://other.test/item/jd.com/detail.json', 'https://other.test/?functionId=pc_item_getWareGraphic',
            'https://api.m.jd.com/client.action?functionId=pc_item_getWareGraphic&skuId=999',
            'https://item.jd.com/item.action', 'https://cdn.jd.com/detail/data.json'];
        const requests = vi.fn(async () => ({ ok: false }));
        const resources = vi.spyOn(performance, 'getEntriesByType').mockReturnValue(urls.map(name => ({ name })));
        vi.stubGlobal('fetch', requests);
        try {
            await __test__.collectImageUrlsFromNetworkResources();
            await __test__.collectImageUrlsFromWareGraphicResources('123');
            expect(requests.mock.calls).toEqual([
                [urls[4], expect.objectContaining({ credentials: 'omit', redirect: 'error' })],
                [expect.stringContaining('https://api.m.jd.com/client.action?'), expect.objectContaining({ redirect: 'error' })],
            ]);
            expect(JSON.parse(new URL(requests.mock.calls[1][0]).searchParams.get('body'))).toEqual({ skuId: '123' });
        } finally { resources.mockRestore(); vi.unstubAllGlobals(); }
    });

    it('keeps non-CDN origins out of main and detail image results', () => {
        expect(__test__.isJdMainImage('https://other.test/360buyimg.com/n1/jfs/a.jpg')).toBe(false);
        expect(__test__.isJdDetailImage('https://other.test/360buyimg.com/imgzone/jfs/a.jpg')).toBe(false);
    });

    it('checks for a late gate before the final extraction', async () => {
        const dom = new JSDOM('<body>操作频繁</body>', { url: 'https://item.jd.com/100328272886.html', runScripts: 'outside-only' });
        dom.window.fetch = vi.fn(async () => { throw new Error('unexpected request'); });
        try {
            const page = {
                evaluate: vi.fn(async script => dom.window.eval(script))
                    .mockResolvedValueOnce(dom.window.location.href)
                    .mockResolvedValueOnce({ looksBlocked: false, onExpectedItemUrl: true }),
                goto: vi.fn(), wait: vi.fn(),
            };
            await expect(command.func(page, { sku: '100328272886', images: 0 })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
            expect(dom.window.fetch).not.toHaveBeenCalled();
        } finally {
            dom.window.close();
        }
    });

    it('fails fast when a loaded product page has no detail images', async () => {
        const page = {
            evaluate: vi.fn()
                .mockResolvedValueOnce('https://item.jd.com/100328272886.html')
                .mockResolvedValueOnce({ looksBlocked: false, onExpectedItemUrl: true })
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce(null)
                .mockResolvedValueOnce({
                title: 'JD product',
                price: '100',
                shop: '京东自营',
                specs: {},
                mainImages: ['https://img10.360buyimg.com/pcpubliccms/jfs/t1/main.jpg'],
                detailImages: [],
                pageState: { isProductPage: true, looksBlocked: false },
            }),
            goto: vi.fn(),
            wait: vi.fn(),
        };
        await expect(command.func(page, { sku: '100328272886', images: 5 })).rejects.toThrow('JD item detail images were not found');
    });
    it('allows zero-image requests to skip detail image fail-fast', async () => {
        const data = {
            title: 'JD product',
            price: '100',
            shop: '京东自营',
            specs: {},
            mainImages: [],
            detailImages: [],
            pageState: { isProductPage: true, looksBlocked: false },
        };
        const page = {
            evaluate: vi.fn()
                .mockResolvedValueOnce('https://item.jd.com/100328272886.html')
                .mockResolvedValueOnce({ looksBlocked: false, onExpectedItemUrl: true })
                .mockResolvedValueOnce(data),
            goto: vi.fn(),
            wait: vi.fn(),
        };
        await expect(command.func(page, { sku: '100328272886', images: 0 })).resolves.toEqual([data]);
        expect(page.wait).not.toHaveBeenCalled();
    });

    it('extracts only detail avif images and respects the limit', () => {
        const result = __test__.extractAvifImages([
            'https://img14.360buyimg.com/n1/jfs/t1/normal.jpg',
            'https://img10.360buyimg.com/imgzone/jfs/t1/detail.avif',
            'https://pcpubliccms.jd.com/image1.avif',
            'https://pcpubliccms.jd.com/image1.avif',
            'https://pcpubliccms.jd.com/image2.avif?x=1',
            'https://example.com/not-jd.avif',
        ], 2);
        expect(result).toEqual([
            'https://img10.360buyimg.com/imgzone/jfs/t1/detail.avif',
        ]);
    });
    it('treats WareGraphic sku images as detail images only for WareGraphic fallback', () => {
        expect(__test__.isJdDetailImage('https://img10.360buyimg.com/sku/jfs/t1/color-option.gif')).toBe(false);
        expect(__test__.isJdWareGraphicDetailImage('https://img10.360buyimg.com/sku/jfs/t1/ware-graphic.jpg')).toBe(true);
        expect(__test__.isJdWareGraphicDetailImage('https://img10.360buyimg.com/sku/s228x228_jfs/t1/thumb.jpg')).toBe(false);
    });
    it('keeps main gallery images while ignoring unrelated contexts for detail images', () => {
        const dom = new JSDOM(`
      <div class="_gallery_116km_1">
        <img src="https://img10.360buyimg.com/pcpubliccms/jfs/t1/main-a.jpg" />
        <img data-src="//img10.360buyimg.com/n1/jfs/t1/main-b.jpg" />
      </div>
      <div class="recommend">
        <img src="https://img10.360buyimg.com/imgzone/jfs/t1/recommend.jpg.avif" />
      </div>
      <div class="detail-content-wrap">
        <img src="https://img10.360buyimg.com/imgzone/jfs/t1/detail-a.jpg.avif" />
      </div>
    `);
        const previousDocument = globalThis.document;
        globalThis.document = dom.window.document;
        try {
            expect(__test__.extractMainImages(10)).toEqual([
                'https://img10.360buyimg.com/pcpubliccms/jfs/t1/main-a.jpg',
                'https://img10.360buyimg.com/n1/jfs/t1/main-b.jpg',
            ]);
            expect(__test__.extractDetailImagesFromDom(10)).toEqual([
                'https://img10.360buyimg.com/imgzone/jfs/t1/detail-a.jpg.avif',
            ]);
        }
        finally {
            globalThis.document = previousDocument;
        }
    });
    it('collects JD detail images from network resource text', async () => {
        const dom = new JSDOM(`
      <h2 id="SPXQ-title">商品详情</h2>
    `);
        const previousFetch = globalThis.fetch;
        globalThis.document = dom.window.document;
        globalThis.window = dom.window;
        globalThis.performance = {
            getEntriesByType: () => [{ name: 'https://cdn.jd.com/detail/data.json' }],
            now: () => 0,
        };
        globalThis.fetch = (async () => ({
            ok: true,
            headers: { get: () => 'application/json' },
            text: async () => JSON.stringify({
                detail: {
                    imgs: ['https://img10.360buyimg.com/imgzone/jfs/t1/network-detail-a.jpg.avif'],
                },
            }),
        }));
        try {
            await expect(__test__.extractDetailImagesFromPage(10)).resolves.toEqual([
                'https://img10.360buyimg.com/imgzone/jfs/t1/network-detail-a.jpg.avif',
            ]);
        }
        finally {
            globalThis.fetch = previousFetch;
            restoreGlobals();
        }
    });
    it('extracts selected specs from the newer JD spec-list DOM', () => {
        const dom = new JSDOM(`
      <div id="spec-list" class="page-right-spec">
        <div class="horizontal-layout specification-series-layout">
          <div class="layout-label">系列品</div>
          <div class="layout-content">
            <div class="specification-series-item specification-series-item--selected">
              <span class="specification-series-item-text">【年度新品】玉兔3.0pro 12kg</span>
            </div>
            <div class="specification-series-item"><span class="specification-series-item-text">其他系列</span></div>
          </div>
        </div>
        <div class="specifications-panel-content">
          <div class="specification-group">
            <div class="specification-group-label">款式</div>
            <div class="specification-group-content">
              <div class="specification-item-sku has-image specification-item-sku--selected" title="">
                <img class="specification-item-sku-image" alt="洗烘套装" src="https://img13.360buyimg.com/pcpubliccms/s48x48_jfs/t1/spec.jpg.avif" />
                <span class="specification-item-sku-text">洗烘套装</span>
              </div>
              <div class="specification-item-sku has-image"><span class="specification-item-sku-text">滚筒单洗</span></div>
            </div>
          </div>
        </div>
      </div>
    `);
        globalThis.document = dom.window.document;
        try {
            expect(__test__.extractSpecs()).toEqual({
                系列品: '【年度新品】玉兔3.0pro 12kg',
                款式: '洗烘套装',
            });
        }
        finally {
            restoreGlobals();
        }
    });
});
