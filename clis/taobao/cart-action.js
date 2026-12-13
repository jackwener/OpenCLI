import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { taobaoPageState, requireTaobaoPageState } from './page-state.js';

function visible(node) {
    if (!(node instanceof Element) || node.closest('[hidden], [aria-hidden="true"]')) return false;
    for (let parent = node; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) === 0) return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
}

function successNodes() {
    return Array.from(document.querySelectorAll('div, span, p, [role="alert"], [role="status"]'))
        .filter(node => visible(node) && /^(?:成功加入购物车|已加入购物车|商品已成功加入购物车)[！!。\s]*$/.test((node.textContent || '').trim()));
}

// Resolve all dimensions before clicking. The site replaces the whole panel
// on each change, so no element reference may survive a single step.
function prepareSku(keywords, previous, preview, visible) {
    const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
    const groups = new Map();
    for (const node of document.querySelectorAll('[class*="valueItem--"]')) {
        if (!visible(node)) continue;
        const group = node.closest('[class*="skuItemClipX--"], [class*="prop--"]')
            || node.closest('[class*="skuItem--"]') || node.parentElement;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push({
            node, group, label: clean(node.textContent || node.getAttribute('title')),
            disabled: !!node.closest('[aria-disabled="true"], [disabled]') || /(?:^|[\s_-])(?:disabled|gray)(?:[\s_-]|$)/i.test(node.className),
            selected: node.matches('[aria-checked="true"], [aria-selected="true"]')
                || /(?:^|[\s_-])(?:isSelected|selected|active|checked)(?:[\s_-]|$)/i.test(node.className),
        });
    }
    const product = window.__ICE_APP_CONTEXT__?.loaderData?.home?.data?.res;
    const dimensions = product?.skuBase?.props;
    if (Array.isArray(dimensions) && dimensions.length > groups.size) return { result: 'incomplete' };
    const options = Array.from(groups.values()).flat();
    const invalid = { result: 'spec', options: options.map(item => item.label).filter(Boolean) };
    const targets = new Map();
    for (const keyword of keywords) {
        const exact = options.filter(item => item.label === keyword);
        const matches = exact.length ? exact : options.filter(item => item.label.includes(keyword));
        if (matches.length !== 1 || matches[0].disabled) return invalid;
        const choice = matches[0];
        if (targets.has(choice.group) && targets.get(choice.group) !== choice) return invalid;
        targets.set(choice.group, choice);
    }
    const choices = [];
    for (const [group, items] of groups) {
        const enabled = items.filter(item => !item.disabled);
        const selected = enabled.filter(item => item.selected);
        if (selected.length > 1) return invalid;
        const choice = targets.get(group) || selected[0] || (enabled.length === 1 && enabled[0]);
        if (!choice?.label) return invalid;
        choices.push(choice);
    }
    const labels = choices.map(item => item.label);
    const next = choices.findIndex(item => !item.selected);
    if (previous && (JSON.stringify(labels) !== JSON.stringify(previous.labels)
        || (next >= 0 && next <= previous.index))) return { result: 'stalled' };
    if (next >= 0 && !preview) {
        choices[next].node.click();
        return { result: 'changed', index: next, labels };
    }
    const title = clean(document.querySelector('[class*="mainTitle--"]')?.textContent || document.title.split('-')[0]);
    const prices = Array.from(document.querySelectorAll('[class*="priceText--"]')).filter(visible);
    const amount = prices.length === 1 && next < 0 && location.hostname === 'item.taobao.com' && product?.seller?.sellerType !== 'B'
        ? clean(prices[0].textContent).match(/^[￥¥]?\s*(\d+(?:\.\d{1,2})?)$/)?.[1] : null;
    return { selected: labels, title: title.slice(0, 80), price: amount ? '¥' + amount : '' };
}

export async function addTaobaoCartOnce(page, itemId, keywords = [], preview = false) {
    if (!preview && typeof page.evaluateOnce !== 'function') throw new CommandExecutionError('Adding to cart requires evaluateOnce support.');
    const stateScript = `(${taobaoPageState.toString()})(${JSON.stringify(itemId)})`;
    let previous = null;
    let result;
    for (;;) {
        const script = `(() => {
        const state = ${stateScript};
        if (state !== 'ok') return { state };
        const visible = ${visible.toString()};
        const successNodes = ${successNodes.toString()};
        const summary = (${prepareSku.toString()})(${JSON.stringify(keywords)}, ${JSON.stringify(previous)}, ${preview}, visible);
        if (summary.result || ${preview}) return { state, ...summary };
        const candidates = new Set();
        const enabled = node => visible(node) && !node.closest('[disabled], [aria-disabled="true"]') && !/(?:disabled|gray)/i.test(node.className || '');
        const allowCart = button => enabled(button)
            && !/购买|结算/.test((button.textContent || '') + (button.getAttribute('aria-label') || ''));
        for (const node of document.querySelectorAll('button, [role="button"], a, div, span')) {
            if (![node.textContent, node.getAttribute('aria-label')].some(label => /^加入\\s*购物车$/.test((label || '').trim())) || !enabled(node)) continue;
            const button = node.closest('button, [role="button"], [class*="btnItem--"]') || node;
            if (allowCart(button)) candidates.add(button);
        }
        for (const icon of document.querySelectorAll('[class*="btnItem--"] i[class*="jiarugouwuche"]')) {
            const button = icon.closest('[class*="btnItem--"]');
            if (allowCart(button)) candidates.add(button);
        }
        // Collapse text wrappers around the same control, never separate buttons.
        const buttons = Array.from(candidates).filter(node => !Array.from(candidates).some(other => other !== node && node.contains(other)));
        if (buttons.length !== 1) return { state, result: buttons.length ? 'ambiguous' : 'missing' };
        window.__opencliCartSuccessBefore = new WeakSet(successNodes());
        buttons[0].click();
        return { state, result: 'clicked', ...summary };
    })()`;
        result = preview ? await page.evaluate(script) : await page.evaluateOnce(script);
        requireTaobaoPageState(typeof result === 'string' ? result : result?.state);
        if (result?.result === 'spec') throw new ArgumentError(
            'Taobao specification is unavailable, ambiguous or incomplete.',
            'Use --spec with one unique option per dimension. Available labels: ' + result.options.join(' / '));
        if (result?.result === 'incomplete') throw new CommandExecutionError(
            'Taobao product options have not finished loading. No cart action was sent.', 'Check the product page and the available variants with taobao sku.');
        if (result?.result === 'stalled') throw new CommandExecutionError(
            'Taobao did not confirm the selected specifications. No cart action was sent.', 'Review the available variants with taobao sku.');
        if (result?.result !== 'changed') break;
        // A confirmed step strictly advances the dimension index and the
        // list of target labels stays fixed, bounding clicks by its length.
        previous = result;
        await page.wait(0.9);
    }
    if (preview && Array.isArray(result?.selected)) return result;
    if (result?.result !== 'clicked') throw new CommandExecutionError(`Taobao add-to-cart button is ${result?.result === 'ambiguous' ? 'ambiguous' : 'missing or disabled'}. No add-to-cart click was sent.`);
    try {
        for (let i = 0; i < 10; i++) {
            await page.wait(0.5);
            const status = await page.evaluate(`(() => {
                const state = ${stateScript};
                if (state !== 'ok') return { state };
                const visible = ${visible.toString()};
                const successNodes = ${successNodes.toString()};
                const before = window.__opencliCartSuccessBefore;
                if (!before) return { state, result: 'unknown' };
                if (successNodes().some(node => !before.has(node))) return { state, result: 'success' };
                const needsSpec = Array.from(document.querySelectorAll('[role="alert"], [role="dialog"], [class*="toast"], [class*="Toast"]')).some(node => visible(node) && /请选择|请先选择/.test(node.textContent || ''));
                return { state, result: needsSpec ? 'need_spec' : 'unknown' };
            })()`);
            requireTaobaoPageState(status?.state);
            if (status.result === 'success') return result;
            if (status.result === 'need_spec') throw new ArgumentError('Taobao requires additional product specifications.');
        }
        throw new CommandExecutionError('Taobao add-to-cart outcome could not be confirmed.', 'Check your cart before retrying to avoid adding the item twice.');
    } finally {
        await page.evaluate('delete window.__opencliCartSuccessBefore').catch(() => {});
    }
}
