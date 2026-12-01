import { cli, Strategy } from '@jackwener/opencli/registry';
import { conversationTargetArg, manageConversation } from './conversation-management.js';
import { CHATGPT_DOMAIN } from './utils.js';

export const renameCommand = cli({
    site: 'chatgpt',
    name: 'rename',
    access: 'write',
    description: 'Rename a ChatGPT conversation by exact ID or URL',
    domain: CHATGPT_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [
        conversationTargetArg,
        { name: 'title', positional: true, required: true, help: 'New conversation title' },
    ],
    columns: ['Id', 'Title', 'Url'],
    func: async (page, args) => manageConversation(page, 'rename', args),
});
