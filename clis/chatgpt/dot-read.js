import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';
import {
    CHATGPT_DOMAIN,
    normalizeBooleanFlag,
    requirePositiveInt,
} from './utils.js';
import { CHATGPT_DOTS_URL, formatDotText, openChatGPTDot, readDotTranscript } from './dot-helpers.js';

export const dotReadCommand = cli({
    site: 'chatgpt',
    name: 'dot-read',
    access: 'read',
    description: 'Read the latest messages in your ChatGPT dot conversation',
    domain: CHATGPT_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [
        { name: 'limit', type: 'int', default: 20, help: 'Max messages to return, oldest first' },
        { name: 'markdown', type: 'boolean', default: false, help: 'Emit dot messages as markdown' },
    ],
    columns: ['index', 'role', 'time', 'text'],
    example: 'opencli chatgpt dot-read --limit 10',
    func: async (page, kwargs) => {
        const limit = requirePositiveInt(
            Number(kwargs.limit ?? 20),
            'chatgpt dot-read --limit',
            'Example: opencli chatgpt dot-read --limit 10',
        );
        const wantMarkdown = normalizeBooleanFlag(kwargs.markdown, false);
        await openChatGPTDot(page, 'chatgpt dot-read');
        const messages = await readDotTranscript(page, { wantHtml: wantMarkdown });
        if (!messages.length) {
            throw new EmptyResultError('chatgpt dot-read', `Your dot conversation at ${CHATGPT_DOTS_URL} has no messages yet.`);
        }
        // Number the returned messages from 1: how many older messages ChatGPT has rendered changes between runs.
        return messages.slice(-limit).map((message, index) => ({
            index: index + 1,
            role: message.Role,
            time: message.Time,
            text: formatDotText(message, wantMarkdown),
        }));
    },
});
