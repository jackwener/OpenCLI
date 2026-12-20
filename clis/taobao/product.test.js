import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import './detail.js';
import './sku.js';

const doms = [];
afterEach(() => { for (const dom of doms.splice(0)) dom.window.close(); });

function fixture({ res, html = '<title>商品 - 淘宝</title>', text = '', url = 'https://item.taobao.com/item.htm?id=123' } = {}) {
    const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
    doms.push(dom);
    dom.window.document.body.innerText = text;
    dom.window.__ICE_APP_CONTEXT__ = { loaderData: { home: { data: { res } } } };
    const page = {
        goto: vi.fn(), wait: vi.fn(),
        evaluate: vi.fn(async script => {
            if (!script.startsWith('location.href =')) return dom.window.eval(script);
        }),
    };
    return (name = 'detail', id = '123') => getRegistry().get('taobao/' + name).func(page, { id });
}

async function detail(options) {
    const rows = await fixture(options)();
    return Object.fromEntries(rows.map(({ field, value }) => [field, value]));
}

function listing() {
    const values = Array.from({ length: 21 }, (_, index) => ({ vid: index + 1, name: `外径${index + 25}*内径20*厚3mm` }));
    const skus = values.map(({ vid }) => ({ skuId: String(100 + vid), propPath: `7:${vid}` }));
    const sku2info = { 0: { price: { priceText: '0.5' } } };
    for (const { skuId } of skus) sku2info[skuId] = { price: { priceText: '19.8' }, quantity: 200 };
    sku2info[102] = { price: { priceText: '14.85' }, subPrice: { priceText: '14.35' }, quantity: 0, saleable: false };
    return {
        item: { itemId: '123', title: '橡胶垫片', vagueSellCount: '300+' },
        componentsVO: {
            priceVO: {
                price: { priceText: '14.85', priceDesc: '起' },
                extraPrice: { priceTitle: '平台加补后', priceText: '14.35', priceDesc: '起' },
            },
            deliveryVO: { deliveryFromAddr: '上海', deliveryToAddr: 'PRIVATE_DESTINATION' },
        },
        skuBase: { props: [{ pid: 7, name: '型号', values }], skus },
        skuCore: { sku2info },
    };
}

describe('Taobao detail', () => {
    it('keeps all options and separates the listing and estimated prices from coupons', async () => {
        const res = listing();
        const rows = await detail({
            res, text: '平台加补后 ￥14.35 起 热卖促销￥14.85起 已享受 ¥0.5首单礼金',
            url: 'https://item.taobao.com/item.htm?tracking=PRIVATE_TAG&id=123',
        });
        expect(rows).toMatchObject({
            商品名称: '橡胶垫片', 价格: '¥14.85起', 预估到手价: '平台加补后 ¥14.35起', 发货地: '上海',
            ID: '123', 链接: 'https://item.taobao.com/item.htm?id=123',
        });
        for (const value of res.skuBase.props[0].values) expect(rows.可选规格).toContain(value.name);
        expect(JSON.stringify(rows)).not.toMatch(/PRIVATE_|0\.5/);
    });

    it.each(['3999', '4499', '9.9'])('does not present an unverified Tmall anchor of %s as a price', async priceText => {
        const res = listing();
        res.componentsVO.priceVO = { price: { priceText } };
        const rows = await detail({ res, url: 'https://detail.tmall.com/item.htm?id=123', text: '￥' + priceText });
        expect(rows.价格).toBeUndefined();
        expect(rows.价格状态).toContain('未核实');
    });

    it('keeps an ordinary Taobao price even without a separate promotion', async () => {
        const res = listing();
        res.componentsVO.priceVO = { price: { priceText: '9.9' } };
        expect((await detail({ res })).价格).toBe('¥9.9');
    });

    it.each(['规格', '型号', '套餐', '净含量', '尺码', '口味', '颜色分类'])('reads %s up to the next section without a currency scan', async label => {
        const rows = await detail({ text: `￥0.5优惠券\n${label}\n蓝,红,绿\n数量\n1\n加入购物车` });
        expect(rows.可选规格).toContain('蓝,红,绿');
        expect(rows.可选规格).not.toMatch(/数量|加入购物车/);
        expect(rows.价格).toBeUndefined();
    });

    it('uses actual DOM options before section text', async () => {
        const rows = await detail({
            html: '<div class="mainTitle--a">商品</div><div class="valueItem--a">红</div><div class="valueItem--b">蓝</div>',
            text: '颜色分类\n数量\n1',
        });
        expect(rows.可选规格).toBe('红 | 蓝');
    });

    it('keeps multiple short option lines inside their section', async () => {
        const rows = await detail({ text: '颜色分类\n红\n蓝\n尺码：M\nL\n配送至 上海\n其他商品' });
        expect(rows.可选规格).toBe('颜色分类: 红, 蓝 | 尺码: M, L');
    });

    it.each([
        { res: { item: { itemId: '124', title: '错页' } } },
        { res: listing(), url: 'https://item.taobao.com/item.htm?id=456' },
        { res: listing(), url: 'https://item.taobao.com/item.htm?id=123&id=456' },
        { url: 'https://www.taobao.com/' },
        { html: '<title>淘宝</title>', text: '颜色分类\n数量\n1' },
    ])('refuses a stale or unreadable page', async options => {
        await expect(detail(options)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });
});

describe('Taobao SKU table', () => {
    it('joins every real SKU by ID, keeping zero, false and missing values distinct', async () => {
        const res = listing();
        const rows = await fixture({ res })('sku');
        expect(rows).toHaveLength(21);
        expect(rows[1]).toEqual({
            item_id: '123', sku_id: '102', spec: '型号: 外径26*内径20*厚3mm',
            price: '14.85', sub_price: '14.35', stock: 0, saleable: false,
        });
        expect(rows[20]).toMatchObject({ sku_id: '121', price: '19.8', sub_price: null, stock: 200, saleable: null });
    });

    it('matches multi-dimensional valueMap paths and preserves reported price precision', async () => {
        const res = listing();
        res.skuBase.props.push({ pid: '8', name: '颜色', valueMap: { 1: { name: '银色' } } });
        res.skuBase.skus = [{ skuId: '201', propPath: '7:1;8:1' }];
        res.skuCore.sku2info = { 201: { price: { priceText: '9999' }, subPrice: { priceText: '8414.16' }, saleable: true } };
        const rows = await fixture({ res })('sku');
        expect(rows).toEqual([expect.objectContaining({
            sku_id: '201', spec: '型号: 外径25*内径20*厚3mm / 颜色: 银色',
            price: '9999', sub_price: '8414.16', stock: null, saleable: true,
        })]);
    });

    it('does not leak ambiguous Tmall prices through the SKU table', async () => {
        const res = listing();
        delete res.componentsVO.priceVO.extraPrice;
        const rows = await fixture({ res, url: 'https://detail.tmall.com/item.htm?id=123' })('sku');
        expect(rows[1]).toMatchObject({ price: null, sub_price: null, stock: 0 });
    });

    it('distinguishes a verified empty table from unavailable, incomplete or unresolvable variants', async () => {
        const res = listing();
        delete res.skuCore.sku2info[102];
        await expect(fixture({ res })('sku')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        res.skuBase.skus = [{ skuId: '101', propPath: '7:1;9:5' }];
        await expect(fixture({ res })('sku')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        await expect(fixture()('sku')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        res.skuBase.skus = [];
        res.skuCore.sku2info = { 0: { quantity: 1 } };
        await expect(fixture({ res })('sku')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        res.skuBase.props = [];
        await expect(fixture({ res })('sku')).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    });

    it.each(['detail', 'sku'])('stops %s at verification even when a product is cached', async name => {
        await expect(fixture({ res: listing(), html: '<title>CAPTCHA Verification</title>' })(name))
            .rejects.toMatchObject({ code: 'SECURITY_BLOCK' });
    });
});
