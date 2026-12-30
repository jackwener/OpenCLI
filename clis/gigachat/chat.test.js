import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { serializeFunctionForEval } from '@jackwener/opencli/browser/utils';
import { askCommand, modelsCommand, readCommand, statusCommand } from './chat.js';

const windows = [];
afterEach(() => {
    for (const win of windows.splice(0)) win.close();
});

function fixture() {
    const { window } = new JSDOM(`<main></main><form>
        <textarea id="chat-input-textarea"></textarea>
        <button type="button" data-da_name="InputSubmitButton">Send</button>
        <button type="button" data-da_name="PromptFormInputModeGigaButton" aria-checked="true">Быстрый ответ</button>
        <button type="button" data-da_name="PromptFormInputModeReasoningButton" aria-checked="false">Продуманный ответ</button>
        </form>`, { runScripts: 'outside-only', url: 'https://giga.chat/' });
    windows.push(window);
    const { document } = window;
    const box = document.querySelector('textarea');
    const button = document.querySelector('[data-da_name="InputSubmitButton"]');
    const fast = document.querySelector('[aria-checked="true"]');
    const reasoning = document.querySelector('[aria-checked="false"]');
    const click = vi.fn();
    button.onclick = click;
    reasoning.onclick = vi.fn(() => {
        fast.setAttribute('aria-checked', 'false');
        reasoning.setAttribute('aria-checked', 'true');
    });
    document.elementFromPoint = () => button;
    window.HTMLElement.prototype.getClientRects = function () { return this.hidden ? [] : [{}]; };
    const evaluate = async (fn, ...args) => window.eval(typeof fn === 'function' ? serializeFunctionForEval(fn, args) : fn);
    const page = {
        evaluate, goto: vi.fn(), evaluateOnce: vi.fn(evaluate),
        waitForFunction: async (fn, arg) => {
            const state = await evaluate(fn, arg);
            if (!state) throw new Error('Predicate not ready');
            return state;
        },
    };
    const move = path => window.history.replaceState({}, '', path);
    function turn(prompt, answer) {
        box.value = '';
        const root = document.querySelector('main');
        const user = document.createElement('div');
        user.className = 'MessageItem-styled__UserRow';
        user.textContent = prompt;
        root.append(user);
        if (answer) {
            root.insertAdjacentHTML('beforeend', `<div class="MessageItem-styled__AssistantRow">
                <div class="MessageItem-styled__AssistantContent">
                    <div class="thought">private reasoning</div><div class="MarkdownRoot"></div>
                </div><button data-da_name="MessageCopyButton">Copy</button></div>`);
            [...root.querySelectorAll('.MarkdownRoot')].at(-1).textContent = answer;
        }
    }
    return { page, box, button, click, reasoning, move, turn, document };
}

it('reports observed modes and does not assume that a missing profile indicates login', async () => {
    const { page } = fixture();
    expect(await statusCommand.func(page)).toEqual([{ logged_in: null, mode: 'fast', generating: false, url: 'https://giga.chat/' }]);
    expect(await modelsCommand.func(page)).toEqual([
        { mode: 'fast', label: 'Быстрый ответ', selected: true },
        { mode: 'reasoning', label: 'Продуманный ответ', selected: false },
    ]);
});

it('preview does not change mode, type or click', async () => {
    const { page, box, click, reasoning } = fixture();
    const [preview] = await askCommand.func(page, { prompt: 'hi', review: true, mode: 'reasoning' });
    expect(preview.submitted).toBe(false);
    expect(box.value).toBe('');
    expect(reasoning.onclick).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
});

it('reads only the last completed answer and ignores the reasoning pane and stale responses', async () => {
    const { page, turn } = fixture();
    turn('question', 'answer');
    expect((await readCommand.func(page, {}))[0].response).toBe('answer');
    turn('pending');
    await expect(readCommand.func(page, {})).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
});

it('blocks off-site destinations, redirected sessions and navigation that would discard a draft', async () => {
    const { page, box } = fixture();
    const url = 'https://giga.chat/sessions/test';
    await expect(readCommand.func(page, { url: 'https://giga.chat.example.com/sessions/test' })).rejects.toMatchObject({ code: 'ARGUMENT' });
    box.value = 'keep this';
    await expect(readCommand.func(page, { url })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(page.goto).not.toHaveBeenCalled();
    box.value = '';
    await expect(readCommand.func(page, { url })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});

it.each(['attachment', 'draft', 'login', 'consent', 'quota', 'mode change', 'obstruction', 'redirect', 'draft changed'])(
    'stops before submission on %s', async reason => {
        const { page, box, click, move, document } = fixture();
        const add = html => document.body.insertAdjacentHTML('beforeend', html);
        if (reason === 'attachment') add('<div data-attachment-id="1">file</div>');
        if (reason === 'draft') box.value = 'private draft';
        if (reason === 'login') add('<button>Войти по Сбер ID</button>');
        if (reason === 'quota') add('<div role="alert">Достигнут лимит</div>');
        if (reason === 'consent') add('<div role="dialog">Пользовательское соглашение<input type="checkbox"></div>');
        if (reason === 'mode change') box.oninput = () => document.querySelector('[aria-checked="true"]').remove();
        if (reason === 'obstruction') document.elementFromPoint = () => document.body;
        if (reason === 'redirect') box.oninput = () => move('/sessions/wrong');
        if (reason === 'draft changed') box.oninput = () => { box.value = 'other'; };
        await expect(askCommand.func(page, { prompt: 'test', mode: 'fast' })).rejects.toMatchObject({
            code: reason === 'login' ? 'AUTH_REQUIRED' : 'COMMAND_EXEC',
        });
        expect(click).not.toHaveBeenCalled();
        if (reason === 'consent') expect(document.querySelector('input').checked).toBe(false);
        if (reason === 'draft') expect(box.value).toBe('private draft');
    },
);

it('cannot change mode in an existing session', async () => {
    const { page, move, reasoning, click } = fixture();
    move('/sessions/current');
    await expect(askCommand.func(page, { prompt: 'test', mode: 'reasoning' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(reasoning.onclick).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
});

it.each(['wrong echo', 'lost receipt', 'switched session'])('does not replay a submission: %s', async reason => {
    const { page, move, turn, click } = fixture();
    move('/sessions/current');
    click.mockImplementation(() => {
        if (reason === 'switched session') move('/sessions/wrong');
        turn(reason === 'wrong echo' ? 'different' : 'test', 'not our response');
    });
    if (reason === 'lost receipt') {
        const read = page.evaluate;
        page.evaluate = async (...args) => {
            if (click.mock.calls.length) throw new Error('disconnected');
            return read(...args);
        };
    }
    await expect(askCommand.func(page, { prompt: 'test' })).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(click).toHaveBeenCalledTimes(1);
});

it('verifies the selected mode and pairs a new answer with its matching multiline prompt', async () => {
    const { page, box, click, move, reasoning, turn } = fixture();
    click.mockImplementation(() => { move('/sessions/assigned'); turn(box.value, '42'); });
    const [row] = await askCommand.func(page, { prompt: 'Сколько будет\n"17 + 25"?', mode: 'reasoning' });
    expect(click).toHaveBeenCalledTimes(1);
    expect(reasoning.onclick).toHaveBeenCalledTimes(1);
    expect(row).toEqual({ submitted: true, response: '42', url: 'https://giga.chat/sessions/assigned' });
});

it('never returns reasoning as the final answer when the answer body is missing', async () => {
    const { page, document, turn } = fixture();
    turn('question', 'answer');
    document.querySelector('.MarkdownRoot').remove();
    await expect(readCommand.func(page, {})).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
});

it('does not click Send twice if the first click loses its acknowledgement', async () => {
    const { page, click } = fixture();
    const once = page.evaluateOnce;
    page.evaluateOnce = async js => {
        const result = await once(js);
        if (result.clicked) throw new Error('connection lost');
        return result;
    };
    await expect(askCommand.func(page, { prompt: 'test' })).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(click).toHaveBeenCalledTimes(1);
});

it('rejects a late file agreement without accepting it', async () => {
    const { page, box, click, document } = fixture();
    box.oninput = () => document.body.insertAdjacentHTML('beforeend', '<div role="dialog">User agreement<button>Continue</button></div>');
    await expect(askCommand.func(page, { prompt: 'test' })).rejects.toThrow(/user decision/);
    expect(click).not.toHaveBeenCalled();
});
