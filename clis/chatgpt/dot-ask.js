import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
    CHATGPT_DOMAIN,
    normalizeBooleanFlag,
    requireNonEmptyPrompt,
    requireNonNegativeInt,
    requirePositiveInt,
} from './utils.js';
import {
    CHATGPT_DOTS_URL,
    formatDotText,
    getDotMessages,
    openChatGPTDot,
    readDotTranscript,
    sendDotMessage,
    waitForDotReply,
} from './dot-helpers.js';

export const dotAskCommand = cli({
    site: 'chatgpt',
    name: 'dot-ask',
    access: 'write',
    description: 'Send a message to your ChatGPT dot and wait for its reply',
    domain: CHATGPT_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [
        { name: 'prompt', positional: true, required: true, help: 'Message to send' },
        { name: 'timeout', type: 'int', default: 300, help: 'Max seconds to wait for the dot reply' },
        { name: 'stable', type: 'int', default: 10, help: 'Seconds the transcript must stay unchanged after the dot replies' },
        { name: 'markdown', type: 'boolean', default: false, help: 'Emit the dot reply as markdown' },
    ],
    columns: ['dot', 'url', 'response'],
    example: 'opencli chatgpt dot-ask "What is blocked right now?" --timeout 600',
    func: async (page, kwargs) => {
        const prompt = requireNonEmptyPrompt(kwargs.prompt, 'chatgpt dot-ask');
        const timeout = requirePositiveInt(
            Number(kwargs.timeout ?? 300),
            'chatgpt dot-ask --timeout',
            'Example: opencli chatgpt dot-ask "What is blocked right now?" --timeout 600',
        );
        const stableSeconds = requireNonNegativeInt(
            Number(kwargs.stable ?? 10),
            'chatgpt dot-ask --stable',
            'Example: opencli chatgpt dot-ask "What is blocked right now?" --stable 10',
        );
        const wantMarkdown = normalizeBooleanFlag(kwargs.markdown, false);

        const thread = await openChatGPTDot(page, 'chatgpt dot-ask');
        const baseline = await readDotTranscript(page, { textOnly: true });
        const baselineIds = new Set(baseline.map((message) => message.Id));
        const sentMessageId = await sendDotMessage(page, prompt, baselineIds);
        if (!sentMessageId) {
            throw new CommandExecutionError(
                'Failed to send message to your ChatGPT dot',
                `Open ${CHATGPT_DOTS_URL} and verify the composer is ready.`,
            );
        }

        const reply = await waitForDotReply(page, { baselineIds, sentMessageId, timeoutSeconds: timeout, stableSeconds });
        const replyIds = new Set(reply.map((message) => message.Id));
        const withHtml = wantMarkdown
            ? (await getDotMessages(page, { wantHtml: true })).filter((message) => replyIds.has(message.Id))
            : [];
        // The reply rows can scroll out of the rendered window; the text read during the wait still covers them.
        const rendered = withHtml.length ? withHtml : reply;
        return [{
            dot: thread.dotName,
            url: thread.url,
            response: rendered.map((message) => formatDotText(message, wantMarkdown)).join('\n\n'),
        }];
    },
});
