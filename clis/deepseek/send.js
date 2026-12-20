import { cli, Strategy } from '@jackwener/opencli/registry';
import { DEEPSEEK_DOMAIN, TEXTAREA_SELECTOR, guardDeepSeekDraft, parseDeepSeekConversationId } from './utils.js';
import { submitPrompt, validatePrompt } from './submission.js';

export const sendCommand = cli({
    site: 'deepseek',
    name: 'send',
    access: 'write',
    description: 'Send a prompt to a specific DeepSeek conversation by ID, without waiting for a response',
    domain: DEEPSEEK_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [
        { name: 'id', required: true, positional: true, help: 'Conversation ID (UUID) or full /a/chat/s/<id> URL' },
        { name: 'prompt', required: true, positional: true, help: 'Prompt to send' },
        { name: 'timeout', type: 'int', required: false, default: 60, help: 'Max seconds for the overall command (default: 60)' },
    ],
    columns: ['Status', 'InjectedText'],
    func: async (page, kwargs) => {
        const id = parseDeepSeekConversationId(kwargs.id);
        const prompt = kwargs.prompt;

        validatePrompt(prompt, kwargs.timeout ?? 60);
        const route = '/a/chat/s/' + id;
        await guardDeepSeekDraft(page);
        await page.goto('https://' + DEEPSEEK_DOMAIN + route);
        await page.wait({ selector: TEXTAREA_SELECTOR, timeout: 10 });
        await submitPrompt(page, prompt, route);
        return [{ Status: 'Success', InjectedText: prompt }];
    },
});
