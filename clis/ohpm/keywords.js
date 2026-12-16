// ohpm keywords — current hot search terms shown on the OHPM home page.
import { cli, Strategy } from '@jackwener/opencli/registry';
import { hotKeywords, normalizeText } from './utils.js';

cli({
    site: 'ohpm',
    name: 'keywords',
    access: 'read',
    description: 'List hot OHPM search keywords',
    domain: 'ohpm.openharmony.cn',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [],
    columns: ['rank', 'keyword'],
    func: async () => {
        const list = await hotKeywords();
        return list.map((keyword, i) => ({
            rank: i + 1,
            keyword: normalizeText(keyword),
        }));
    },
});
