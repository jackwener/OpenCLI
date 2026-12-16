import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { sendGeminiMessage, readGeminiSnapshot } from './utils.js';

describe('Gemini native composer input', () => {
    it('checks the prompt at the point of submission', async () => {
        const dom = new JSDOM('<form><div contenteditable="true" class="ql-editor" role="textbox"></div><button type="button" aria-label="Send">Send</button></form>',
            { url: 'https://gemini.google.com/app', runScripts: 'outside-only' });
        try {
            const composer = dom.window.document.querySelector('[contenteditable]');
            const button = dom.window.document.querySelector('button');
            for (const node of dom.window.document.querySelectorAll('*')) {
                node.getBoundingClientRect = () => ({ left: 0, right: 100, top: 0, bottom: 30, width: 100, height: 30 });
            }
            button.onclick = vi.fn();
            const page = {
                evaluate: async script => dom.window.eval(script),
                wait: async () => {},
                nativeType: async () => { composer.textContent = 'different draft'; },
            };
            await expect(sendGeminiMessage(page, 'hello')).rejects.toThrow(/composer|prompt/i);
            expect(button.onclick).not.toHaveBeenCalled();
            expect(composer.textContent).toBe('different draft');
        } finally { dom.window.close(); }
    });
    it('preserves rich editor paragraphs across consecutive native submissions', async () => {
        const dom = new JSDOM('<form><div contenteditable="true" role="textbox" aria-label="Enter a prompt for Gemini"><p><br></p></div><button type="button" aria-label="Send">Send</button></form>',
            { url: 'https://gemini.google.com/app', runScripts: 'outside-only' });
        const composer = dom.window.document.querySelector('[contenteditable]');
        const paragraph = composer.firstChild;
        const button = dom.window.document.querySelector('button');
        for (const node of dom.window.document.querySelectorAll('*')) {
            node.style.opacity = '1';
            node.getBoundingClientRect = () => ({ left: 0, right: 100, top: 0, bottom: 30, width: 100, height: 30 });
        }
        const preserved = [];
        button.onclick = vi.fn();
        const page = {
            evaluate: vi.fn(async script => dom.window.eval(script)),
            wait: vi.fn(async () => {}),
            nativeType: vi.fn(async text => {
                preserved.push(paragraph.isConnected);
                if (paragraph.isConnected) paragraph.textContent = text;
                else composer.textContent = text;
            }),
        };
        expect(await sendGeminiMessage(page, 'first question')).toBe('button');
        expect(await sendGeminiMessage(page, 'second question')).toBe('button');
        expect(preserved).toEqual([true, true]);
        expect(button.onclick).toHaveBeenCalledTimes(2);
    });
});


describe('Gemini inactive automation tab', () => {
    it('selects its own inactive tab before reading the rendered answer', async () => {
        const dom = new JSDOM('<main><div class="model-response-text" style="display:none">Current reply</div></main>',
            { url: 'https://gemini.google.com/app/test', runScripts: 'outside-only' });
        const response = dom.window.document.querySelector('.model-response-text');
        for (const node of dom.window.document.querySelectorAll('*')) {
            node.style.opacity = '1';
            node.getBoundingClientRect = () => ({ width: 100, height: node === response && response.style.display === 'none' ? 0 : 30 });
        }
        const page = {
            evaluate: vi.fn(async script => dom.window.eval(script)),
            tabs: vi.fn(async () => [{ page: 'owned-gemini', url: dom.window.location.href, active: false }]),
            selectTab: vi.fn(async () => { response.style.display = 'block'; }),
        };
        const state = await readGeminiSnapshot(page);
        expect(page.selectTab).toHaveBeenCalledWith('owned-gemini');
        expect(state.turns).toContainEqual({ Role: 'Assistant', Text: 'Current reply' });
    });
});

describe('Gemini off-screen turns', () => {
    it('reads every exchange even when responses are laid out with zero height', async () => {
        const dom = new JSDOM(
            '<main>'
            + '<div class="conversation-container">'
            + '<div class="user-query-container"><div class="query-text">'
            + '<span class="cdk-visually-hidden screen-reader-user-query-label">You said</span>'
            + '<p class="query-text-line">first question</p>'
            + '</div></div>'
            + '<response-container><div class="response-container-content">'
            + '<div class="model-response-text">first answer</div>'
            + '</div></response-container>'
            + '</div>'
            + '<div class="conversation-container">'
            + '<div class="user-query-container"><div class="query-text">'
            + '<p class="query-text-line">second question</p>'
            + '</div></div>'
            + '<response-container><div class="response-container-content">'
            + '<div class="model-response-text">second answer</div>'
            + '</div></response-container>'
            + '</div>'
            + '</main>',
            { url: 'https://gemini.google.com/app/test', runScripts: 'outside-only' },
        );
        const { window } = dom;
        // Gemini lays out off-screen responses at zero height; the text is only
        // reachable through textContent.
        for (const node of window.document.querySelectorAll('*')) {
            node.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
        }
        const page = { evaluate: vi.fn(async script => window.eval(script)), wait: vi.fn(async () => {}) };

        const state = await readGeminiSnapshot(page);

        expect(state.turns).toEqual([
            { Role: 'User', Text: 'first question' },
            { Role: 'Assistant', Text: 'first answer' },
            { Role: 'User', Text: 'second question' },
            { Role: 'Assistant', Text: 'second answer' },
        ]);
    });

    it('keeps block structure of off-screen replies identical to their rendered text', async () => {
        const dom = new JSDOM(
            '<main><div class="conversation-container">'
            + '<div class="user-query-container"><div class="query-text">'
            + '<span class="cdk-visually-hidden">You said</span>  question  '
            + '</div></div>'
            + '<response-container><div class="model-response-text">\n'
            + '  <p>Intro <b>bold</b> text.</p>\n'
            + '  <ul><li>one</li><li>two</li></ul>\n'
            + '  <div class="code-block"><button>Copy code</button>'
            + '<pre><code>def f():\n    return 1</code></pre></div>\n'
            + '  <p>Line one<br>line two</p>\n'
            + '</div></response-container>'
            + '</div></main>',
            { url: 'https://gemini.google.com/app/test', runScripts: 'outside-only' },
        );
        const { window } = dom;
        for (const node of window.document.querySelectorAll('*')) {
            node.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
        }
        const page = { evaluate: vi.fn(async script => window.eval(script)), wait: vi.fn(async () => {}) };

        const state = await readGeminiSnapshot(page);

        expect(state.turns).toEqual([
            { Role: 'User', Text: 'question' },
            { Role: 'Assistant', Text: 'Intro bold text.\n\none\ntwo\n\ndef f():\n    return 1\n\nLine one\nline two' },
        ]);
    });
});
