import { cli, Strategy } from '@jackwener/opencli/registry';
import { conversationTargetArg, conversationTimeoutArg, manageConversation } from './conversation-management.js';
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
    args: [conversationTargetArg, conversationTimeoutArg],
    columns: ['conversation_id', 'archived', 'conversation_url'],
    func: async (page, args) => manageConversation(page, 'archive', args),
});
