import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { CHATGPT_URL } from './utils.js';
import { dotReadCommand } from './dot-read.js';
import { dotSendCommand } from './dot-send.js';
import { dotAskCommand } from './dot-ask.js';
import { CHATGPT_DOTS_URL, findDotReply, isDotThreadUrl, isDotTyping, sendDotMessage } from './dot-helpers.js';

const THREAD_URL = 'https://chatgpt.com/dots/67733003-986c-4ad7-a725-45ccc55df62a~6abe868ff3a4819ca5fb29a2e9f9d047';

function dotRow(id, datetime, html) {
    return `<article class="message-row" data-message-id="${id}" data-dot-message="true">
        <div class="message-bubble-wrap"><h4 class="sr-only">SOTA</h4>
          <div class="message-content"><div class="message-body">
            <div class="message-surface"><div class="message-bubble">${html}</div></div>
            <div class="message-inline-actions"><button aria-label="回复">reply</button></div>
          </div></div>
        </div>
        <time datetime="${datetime}" data-message-timestamp="true">22:41</time>
      </article>`;
}

function userRow(id, datetime, text) {
    return `<article class="message-row self" data-message-id="${id}">
        <div class="message-bubble-content"><div class="message-content"><div class="message-body">
          <h4 class="sr-only">你</h4>
          <div class="message-surface"><div class="message-bubble">${text}</div></div>
          <div role="status"><span>已读 1:22</span></div>
        </div></div></div>
        <time datetime="${datetime}" data-message-timestamp="true">23:39</time>
      </article>`;
}

// ChatGPT keeps the typing status mounted after the last message and switches it with data attributes.
const IDLE_TYPING = `<div class="typing-indicator" role="status" aria-live="polite" data-visible="false">
    <div class="working-indicator" data-visible="false">
      <div class="typing-bubble" data-inline="true" data-active="false" data-visible="false" aria-hidden="true">
        <span class="typing-dots"><span></span><span></span><span></span></span>
      </div>
    </div>
  </div>`;

const transcript = [
    '<div class="timestamp-divider"><time>昨天 22:41</time></div>',
    dotRow('m1', '2026-12-15T13:41:18.476166Z', '<p>First <strong>dot</strong> reply</p>'),
    userRow('m2', '2026-12-15T13:50:00.000000Z', 'status?'),
    dotRow('m3', '2026-12-15T13:50:05.000000Z', '<p>All clear</p>'),
    // Call summaries carry no bubble: their text sits directly in the message body.
    `<article class="message-row self" data-message-id="m4"><div class="message-bubble-content"><div class="message-content"><div class="message-body">
        <button type="button">0:13 · 通话已结束</button><p>你和你的 dot 交流了进展</p>
      </div></div></div><time datetime="2026-12-15T14:00:13.000000Z" data-message-timestamp="true">0:13</time></article>`,
    IDLE_TYPING,
].join('');

const COMPOSER = `<div data-codex-composer-root data-dot-composer="acct"><div data-composer-body">
    <div data-composer-input"><div class="ProseMirror" role="textbox" aria-label="消息" tabindex="0" contenteditable="true"><p><br></p></div></div>
    <div data-composer-trailing-controls="true">
      <button type="button" aria-label="听写">mic</button>
      <button id="send" type="button" aria-label="发送" disabled aria-disabled="true">send</button>
    </div>
  </div></div>`;

const threadHtml = (listHtml = transcript) => `<main class="thread-pane"><div class="messages-scroll"><div class="message-list">${listHtml}</div></div></main>`;

/**
 * A dot thread page whose clock only moves when the adapter waits, so
 * poll loops and stability windows run instantly.
 */
function makeDotPage({ url = THREAD_URL, html = `${threadHtml()}${COMPOSER}`, redirects = {} } = {}) {
    const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url, runScripts: 'outside-only' });
    // jsdom has no layout: give every element (including rows appended later) a visible box.
    dom.window.Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 120, height: 36 });
    dom.window.Element.prototype.scrollIntoView = () => {};
    // jsdom has no innerText either. Emit the line breaks a browser exposes for block elements.
    Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
        configurable: true,
        get() {
            const read = (node) => {
                if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, ' ');
                if (node.nodeName === 'BR') return '\n';
                if (node.nodeType !== 1) return '';
                const inner = Array.from(node.childNodes, read).join('');
                if (node.nodeName === 'P') return inner ? `${inner}\n\n` : '';
                return /^(DIV|LI|TR|H[1-6]|PRE)$/.test(node.nodeName) && inner && !inner.endsWith('\n') ? `${inner}\n` : inner;
            };
            return read(this).replace(/\n{3,}/g, '\n\n').trim();
        },
    });
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const run = vi.fn(async script => dom.window.eval(script));
    const page = {
        dom,
        onSleep: null,
        evaluate: vi.fn(async script => run(script)),
        evaluateOnce: vi.fn(async script => run(script)),
        wait: vi.fn(async (options) => {
            if (typeof options === 'number') now += options * 1000;
        }),
        sleep: vi.fn(async (seconds) => {
            now += seconds * 1000;
            if (page.onSleep) await page.onSleep(seconds);
        }),
        goto: vi.fn(async (target) => { dom.reconfigure({ url: redirects[target] || target }); }),
    };
    return page;
}

const composerOf = (page) => page.dom.window.document.querySelector('[contenteditable="true"][role="textbox"]');
const sendButtonOf = (page) => page.dom.window.document.getElementById('send');

/**
 * Stand in for the editor: typing fills the composer and enables "Send"; a
 * click clears the composer and, unless `post` is false, adds the message as
 * the user's new row (id `sent-row`) before `onSend` runs.
 */
function emulateDotComposer(page, { onSend, post = true } = {}) {
    const { document } = page.dom.window;
    let draft = '';
    document.execCommand = (command, showUi, value) => {
        if (command !== 'insertText') return false;
        draft = value;
        const paragraph = document.createElement('p');
        paragraph.textContent = value;
        composerOf(page).replaceChildren(paragraph);
        const send = sendButtonOf(page);
        send.disabled = false;
        send.removeAttribute('aria-disabled');
        return true;
    };
    sendButtonOf(page).addEventListener('click', () => {
        composerOf(page).replaceChildren(Object.assign(document.createElement('p'), { innerHTML: '<br>' }));
        const send = sendButtonOf(page);
        send.disabled = true;
        send.setAttribute('aria-disabled', 'true');
        if (post) appendRow(page, userRow('sent-row', '2026-12-16T03:35:09.000000Z', draft.replace(/&/g, '&amp;').replace(/</g, '&lt;')));
        if (onSend) onSend();
    });
}

/** Add a message where ChatGPT adds new ones: at the end of the thread, before the typing status. */
function appendRow(page, row) {
    const list = page.dom.window.document.querySelector('.message-list');
    const indicator = list.querySelector('.typing-indicator');
    if (indicator) indicator.insertAdjacentHTML('beforebegin', row);
    else list.insertAdjacentHTML('beforeend', row);
}

function setTyping(page, typing) {
    const { document } = page.dom.window;
    document.querySelector('.typing-indicator').setAttribute('data-visible', String(typing));
    document.querySelector('.typing-bubble').setAttribute('data-active', String(typing));
}

const scriptsPassedTo = (mock) => mock.mock.calls.map(([script]) => String(script));
const isWriteScript = (script) => script.includes("execCommand('insertText'") || script.includes('.click()');

afterEach(() => {
    vi.restoreAllMocks();
});

describe('chatgpt dot-read', () => {
    it('returns the rendered transcript oldest first with absolute times', async () => {
        const page = makeDotPage();
        const rows = await dotReadCommand.func(page, {});
        expect(rows).toEqual([
            { index: 1, role: 'Dot', time: '2026-12-15T13:41:18.476166Z', text: 'First dot reply' },
            { index: 2, role: 'User', time: '2026-12-15T13:50:00.000000Z', text: 'status?' },
            { index: 3, role: 'Dot', time: '2026-12-15T13:50:05.000000Z', text: 'All clear' },
            { index: 4, role: 'User', time: '2026-12-15T14:00:13.000000Z', text: '0:13 · 通话已结束\n你和你的 dot 交流了进展' },
        ]);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('keeps paragraph breaks of multi-paragraph dot messages', async () => {
        const page = makeDotPage({ html: threadHtml(`${dotRow('m1', '2026-12-15T13:41:18.000000Z', '<p>First paragraph</p><p>Second paragraph<br>second line</p>')}${IDLE_TYPING}`) + COMPOSER });
        expect((await dotReadCommand.func(page, {}))[0].text).toBe('First paragraph\n\nSecond paragraph\nsecond line');
    });

    it('returns only the latest messages, numbered from 1', async () => {
        const rows = await dotReadCommand.func(makeDotPage(), { limit: 2 });
        expect(rows.map(row => [row.index, row.text])).toEqual([[1, 'All clear'], [2, '0:13 · 通话已结束\n你和你的 dot 交流了进展']]);
    });

    it('renders dot messages as markdown on request and leaves user messages as text', async () => {
        const rows = await dotReadCommand.func(makeDotPage(), { markdown: true });
        expect(rows[0].text).toBe('First **dot** reply');
        expect(rows[1].text).toBe('status?');
    });

    it('waits for messages that render after the composer', async () => {
        const page = makeDotPage({ html: `${threadHtml('')}${COMPOSER}` });
        let polls = 0;
        page.onSleep = () => {
            polls += 1;
            if (polls === 2) appendRow(page, dotRow('m9', '2026-12-15T13:41:18.000000Z', '<p>Just rendered</p>'));
        };
        expect((await dotReadCommand.func(page, {})).map(row => row.text)).toEqual(['Just rendered']);
    });

    it('opens the dot thread when the session tab is on another ChatGPT page', async () => {
        const page = makeDotPage({ url: 'https://chatgpt.com/c/some-conversation', redirects: { [CHATGPT_DOTS_URL]: THREAD_URL } });
        await dotReadCommand.func(page, {});
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.goto.mock.calls[0][0]).toBe(CHATGPT_DOTS_URL);
    });

    it('navigates directly to CHATGPT_DOTS_URL from a non-ChatGPT page without double-hopping', async () => {
        const page = makeDotPage({ url: 'https://example.com/', redirects: { [CHATGPT_DOTS_URL]: THREAD_URL } });
        await dotReadCommand.func(page, {});
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.goto.mock.calls[0][0]).toBe(CHATGPT_DOTS_URL);
    });

    it('rejects a limit that is not a positive integer instead of clamping it', async () => {
        for (const limit of [0, -1, 2.5, 'many']) {
            await expect(dotReadCommand.func(makeDotPage(), { limit })).rejects.toMatchObject({ code: 'ARGUMENT' });
        }
    });

    it('reports an empty thread as an empty result', async () => {
        const page = makeDotPage({ html: `${threadHtml('')}${COMPOSER}` });
        await expect(dotReadCommand.func(page, {})).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    });
});

describe('chatgpt dot thread opening', () => {
    const send = (page) => dotSendCommand.func(page, { prompt: 'hello' });

    it('reports a missing dot conversation as an empty result once the thread stopped loading', async () => {
        const page = makeDotPage({ url: 'https://chatgpt.com/dots', html: '<main><h1>Meet your dot</h1><button>ChatGPT</button></main>' });
        await expect(send(page)).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
        expect(page.goto).toHaveBeenCalledWith(CHATGPT_DOTS_URL, expect.anything());
        // It polled for the full load window (30 one-second waits) before giving up.
        expect(page.sleep).toHaveBeenCalledTimes(30);
    });

    it('reports a thread that never finishes loading as a timeout', async () => {
        const loading = 'https://chatgpt.com/dots/home';
        const page = makeDotPage({ url: loading, html: '<main><p>正在加载你的 dot</p></main>', redirects: { [CHATGPT_DOTS_URL]: loading } });
        await expect(send(page)).rejects.toMatchObject({ code: 'TIMEOUT' });
    });

    it('fails loudly when the thread renders without its composer', async () => {
        const page = makeDotPage({ html: threadHtml() });
        await expect(send(page)).rejects.toBeInstanceOf(CommandExecutionError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('requires a logged-in session without waiting for the thread', async () => {
        const page = makeDotPage({ url: 'https://chatgpt.com/dots', html: '<main><a href="/auth/login">Log in</a></main>' });
        await expect(dotReadCommand.func(page, {})).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
        expect(page.sleep).not.toHaveBeenCalled();
    });

    it('requires a logged-in session when ChatGPT bounces to the login page', async () => {
        const login = 'https://auth.openai.com/log-in';
        const page = makeDotPage({ url: 'https://example.com/', html: '<main><h1>Welcome back</h1></main>', redirects: { [CHATGPT_DOTS_URL]: login } });
        await expect(send(page)).rejects.toBeInstanceOf(AuthRequiredError);
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.goto.mock.calls[0][0]).toBe(CHATGPT_DOTS_URL);
        expect(page.sleep).not.toHaveBeenCalled();
    });

    it('requires a logged-in session when ChatGPT redirects to chatgpt.com/auth/login', async () => {
        const login = 'https://chatgpt.com/auth/login';
        const page = makeDotPage({ url: 'https://example.com/', html: '<main><h1>Welcome back</h1></main>', redirects: { [CHATGPT_DOTS_URL]: login } });
        await expect(dotReadCommand.func(page, {})).rejects.toBeInstanceOf(AuthRequiredError);
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.sleep).not.toHaveBeenCalled();
    });
});

describe('chatgpt dot-send', () => {
    it('types the message, submits it once and reports the dot name', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        const clickSpy = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotSendCommand.func(page, { prompt: 'What needs my decision today?' }))
            .resolves.toEqual([{ status: 'Success', dot: 'SOTA', url: THREAD_URL, injected_text: 'What needs my decision today?' }]);

        expect(clickSpy).toHaveBeenCalledTimes(1);
        expect(composerOf(page).textContent).toBe('');
    });

    it('returns the confirmed sentMessageId from sendDotMessage', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        const baselineIds = new Set(['m1', 'm2', 'm3', 'm4']);
        await expect(sendDotMessage(page, 'confirm id', baselineIds)).resolves.toBe('sent-row');
    });

    it('refuses to overwrite a non-empty unsent draft in the dot composer', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        composerOf(page).innerHTML = '<p>Existing unsent draft</p>';
        const clickSpy = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotSendCommand.func(page, { prompt: 'new message' }))
            .rejects.toBeInstanceOf(CommandExecutionError);

        expect(composerOf(page).textContent).toBe('Existing unsent draft');
        expect(clickSpy).not.toHaveBeenCalled();
    });

    it('submits using structural fallback in trailing controls for unlisted locales or icon-only buttons', async () => {
        const localizedComposer = COMPOSER.replace('aria-label="发送"', 'aria-label="Отправить"').replace('>send</button>', '><svg></svg></button>');
        const page = makeDotPage({ html: `${threadHtml()}${localizedComposer}` });
        emulateDotComposer(page);
        const clickSpy = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotSendCommand.func(page, { prompt: 'privet' }))
            .resolves.toEqual([{ status: 'Success', dot: 'SOTA', url: THREAD_URL, injected_text: 'privet' }]);
        expect(clickSpy).toHaveBeenCalledTimes(1);
    });

    it('submits using explicit type="submit" button inside trailing controls', async () => {
        const submitComposer = `<div data-codex-composer-root data-dot-composer="acct"><div data-composer-body>
            <div data-composer-input><div class="ProseMirror" role="textbox" aria-label="Message" tabindex="0" contenteditable="true"><p><br></p></div></div>
            <div data-composer-trailing-controls="true">
              <button type="button" aria-label="Custom tool">tool</button>
              <button id="send" type="submit" aria-label="Wyślij" disabled aria-disabled="true"></button>
            </div>
          </div></div>`;
        const page = makeDotPage({ html: `${threadHtml()}${submitComposer}` });
        emulateDotComposer(page);
        const clickSpy = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotSendCommand.func(page, { prompt: 'czesc' }))
            .resolves.toEqual([{ status: 'Success', dot: 'SOTA', url: THREAD_URL, injected_text: 'czesc' }]);
        expect(clickSpy).toHaveBeenCalledTimes(1);
    });

    it('does not click non-send or ambiguous buttons in trailing controls when fallback cannot identify send uniquely', async () => {
        const ambiguousComposer = `<div data-codex-composer-root data-dot-composer="acct"><div data-composer-body>
            <div data-composer-input><div class="ProseMirror" role="textbox" aria-label="Message" tabindex="0" contenteditable="true"><p><br></p></div></div>
            <div data-composer-trailing-controls="true">
              <button id="other" type="button" aria-label="Диктовка">a</button>
              <button id="send" type="button" aria-label="Отправить" disabled aria-disabled="true">b</button>
            </div>
          </div></div>`;
        const page = makeDotPage({ html: `${threadHtml()}${ambiguousComposer}` });
        emulateDotComposer(page);
        const otherClick = vi.spyOn(page.dom.window.document.getElementById('other'), 'click');
        const sendClick = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotSendCommand.func(page, { prompt: 'hello' })).rejects.toBeInstanceOf(CommandExecutionError);
        expect(otherClick).not.toHaveBeenCalled();
        expect(sendClick).not.toHaveBeenCalled();
    });

    it('does not click an earlier enabled button in trailing controls while the trailing send button is disabled', async () => {
        const disabledTrailingComposer = `<div data-codex-composer-root data-dot-composer="acct"><div data-composer-body>
            <div data-composer-input><div class="ProseMirror" role="textbox" aria-label="Message" tabindex="0" contenteditable="true"><p><br></p></div></div>
            <div data-composer-trailing-controls="true">
              <button id="other" type="button" aria-label="Диктовка">a</button>
              <button id="send" type="button" aria-label="Отправить" disabled aria-disabled="true">b</button>
            </div>
          </div></div>`;
        const page = makeDotPage({ html: `${threadHtml()}${disabledTrailingComposer}` });
        emulateDotComposer(page);
        page.onSleep = () => sendButtonOf(page).setAttribute('disabled', '');
        const otherClick = vi.spyOn(page.dom.window.document.getElementById('other'), 'click');
        const sendClick = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotSendCommand.func(page, { prompt: 'hello' })).rejects.toBeInstanceOf(CommandExecutionError);
        expect(otherClick).not.toHaveBeenCalled();
        expect(sendClick).not.toHaveBeenCalled();
    });

    it('runs the scripts that type and click through the non-retrying evaluate', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        await dotSendCommand.func(page, { prompt: 'hello' });
        expect(scriptsPassedTo(page.evaluateOnce).filter(isWriteScript)).toHaveLength(2);
        expect(scriptsPassedTo(page.evaluate).filter(isWriteScript)).toHaveLength(0);
    });

    it('fails without submitting when the composer never enables the send button', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        const clickSpy = vi.spyOn(sendButtonOf(page), 'click');
        page.onSleep = () => sendButtonOf(page).setAttribute('disabled', '');

        await expect(dotSendCommand.func(page, { prompt: 'hello' })).rejects.toBeInstanceOf(CommandExecutionError);
        expect(clickSpy).not.toHaveBeenCalled();
    });

    it('fails without submitting when the editor ends up holding a different draft', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        page.dom.window.document.execCommand = () => true;
        const clickSpy = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotSendCommand.func(page, { prompt: 'hello' })).rejects.toBeInstanceOf(CommandExecutionError);
        expect(clickSpy).not.toHaveBeenCalled();
    });

    it('does not report success when the composer cleared but the message never appears in the thread', async () => {
        const page = makeDotPage();
        emulateDotComposer(page, { post: false });
        const clickSpy = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotSendCommand.func(page, { prompt: 'hello' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', hint: expect.stringContaining('dot-read') });
        // The click is never repeated: the outcome is unknown, not "not sent".
        expect(clickSpy).toHaveBeenCalledTimes(1);
    });

    it('does not mistake an earlier message with the same text for the new one', async () => {
        const page = makeDotPage();
        emulateDotComposer(page, { post: false });
        // The thread already holds "hello" from an earlier exchange.
        appendRow(page, userRow('older-hello', '2026-12-15T13:00:00.000000Z', 'hello'));

        await expect(dotSendCommand.func(page, { prompt: 'hello' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it('refuses an empty message', async () => {
        await expect(dotSendCommand.func(makeDotPage(), { prompt: '   ' })).rejects.toMatchObject({ code: 'ARGUMENT' });
    });
});

describe('chatgpt dot-ask', () => {
    it('returns the dot reply that follows the sent message and nothing earlier', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        let ticks = 0;
        page.onSleep = () => {
            ticks += 1;
            if (ticks === 2) appendRow(page, dotRow('m6', '2026-12-16T03:35:13.894105Z', '<p>Still <em>all</em> clear</p>'));
        };

        await expect(dotAskCommand.func(page, { prompt: 'status?', stable: 4 }))
            .resolves.toEqual([{ dot: 'SOTA', url: THREAD_URL, response: 'Still all clear' }]);
        // One wait to see the composer clear, one to see the message posted, one to register the transcript,
        // then two more for the transcript to count as unchanged for 4 seconds.
        expect(ticks).toBe(6);
    });

    it('takes the baseline only after the thread has rendered its messages', async () => {
        const page = makeDotPage({ html: `${threadHtml(IDLE_TYPING)}${COMPOSER}` });
        emulateDotComposer(page, {
            onSend: () => appendRow(page, dotRow('m6', '2026-12-16T03:35:13.000000Z', '<p>Answer</p>')),
        });
        // The history appears on the first poll, before anything is sent, as it does right after the thread opens.
        let waits = 0;
        page.onSleep = () => {
            waits += 1;
            if (waits === 1) appendRow(page, dotRow('m1', '2026-12-15T13:41:18.000000Z', '<p>Older dot message</p>'));
        };

        await expect(dotAskCommand.func(page, { prompt: 'status?', stable: 2 }))
            .resolves.toMatchObject([{ response: 'Answer' }]);
    });

    it('ignores a stale prior dot message that arrived right before the sent message was posted', async () => {
        const page = makeDotPage();
        emulateDotComposer(page, { post: false });
        // A proactive/stale dot message arrives before our sent user row is appended.
        let sentClicked = false;
        sendButtonOf(page).addEventListener('click', () => {
            sentClicked = true;
            appendRow(page, dotRow('stale-dot', '2026-12-16T03:35:08.000000Z', '<p>Stale prior update</p>'));
            appendRow(page, userRow('sent-row', '2026-12-16T03:35:09.000000Z', 'status?'));
        });
        let postClickTicks = 0;
        page.onSleep = () => {
            if (!sentClicked) return;
            postClickTicks += 1;
            if (postClickTicks === 3) appendRow(page, dotRow('fresh-dot', '2026-12-16T03:35:15.000000Z', '<p>Fresh answer</p>'));
        };

        await expect(dotAskCommand.func(page, { prompt: 'status?', stable: 2 }))
            .resolves.toEqual([{ dot: 'SOTA', url: THREAD_URL, response: 'Fresh answer' }]);
    });

    it('joins several dot messages and renders them as markdown when asked', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        let ticks = 0;
        page.onSleep = () => {
            ticks += 1;
            if (ticks === 2) appendRow(page, dotRow('m6', '2026-12-16T03:35:13.000000Z', '<p>Part <strong>one</strong></p>'));
            if (ticks === 4) appendRow(page, dotRow('m7', '2026-12-16T03:35:20.000000Z', '<p>Part two</p>'));
        };

        const rows = await dotAskCommand.func(page, { prompt: 'status?', stable: 4, markdown: true });
        expect(rows[0].response).toBe('Part **one**\n\nPart two');
    });

    it('keeps waiting while the dot is shown typing', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        let ticks = 0;
        page.onSleep = () => {
            ticks += 1;
            if (ticks === 2) {
                appendRow(page, dotRow('m6', '2026-12-16T03:35:13.000000Z', '<p>Part one</p>'));
                setTyping(page, true);
            }
            if (ticks === 4) {
                setTyping(page, false);
                appendRow(page, dotRow('m7', '2026-12-16T03:35:20.000000Z', '<p>Part two</p>'));
            }
        };

        await expect(dotAskCommand.func(page, { prompt: 'status?', stable: 2 }))
            .resolves.toMatchObject([{ response: 'Part one\n\nPart two' }]);
    });

    it('times out without inventing a reply when the dot stays silent', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        page.onSleep = () => appendRow(page, userRow('m5', '2026-12-16T03:35:09.000000Z', 'status?'));

        await expect(dotAskCommand.func(page, { prompt: 'status?', timeout: 10, stable: 2 }))
            .rejects.toBeInstanceOf(TimeoutError);
    });

    it('refuses to overwrite a non-empty unsent draft before asking', async () => {
        const page = makeDotPage();
        emulateDotComposer(page);
        composerOf(page).innerHTML = '<p>Unsent question</p>';
        const clickSpy = vi.spyOn(sendButtonOf(page), 'click');

        await expect(dotAskCommand.func(page, { prompt: 'status?' })).rejects.toBeInstanceOf(CommandExecutionError);
        expect(composerOf(page).textContent).toBe('Unsent question');
        expect(clickSpy).not.toHaveBeenCalled();
    });

    it('rejects timeouts and stability windows that are not integers', async () => {
        for (const kwargs of [{ timeout: 0 }, { timeout: 1.5 }, { stable: -1 }]) {
            await expect(dotAskCommand.func(makeDotPage(), { prompt: 'status?', ...kwargs })).rejects.toMatchObject({ code: 'ARGUMENT' });
        }
    });
});

describe('dot typing status', () => {
    it('is off while the mounted indicator is idle', async () => {
        expect(await isDotTyping(makeDotPage())).toBe(false);
    });

    it('is on when ChatGPT shows the indicator or its typing bubble', async () => {
        const shown = threadHtml().replace('aria-live="polite" data-visible="false"', 'aria-live="polite" data-visible="true"');
        expect(await isDotTyping(makeDotPage({ html: `${shown}${COMPOSER}` }))).toBe(true);
        const bubbling = threadHtml().replace('data-active="false"', 'data-active="true"');
        expect(await isDotTyping(makeDotPage({ html: `${bubbling}${COMPOSER}` }))).toBe(true);
    });
});

describe('dot reply matching', () => {
    const message = (Id, Role, Text) => ({ Id, Role, Text });
    const baseline = new Set(['old-question', 'old-answer']);

    it('answers only with dot messages after the confirmed sentMessageId', () => {
        const messages = [
            message('old-question', 'User', 'status?'),
            message('old-answer', 'Dot', 'old reply'),
            message('stale-proactive', 'Dot', 'unsolicited prior message'),
            message('new-question', 'User', 'status?'),
            message('new-answer', 'Dot', 'new reply'),
        ];
        expect(findDotReply(messages, 'new-question', baseline).map(item => item.Id)).toEqual(['new-answer']);
    });

    it('still anchors to sentMessageId when the sent bubble text is reformatted', () => {
        const messages = [
            message('old-answer', 'Dot', 'old reply'),
            message('rewritten-question', 'User', 'status (edited)'),
            message('new-answer', 'Dot', 'new reply'),
        ];
        expect(findDotReply(messages, 'rewritten-question', baseline).map(item => item.Id)).toEqual(['new-answer']);
    });

    it('does not return older dot messages when the baseline missed part of the history', () => {
        const messages = [
            message('old-question', 'User', 'status?'),
            message('old-answer', 'Dot', 'old reply'),
            message('sent-question', 'User', 'status?'),
            message('new-answer', 'Dot', 'new reply'),
        ];
        expect(findDotReply(messages, 'sent-question', new Set()).map(item => item.Id)).toEqual(['new-answer']);
    });

    it('returns empty when sentMessageId is not present, preventing stale prior replies from matching', () => {
        const messages = [
            message('old-question', 'User', 'status?'),
            message('old-answer', 'Dot', 'old reply'),
            message('stale-unbaselined', 'Dot', 'stale prior reply'),
        ];
        expect(findDotReply(messages, 'missing-sent-id', baseline)).toEqual([]);
    });

    it('recognizes only dot thread URLs', () => {
        expect(isDotThreadUrl(THREAD_URL)).toBe(true);
        expect(isDotThreadUrl(`${THREAD_URL}?x=1`)).toBe(true);
        for (const url of ['https://chatgpt.com/dots', 'https://chatgpt.com/dots/', 'https://chatgpt.com/dots/home', 'https://chatgpt.com/c/abc', 'https://example.com/dots/a~b']) {
            expect(isDotThreadUrl(url)).toBe(false);
        }
    });
});

describe('dot command definitions', () => {
    it('declare read/write access and snake_case columns', async () => {
        const { getRegistry } = await import('@jackwener/opencli/registry');
        await import('./dot-read.js');
        await import('./dot-send.js');
        await import('./dot-ask.js');
        for (const name of ['dot-read', 'dot-send', 'dot-ask']) {
            const command = getRegistry().get(`chatgpt/${name}`);
            expect(command, name).toBeTruthy();
            expect(command.access, name).toBe(name === 'dot-read' ? 'read' : 'write');
            for (const column of command.columns) {
                expect(column, `${name} column ${column}`).toMatch(/^[a-z][a-z0-9_]*$/);
            }
        }
    });
});
