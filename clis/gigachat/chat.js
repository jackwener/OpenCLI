import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CliError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { evaluateOnce, serializeFunctionForEval } from '@jackwener/opencli/browser/utils';
import { sleep } from '@jackwener/opencli/utils';
import { check, inspectChat, openChat } from './ui.js';

const site = {
    site: 'gigachat', domain: 'giga.chat', strategy: Strategy.COOKIE,
    browser: true, siteSession: 'persistent', navigateBefore: false,
};

export const statusCommand = cli({
    ...site, name: 'status', access: 'read',
    description: 'Inspect GigaChat login indicators, current response mode and generation state',
    args: [], columns: ['logged_in', 'mode', 'generating', 'url'],
    async func(page) {
        const view = await openChat(page);
        return [{ logged_in: view.loggedIn, mode: view.mode, generating: view.generating, url: view.url }];
    },
});

export const modelsCommand = cli({
    ...site, name: 'models', access: 'read',
    description: 'List response modes exposed by the GigaChat composer',
    args: [], columns: ['mode', 'label', 'selected'],
    async func(page) {
        const { modes } = await openChat(page);
        if (!modes.length) throw new EmptyResultError('gigachat models', 'Open a fresh GigaChat composer to inspect modes.');
        return modes;
    },
});

export const readCommand = cli({
    ...site, name: 'read', access: 'read',
    description: 'Read the final GigaChat response without sending a prompt',
    args: [{ name: 'url', positional: true, help: 'Optional https://giga.chat/sessions/... URL' }],
    columns: ['response', 'url'],
    async func(page, { url }) {
        const view = await openChat(page, url);
        if (!view.response) throw new EmptyResultError('gigachat read', 'Open a conversation and wait for the latest response to finish.');
        return [{ response: view.response, url: view.url }];
    },
});

const recovery = 'Check the original session with opencli gigachat read. Do not resubmit an uncertain turn.';
function uncertain() {
    throw new CliError('command_result_unknown', 'GigaChat did not confirm the submitted turn.', recovery);
}

async function waitForReply(page, before, prompt, timeout) {
    const deadline = Date.now() + timeout * 1000;
    let session = before.url;
    let confirmed = false;
    let previous;
    while (Date.now() < deadline) {
        const state = await page.evaluate(inspectChat, { prompt }).catch(uncertain);
        if (!state || state.changed) uncertain();
        check(state);
        // Only allow the transition from the empty composer to its first session.
        if (session === 'https://giga.chat/' && session !== state.url) {
            session = state.url;
            previous = null;
        }
        if (state.url !== session || state.users > before.users + 1) uncertain();
        const echo = state.users === before.users + 1 && state.matches;
        if (!echo && (confirmed || state.users > before.users)) uncertain();
        confirmed ||= echo && !state.draft;
        const answer = confirmed && state.answers > before.answers ? state.response : null;
        if (answer && answer === previous && Date.now() < deadline) {
            return [{ submitted: true, response: answer, url: state.url }];
        }
        previous = answer;
        await sleep(750);
    }
    if (!confirmed) uncertain();
    throw new TimeoutError('gigachat ask', timeout, recovery);
}

export const askCommand = cli({
    ...site, name: 'ask', access: 'write',
    description: 'Send one text prompt to GigaChat and wait for its completed answer',
    args: [
        { name: 'prompt', positional: true, required: true, help: 'Text to send' },
        { name: 'mode', choices: ['fast', 'reasoning'], help: 'Select a mode in an empty chat; omit to keep the current mode' },
        { name: 'timeout', type: 'int', default: 120, help: 'Seconds to wait for the answer' },
        { name: 'review', type: 'boolean', default: false, help: 'Preview the destination without changing mode, typing or sending' },
    ],
    columns: ['submitted', 'response', 'url'],
    async func(page, { prompt, mode, timeout = 120, review }) {
        if (typeof prompt !== 'string' || !prompt.trim()) throw new ArgumentError('A non-empty prompt is required.');
        if (!Number.isSafeInteger(timeout) || timeout < 1) throw new ArgumentError('--timeout must be a positive integer.');
        if (mode != null && mode !== 'fast' && mode !== 'reasoning') throw new ArgumentError('Use --mode fast or reasoning.');
        const start = await openChat(page);
        if (review === true || review === 'true') return [{ submitted: false, response: null, url: start.url }];
        const target = { url: start.url, users: start.users, answers: start.answers, mode };
        const once = (phase, text) => evaluateOnce(page, serializeFunctionForEval(inspectChat, [{ ...target, phase, prompt: text }]));
        if (mode && mode !== start.mode) {
            if (start.users || start.answers || start.url !== 'https://giga.chat/') {
                throw new CommandExecutionError('Cannot switch response modes in an existing chat.', 'Open a fresh GigaChat tab or omit --mode.');
            }
            check(await once('mode'));
            check(await page.waitForFunction(inspectChat, { ...target, phase: 'verify' }, { timeout: 5000, polling: 200 }));
        }
        check(await once('fill', prompt));
        check(await page.waitForFunction(inspectChat, { ...target, phase: 'ready', prompt }, { timeout: 8000, polling: 200 }));
        const sent = await once('send', prompt).catch(uncertain);
        if (!sent) uncertain();
        check(sent);
        if (!sent.clicked) uncertain();
        return waitForReply(page, start, prompt, timeout);
    },
});
