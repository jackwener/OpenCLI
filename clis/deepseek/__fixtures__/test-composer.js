import { afterEach, vi } from 'vitest';
import { JSDOM } from 'jsdom';
const id = '749e6bbd-6a45-4440-beaa-ae5238bf06d8';
const route = '/a/chat/s/' + id;
const prompt = 'fixture prompt';
const windows = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const w of windows.splice(0)) w.close();
});

function fixture(options = {}) {
    let now = 1;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { window } = new JSDOM(`<main></main><form>
        <textarea placeholder="Message DeepSeek">${options.draft ?? ''}</textarea>
        <input type="file"><button type="button" class="ds-button--primary" ${options.disabled ? 'disabled' : ''}><svg></svg></button>
        </form>`, { runScripts: 'outside-only', url: 'https://chat.deepseek.com' + (options.path ?? route) });
    windows.push(window);
    const { document, history } = window;
    const box = document.querySelector('textarea');
    const button = document.querySelector('button');
    const presses = vi.fn();
    box.onkeydown = presses;
    const move = path => history.replaceState({}, '', path);
    const bubble = (text, user = true, mid = 'new') => {
        const node = document.createElement('div');
        node.className = user ? 'ds-message user extra' : 'ds-message';
        node.dataset.messageId = mid;
        node.dataset.messageAuthorRole = user ? 'user' : 'assistant';
        node.innerText = text;
        document.querySelector('main').append(node);
        return node;
    };
    if (options.old) bubble(prompt, true, 'old');
    const click = vi.fn(() => {
        if (options.switchOnClick) move('/a/chat/s/unrelated');
        if (options.noEcho) return;
        if (options.openChat) move(route);
        box.value = '';
        const echo = bubble(options.echo ?? prompt, !options.assistant, options.oldId ? 'old' : 'new');
        if (options.hidden) echo.hidden = true;
        if (options.answer) {
            const reply = bubble(options.answer, false, 'reply');
            if (options.thinking) reply.innerHTML = '<div class="ds-markdown--think">Reasoning</div><div class="ds-markdown">answer</div>';
        }
    });
    button.onclick = click;
    const type = text => {
        box.value = text;
        if (options.switchOnType) move('/a/chat/s/elsewhere');
    };
    window.setTimeout = (done, ms) => { now += ms; done(); };
    const evaluate = async js => {
        const result = await window.eval(js);
        if (click.mock.calls.length && options.lost) throw new Error('Promise was collected');
        return result;
    };
    const page = {
        evaluate: vi.fn(evaluate), evaluateOnce: vi.fn(evaluate),
        goto: vi.fn(), wait: vi.fn(async t => {
            if (typeof t === 'number') now += t * 1000;
            if (options.onWait) options.onWait({ move, bubble, clicked: click.mock.calls.length });
        }),
        nativeType: vi.fn(async text => type(text)),
        setFileInput: vi.fn(async () => {
            if (options.fileError) throw options.fileError;
            const name = document.createElement('span');
            name.textContent = 'README.md';
            document.querySelector('form').append(name);
        }),
    };
    return { page, click, box, button, presses, bubble, move, document };
}

export { id, route, prompt, fixture };
