import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { serializeFunctionForEval } from '@jackwener/opencli/browser/utils';
import { askCommand, modelsCommand, readCommand, statusCommand } from './chat.js';

const windows = [];
afterEach(() => {
    for (const win of windows.splice(0)) win.close();
});

function fixture() {
    const { window } = new JSDOM(`<main data-testid="alice-chat"></main>
        <textarea data-testid="inputbase-textarea"></textarea>
        <button data-testid="oknyx" aria-label="Отправить"></button>
        <button data-testid="chat-sidebar-hybrid-trigger">private name</button>
        <button aria-label="Выбор режима интеллекта Алисы" aria-expanded="false">Интеллект: Авто</button>`,
    { url: 'https://alice.yandex.ru/chat/start', runScripts: 'outside-only', pretendToBeVisual: true });
    windows.push(window);
    const { document } = window;
    const box = document.querySelector('textarea');
    const button = document.querySelector('[data-testid="oknyx"]');
    window.HTMLElement.prototype.getClientRects = function () { return this.hidden ? [] : [{}]; };
    document.elementFromPoint = () => button;
    document.hasFocus = () => true;
    const evaluate = async (fn, ...args) => window.eval(typeof fn === 'function' ? serializeFunctionForEval(fn, args) : fn);
    const page = {
        evaluate, evaluateOnce: evaluate, goto: vi.fn(),
        waitForFunction: async (fn, arg) => {
            const result = await evaluate(fn, arg);
            if (!result) throw new Error('Predicate not ready');
            return result;
        },
        nativeClick: vi.fn(),
    };
    function turn(prompt, text) {
        box.value = '';
        const row = document.createElement('div');
        row.className = 'Message Message_from_user';
        row.textContent = prompt;
        document.querySelector('main').append(row);
        if (text) {
            const reply = document.createElement('div');
            reply.dataset.testid = 'futuris-card-renderer-progressive-markdown';
            reply.textContent = text;
            const copy = document.createElement('button');
            copy.dataset.testid = 'context-menu-copy-button';
            document.querySelector('main').append(reply, copy);
        }
    }
    return { page, box, button, document, turn, move: path => window.history.replaceState({}, '', path) };
}

it('keeps account text out of status, and review leaves the draft alone', async () => {
    const { page, box } = fixture();
    box.value = 'draft';
    expect(await statusCommand.func(page)).toEqual([{
        logged_in: true, mode: 'Авто', generating: false, url: 'https://alice.yandex.ru/chat/start',
    }]);
    expect((await askCommand.func(page, { prompt: 'test', review: true }))[0].submitted).toBe(false);
    expect(box.value).toBe('draft');
    expect(page.nativeClick).not.toHaveBeenCalled();
});

it('reads actual menu choices and restores the closed menu', async () => {
    const { page, document } = fixture();
    const trigger = document.querySelector('[aria-expanded]');
    trigger.onclick = () => {
        const open = trigger.getAttribute('aria-expanded') === 'true';
        trigger.setAttribute('aria-expanded', String(!open));
        if (!open) document.body.insertAdjacentHTML('beforeend',
            '<menu><button role="menuitemcheckbox" aria-checked="true">Авто</button></menu>');
        else document.querySelector('menu').remove();
    };
    expect(await modelsCommand.func(page)).toEqual([{ name: 'Авто', selected: true }]);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
});

it('refuses an untrusted URL or a redirect to a different chat', async () => {
    const { page } = fixture();
    await expect(readCommand.func(page, { url: 'https://alice.yandex.ru.evil.invalid/chat/id' }))
        .rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(page.goto).not.toHaveBeenCalled();
    await expect(readCommand.func(page, { url: 'https://alice.yandex.ru/chat/other' }))
        .rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});

it('does not reuse an earlier answer while the latest prompt is unanswered', async () => {
    const { page, turn } = fixture();
    turn('previous', 'old answer');
    expect((await readCommand.func(page, {}))[0].response).toBe('old answer');
    turn('next');
    await expect(readCommand.func(page, {})).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
});

it.each(['focus', 'attachment', 'draft', 'login', 'changed draft', 'route', 'quota', 'ambiguous', 'dialog'])('stops before Send on %s', async reason => {
    const { page, box, document, move } = fixture();
    if (reason === 'ambiguous') document.body.append(document.querySelector('[data-testid="oknyx"]').cloneNode());
    if (reason === 'dialog') document.body.insertAdjacentHTML('beforeend', '<div role="dialog">Another action</div>');
    if (reason === 'quota') document.body.insertAdjacentHTML('beforeend', '<div role="alert">Достигнут лимит</div>');
    if (reason === 'focus') document.hasFocus = () => false;
    if (reason === 'attachment') document.body.insertAdjacentHTML('beforeend', '<div data-testid="file-stack-item-file"></div>');
    if (reason === 'draft') box.value = 'untouched';
    if (reason === 'login') document.querySelector('[data-testid="chat-sidebar-hybrid-trigger"]').textContent = 'Войти';
    if (reason === 'changed draft') box.oninput = () => { box.value = 'different'; };
    if (reason === 'route') box.oninput = () => move('/chat/other');
    await expect(askCommand.func(page, { prompt: 'hello' })).rejects.toMatchObject({
        code: reason === 'login' ? 'AUTH_REQUIRED' : 'COMMAND_EXEC',
    });
    expect(page.nativeClick).not.toHaveBeenCalled();
    if (reason === 'draft') expect(box.value).toBe('untouched');
});

it.each(['wrong echo', 'lost receipt', 'switched chat'])('never replays an uncertain send: %s', async reason => {
    const { page, turn, move } = fixture();
    page.nativeClick.mockImplementation(async () => {
        if (reason === 'lost receipt') throw new Error('disconnected');
        if (reason === 'switched chat') move('/chat/other');
        turn(reason === 'wrong echo' ? 'unrelated' : 'hello', 'not our answer');
    });
    await expect(askCommand.func(page, { prompt: 'hello' })).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(page.nativeClick).toHaveBeenCalledTimes(1);
});

it('does not count a code snippet copy button as a finished answer', async () => {
    const { page, document, turn } = fixture();
    turn('test', 'partial');
    const code = document.createElement('div');
    code.dataset.testid = 'codeblock';
    code.append(document.querySelector('[data-testid="context-menu-copy-button"]'));
    document.querySelector('main').append(code);
    await expect(readCommand.func(page, {})).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
});

it('pairs a repeated multiline prompt with a new completed answer only', async () => {
    const { page, turn, box } = fixture();
    const prompt = 'What is "7"?\nОтветь кратко.';
    turn(prompt, 'previous answer');
    page.nativeClick.mockImplementation(async () => turn(box.value, 'new answer'));
    const [row] = await askCommand.func(page, { prompt });
    expect(row).toEqual({ submitted: true, response: 'new answer', url: 'https://alice.yandex.ru/chat/start' });
    expect(page.nativeClick).toHaveBeenCalledTimes(1);
});

it('follows the first turn from home to its assigned conversation', async () => {
    const { page, turn, move } = fixture();
    move('/');
    page.nativeClick.mockImplementation(async () => {
        move('/chat/new');
        turn('test', 'answer');
    });
    const [row] = await askCommand.func(page, { prompt: 'test' });
    expect(row.url).toBe('https://alice.yandex.ru/chat/new');
    expect(row.response).toBe('answer');
    expect(page.nativeClick).toHaveBeenCalledTimes(1);
});

it('rejects an optimistic echo that disappears before the answer stabilizes', async () => {
    const { page, turn, document } = fixture();
    page.nativeClick.mockImplementation(async () => {
        turn('test', 'temporary');
        setTimeout(() => document.querySelector('main').replaceChildren(), 50);
    });
    await expect(askCommand.func(page, { prompt: 'test', timeout: 3 })).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(page.nativeClick).toHaveBeenCalledTimes(1);
});
