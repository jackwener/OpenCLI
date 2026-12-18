/**
 * Helpers for ChatGPT dots (https://chatgpt.com/dots).
 *
 * A dot is an always-on agent with its own conversation. That conversation is
 * not a /c/<id> chat: it renders `article.message-row` entries and uses a
 * separate composer (`[data-dot-composer]`), so `read` / `history` / `detail`
 * / `send` neither list it nor reach it.
 */

import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import {
    CHATGPT_URL,
    currentChatGPTUrl,
    ensureChatGPTLogin,
    ensureOnChatGPT,
    isOnChatGPT,
    messageHtmlToMarkdown,
    requireArrayEvaluateResult,
    requireObjectEvaluateResult,
    unwrapEvaluateResult,
} from './utils.js';

export const CHATGPT_DOTS_URL = `${CHATGPT_URL}/dots`;

// The dot's own rows are flagged; the user's rows carry `.self`.
const DOT_COMPOSER_SELECTOR = '[data-dot-composer] [contenteditable="true"][role="textbox"]';
const DOT_ROW_SELECTOR = 'article.message-row[data-message-id]';
const DOT_READY_SELECTOR = `${DOT_COMPOSER_SELECTOR}, ${DOT_ROW_SELECTOR}`;
// ChatGPT keeps the typing status mounted at the end of the thread and switches it with these attributes.
const DOT_TYPING_SELECTOR = '.typing-indicator[data-visible="true"], .working-indicator[data-visible="true"], .typing-bubble[data-active="true"]';
// The dots composer exposes no data-testid. Its submit control is the enabled
// button labelled "Send" inside the composer's trailing controls.
const SEND_LABEL_SOURCE = '^(?:send(?: (?:message|prompt))?|发送(?:消息|提示)?|發送(?:訊息|提示)?|傳送(?:訊息|提示)?|envoyer(?: (?:le|un) (?:message|prompt))?|senden|enviar|invia|送信|전송)(?:\\s*\\(enter\\))?$';
// /dots shows a short "loading your dot" screen and then redirects to the thread.
const DOT_THREAD_LOAD_SECONDS = 30;
// Messages can render a moment after the composer; a brand-new dot has none.
const DOT_ROWS_LOAD_SECONDS = 10;
// How long a submitted message may take to appear as a new row of the user's.
const DOT_POST_SECONDS = 10;

const TEXT_HELPERS_JS = `
    const normalizeDotText = (value) => String(value || '')
        .replace(/\\u00a0/g, ' ')
        .replace(/[ \\t]+\\n/g, '\\n')
        .replace(/\\n{3,}/g, '\\n\\n')
        .trim();
`;

const DOT_IS_VISIBLE_JS = `
    const isDotVisible = (el) => {
        if (!(el instanceof HTMLElement)) return false;
        if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    };
`;

const DOT_THREAD_STATE_SCRIPT = `(() => {
    const composer = document.querySelector(${JSON.stringify(DOT_COMPOSER_SELECTOR)});
    const names = Array.from(document.querySelectorAll(${JSON.stringify(`${DOT_ROW_SELECTOR}[data-dot-message="true"] h4.sr-only`)}))
        .map((node) => (node.textContent || '').trim())
        .filter(Boolean);
    return {
        url: window.location.href,
        hasComposer: composer instanceof HTMLElement,
        dotName: names.length ? names[names.length - 1] : null,
    };
})()`;

function buildDotTranscriptScript({ wantHtml = false } = {}) {
    return `(() => {
        ${TEXT_HELPERS_JS}
        ${DOT_IS_VISIBLE_JS}
        const rows = Array.from(document.querySelectorAll(${JSON.stringify(DOT_ROW_SELECTOR)})).filter(isDotVisible);
        const messages = [];
        for (const row of rows) {
            let role = '';
            if (row.getAttribute('data-dot-message') === 'true') role = 'Dot';
            else if (row.classList.contains('self')) role = 'User';
            if (!role) continue;
            const time = row.querySelector('time[datetime]');
            const bubble = row.querySelector('.message-bubble');
            const body = row.querySelector('.message-body');
            let text = '';
            if (bubble) {
                text = normalizeDotText(bubble.innerText || bubble.textContent || '');
            } else {
                // Rows without a bubble (for example call summaries) carry their own author heading and receipts.
                const source = body || row;
                const parts = Array.from(source.children)
                    .filter((node) => !node.matches('h4.sr-only, .message-inline-actions, [role="status"], time'));
                text = normalizeDotText((parts.length ? parts : [source])
                    .map((node) => node.innerText || node.textContent || '')
                    .join('\\n'));
            }
            messages.push({
                id: row.getAttribute('data-message-id') || '',
                role,
                author: (row.querySelector('h4.sr-only')?.textContent || '').trim(),
                time: time ? (time.getAttribute('datetime') || '') : '',
                text,
                html: ${wantHtml ? "(bubble ? bubble.innerHTML : '')" : "''"},
            });
        }
        return messages;
    })()`;
}

/** True while ChatGPT shows that the dot is typing. A dot can also work without typing; nothing in the page shows that. */
export async function isDotTyping(page) {
    return unwrapEvaluateResult(await page.evaluate(`document.querySelector(${JSON.stringify(DOT_TYPING_SELECTOR)}) instanceof HTMLElement`)) === true;
}

export function isDotThreadUrl(url) {
    try {
        const parsed = new URL(String(url || ''));
        return parsed.protocol === 'https:' && parsed.hostname === 'chatgpt.com'
            && /^\/dots\/(?!home(?:\/|$))[^/?#]+/.test(parsed.pathname);
    } catch {
        return false;
    }
}

async function hasRendered(page, selector) {
    return unwrapEvaluateResult(await page.evaluate(`document.querySelector(${JSON.stringify(selector)}) instanceof HTMLElement`)) === true;
}

async function getDotThreadState(page) {
    return requireObjectEvaluateResult(
        unwrapEvaluateResult(await page.evaluate(DOT_THREAD_STATE_SCRIPT)),
        'chatgpt dot thread state',
    );
}

/**
 * Wait for the dot thread to render. Polling from Node lets a logged-out
 * session fail as soon as ChatGPT shows its login gate or leaves chatgpt.com.
 */
async function waitForDotThread(page, commandName) {
    const loginMessage = `${commandName} requires a logged-in ChatGPT session.`;
    const startTime = Date.now();
    for (;;) {
        if (!await isOnChatGPT(page)) throw new AuthRequiredError('chatgpt.com', loginMessage);
        await ensureChatGPTLogin(page, loginMessage);
        if (await hasRendered(page, DOT_READY_SELECTOR) || Date.now() - startTime >= DOT_THREAD_LOAD_SECONDS * 1000) return;
        await page.sleep(1);
    }
}

/**
 * Bring the session tab to the user's dot thread at chatgpt.com/dots and
 * confirm the dot composer is available.
 */
export async function openChatGPTDot(page, commandName) {
    await ensureOnChatGPT(page);
    if (!isDotThreadUrl(await currentChatGPTUrl(page))) {
        await page.goto(CHATGPT_DOTS_URL, { settleMs: 2000 });
        await waitForDotThread(page, commandName);
    } else {
        await ensureChatGPTLogin(page, `${commandName} requires a logged-in ChatGPT session.`);
    }
    const state = await getDotThreadState(page);
    if (state.hasComposer) return state;
    if (/^https:\/\/chatgpt\.com\/dots\/home(?:[/?#]|$)/.test(state.url)) {
        throw new TimeoutError(
            commandName,
            DOT_THREAD_LOAD_SECONDS,
            `ChatGPT is still loading your dot. Retry, or open ${CHATGPT_DOTS_URL} in the browser.`,
        );
    }
    if (!isDotThreadUrl(state.url)) {
        throw new EmptyResultError(
            commandName,
            `ChatGPT did not open a dot conversation at ${CHATGPT_DOTS_URL}. Create your dot in ChatGPT first, and check that dots is available on your plan.`,
        );
    }
    throw new CommandExecutionError(
        'The ChatGPT dot thread rendered without its composer',
        'ChatGPT may have changed the dots page. Update this adapter, or send the message in the browser.',
    );
}

/** Give the thread a moment to render its messages before they are read. */
async function waitForDotRows(page) {
    const startTime = Date.now();
    while (Date.now() - startTime < DOT_ROWS_LOAD_SECONDS * 1000) {
        if (await hasRendered(page, DOT_ROW_SELECTOR)) return;
        await page.sleep(1);
    }
}

/**
 * List the rendered dot-thread messages, oldest first.
 * `textOnly` skips the per-message innerHTML read used only for --markdown.
 */
export async function getDotMessages(page, { wantHtml = false, textOnly = false } = {}) {
    const result = requireArrayEvaluateResult(
        unwrapEvaluateResult(await page.evaluate(buildDotTranscriptScript({ wantHtml: wantHtml && !textOnly }))),
        'chatgpt dot messages',
    );
    return result.map((item) => ({
        Id: String(item?.id || ''),
        Role: item?.role === 'Dot' ? 'Dot' : 'User',
        Author: String(item?.author || ''),
        Time: String(item?.time || ''),
        Text: String(item?.text || '').trim(),
        Html: String(item?.html || ''),
    })).filter((item) => item.Text && item.Id);
}

/** Read the rendered transcript once at least one message is present (or the wait times out for a new dot). */
export async function readDotTranscript(page, options = {}) {
    await waitForDotRows(page);
    return getDotMessages(page, options);
}

export function formatDotText(message, wantMarkdown) {
    return wantMarkdown && message.Role === 'Dot' && message.Html
        ? (messageHtmlToMarkdown(message.Html) || message.Text)
        : message.Text;
}

// The dot composer is a ProseMirror editor. Drafts are compared with all
// whitespace collapsed, so paragraph and line-break markup never matters.
const DOT_DRAFT_JS = `
    const dotComposer = () => {
        if (location.origin !== ${JSON.stringify(CHATGPT_URL)}) return null;
        return document.querySelector(${JSON.stringify(DOT_COMPOSER_SELECTOR)});
    };
    const dotDraftIs = (composer, expected) => String(composer.innerText || composer.textContent || '')
        .replace(/\\s+/g, ' ')
        .trim() === expected;
`;

/** Prompt text with all whitespace collapsed, shared by the draft check and reply matching. */
function cleanPromptText(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
}

function buildDotComposerPrepareScript() {
    return `(() => {
        if (location.origin !== ${JSON.stringify(CHATGPT_URL)}) return { ready: false };
        const composer = document.querySelector(${JSON.stringify(DOT_COMPOSER_SELECTOR)});
        if (!(composer instanceof HTMLElement) || composer.getAttribute('contenteditable') !== 'true') return { ready: false };
        composer.focus();
        const paragraph = document.createElement('p');
        paragraph.appendChild(document.createElement('br'));
        composer.replaceChildren(paragraph);
        const range = document.createRange();
        range.selectNodeContents(composer);
        range.collapse(false);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
        composer.dispatchEvent(new Event('change', { bubbles: true }));
        composer.scrollIntoView({ block: 'center', inline: 'center' });
        return { ready: document.activeElement === composer };
    })()`;
}

function buildDotInsertScript(text) {
    return `(() => {
        if (location.origin !== ${JSON.stringify(CHATGPT_URL)}) return false;
        const composer = document.querySelector(${JSON.stringify(DOT_COMPOSER_SELECTOR)});
        if (!(composer instanceof HTMLElement)) return false;
        composer.focus();
        return document.execCommand('insertText', false, ${JSON.stringify(text)});
    })()`;
}

function buildDotDraftScript(text) {
    return `(() => {
        ${DOT_DRAFT_JS}
        const composer = dotComposer();
        const present = composer instanceof HTMLElement;
        return { present, matches: present && dotDraftIs(composer, ${JSON.stringify(cleanPromptText(text))}) };
    })()`;
}

function buildDotSubmitScript(text) {
    return `(() => {
        ${DOT_DRAFT_JS}
        const composer = dotComposer();
        // The draft no longer holds exactly the message: never submit something the caller did not ask for.
        if (!(composer instanceof HTMLElement) || !dotDraftIs(composer, ${JSON.stringify(cleanPromptText(text))})) return 'changed';
        const root = document.querySelector('[data-dot-composer] [data-composer-trailing-controls]') || composer.closest('[data-dot-composer]');
        if (!root) return 'waiting';
        ${DOT_IS_VISIBLE_JS}
        const labelOf = (button) => (button.getAttribute('aria-label') || button.getAttribute('title') || button.innerText || button.textContent || '')
            .replace(/\\s+/g, ' ')
            .trim();
        const sendable = Array.from(root.querySelectorAll('button')).filter((button) => isDotVisible(button)
            && !button.disabled
            && button.getAttribute('aria-disabled') !== 'true'
            && new RegExp(${JSON.stringify(SEND_LABEL_SOURCE)}, 'i').test(labelOf(button)));
        if (sendable.length !== 1) return 'waiting';
        sendable[0].click();
        return 'sent';
    })()`;
}

/**
 * Scripts that type or click must not be replayed by evaluate's navigation
 * retry, so they go through evaluateOnce. Kept here rather than imported from
 * the browser utils so these files also load on runtimes that do not export it.
 */
function evaluateWrite(page, script) {
    return typeof page.evaluateOnce === 'function' ? page.evaluateOnce(script) : page.evaluate(script);
}

async function readDotDraft(page, text) {
    return requireObjectEvaluateResult(
        unwrapEvaluateResult(await page.evaluate(buildDotDraftScript(text))),
        'chatgpt dot draft',
    );
}

/** Clear the dot composer and type `text` into it without submitting. */
async function fillDotComposer(page, text) {
    const prepared = requireObjectEvaluateResult(
        unwrapEvaluateResult(await evaluateWrite(page, buildDotComposerPrepareScript())),
        'chatgpt dot composer readiness',
    );
    if (!prepared.ready) return false;
    const inserted = unwrapEvaluateResult(await evaluateWrite(page, buildDotInsertScript(text))) === true;
    return inserted && (await readDotDraft(page, text)).matches;
}

async function submitDotComposer(page, text) {
    const script = buildDotSubmitScript(text);
    for (let attempt = 0; attempt < 20; attempt += 1) {
        await page.sleep(0.5);
        const action = unwrapEvaluateResult(await evaluateWrite(page, script));
        if (action === 'sent') return true;
        if (action === 'changed') return false;
    }
    return false;
}

async function confirmDotComposerCleared(page, text) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
        await page.sleep(0.5);
        if (!(await readDotDraft(page, text)).matches) return true;
    }
    return false;
}

/**
 * True once `text` shows up as a new row of the user's own. Rows that were
 * already in the thread (`baselineIds`) do not count, so resending the same
 * words is still confirmed by the new row.
 */
async function confirmDotMessagePosted(page, baselineIds, text) {
    const expected = cleanPromptText(text);
    const startTime = Date.now();
    do {
        const posted = (await getDotMessages(page, { textOnly: true }))
            .some((message) => message.Role === 'User' && !baselineIds.has(message.Id) && cleanPromptText(message.Text) === expected);
        if (posted) return true;
        await page.sleep(0.5);
    } while (Date.now() - startTime < DOT_POST_SECONDS * 1000);
    return false;
}

/**
 * Type `text` into the dot composer and submit it once.
 * Returns true when the message has appeared as a new row in the thread.
 * `baselineIds` holds the message IDs that were in the thread before sending.
 */
export async function sendDotMessage(page, text, baselineIds) {
    if (typeof text !== 'string' || !text.trim()) throw new ArgumentError('A non-empty dot message is required');
    if (!await fillDotComposer(page, text)) return false;
    if (!await submitDotComposer(page, text)) return false;
    if (!await confirmDotComposerCleared(page, text)) {
        throw new CommandExecutionError(
            'ChatGPT dot composer still holds the message after submitting',
            'The message was not sent. Open https://chatgpt.com/dots to check the composer, then send again.',
        );
    }
    if (!await confirmDotMessagePosted(page, baselineIds, text)) {
        throw new CommandExecutionError(
            'ChatGPT cleared the composer but the message did not appear in the dot thread',
            'Run "opencli chatgpt dot-read" to see whether your dot received it before sending again.',
        );
    }
    return true;
}

/**
 * The dot messages that answer `prompt`: everything the dot sent after the
 * user's new message. The sent bubble is normally matched by its text; when
 * ChatGPT rendered it differently, the newest user message that is not in the
 * baseline still marks where the answer starts.
 */
export function findDotReply(messages, baselineIds, prompt) {
    const promptKey = cleanPromptText(prompt);
    let sentIndex = -1;
    let newestUserIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message.Role !== 'User' || baselineIds.has(message.Id)) continue;
        if (newestUserIndex < 0) newestUserIndex = index;
        if (sentIndex < 0 && cleanPromptText(message.Text) === promptKey) sentIndex = index;
    }
    const anchor = sentIndex >= 0 ? sentIndex : newestUserIndex;
    return anchor >= 0
        ? messages.slice(anchor + 1).filter((message) => message.Role === 'Dot')
        : messages.filter((message) => message.Role === 'Dot' && !baselineIds.has(message.Id));
}

function transcriptKey(messages) {
    return JSON.stringify(messages.map((message) => [message.Id, message.Text.length]));
}

/**
 * Wait for the dot's reply to the message that was just sent.
 * A reply counts as complete once at least one new dot message exists, the dot
 * is not typing, and the transcript then stays unchanged for `stableSeconds`.
 */
export async function waitForDotReply(page, { baselineIds, prompt, timeoutSeconds, stableSeconds }) {
    const startTime = Date.now();
    let lastKey = '';
    let stableSince = 0;

    while (Date.now() - startTime < timeoutSeconds * 1000) {
        await page.sleep(2);
        const messages = await getDotMessages(page, { textOnly: true });
        const key = transcriptKey(messages);
        const reply = findDotReply(messages, baselineIds, prompt);
        if (!reply.length || await isDotTyping(page)) {
            stableSince = 0;
        } else if (key === lastKey) {
            if (!stableSince) stableSince = Date.now();
            if (Date.now() - stableSince >= stableSeconds * 1000) return reply;
        } else {
            stableSince = 0;
        }
        lastKey = key;
    }

    throw new TimeoutError(
        'chatgpt dot-ask',
        timeoutSeconds,
        'Your message was sent and your dot may still be working. Check "opencli chatgpt dot-read" for its reply instead of sending again. For longer tasks, use a higher --timeout.',
    );
}
