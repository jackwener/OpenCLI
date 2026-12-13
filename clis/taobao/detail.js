import { cli, Strategy } from '@jackwener/opencli/registry';
import { readTaobaoProduct } from './product.js';

cli({
    site: 'taobao',
    name: 'detail',
    access: 'read',
    description: '淘宝商品详情',
    domain: 'item.taobao.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'id', positional: true, required: true, help: '商品 ID' },
    ],
    columns: ['field', 'value'],
    navigateBefore: false,
    func: (page, kwargs) => readTaobaoProduct(page, kwargs.id, 'detail'),
});
