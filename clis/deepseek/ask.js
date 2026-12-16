import { cli, Strategy } from '@jackwener/opencli/registry';
import { CliError, CommandExecutionError, EXIT_CODES, TimeoutError } from '@jackwener/opencli/errors';
import {
    DEEPSEEK_DOMAIN, ensureOnDeepSeek, ensureFreshConversation, selectModel, setFeature,
    sendMessage, sendWithFile, getBubbleCount, waitForResponse, parseBoolFlag, withRetry,
    pickResumeUrl, TEXTAREA_SELECTOR,
} from './utils.js';

export const askCommand = cli({
    site: 'deepseek',
    name: 'ask',
    access: 'write',
    description: 'Send a prompt to DeepSeek and get the response',
    domain: DEEPSEEK_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    siteSession: 'persistent',
    navigateBefore: false,
    args: [
        { name: 'prompt', positional: true, required: true, help: 'Prompt to send' },
        { name: 'timeout', type: 'int', default: 120, help: 'Max seconds to wait for response' },
        { name: 'new', type: 'boolean', default: false, help: 'Start a new chat before sending' },
        { name: 'model', choices: ['instant', 'expert', 'vision'], help: 'Explicitly select a model; omitted uses the current DeepSeek model' },
        { name: 'think', type: 'boolean', default: false, help: 'Enable DeepThink mode' },
        { name: 'search', type: 'boolean', default: false, help: 'Enable web search' },
        { name: 'file', help: 'Attach a file (PDF, image, text) with the prompt' },
    ],
    // columns omitted: derived from row keys so non-think output shows only 'response'

    func: async (page, kwargs) => {
        const prompt = kwargs.prompt;
        const timeoutMs = (kwargs.timeout || 120) * 1000;
        const wantThink = parseBoolFlag(kwargs.think);
        const wantSearch = parseBoolFlag(kwargs.search);
        const wantNew = parseBoolFlag(kwargs.new);
        const wantModel = kwargs.model || 'instant';

        if ((wantModel === 'vision' || wantModel === 'expert') && wantSearch) {
            throw new CliError(
                'ARGUMENT',
                `DeepSeek ${wantModel} mode does not support --search.`,
                'Run without --search, or use --model instant for web search.',
                EXIT_CODES.USAGE_ERROR,
            );
        }

        if (wantNew) {
            await ensureFreshConversation(page);
        } else {
            const navigated = await ensureOnDeepSeek(page);
            if (navigated) {
                // Pinned conversations sit in their own DOM section and are
                // skipped so the resume never lands on a topped chat.
                const resumeUrl = await pickResumeUrl(page);
                if (!resumeUrl) {
                    throw new CommandExecutionError(
                        'Workspace was recycled but no prior conversation could be loaded',
                        'Pass --new to start a fresh chat, or wait for the sidebar to populate before retrying.',
                    );
                }
                await page.goto(resumeUrl);
                try {
                    await page.wait({ selector: TEXTAREA_SELECTOR, timeout: 5 });
                } catch {
                    // Conversation page may still be loading; subsequent steps
                    // will retry or report.
                }
            }
        }

        // Only select a model when the caller explicitly requested one. The
        // default model needs no UI action, and DeepSeek may hide the selector.
        const currentUrl = await page.evaluate('window.location.href') || '';
        const inConversation = currentUrl.includes('/a/chat/s/');
        const modelExplicit = kwargs.__opencliOptionSources?.model === 'cli';

        if (wantNew && inConversation) {
            throw new CommandExecutionError('DeepSeek restored a previous conversation before model selection.');
        }

        if (inConversation && modelExplicit) {
            throw new CliError(
                'ARGUMENT',
                `Cannot switch to ${wantModel} model inside an existing conversation.`,
                'Re-run with --new to start a fresh chat before selecting a model.',
                EXIT_CODES.USAGE_ERROR,
            );
        }

        if (!inConversation && modelExplicit) {
            const modelResult = await withRetry(() => selectModel(page, wantModel));
            if (!modelResult?.ok) {
                throw new CommandExecutionError(`Could not switch to ${wantModel} model`);
            }
            // The 0.5 s settle previously here was redundant: each subsequent
            // step (setFeature, sendMessage) issues a fresh CDP eval, giving
            // React more than enough time to flush the toggle's state update.
        }

        const thinkResult = await withRetry(() => setFeature(page, 'DeepThink', wantThink));
        if (!thinkResult?.ok && wantThink) {
            throw new CommandExecutionError('Could not enable DeepThink');
        }

        // Only instant mode has the Search toggle in the DeepSeek UI.
        let searchResult;
        if (wantModel !== 'vision' && wantModel !== 'expert') {
            searchResult = await withRetry(() => setFeature(page, 'Search', wantSearch));
            if (!searchResult?.ok && wantSearch) {
                throw new CommandExecutionError('Could not enable Search');
            }
        }

        const baseline = await withRetry(() => getBubbleCount(page));
        if (wantNew && baseline !== 0) {
            throw new CommandExecutionError('DeepSeek restored a previous conversation before submission.');
        }

        // Submission is not idempotent. Never replay a click after losing its result.
        let sent;
        try {
            sent = kwargs.file
                ? await sendWithFile(page, kwargs.file, prompt, wantNew)
                : await sendMessage(page, prompt, wantNew);
        } catch (err) {
            if (!String(err?.message ?? err).includes('Promise was collected')) throw err;
            throw new CommandExecutionError(
                'DeepSeek navigated during submission. Delivery is unconfirmed.',
                'Check the conversation before retrying to avoid a duplicate message.',
            );
        }
        if (!sent?.ok) {
            throw new CommandExecutionError(sent?.reason || 'Could not confirm DeepSeek submission');
        }

        const result = await waitForResponse(page, baseline, prompt, timeoutMs, wantThink);
        if (!result) {
            throw new TimeoutError('deepseek ask', kwargs.timeout, 'No DeepSeek reply observed before timeout. Retry with --timeout increased.');
        }

        if (wantThink && typeof result === 'object' && result.response !== undefined) {
            return [result];
        }
        return [{ response: result }];
    },
});
