import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
    CHATGPT_DOMAIN,
    requireNonEmptyPrompt,
} from './utils.js';
import { CHATGPT_DOTS_URL, openChatGPTDot, readDotTranscript, sendDotMessage } from './dot-helpers.js';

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
    columns: ['status', 'dot', 'url', 'injected_text'],
    example: 'opencli chatgpt dot-send "What needs my decision today?"',
    func: async (page, kwargs) => {
        const prompt = requireNonEmptyPrompt(kwargs.prompt, 'chatgpt dot-send');
        const thread = await openChatGPTDot(page, 'chatgpt dot-send');
        const baselineIds = new Set((await readDotTranscript(page, { textOnly: true })).map((message) => message.Id));
        const sentMessageId = await sendDotMessage(page, prompt, baselineIds);
        if (!sentMessageId) {
            throw new CommandExecutionError(
                'Failed to send message to your ChatGPT dot',
                `Open ${CHATGPT_DOTS_URL} and verify the composer is ready.`,
            );
        }
        return [{ status: 'Success', dot: thread.dotName, url: thread.url, injected_text: prompt }];
    },
});
