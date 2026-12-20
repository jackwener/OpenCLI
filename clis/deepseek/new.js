import { cli, Strategy } from '@jackwener/opencli/registry';
import { DEEPSEEK_DOMAIN, ensureFreshConversation } from './utils.js';

export const newCommand = cli({
    site: 'deepseek',
    name: 'new',
    access: 'write',
    description: 'Start a new conversation in DeepSeek',
    domain: DEEPSEEK_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [],
    columns: ['Status'],

    func: async (page) => {
        await ensureFreshConversation(page);
        return [{ Status: 'New chat started' }];
    },
});
