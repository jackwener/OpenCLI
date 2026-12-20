import { CommandExecutionError } from '@jackwener/opencli/errors';

import { detectDoubaoVerificationScript, isDoubaoChatUrl } from './utils.js';

export const COMPOSER_SELECTOR = '[contenteditable="true"][role="textbox"],.tiptap[contenteditable="true"],.chat-input [contenteditable="true"],textarea';
export const SEND_SELECTOR = 'button, [role="button"]';
const MODE_TRIGGER_SELECTOR = '[aria-haspopup="menu"]';
const MODE_ITEM_SELECTOR = '[role="menu"][data-state="open"] [role="menuitem"]';

// Read only the composer and actual message containers, never the sidebar or
// homepage suggestions. Keep DOM reads together so indices refer to one snapshot.
export const chatStateScript = `(() => {
    if (location.origin !== 'https://www.doubao.com' || !/^\\/chat(?:\\/|$)/.test(location.pathname)) return { url: location.href };
    const visible = (element) => {
        if (element.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
        if (!(element instanceof HTMLElement)) return false;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const text = (element) => (element?.innerText ?? element?.textContent ?? '').trim();
    const allInputs = [...document.querySelectorAll(${JSON.stringify(COMPOSER_SELECTOR)})];
    const inputs = allInputs.filter(visible);
    const input = inputs.length === 1 ? inputs[0] : null;
    const buttons = [...document.querySelectorAll(${JSON.stringify(SEND_SELECTOR)})];
    const form = input?.closest('form, [role="form"], [data-testid="chat_input"], .chat-input');
    const sends = buttons.filter(button => {
        if (!input || !visible(button) || (form && !form.contains(button))) return false;
        if (button.id === 'flow-end-msg-send') return true;
        const label = button.getAttribute('aria-label') || button.title || text(button);
        return form && /^(?:send(?: message)?|发送(?:消息)?|傳送(?:訊息)?|發送(?:訊息)?)(?:\\s*\\(enter\\))?$/i.test(label.trim());
    });
    const send = sends.length === 1 ? sends[0] : null;
    const rect = send?.getBoundingClientRect();
    const point = rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, w: rect.width, h: rect.height } : null;
    const hit = point ? document.elementFromPoint(point.x, point.y) : null;
    const modeTriggers = [...document.querySelectorAll(${JSON.stringify(MODE_TRIGGER_SELECTOR)})];
    const triggers = modeTriggers.filter(element => visible(element) && /^豆包(?:\\s|$)/.test(text(element)) && text(element).length < 80);
    const trigger = triggers.length === 1 ? triggers[0] : null;
    const modeItems = [...document.querySelectorAll(${JSON.stringify(MODE_ITEM_SELECTOR)})];
    const items = modeItems.map((element, index) => ({
        index,
        text: text(element),
        label: text(element.querySelector('span')),
        disabled: element.hasAttribute('data-disabled') || element.getAttribute('aria-disabled') === 'true',
        visible: visible(element),
        focused: element === document.activeElement || element.contains(document.activeElement),
    })).filter(item => item.visible);
    const challenge = (${detectDoubaoVerificationScript()}).detected;
    const users = [];
    const replies = [];
    for (const element of document.querySelectorAll('[class*="bg-g-send-msg-bubble"], [data-reply-message="true"]')) {
        if (!visible(element)) continue;
        if (!element.matches('[data-reply-message="true"]')) {
            users.push({ id: element.closest('[data-message-id]')?.getAttribute('data-message-id'), text: text(element) });
            continue;
        }
        const bodies = [...element.querySelectorAll('.flow-markdown-body,.md-box-root')].filter(visible);
        const body = bodies.filter(node => !bodies.some(other => other !== node && other.contains(node))).map(text).filter(Boolean).join('\\n');
        const links = [...element.querySelectorAll('a[href]')].filter(visible).map(link => {
            try {
                const url = new URL(link.href);
                const target = url.hostname === 'link.wtturl.cn' ? url.searchParams.get('target') : null;
                const result = target ? new URL(target) : url;
                return /^https?:$/.test(result.protocol) ? result.href : '';
            } catch { return ''; }
        }).filter(Boolean);
        replies.push({
            userId: users.at(-1)?.id,
            id: element.querySelector('[data-message-id]')?.getAttribute('data-message-id') || element.getAttribute('data-message-id'),
            text: body,
            links: [...new Set(links)],
            done: !!element.querySelector('[data-foundation-type="receive-message-action-bar"]') && !element.querySelector('[data-streaming="true"]'),
        });
    }
    return {
        url: location.href,
        inputCount: inputs.length,
        inputIndex: allInputs.indexOf(input),
        input: input ? (input.value ?? text(input)) : '',
        sendIndex: buttons.indexOf(send),
        sendReady: !!send && !send.disabled && send.getAttribute('aria-disabled') !== 'true' && !!hit && (send === hit || send.contains(hit)),
        point,
        modeLabel: text(trigger),
        modeSelector: trigger?.id ? '[id=' + JSON.stringify(trigger.id) + '][aria-haspopup="menu"]' + (trigger.tagName !== 'BUTTON' && trigger.querySelector('button') ? ' button' : '') : null,
        modeItems: items,
        challenge,
        generating: [...document.querySelectorAll('[data-streaming="true"]')].some(visible),
        users,
        replies,
        knownIds: [...document.querySelectorAll('[data-message-id]')].map(el => el.getAttribute('data-message-id')),
    };
})()`;

export async function readChatState(page, expectedUrl) {
    const state = await page.evaluate(chatStateScript);
    if (!isDoubaoChatUrl(state?.url) || (expectedUrl && state.url !== expectedUrl)) {
        throw new CommandExecutionError('Doubao chat page changed', 'Inspect the current conversation before retrying.');
    }
    if (state.challenge) {
        throw new CommandExecutionError('Doubao requires human verification',
            'Complete verification in Chrome and inspect the conversation before retrying. No automatic resend was attempted.');
    }
    return state;
}

export async function selectDoubaoMode(page, mode, initial) {
    let state = initial ?? await readChatState(page);
    const url = state.url;
    if (mode === 'current') return state.modeLabel;
    if (!state.modeSelector) {
        throw new CommandExecutionError('Could not find a unique Doubao mode selector', 'No prompt was sent. Check the mode menu in Chrome.');
    }
    // Target the native button inside the Radix trigger, using the observed ID.
    // The wrapper can otherwise be retargeted to a clickable ancestor.
    await page.click(state.modeSelector);
    const menuDeadline = Date.now() + 5000;
    while (Date.now() < menuDeadline) {
        state = await readChatState(page, url);
        if (state.modeItems.length) break;
        await page.wait(0.1);
    }
    const matches = state.modeItems.filter(item => mode === 'fast'
        ? /^豆包\s*快速$/.test(item.text)
        : /专家|專家/.test(item.text));
    if (matches.length !== 1 || matches[0].disabled || !matches[0].label) {
        throw new CommandExecutionError(`Doubao ${mode} mode is unavailable or ambiguous`, 'No prompt was sent. Check the available modes for this account in Chrome.');
    }
    const item = matches[0];
    // Verify focus before Enter so it cannot submit the composer if the menu
    // disappeared during selection. No prompt has been inserted at this point.
    await page.focus(MODE_ITEM_SELECTOR, { nth: item.index });
    state = await readChatState(page, url);
    const focused = state.modeItems.find(candidate => candidate.index === item.index);
    if (!focused?.focused || focused.text !== item.text) {
        throw new CommandExecutionError('Doubao mode menu changed before selection', 'No prompt was sent. Inspect the page before retrying.');
    }
    await page.pressKey('Enter');
    const selectionDeadline = Date.now() + 5000;
    while (Date.now() < selectionDeadline) {
        state = await readChatState(page, url);
        if (!state.modeItems.length && state.modeLabel === item.label) return state.modeLabel;
        await page.wait(0.1);
    }
    throw new CommandExecutionError(`Could not confirm Doubao ${mode} mode`, 'No prompt was sent. Check the selected mode.');
}
