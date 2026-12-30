import { cli, Strategy } from '@jackwener/opencli/registry';
import { CHOTOT_DOMAIN, loadCategories } from './utils.js';

cli({
    site: 'chotot',
    name: 'categories',
    access: 'read',
    description: 'List Chợ Tốt categories and subcategories with their IDs',
    domain: CHOTOT_DOMAIN,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [],
    columns: ['id', 'name', 'parent_id'],
    func: async () => loadCategories(),
});
