import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CliError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { evaluateOnce, serializeFunctionForEval } from '@jackwener/opencli/browser/utils';
import { sleep } from '@jackwener/opencli/utils';
import { aliceView, checkView, listModes, openAlice } from './ui.js';

const site = {
    site: 'alice', domain: 'alice.yandex.ru', strategy: Strategy.COOKIE, browser: true,
    siteSession: 'persistent', navigateBefore: false,
};

export const statusCommand = cli({
    ...site, name: 'status', access: 'read',
    description: 'Check Yandex Alice session and composer state without returning account data',
    args: [], columns: ['logged_in', 'mode', 'generating', 'url'],
    async func(page) {
        const state = await openAlice(page);
        return [{ logged_in: state.loggedIn, mode: state.mode, generating: state.generating, url: state.url }];
    },
});

export const modelsCommand = cli({
    ...site, name: 'models', access: 'read',
    description: 'List the intelligence modes visible in the Alice menu',
    args: [], columns: ['name', 'selected'],
    async func(page) {
        const { url } = await openAlice(page);
        const modes = await evaluateOnce(page, serializeFunctionForEval(listModes, [url]));
        if (!modes?.length) throw new EmptyResultError('alice models', 'Check the intelligence menu in Alice.');
        return modes;
    },
});

export const readCommand = cli({
    ...site, name: 'read', access: 'read',
    description: 'Read the latest completed Alice answer in the active chat or a specified chat URL',
    args: [{ name: 'url', positional: true, help: 'An https://alice.yandex.ru/chat/... conversation URL' }],
    columns: ['response', 'url'],
    async func(page, { url }) {
        const state = await openAlice(page, url);
        if (state.generating || !state.response) {
            throw new EmptyResultError('alice read', 'Wait for the last turn to finish or specify its chat URL.');
        }
        return [{ response: state.response, url: state.url }];
    },
});

const recovery = 'Inspect the original conversation with opencli alice read before sending anything else.';

function uncertain() {
    throw new CliError('command_result_unknown', 'Alice submission could not be confirmed.', recovery);
}

async function followTurn(page, start, prompt, seconds) {
    const deadline = Date.now() + seconds * 1000;
    let expected = start.url;
    let acknowledged = false;
    let previous;
    while (Date.now() < deadline) {
        const next = await page.evaluate(aliceView, { prompt }).catch(uncertain);
        if (!next || next.error) uncertain();
        const state = checkView(next);
        if (expected === 'https://alice.yandex.ru/' && expected !== state.url) {
            expected = state.url;
            previous = null;
        }
        if (state.url !== expected || state.users > start.users + 1) uncertain();
        const paired = state.users === start.users + 1 && state.matches && !state.draft;
        if (!paired && (acknowledged || (state.users > start.users && !state.matches))) uncertain();
        acknowledged ||= paired;
        const response = paired && state.answers > start.answers && !state.generating ? state.response : null;
        if (response && response === previous && Date.now() < deadline) {
            return [{ submitted: true, response, url: state.url }];
        }
        previous = response;
        await sleep(750);
    }
    if (!acknowledged) uncertain();
    throw new TimeoutError('alice ask', seconds, recovery);
}

export const askCommand = cli({
    ...site, name: 'ask', access: 'write', defaultWindowMode: 'foreground',
    description: 'Send one text prompt in the current Yandex Alice mode and wait for its answer',
    args: [
        { name: 'prompt', positional: true, required: true, help: 'Text to send' },
        { name: 'timeout', type: 'int', default: 120, help: 'Seconds to wait for the answer' },
        { name: 'review', type: 'boolean', default: false, help: 'Preview the destination without filling or sending' },
    ],
    columns: ['submitted', 'response', 'url'],
    async func(page, { prompt, timeout = 120, review }) {
        if (typeof prompt !== 'string' || !prompt.trim()) throw new ArgumentError('A non-empty prompt is required.');
        if (!Number.isSafeInteger(timeout) || timeout < 1) throw new ArgumentError('--timeout must be a positive integer.');
        const start = await openAlice(page);
        if (review === true || review === 'true') return [{ submitted: false, response: null, url: start.url }];
        if (!page.nativeClick) throw new CommandExecutionError('Alice requires native browser input.', 'Update Browser Bridge.');
        const input = { prompt, url: start.url, users: start.users, answers: start.answers };
        checkView(await evaluateOnce(page, serializeFunctionForEval(aliceView, [{ ...input, phase: 'fill' }])));
        // The same control switches between voice, stop and send. Only click a verified Send target once.
        const point = checkView(await page.waitForFunction(aliceView, { ...input, phase: 'send' },
            { timeout: 8000, polling: 200 }));
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
            throw new CommandExecutionError('Alice send target unavailable.', 'Check the draft in the foreground tab.');
        }
        await page.nativeClick(point.x, point.y).catch(uncertain);
        return followTurn(page, start, prompt, timeout);
    },
});
