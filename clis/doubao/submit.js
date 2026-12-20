import { ArgumentError, CliError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { DOUBAO_CHAT_URL, isDoubaoChatUrl } from './utils.js';
import { readChatState, COMPOSER_SELECTOR, SEND_SELECTOR, selectDoubaoMode } from './chat-ui.js';

const normalizeInput = value => value.replace(/\r\n?/g, '\n').trim();
function unconfirmed(error) {
    if (error?.code === 'command_result_unknown') throw error;
    throw new CliError('command_result_unknown', 'Doubao submission was not confirmed',
        'No automatic resend was attempted. Inspect the intended conversation and draft before retrying.');
}

function requireReady(state) {
    if (state.inputCount !== 1) throw new CommandExecutionError('Could not find a unique Doubao composer', 'Check login and use --window foreground.');
    if (state.input.trim()) throw new CommandExecutionError('Doubao has an unsent draft', 'Send or clear the draft before retrying.');
    if (state.generating) throw new CommandExecutionError('Doubao is still generating a response', 'Wait for it to finish before sending another prompt.');
}

export async function submitDoubao(page, kwargs, waitForReply = false) {
    const text = kwargs.text;
    const timeout = kwargs.timeout ?? 60;
    const mode = kwargs.mode ?? 'current';
    if (typeof text !== 'string' || !text.trim()) throw new ArgumentError('Prompt must not be empty');
    if (!Number.isSafeInteger(timeout) || timeout < 1) throw new ArgumentError('--timeout must be a positive integer (seconds)');
    if (!['current', 'fast', 'expert'].includes(mode)) throw new ArgumentError('--mode must be current, fast, or expert');

    // Keep native input and DOM reads on the leased tab. Do not reload a warm
    // chat or adopt a different tab while a user may be editing it.
    if (!isDoubaoChatUrl(await page.evaluate('location.href'))) {
        await page.goto(DOUBAO_CHAT_URL, { waitUntil: 'load' });
    }
    let state = await readChatState(page);
    const url = state.url;
    const composerDeadline = Date.now() + 8000;
    while (state.inputCount === 0 && Date.now() < composerDeadline) {
        await page.wait(0.2);
        state = await readChatState(page, url);
    }
    requireReady(state);
    const modeLabel = await selectDoubaoMode(page, mode, state);
    if (mode !== 'current') {
        state = await readChatState(page, url);
        requireReady(state);
    }
    const oldUsers = state.users.map(user => user.id);
    const oldIds = new Set(state.knownIds);
    await page.typeText(COMPOSER_SELECTOR, text, { nth: state.inputIndex });

    let previousPoint = null;
    let stableSince = 0;
    let ready = false;
    const sendDeadline = Date.now() + 4000;
    while (Date.now() < sendDeadline) {
        state = await readChatState(page, url);
        if (state.generating) throw new CommandExecutionError('Doubao started generating before submission', 'No send was attempted. Inspect the draft before retrying.');
        if (state.inputCount !== 1 || normalizeInput(state.input) !== normalizeInput(text)) {
            throw new CommandExecutionError('Doubao composer text does not match the prompt', 'No send was attempted. Inspect the draft before retrying.');
        }
        if (modeLabel && state.modeLabel !== modeLabel) throw new CommandExecutionError('Doubao mode changed before submission', 'No send was attempted. Inspect the mode and draft before retrying.');
        const point = state.sendReady ? state.point : null;
        const same = point && previousPoint && ['x', 'y', 'w', 'h'].every(key => Math.abs(point[key] - previousPoint[key]) < 1);
        if (!same) stableSince = point ? Date.now() : 0;
        previousPoint = point;
        if (stableSince && Date.now() - stableSince >= 300) { ready = true; break; }
        await page.wait(0.1);
    }
    if (!ready) throw new CommandExecutionError('Doubao send button is not stable and unobstructed', 'The draft was preserved. No send was attempted.');
    // Reject a turn added while the composer settled. Remember hidden history too.
    for (const id of state.knownIds) oldIds.add(id);
    if (state.users.length !== oldUsers.length || state.users.some((user, i) => user.id !== oldUsers[i])) {
        throw new CommandExecutionError('Doubao conversation changed while typing', 'Inspect the current draft. No send was attempted.');
    }
    let route = new URL(url).pathname.replace(/\/$/, '');
    await page.click(SEND_SELECTOR, { nth: state.sendIndex }).catch(unconfirmed);
    const submittedAt = Date.now();
    const deadline = submittedAt + timeout * 1000;
    let accepted;
    let lastReply = '';
    let replyStableSince = 0;
    while (Date.now() < deadline) {
        await page.wait(0.5).catch(unconfirmed);
        state = await readChatState(page).catch(unconfirmed);
        const current = new URL(state.url).pathname.replace(/\/$/, '');
        if (current !== route) {
            if (route !== '/chat' || oldUsers.length || !/^\/chat\/[^/]+$/.test(current)) unconfirmed();
            route = current;
        }
        const user = state.users.at(-1);
        const matches = user?.id && !oldIds.has(user.id) && normalizeInput(user.text) === normalizeInput(text)
            && state.users.length === oldUsers.length + 1 && oldUsers.every((id, i) => state.users[i].id === id);
        if (accepted && (!matches || user.id !== accepted)) unconfirmed();
        if (matches && state.inputCount === 1 && !state.input.trim()) {
            accepted = user.id;
            if (!waitForReply) return 'button';
        }
        const reply = state.replies.findLast(candidate => candidate.userId === accepted && candidate.id && !oldIds.has(candidate.id));
        if (accepted && reply?.done && reply.text && !state.generating) {
            const signature = JSON.stringify([reply.id, reply.text, reply.links]);
            if (signature !== lastReply) { lastReply = signature; replyStableSince = Date.now(); }
            else if (Date.now() - replyStableSince >= 1500) {
                const links = reply.links.filter(link => !reply.text.includes(link));
                const response = reply.text + (links.length ? '\n\nSources:\n' + links.join('\n') : '');
                return response;
            }
        } else { lastReply = ''; replyStableSince = 0; }
        if (!accepted && Date.now() - submittedAt >= 12000) unconfirmed();
    }
    if (!accepted) unconfirmed();
    throw new TimeoutError('Doubao completed response', timeout,
        'The prompt was submitted. Inspect the conversation before retrying to avoid a duplicate.');
}
