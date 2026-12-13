import { cli, Strategy } from '@jackwener/opencli/registry';
import { readTaobaoProduct } from './product.js';

cli({
    site: 'taobao',
    name: 'sku',
    access: 'read',
    description: '淘宝商品规格、价格与库存',
    domain: 'item.taobao.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'id', positional: true, required: true, help: '商品 ID' },
    ],
    columns: ['item_id', 'sku_id', 'spec', 'price', 'sub_price', 'stock', 'saleable'],
    navigateBefore: false,
    func: (page, kwargs) => readTaobaoProduct(page, kwargs.id, 'sku'),
});
