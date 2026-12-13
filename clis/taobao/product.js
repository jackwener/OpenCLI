import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { normalizeNumericId } from '../_shared/common.js';
import { requireTaobaoPageState, taobaoPageState } from './page-state.js';

// Runs in the page. Project only product fields, never the full hydration state
// (which may include a delivery address) or a link carrying session parameters.
function productSnapshot(itemId, mode, state) {
    if (state !== 'ok') return state;
    const url = new URL(location.href);
    const tmall = url.hostname === 'detail.tmall.com';
    if ((!tmall && url.hostname !== 'item.taobao.com') || url.pathname !== '/item.htm'
        || url.searchParams.getAll('id').length !== 1 || url.searchParams.get('id') !== itemId) return { error: 'identity' };
    const res = window.__ICE_APP_CONTEXT__?.loaderData?.home?.data?.res;
    if (res && String(res.item?.itemId) !== itemId) return { error: 'identity' };

    const clean = value => typeof value === 'string' || typeof value === 'number'
        ? String(value).replace(/\s+/g, ' ').trim() : '';
    const amount = node => {
        const text = clean(node?.priceText);
        return /^\d+(?:\.\d+)?$/.test(text) ? text : null;
    };
    const components = res?.componentsVO;
    const { price, extraPrice } = components?.priceVO ?? {};
    // For Tmall a missing estimate can mean either no coupon or a substituted
    // anchor. Its numeric value cannot distinguish the two cases.
    const unverified = (tmall || res?.seller?.sellerType === 'B') && !amount(extraPrice);
    const base = res?.skuBase;
    const props = Array.isArray(base?.props) ? base.props : [];
    const options = new Map();
    const dimensions = [];
    for (const prop of props) {
        const label = clean(prop?.name);
        const values = Array.isArray(prop?.values) && prop.values.length
            ? prop.values.map(value => [value?.vid, value])
            : Object.entries(prop?.valueMap ?? {});
        const names = [];
        for (const [vid, value] of values) {
            const name = clean(value?.name);
            if (!name) continue;
            names.push(name);
            if (prop.pid != null && vid != null) options.set(`${prop.pid}:${vid}`, label ? `${label}: ${name}` : name);
        }
        if (names.length) dimensions.push((label ? label + ': ' : '') + names.join(', '));
    }

    if (mode === 'sku') {
        const info = res?.skuCore?.sku2info;
        if (!Array.isArray(base?.skus) || !info || typeof info !== 'object' || Array.isArray(info)) return { error: 'sku' };
        const rows = [];
        const ids = new Set();
        for (const sku of base.skus) {
            const id = clean(sku?.skuId);
            if (id === '0') continue; // Listing summary, never a purchasable variant.
            const entry = info[id];
            if (!/^\d+$/.test(id) || ids.has(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) return { error: 'sku' };
            ids.add(id);
            const path = clean(sku.propPath).split(';').filter(Boolean);
            if (path.length !== props.length || path.some(key => !options.has(key))
                || new Set(path.map(key => key.split(':')[0])).size !== path.length) return { error: 'sku' };
            const stock = /^\d+$/.test(clean(entry.quantity)) ? Number(entry.quantity) : null;
            rows.push({
                item_id: itemId, sku_id: id,
                spec: path.map(key => options.get(key)).join(' / ') || null,
                price: unverified ? null : amount(entry.price),
                sub_price: unverified ? null : amount(entry.subPrice),
                stock: Number.isSafeInteger(stock) ? stock : null,
                saleable: typeof entry.saleable === 'boolean' ? entry.saleable : null,
            });
        }
        if ((!rows.length && props.length) || Object.keys(info).some(key => key !== '0' && !ids.has(key))) return { error: 'sku' };
        return { rows };
    }

    const text = document.body?.innerText || '';
    if (!dimensions.length) {
        const nodes = document.querySelectorAll('[class*="valueItem--"]');
        for (const node of nodes) {
            const name = clean(node.innerText ?? node.textContent);
            if (name) dimensions.push(name);
        }
    }
    if (!dimensions.length) {
        // Only expand a multi-line block when we can identify its end.
        const lines = text.split(/\r?\n/).map(clean);
        const label = /^(颜色分类|规格|型号|套餐|净含量|尺码|口味)(?:\s*[:：]\s*|\s+|$)(.*)$/;
        const boundary = /^(?:$|数量|配送|送至|收货|运费|服务|发货地|加入购物车|立即购买|评价|[¥￥])|[：:]/;
        for (const [i, line] of lines.entries()) {
            const match = line.match(label);
            if (!match) continue;
            let end = i + 1;
            while (end < lines.length && !label.test(lines[end]) && !boundary.test(lines[end])) end++;
            const values = [match[2], ...lines.slice(i + 1, end)].filter(Boolean);
            if (values.length) dimensions.push(match[1] + ': ' + (end === lines.length ? values[0] : values.join(', ')));
        }
    }
    const productTitle = clean(res?.item?.title) || clean(document.querySelector('[class*="mainTitle--"]')?.textContent);
    if (!productTitle && !dimensions.length) return { error: 'product' };
    const title = productTitle || clean(document.title.replace(/\s*[-_]\s*(?:淘宝|天猫).*$/, ''));
    if (!title) return { error: 'product' };
    const rows = [];
    const add = (field, value) => {
        const normalized = clean(value);
        if (normalized) rows.push({ field, value: normalized });
    };
    add('商品名称', title);
    if (unverified) {
        add('价格状态', '天猫页面价格未核实');
    } else {
        if (amount(price)) add('价格', '¥' + amount(price) + clean(price.priceDesc));
        if (amount(extraPrice)) add('预估到手价', clean(extraPrice.priceTitle) + ' ¥' + amount(extraPrice) + clean(extraPrice.priceDesc));
    }
    add('销量', res?.item?.vagueSellCount ?? text.match(/\d+万?\+?\s*人付款|月销\s*\d+万?\+?/)?.[0]);
    add('评价数', components?.rateVO?.totalCount ?? text.match(/(?:累计评价|评价[（(])\s*(\d+万?\+?)/)?.[1]);
    add('店铺评分', text.match(/\d+\.\d\s*(?:分|描述|物流|服务)/)?.[0]);
    add('店铺', res?.seller?.shopName || text.match(/[\u4e00-\u9fa5A-Za-z0-9]{2,15}(?:旗舰店|专卖店|企业店|专营店)/)?.[0]);
    add('发货地', components?.deliveryVO?.deliveryFromAddr || text.match(/发货地[：:]*\s*([\u4e00-\u9fa5]{2,10})/)?.[1]
        || text.match(/([\u4e00-\u9fa5]{2,4}(?:省|市))\s*发货/)?.[1]);
    add('可选规格', dimensions.join(' | '));
    add('ID', itemId);
    add('链接', `${url.origin}/item.htm?id=${itemId}`);
    return { rows };
}

export async function readTaobaoProduct(page, id, mode) {
    const itemId = normalizeNumericId(id, 'id', '827563850178');
    await page.goto('https://www.taobao.com');
    await page.wait(2);
    await page.evaluate(`location.href = ${JSON.stringify(`https://item.taobao.com/item.htm?id=${itemId}`)}`);
    await page.wait(6);
    const result = await page.evaluate(
        `(${productSnapshot.toString()})(${JSON.stringify(itemId)}, ${JSON.stringify(mode)}, (${taobaoPageState.toString()})())`,
    );
    if (typeof result === 'string') requireTaobaoPageState(result);
    if (result?.error === 'identity') {
        throw new CommandExecutionError('Taobao opened a different product or page.', 'Check the item ID and the page in your browser.');
    }
    if (!Array.isArray(result?.rows) || (mode === 'detail' && !result.rows.length)) {
        throw new CommandExecutionError(`Could not read the Taobao ${mode} data.`,
            'Check that the item has loaded. If it is visible, report the changed product layout.');
    }
    if (!result.rows.length) throw new EmptyResultError('taobao sku', 'This item lists no separate SKU. Use taobao detail for its summary.');
    return result.rows;
}
