import { cli, Strategy } from '@jackwener/opencli/registry';
import { addTaobaoCartOnce } from './cart-action.js';
import { openTaobaoProduct } from './product.js';

cli({
    site: 'taobao',
    name: 'add-cart',
    access: 'write',
    description: '淘宝加入购物车',
    domain: 'item.taobao.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'id', positional: true, required: true, help: '商品 ID' },
        { name: 'spec', help: '规格关键词（如 "180度" "红色 XL"），多个规格用空格分隔，模糊匹配' },
        { name: 'dry-run', type: 'bool', default: false, help: '仅预览，不实际加入购物车' },
    ],
    columns: ['status', 'title', 'price', 'selected_spec', 'item_id'],
    navigateBefore: false,
    func: async (page, kwargs) => {
        const itemId = await openTaobaoProduct(page, kwargs.id);
        const keywords = String(kwargs.spec ?? '').split(/\s+/).filter(Boolean);
        const preview = Boolean(kwargs['dry-run']);
        const result = await addTaobaoCartOnce(page, itemId, keywords, preview);
        return [{
            status: preview ? 'dry-run' : '✓ 已加入购物车',
            title: result.title,
            price: result.price,
            selected_spec: result.selected.join(' | ') || '(未选择)',
            item_id: itemId,
        }];
    },
});
