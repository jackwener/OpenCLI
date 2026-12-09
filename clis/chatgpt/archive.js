import { cli, Strategy } from '@jackwener/opencli/registry';
import { conversationTargetArg, manageConversation } from './conversation-management.js';
import { CHATGPT_DOMAIN } from './utils.js';

export const archiveCommand = cli({
    site: 'chatgpt',
    name: 'archive',
    access: 'write',
    description: 'Archive a ChatGPT conversation by exact ID or URL',
    domain: CHATGPT_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [conversationTargetArg],
    columns: ['Id', 'Archived', 'Url'],
    func: async (page, args) => manageConversation(page, 'archive', args),
});
