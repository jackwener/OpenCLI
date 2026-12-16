import { ArgumentError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { DOUBAO_CHAT_URL, isDoubaoChatUrl } from './utils.js';
import { readChatState, COMPOSER_SELECTOR, SEND_SELECTOR, selectDoubaoMode } from './chat-ui.js';

const normalizeInput = value => value.replace(/\r\n?/g, '\n').trim();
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
    if (!Number.isInteger(timeout) || timeout < 1) throw new ArgumentError('--timeout must be a positive integer (seconds)');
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
    const oldUsers = new Set(state.users.map(user => user.id).filter(Boolean));
    const oldReplies = new Set(state.replies.map(reply => reply.id).filter(Boolean));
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
    await page.click(SEND_SELECTOR, { nth: state.sendIndex });
    const submittedAt = Date.now();
    const deadline = submittedAt + timeout * 1000;
    let accepted;
    let lastReply = '';
    let replyStableSince = 0;
    while (Date.now() < deadline) {
        await page.wait(0.5);
        state = await readChatState(page);
        const user = state.users.at(-1);
        if (user?.id && !oldUsers.has(user.id) && normalizeInput(user.text) === normalizeInput(text)) {
            accepted ??= user.id;
            if (!waitForReply) return 'button';
        }
        const reply = state.replies.findLast(candidate => candidate.userId === accepted && candidate.id && !oldReplies.has(candidate.id));
        if (accepted && reply?.done && reply.text && !state.generating) {
            const signature = JSON.stringify([reply.id, reply.text, reply.links]);
            if (signature !== lastReply) { lastReply = signature; replyStableSince = Date.now(); }
            else if (Date.now() - replyStableSince >= 1500) {
                const links = reply.links.filter(link => !reply.text.includes(link));
                const response = reply.text + (links.length ? '\n\nSources:\n' + links.join('\n') : '');
                return response;
            }
        } else { lastReply = ''; replyStableSince = 0; }
        if (!accepted && Date.now() - submittedAt >= 12000) {
            throw new CommandExecutionError('Doubao submission was not confirmed', 'No automatic resend was attempted. Inspect the conversation and draft before retrying.');
        }
    }
    throw new TimeoutError(accepted ? 'Doubao completed response' : 'Doubao submission confirmation', timeout,
        accepted ? 'The prompt was submitted. Inspect the conversation before retrying to avoid a duplicate.' : 'Submission was not confirmed. Inspect the conversation and draft before retrying.');
}
