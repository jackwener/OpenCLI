import { cli, Strategy } from '@jackwener/opencli/registry';
import { CliError, CommandExecutionError, EXIT_CODES, TimeoutError } from '@jackwener/opencli/errors';
import {
    DEEPSEEK_DOMAIN, ensureOnDeepSeek, ensureFreshConversation, guardDeepSeekDraft, selectModel, setFeature,
    parseBoolFlag, pickResumeUrl, TEXTAREA_SELECTOR,
} from './utils.js';
import { chatPath, submitPrompt, validatePrompt, waitForResponse } from './submission.js';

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
        const timeout = kwargs.timeout ?? 120;
        validatePrompt(prompt, timeout);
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

        let expected = wantNew ? '/' : null;
        if (wantNew) {
            await ensureFreshConversation(page);
        } else if (await ensureOnDeepSeek(page)) {
            const resumeUrl = await pickResumeUrl(page);
            expected = chatPath(resumeUrl);
            if (!expected || expected === '/') {
                throw new CommandExecutionError(
                    'Workspace was recycled but no prior conversation could be loaded',
                    'Pass --new to start a fresh chat, or wait for the sidebar to populate before retrying.',
                );
            }
            await page.goto(resumeUrl);
            await page.wait({ selector: TEXTAREA_SELECTOR, timeout: 5 });
        }

        const route = chatPath(await page.evaluate('window.location.href'));
        if (!route || (expected && route !== expected)) {
            throw new CommandExecutionError('DeepSeek did not open the requested conversation.', 'Inspect the intended chat before trying again.');
        }
        const inConversation = route !== '/';
        const modelExplicit = kwargs.model != null;

        if (inConversation && modelExplicit) {
            throw new CliError(
                'ARGUMENT',
                `Cannot switch to ${wantModel} model inside an existing conversation.`,
                'Re-run with --new to start a fresh chat before selecting a model.',
                EXIT_CODES.USAGE_ERROR,
            );
        }

        await guardDeepSeekDraft(page);
        if (modelExplicit && !(await selectModel(page, wantModel, route))?.ok) {
            throw new CommandExecutionError(`Could not switch to ${wantModel} model`);
        }
        if (!(await setFeature(page, 'DeepThink', wantThink, route))?.ok) {
            throw new CommandExecutionError('Could not confirm DeepThink mode');
        }
        if (wantModel === 'instant' && !(await setFeature(page, 'Search', wantSearch, route))?.ok) {
            throw new CommandExecutionError('Could not confirm Search mode');
        }
        const receipt = await submitPrompt(page, prompt, route, kwargs.file);
        const result = await waitForResponse(page, receipt, prompt, timeout * 1000, wantThink);
        if (!result) {
            throw new TimeoutError('deepseek ask', timeout,
                'The prompt was submitted. Inspect the conversation before retrying to avoid a duplicate.');
        }

        if (wantThink && typeof result === 'object' && result.response !== undefined) {
            return [result];
        }
        return [{ response: result }];
    },
});
