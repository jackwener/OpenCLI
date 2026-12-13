import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import './add-cart.js';

const doms = [];
afterEach(() => { for (const dom of doms.splice(0)) dom.window.close(); });

function fixture({ stalled = false, itemId = '123', cart = '加入购物车' } = {}) {
    const dom = new JSDOM(`<div class="skuItem--shared">
        <div class="skuItemClipX--group"><span class="valueItem--a selected">蓝色</span><span class="valueItem--b">红色</span></div>
        <div class="skuItemClipX--group"><span class="valueItem--c">XXL</span><span class="valueItem--d">XL</span></div>
        </div><span class="priceText--current">¥10</span><button>${cart}</button>`,
        { url: 'https://item.taobao.com/item.htm?id=' + itemId, runScripts: 'outside-only' });
    doms.push(dom);
    const { document } = dom.window;
    dom.window.Element.prototype.getBoundingClientRect = () => ({ width: 100, height: 30 });
    const clicks = [];
    document.body.addEventListener('click', ({ target }) => {
        clicks.push(target.textContent);
        if (target.matches('button')) {
            document.body.insertAdjacentHTML('beforeend', '<div role="status">成功加入购物车</div>');
        } else if (!stalled) {
            target.parentElement.querySelector('.selected')?.classList.remove('selected');
            target.classList.add('selected');
            // Replace all option nodes, just as the site does on every change.
            const panel = document.querySelector('.skuItem--shared');
            panel.replaceWith(panel.cloneNode(true));
            document.querySelector('.priceText--current').textContent = '¥25';
        }
    });
    const page = {
        goto: vi.fn(), wait: vi.fn(),
        evaluate: async script => script.startsWith('location.href =') ? undefined : dom.window.eval(script),
        evaluateOnce: async script => dom.window.eval(script),
    };
    const run = (spec, preview = false) => getRegistry().get('taobao/add-cart').func(page, { id: '123', spec, 'dry-run': preview });
    return { run, clicks, document };
}

describe('Taobao cart SKU selection', () => {
    it('re-queries after replacing the whole panel and reads the final selection and price', async () => {
        const { run, clicks } = fixture();
        expect(await run('红色 XL')).toMatchObject([{ selected_spec: '红色 | XL', price: '¥25' }]);
        expect(clicks).toEqual(['红色', 'XL', '加入购物车']);
    });
    it.each(['红色 无此规格', '红色 L', '红色 XL XXL'])('rejects unmatched or ambiguous specifications before acting (%s)', async spec => {
        const { run, clicks } = fixture();
        await expect(run(spec)).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(clicks).toEqual([]);
    });
    it('does not substitute an enabled size when the exact one is disabled', async () => {
        const { run, clicks, document } = fixture();
        document.querySelector('.valueItem--d').setAttribute('aria-disabled', 'true');
        await expect(run('红色 XL')).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(clicks).toEqual([]);
    });
    it('checks requested options in a dry run without clicking', async () => {
        const { run, clicks } = fixture();
        await expect(run('红色 XL', true)).resolves.toMatchObject([{ status: 'dry-run', selected_spec: '红色 | XL' }]);
        await expect(run('missing', true)).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(clicks).toEqual([]);
    });
    it('never repeats a stalled selection or advances to cart with an unconfirmed variant', async () => {
        const { run, clicks } = fixture({ stalled: true });
        await expect(run('红色 XL')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(clicks).toEqual(['红色']);
    });
    it('does not act on a different listing', async () => {
        const { run, clicks } = fixture({ itemId: '456' });
        await expect(run('红色 XL')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(clicks).toEqual([]);
    });
});
