import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
    CHATGPT_DOMAIN,
    prepareChatGPTPromptTarget,
    requireNonEmptyPrompt,
    sendChatGPTMessage,
} from './utils.js';

export const sendCommand = cli({
    site: 'chatgpt',
    name: 'send',
    access: 'write',
    description: 'Send a prompt to ChatGPT web without waiting for the response',
    domain: CHATGPT_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [
        { name: 'prompt', positional: true, required: true, help: 'Prompt to send' },
        { name: 'new', type: 'boolean', default: false, help: 'Start a new chat before sending' },
        { name: 'conversation', valueRequired: true, help: 'Continue an existing ChatGPT conversation ID or /c/<id> URL' },
        { name: 'project', valueRequired: true, help: 'Start a new chat inside a ChatGPT project ID or /g/g-p-<id> URL' },
    ],
    columns: ['Status', 'InjectedText', 'conversation_id', 'conversation_url'],
    func: async (page, kwargs) => {
        const prompt = requireNonEmptyPrompt(kwargs.prompt, 'chatgpt send');

        const route = await prepareChatGPTPromptTarget(page, kwargs, 'send');
        const sent = await sendChatGPTMessage(page, prompt, route);
        if (!sent) throw new CommandExecutionError('ChatGPT did not submit the prompt. Check the composer and conversation.');
        const { conversationId, conversationUrl } = sent;
        return [{ Status: 'Success', InjectedText: prompt, conversation_id: conversationId, conversation_url: conversationUrl }];
    },
});
