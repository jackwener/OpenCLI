import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendCommand } from './send.js';

const projectConversation = 'https://chatgpt.com/g/g-p-12345678-fixture/c/synthetic-chat';
const prompt = 'Synthetic outgoing prompt';
const windows = [];

afterEach(() => {
    for (const window of windows.splice(0)) window.close();
});

function fixture({ url = projectConversation, button = 'data-testid="send-button"' } = {}) {
    const dom = new JSDOM(`
        <main></main>
        <form data-chatgpt-composer>
            <textarea id="prompt-textarea"></textarea>
            <button type="button" ${button}></button>
        </form>
    `, { url, runScripts: 'outside-only' });
    const { window } = dom;
    const { document } = window;
    windows.push(window);
    window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 120, height: 40 });
    window.HTMLElement.prototype.scrollIntoView = () => {};
    const composer = document.querySelector('textarea');
    const send = document.querySelector('button');
    const setUrl = (target) => dom.reconfigure({ url: target });
    const page = {
        evaluate: vi.fn(async (script) => window.eval(script)),
        evaluateOnce: vi.fn(async (script) => window.eval(script)),
        goto: vi.fn(async (target) => setUrl(target)),
        wait: vi.fn(async () => {}),
        nativeType: vi.fn(async (text) => { composer.value = text; }),
    };
    const appendMessage = (id, text, { role = 'user', searchUnit = false, hidden = false } = {}) => {
        const message = document.createElement('div');
        if (searchUnit) {
            message.setAttribute('data-chatgpt-search-unit-key', `${id}:${role}`);
        } else {
            message.setAttribute('data-message-id', id);
            message.setAttribute('data-message-author-role', role);
        }
        message.hidden = hidden;
        message.textContent = text;
        document.querySelector('main').append(message);
        return message;
    };
    return { page, send, composer, appendMessage, setUrl };
}

describe('chatgpt send to an existing conversation', () => {
    it('keeps the full project URL and waits for navigation before filling the composer', async () => {
        const f = fixture({ url: 'https://chatgpt.com/' });
        const target = `${projectConversation}?model=fixture#test`;
        let finishNavigation;
        const navigation = new Promise(resolve => { finishNavigation = resolve; });
        f.page.goto.mockImplementation(async (url) => {
            await navigation;
            f.setUrl(url);
            f.appendMessage('history', 'Previous turn');
        });
        const click = vi.fn(() => f.appendMessage('new', prompt));
        f.send.onclick = click;

        const result = sendCommand.func(f.page, { prompt, conversation: target });
        await vi.waitFor(() => {
            expect(f.page.goto).toHaveBeenCalledExactlyOnceWith(projectConversation, { settleMs: 2000 });
        });
        expect(f.page.nativeType).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
        finishNavigation();

        await expect(result).resolves.toEqual([{ Status: 'Success', InjectedText: prompt, conversation_id: 'synthetic-chat', conversation_url: projectConversation }]);
        expect(click).toHaveBeenCalledTimes(1);
    });

    it.each([
        'https://chatgpt.com/c/synthetic-chat',
        'https://chatgpt.com/g/g-p-87654321-other/c/synthetic-chat',
        'https://chatgpt.com/g/g-p-12345678-fixture/c/another-chat',
    ])('stops before filling when navigation lands at %s', async (redirect) => {
        const f = fixture({ url: 'https://chatgpt.com/' });
        f.page.goto.mockImplementation(async () => f.setUrl(redirect));
        const click = vi.fn();
        f.send.onclick = click;

        await expect(sendCommand.func(f.page, { prompt, conversation: projectConversation }))
            .rejects.toThrow('did not open the requested conversation');
        expect(f.page.nativeType).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
    });

    it('preserves an idle draft without typing or clicking', async () => {
        const f = fixture();
        f.composer.value = 'Unsent draft';
        const click = vi.fn();
        f.send.onclick = click;
        await expect(sendCommand.func(f.page, { prompt })).rejects.toThrow(/draft/i);
        expect(f.composer.value).toBe('Unsent draft');
        expect(f.page.nativeType).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
    });

    it('does not click if the conversation changes during input', async () => {
        const f = fixture();
        const click = vi.fn();
        f.send.onclick = click;
        f.page.nativeType.mockImplementationOnce(async text => {
            f.composer.value = text;
            f.setUrl('https://chatgpt.com/c/other-chat');
        });
        await expect(sendCommand.func(f.page, { prompt })).rejects.toThrow(/conversation|composer/i);
        expect(click).not.toHaveBeenCalled();
    });

    it('rejects a matching echo in another conversation without clicking again', async () => {
        const f = fixture();
        const click = vi.fn(() => {
            f.setUrl('https://chatgpt.com/c/other-chat');
            f.appendMessage('new', prompt);
        });
        f.send.onclick = click;
        await expect(sendCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(click).toHaveBeenCalledTimes(1);
    });

    it('leaves a busy conversation and its draft intact', async () => {
        const f = fixture();
        f.composer.value = 'Synthetic draft';
        f.send.setAttribute('data-testid', 'stop-button');
        const click = vi.fn();
        f.send.onclick = click;

        await expect(sendCommand.func(f.page, { prompt })).rejects.toThrow('still generating');
        expect(f.page.goto).not.toHaveBeenCalled();
        expect(f.page.nativeType).not.toHaveBeenCalled();
        expect(f.composer.value).toBe('Synthetic draft');
        expect(click).not.toHaveBeenCalled();
    });

    it.each(['no echo', 'assistant echo', 'wrong text', 'duplicated old turn', 'revealed old turn'])(
        'does not confirm a submitted prompt with %s',
        async (outcome) => {
            const f = fixture();
            f.appendMessage('old', prompt);
            const hidden = f.appendMessage('hidden', prompt, { hidden: true });
            const click = vi.fn(() => {
                if (outcome === 'assistant echo') f.appendMessage('reply', prompt, { role: 'assistant' });
                if (outcome === 'wrong text') f.appendMessage('new', `${prompt} with extra text`);
                if (outcome === 'duplicated old turn') f.appendMessage('old', prompt);
                if (outcome === 'revealed old turn') hidden.hidden = false;
            });
            f.send.onclick = click;

            await expect(sendCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
            expect(click).toHaveBeenCalledTimes(1);
        },
    );

    it.each(['data-testid="send-button"', 'id="composer-submit-button"'])(
        'confirms a fresh matching user turn with the %s control',
        async (button) => {
            const f = fixture({ button });
            f.appendMessage('old', prompt, { searchUnit: true });
            const decoy = f.send.cloneNode();
            decoy.removeAttribute('data-testid');
            decoy.removeAttribute('id');
            decoy.setAttribute('aria-label', 'Send message');
            const decoyClick = vi.fn();
            decoy.onclick = decoyClick;
            f.send.before(decoy);
            const click = vi.fn(() => f.appendMessage('new', prompt, { searchUnit: true }));
            f.send.onclick = click;

            await expect(sendCommand.func(f.page, { prompt })).resolves.toEqual([
                { Status: 'Success', InjectedText: prompt, conversation_id: 'synthetic-chat', conversation_url: projectConversation },
            ]);
            expect(f.page.goto).not.toHaveBeenCalled();
            expect(click).toHaveBeenCalledTimes(1);
            expect(decoyClick).not.toHaveBeenCalled();
        },
    );

    it('waits for the outgoing echo after the composer becomes a new conversation', async () => {
        const f = fixture({ url: 'https://chatgpt.com/' });
        const click = vi.fn(() => {
            f.setUrl('https://chatgpt.com/c/synthetic-chat');
            f.page.wait.mockImplementationOnce(async () => { f.appendMessage('new', prompt); });
        });
        f.send.onclick = click;

        await expect(sendCommand.func(f.page, { prompt })).resolves.toEqual([
            { Status: 'Success', InjectedText: prompt, conversation_id: 'synthetic-chat', conversation_url: 'https://chatgpt.com/c/synthetic-chat' },
        ]);
        expect(f.page.goto).not.toHaveBeenCalled();
        expect(click).toHaveBeenCalledTimes(1);
    });
});

it('pins the first assigned conversation while waiting for the user echo', async () => {
    const f = fixture({ url: 'https://chatgpt.com/' });
    const clicked = vi.fn(() => {
        f.setUrl('https://chatgpt.com/c/first-chat');
        f.page.wait.mockImplementationOnce(async () => {
            f.setUrl('https://chatgpt.com/c/second-chat');
            f.appendMessage('new', prompt);
        });
    });
    f.send.onclick = clicked;
    await expect(sendCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(clicked).toHaveBeenCalledTimes(1);
});

it('does not replay or report a generic failure if the click loses its result', async () => {
    const f = fixture();
    const clicked = vi.fn();
    f.send.onclick = clicked;
    const run = f.page.evaluateOnce.getMockImplementation();
    f.page.evaluateOnce.mockImplementation(async script => {
        const result = await run(script);
        if (clicked.mock.calls.length) throw new Error('interrupted');
        return result;
    });
    await expect(sendCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(clicked).toHaveBeenCalledTimes(1);
});