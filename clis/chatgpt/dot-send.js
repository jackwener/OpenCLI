import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
    CHATGPT_DOMAIN,
    requireNonEmptyPrompt,
} from './utils.js';
import { CHATGPT_DOTS_URL, openChatGPTDot, sendDotMessage } from './dot-helpers.js';

export const dotSendCommand = cli({
    site: 'chatgpt',
    name: 'dot-send',
    access: 'write',
    description: 'Send a message to your ChatGPT dot without waiting for the reply',
    domain: CHATGPT_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [
        { name: 'prompt', positional: true, required: true, help: 'Message to send' },
    ],
    columns: ['Status', 'Dot', 'InjectedText'],
    example: 'opencli chatgpt dot-send "What needs my decision today?"',
    func: async (page, kwargs) => {
        const prompt = requireNonEmptyPrompt(kwargs.prompt, 'chatgpt dot-send');
        const thread = await openChatGPTDot(page, 'chatgpt dot-send');
        const sent = await sendDotMessage(page, prompt);
        if (!sent) {
            throw new CommandExecutionError(
                'Failed to send message to your ChatGPT dot',
                `Open ${CHATGPT_DOTS_URL} and verify the composer is ready.`,
            );
        }
        return [{ Status: 'Success', Dot: thread.dotName, InjectedText: prompt }];
    },
});
