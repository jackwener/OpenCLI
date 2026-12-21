import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendCommand } from './send.js';

const projectConversation = 'https://chatgpt.com/g/g-p-12345678-fixture/c/synthetic-chat';
const prompt = 'Synthetic outgoing prompt';
const windows = [];

afterEach(() => {
    for (const window of windows.splice(0)) window.close();
});

// The current ChatGPT composer: a ProseMirror editor without the legacy
// #prompt-textarea id, inside a form marked with its placement.
const CURRENT_COMPOSER = `<form data-composer-placement="thread">
    <div class="ProseMirror" contenteditable="true" role="textbox" data-composer-markdown></div>`;

function fixture({ url = projectConversation, button = 'data-testid="send-button"', markup = 'legacy' } = {}) {
    const dom = new JSDOM(`
        <main></main>
        ${markup === 'current' ? CURRENT_COMPOSER
            : markup === 'pending' ? '<textarea id="pending-conversation-input"></textarea><form>'
                : '<form data-chatgpt-composer><textarea id="prompt-textarea"></textarea>'}
            <button type="button" ${button}></button>
        </form>
    `, { url, runScripts: 'outside-only' });
    const { window } = dom;
    const { document } = window;
    windows.push(window);
    window.HTMLElement.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, width: 120, height: 40 });
    window.HTMLElement.prototype.scrollIntoView = () => {};
    const composer = document.querySelector('textarea, [contenteditable]');
    const send = document.querySelector('button');
    const setUrl = (target) => dom.reconfigure({ url: target });
    const page = {
        evaluate: vi.fn(async (script) => window.eval(script)),
        evaluateOnce: vi.fn(async (script) => window.eval(script)),
        goto: vi.fn(async (target) => setUrl(target)),
        wait: vi.fn(async () => {}),
        nativeType: vi.fn(async (text) => {
            if (composer instanceof window.HTMLTextAreaElement) composer.value = text;
            else composer.textContent = text;
        }),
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

    it('opens the conversation when the composer has only the current structure', async () => {
        const f = fixture({ url: 'https://chatgpt.com/', markup: 'current' });
        // Like page.wait({ selector }), fail when nothing matches the selector.
        f.page.wait.mockImplementation(async (options) => {
            const selector = options?.selector;
            if (selector && !f.composer.ownerDocument.querySelector(selector)) throw new Error(`Selector not found: ${selector}`);
        });
        f.page.goto.mockImplementation(async (url) => f.setUrl(url));
        const click = vi.fn(() => f.appendMessage('new', prompt));
        f.send.onclick = click;

        await expect(sendCommand.func(f.page, { prompt, conversation: projectConversation }))
            .resolves.toEqual([{ Status: 'Success', InjectedText: prompt, conversation_id: 'synthetic-chat', conversation_url: projectConversation }]);
        expect(click).toHaveBeenCalledTimes(1);
    });

    it('reports a typed error when the composer never finishes loading', async () => {
        const f = fixture({ url: 'https://chatgpt.com/', markup: 'pending' });
        f.page.wait.mockImplementation(async (options) => {
            const selector = options?.selector;
            if (selector && !f.composer.ownerDocument.querySelector(selector)) throw new Error(`Selector not found: ${selector}`);
        });
        f.page.goto.mockImplementation(async (url) => f.setUrl(url));
        const click = vi.fn();
        f.send.onclick = click;

        await expect(sendCommand.func(f.page, { prompt, conversation: projectConversation }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(f.page.nativeType).not.toHaveBeenCalled();
        expect(click).not.toHaveBeenCalled();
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

describe('chatgpt send confirmation invariants and instant-chat routes', () => {
    it('never confirms submission solely on routeChanged when the outgoing turn text does not match', async () => {
        const f = fixture({ url: 'https://chatgpt.com/' });
        const clicked = vi.fn(() => {
            f.setUrl('https://chatgpt.com/c/unrelated-chat-1234');
            f.appendMessage('unrelated-1', 'Some other prompt from another chat');
        });
        f.send.onclick = clicked;

        await expect(sendCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(clicked).toHaveBeenCalledTimes(1);
    });

    it('rejects confirmation when existing before.ids prefix is altered even if a matching turn appears', async () => {
        const f = fixture();
        const existing = f.appendMessage('existing-1', 'Earlier turn');
        const clicked = vi.fn(() => {
            existing.setAttribute('data-message-id', 'mutated-1');
            f.appendMessage('new-1', prompt);
        });
        f.send.onclick = clicked;

        await expect(sendCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(clicked).toHaveBeenCalledTimes(1);
    });

    it.each(['local-chatgpt%3A12345678-abcd', 'local-chatgpt:12345678-abcd'])(
        'confirms instant-chat route %s once the matching outgoing turn renders',
        async (localId) => {
            const f = fixture({ url: 'https://chatgpt.com/' });
            const clicked = vi.fn(() => {
                f.setUrl(`https://chatgpt.com/c/${localId}`);
                f.appendMessage('turn-1', prompt);
            });
            f.send.onclick = clicked;

            await expect(sendCommand.func(f.page, { prompt })).resolves.toEqual([{
                Status: 'Success',
                InjectedText: prompt,
                conversation_id: localId,
                conversation_url: `https://chatgpt.com/c/${localId}`,
            }]);
            expect(clicked).toHaveBeenCalledTimes(1);
        },
    );

    it('follows local-chatgpt route migration to a persisted ID during confirmation', async () => {
        const f = fixture({ url: 'https://chatgpt.com/' });
        const clicked = vi.fn(() => {
            f.setUrl('https://chatgpt.com/c/local-chatgpt%3A12345678-abcd');
            f.page.wait.mockImplementationOnce(async () => {
                f.setUrl('https://chatgpt.com/c/persisted-12345678');
                f.appendMessage('turn-1', prompt);
            });
        });
        f.send.onclick = clicked;

        await expect(sendCommand.func(f.page, { prompt })).resolves.toEqual([{
            Status: 'Success',
            InjectedText: prompt,
            conversation_id: 'persisted-12345678',
            conversation_url: 'https://chatgpt.com/c/persisted-12345678',
        }]);
        expect(clicked).toHaveBeenCalledTimes(1);
    });

    it('rejects jumping from local-chatgpt route to another local-chatgpt route or wrong project during confirmation', async () => {
        for (const badRoute of [
            'https://chatgpt.com/c/local-chatgpt%3Aother-99999999',
            'https://chatgpt.com/g/g-p-87654321-other/c/persisted-12345678',
        ]) {
            const f = fixture({ url: 'https://chatgpt.com/' });
            const clicked = vi.fn(() => {
                f.setUrl('https://chatgpt.com/c/local-chatgpt%3A12345678-abcd');
                f.page.wait.mockImplementationOnce(async () => {
                    f.setUrl(badRoute);
                    f.appendMessage('turn-1', prompt);
                });
            });
            f.send.onclick = clicked;

            await expect(sendCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
            expect(clicked).toHaveBeenCalledTimes(1);
        }
    });

    it.each([
        Object.assign(new Error('Target navigated'), { code: 'target_navigated' }),
        new Error('Inspected target navigated or closed'),
        new Error('Execution context was destroyed.'),
        new Error('CDP -32000: Cannot find default execution context'),
    ])('retries transient navigation evaluation error during read-only confirmation: %s', async (transientError) => {
        const f = fixture({ url: 'https://chatgpt.com/' });
        let navFailures = 2;
        const baseEval = f.page.evaluate.getMockImplementation();
        const clicked = vi.fn(() => {
            f.setUrl('https://chatgpt.com/c/persisted-12345678');
            f.page.evaluate.mockImplementation(async (script) => {
                if (navFailures > 0) {
                    navFailures -= 1;
                    throw transientError;
                }
                return baseEval(script);
            });
            f.appendMessage('turn-1', prompt);
        });
        f.send.onclick = clicked;

        await expect(sendCommand.func(f.page, { prompt })).resolves.toEqual([{
            Status: 'Success',
            InjectedText: prompt,
            conversation_id: 'persisted-12345678',
            conversation_url: 'https://chatgpt.com/c/persisted-12345678',
        }]);
        expect(clicked).toHaveBeenCalledTimes(1);
        expect(navFailures).toBe(0);
    });

    it.each([
        new Error('Extension disconnected'),
        new Error('Unexpected evaluation failure'),
        Object.assign(new Error('Unknown outcome'), { code: 'command_result_unknown', cause: { code: 'target_navigated' } }),
        Object.assign(new Error('Dialog open'), { code: 'javascript_dialog_open' }),
        Object.assign(new Error('Execution context was destroyed'), { code: 'page_exception' }),
    ])('does not retry non-navigation evaluation errors during confirmation: %s', async (fatalError) => {
        const f = fixture({ url: 'https://chatgpt.com/' });
        let confirmEvalCalls = 0;
        const clicked = vi.fn(() => {
            f.setUrl('https://chatgpt.com/c/persisted-12345678');
            f.page.evaluate.mockImplementation(async () => {
                confirmEvalCalls += 1;
                throw fatalError;
            });
        });
        f.send.onclick = clicked;

        await expect(sendCommand.func(f.page, { prompt })).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(clicked).toHaveBeenCalledTimes(1);
        expect(confirmEvalCalls).toBe(1);
    });
});