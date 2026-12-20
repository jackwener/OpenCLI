import { ArgumentError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { DEEPSEEK_URL, MESSAGE_SELECTOR, TEXTAREA_SELECTOR, parseThinkingResponse } from './utils.js';

const FILE_INPUT = 'input[type="file"]';
const SEND = 'button.ds-button--primary, div.ds-icon-button[role="button"]:not(.ds-toggle-button)';

export function validatePrompt(prompt, timeout) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw new ArgumentError('A non-empty DeepSeek prompt is required.');
    if (!Number.isSafeInteger(timeout) || timeout < 1) throw new ArgumentError('--timeout must be a positive integer.');
}

export function chatPath(url) {
    if (!URL.canParse(url)) return null;
    const { origin, pathname } = new URL(url);
    return origin + '/' === DEEPSEEK_URL && (pathname === '/' || /^\/a\/chat\/s\/[\w-]+$/.test(pathname)) ? pathname : null;
}

function unconfirmed() {
    throw new CliError('command_result_unknown', 'DeepSeek submission could not be confirmed.',
        'Check the intended chat before retrying. The prompt may already have been sent.');
}

// Serialized into the page. Read the same user/assistant boundary during
// acknowledgement and reply polling. Prefer explicit roles to legacy classes.
function transcript(selector) {
    return [...document.querySelectorAll(selector)].map(node => {
        const explicit = node.getAttribute('data-message-author-role') || node.getAttribute('data-role');
        return {
            node, id: node.closest('[data-message-id]')?.getAttribute('data-message-id'),
            user: explicit ? explicit === 'user' : !node.querySelector('.ds-markdown') && node.classList.length > 2,
            visible: !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).display !== 'none'
                && getComputedStyle(node).visibility !== 'hidden',
            text: (node.innerText ?? node.textContent).trim(),
        };
    });
}

function composer({ route, fresh, boxSelector, sendSelector, fileSelector }) {
    if (location.origin !== 'https://chat.deepseek.com' || location.pathname !== route
        || (fresh && document.querySelector('.ds-message'))) return { error: 'DeepSeek conversation changed' };
    const available = el => !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
        getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden';
    const boxes = [...document.querySelectorAll(boxSelector)].filter(available);
    const box = boxes[0];
    if (boxes.length !== 1 || box.disabled || box.readOnly || box.matches('[aria-disabled="true"]')) {
        return { error: 'No unique editable DeepSeek composer' };
    }
    if (document.querySelector('[data-streaming="true"],[data-testid="stop-button"]')) {
        return { error: 'DeepSeek is still generating a response' };
    }
    const form = box.closest('form, [role="form"]');
    let root = form ?? box.parentElement;
    while (root && !form && root !== document.body && !root.querySelector(sendSelector)) root = root.parentElement;
    if (!root || root === document.body) return { error: 'Could not locate the DeepSeek composer controls' };
    const buttons = [...root.querySelectorAll(sendSelector)].filter(el => available(el) && el.querySelector('svg'));
    const primary = buttons.filter(el => el.matches('button.ds-button--primary'));
    const candidates = primary.length ? primary : buttons;
    const button = candidates.length === 1 ? candidates[0] : null;
    const ready = button && !button.matches(':disabled,[aria-disabled="true"],[aria-busy="true"]');
    const files = root.querySelectorAll(fileSelector);
    const file = files.length === 1 && document.querySelectorAll(fileSelector).length === 1 ? files[0] : null;
    const preview = root.querySelector('img[src^="blob:"],img[src^="data:image/"],canvas,video,[class*="preview"]');
    const hasPreview = name => !!preview || [...root.querySelectorAll('span,div,[title]')].some(el =>
        available(el) && (el.title === name || (!el.children.length && el.textContent.trim() === name)));
    return { box, button, ready, file, hasPreview, attached: !!(preview || file?.files?.length) };
}

async function clickAndConfirm(target, prompt, controls, read) {
    const { box, button, ready, error, hasPreview, attached } = controls(target);
    if (error) return { error };
    if (box.value.replace(/\r\n?/g, '\n') !== prompt.replace(/\r\n?/g, '\n')) return { error: 'DeepSeek draft changed before submission' };
    if (target.fileName ? !hasPreview(target.fileName) : attached) return { error: 'DeepSeek attachments changed before submission' };
    if (!button || !ready) return { error: 'DeepSeek send button stayed disabled or was ambiguous' };
    const before = read(target.messages);
    const nodes = new Set(before.map(row => row.node));
    const userCount = before.filter(row => row.user).length;
    const ids = new Set(before.map(row => row.id).filter(Boolean));
    button.click();
    let route = target.route;
    let confirmed;
    for (let tick = 0; tick < 26; tick++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (location.origin !== 'https://chat.deepseek.com') return null;
        if (location.pathname !== route) {
            if (route !== '/' || !/^\/a\/chat\/s\/[\w-]+$/.test(location.pathname)) return null;
            route = location.pathname;
        }
        const users = read(target.messages).filter(row => row.user);
        const user = users.at(-1);
        const matches = user?.visible && user.text === prompt.trim() && !nodes.has(user.node) && !ids.has(user.id)
            && users.length === userCount + 1
            && document.querySelector(target.boxSelector)?.value === '';
        if (!matches) {
            if (confirmed || tick >= 19) return null;
            continue;
        }
        confirmed ??= { node: user.node, id: user.id, tick };
        if (confirmed.id ? user.id !== confirmed.id : user.node !== confirmed.node) return null;
        // Wait out an optimistic bubble that might still be rolled back.
        if (tick - confirmed.tick >= 6 && route !== '/') return { route, id: user.id, users: users.length };
    }
    return null;
}

async function attachFile(page, path, inspect) {
    const { stat } = await import('node:fs/promises');
    const { resolve, basename } = await import('node:path');
    const file = resolve(path);
    const info = await stat(file).catch(() => null);
    if (!info?.isFile() || info.size > 100 * 1024 * 1024) throw new ArgumentError('Use a readable file up to 100 MB.');
    const name = basename(file);
    const status = await inspect('upload', name);
    if (!status?.ready) throw new CommandExecutionError(status?.error || 'DeepSeek upload control unavailable.',
        'Open the intended composer and clear any existing draft or attachment.');
    if (page.setFileInput) await page.setFileInput([file], FILE_INPUT);
    else if (page.uploadFiles) {
        const receipt = await page.uploadFiles(FILE_INPUT, [file]);
        if (!receipt?.uploaded || receipt.files !== 1 || (receipt.file_names?.length && receipt.file_names[0] !== name)) {
            throw new CommandExecutionError('DeepSeek returned an inconsistent file receipt.', 'Inspect the attachment before retrying.');
        }
    } else throw new CommandExecutionError('Native file input is unavailable.', 'Update the browser bridge before attaching a file.');
    for (let i = 0; i < 20; i++) {
        await page.wait(1);
        const state = await inspect('preview', name);
        if (state?.error) throw new CommandExecutionError(state.error);
        if (state?.ready) return name;
    }
    throw new CommandExecutionError('DeepSeek did not confirm the attachment.', 'Check the upload before retrying. No prompt was sent.');
}

export async function submitPrompt(page, prompt, route, file) {
    const target = { route, fresh: route === '/', boxSelector: TEXTAREA_SELECTOR, sendSelector: SEND, fileSelector: FILE_INPUT, messages: MESSAGE_SELECTOR };
    const inspect = (phase, fileName) => {
        const script = `(() => {
            const { error, box, ready, attached, file, hasPreview } = (${composer.toString()})(${JSON.stringify(target)});
            if (error) return { error };
            if (box.value) return { error: 'DeepSeek has an unsent draft' };
            const name = ${JSON.stringify(fileName) ?? 'null'};
            const phase = ${JSON.stringify(phase)};
            if (phase === 'upload') return { ready: !!file && !file.disabled && !attached && !hasPreview(name) };
            if (phase === 'preview') return { ready: !!ready && hasPreview(name) };
            if (name ? !hasPreview(name) : attached) return { error: 'Unexpected DeepSeek attachment state' };
            box.focus();
            return { ready: document.activeElement === box };
        })()`;
        return phase === 'focus' ? evaluateOnce(page, script) : page.evaluate(script);
    };
    const type = page.nativeType ?? page.insertText;
    if (!type) throw new CommandExecutionError('DeepSeek requires native text input.', 'Update the browser bridge.');
    if (file) target.fileName = await attachFile(page, file, inspect);
    const focused = await inspect('focus', target.fileName);
    if (!focused?.ready) throw new CommandExecutionError(focused?.error || 'Could not focus the DeepSeek composer.',
        'Check the requested conversation and draft before retrying.');
    await type.call(page, prompt);
    await page.wait(0.6);
    const result = await evaluateOnce(page, `(${clickAndConfirm.toString()})(${JSON.stringify(target)}, ${JSON.stringify(prompt)}, ${composer.toString()}, ${transcript.toString()})`)
        .catch(unconfirmed);
    if (result?.error) throw new CommandExecutionError(result.error, 'The prompt was not sent. Inspect the draft.');
    if (!result?.route) unconfirmed();
    return result;
}

function pairedReply(receipt, prompt, selector, read) {
    if (location.origin !== 'https://chat.deepseek.com' || location.pathname !== receipt.route) return { changed: true };
    const rows = read(selector);
    const users = rows.filter(row => row.user);
    const user = users.at(-1);
    if (users.length !== receipt.users || !user?.visible || user.text !== prompt.trim()
        || (receipt.id && receipt.id !== user.id)) return { changed: true };
    const reply = rows[rows.indexOf(user) + 1];
    if (!reply?.visible || reply.user || !reply.text || document.querySelector('[data-streaming="true"],[data-testid="stop-button"]')) return null;
    const think = reply.node.querySelector('.ds-markdown--think,[class*="think"]');
    const answers = [...reply.node.querySelectorAll('.ds-markdown')].filter(el => !think?.contains(el));
    const text = el => (el.innerText ?? el.textContent).trim();
    const response = answers.map(text).filter(Boolean).join('\n\n');
    if (think && !response) return null;
    const header = reply.node.querySelector('.ds-thinking-header')?.textContent || reply.text;
    return {
        response: response || reply.text,
        thinking: think ? text(think) : null,
        thinking_time: header.match(/(?:Thought for |已思考（用时 )([\d.]+)/)?.[1] ?? null,
    };
}

export async function waitForResponse(page, receipt, prompt, timeoutMs, thinking) {
    const deadline = Date.now() + timeoutMs;
    const script = `(${pairedReply.toString()})(${JSON.stringify(receipt)}, ${JSON.stringify(prompt)}, ${JSON.stringify(MESSAGE_SELECTOR)}, ${transcript.toString()})`;
    let last;
    let since;
    while (Date.now() < deadline) {
        await page.wait(1);
        const result = await page.evaluate(script);
        if (result?.changed) throw new CommandExecutionError('The submitted DeepSeek conversation changed.',
            'Inspect the submitted message in the original conversation. Do not send it again.');
        const value = result?.thinking != null ? result : parseThinkingResponse(result?.response);
        if (!value?.response) { last = null; continue; }
        const signature = JSON.stringify(value);
        if (last !== signature) { last = signature; since = Date.now(); }
        else if (Date.now() - since >= 3000 && Date.now() <= deadline) return thinking ? value : value.response;
    }
    return null;
}
