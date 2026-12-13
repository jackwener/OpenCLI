import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { ArgumentError } from '@jackwener/opencli/errors';
import {
    parseBoolFlag,
    sendMessage,
    sendWithFile,
    selectModel,
    getVisibleMessages,
    getBubbleCount,
    waitForResponse,
    requireConversationId,
    requireNonEmptyPrompt,
    requirePositiveInt,
} from './utils.js';

describe('claude parseBoolFlag', () => {
    it('returns booleans unchanged', () => {
        expect(parseBoolFlag(true)).toBe(true);
        expect(parseBoolFlag(false)).toBe(false);
    });

    it('treats only "true" string (case-insensitive) as true', () => {
        expect(parseBoolFlag('true')).toBe(true);
        expect(parseBoolFlag('TRUE')).toBe(true);
        expect(parseBoolFlag('1')).toBe(false);
        expect(parseBoolFlag('yes')).toBe(false);
        expect(parseBoolFlag('')).toBe(false);
        expect(parseBoolFlag(null)).toBe(false);
        expect(parseBoolFlag(undefined)).toBe(false);
    });
});

describe('claude argument helpers', () => {
    it('rejects blank prompts', () => {
        expect(() => requireNonEmptyPrompt('   ', 'claude ask')).toThrow(ArgumentError);
    });

    it('rejects non-positive integers for numeric flags', () => {
        expect(() => requirePositiveInt(0, 'claude ask --timeout')).toThrow(ArgumentError);
        expect(() => requirePositiveInt(-1, 'claude history --limit')).toThrow(ArgumentError);
    });

    it('rejects missing conversation ids', () => {
        expect(() => requireConversationId('   ')).toThrow(ArgumentError);
    });
});

describe('claude sendWithFile', () => {
    const tempDirs = [];

    afterEach(() => {
        vi.restoreAllMocks();
        while (tempDirs.length) {
            fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
        }
    });

    it.each([null, 'Page.fileChooserOpened not received within 5s'])('uploads and waits for preview with chooser error %s', async (message) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-claude-'));
        tempDirs.push(dir);
        const filePath = path.join(dir, 'cat.png');
        fs.writeFileSync(filePath, 'fake');

        const page = {
            nativeType: vi.fn().mockResolvedValue(undefined),
            setFileInput: message ? vi.fn().mockRejectedValue(new Error(message)) : vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn()
                .mockResolvedValueOnce({ ok: true, via: 'react' }) // React onChange fired after setFileInput
                .mockResolvedValueOnce(true)                       // waitForFilePreview hit
                .mockResolvedValueOnce(true)                       // composer ready
                .mockResolvedValueOnce({ ok: true }),              // send button click
        };

        const result = await sendWithFile(page, filePath, 'describe this');

        expect(result).toEqual({ ok: true });
        expect(page.setFileInput).toHaveBeenCalledWith([filePath], 'input[data-testid="file-upload"]');
        expect(page.nativeType).toHaveBeenCalledWith('describe this');
        expect(page.evaluate.mock.calls.some(([script]) => String(script).includes('new DataTransfer()'))).toBe(Boolean(message));
    });

    it('returns file-not-found when path does not exist', async () => {
        const page = { setFileInput: vi.fn(), evaluate: vi.fn(), wait: vi.fn() };
        const result = await sendWithFile(page, '/no/such/file.png', 'hi');
        expect(result.ok).toBe(false);
        expect(result.reason).toContain('File not found');
    });

    it('rejects oversized files before any upload attempt', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-claude-'));
        tempDirs.push(dir);
        const filePath = path.join(dir, 'big.bin');
        fs.writeFileSync(filePath, Buffer.alloc(31 * 1024 * 1024));

        const page = { setFileInput: vi.fn(), evaluate: vi.fn(), wait: vi.fn() };
        const result = await sendWithFile(page, filePath, 'hi');

        expect(result.ok).toBe(false);
        expect(result.reason).toMatch(/too large/);
        expect(page.setFileInput).not.toHaveBeenCalled();
    });
});

describe('claude selectModel', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('rejects unknown model keys without touching the page', async () => {
        const page = { evaluate: vi.fn() };

        const result = await selectModel(page, 'gpt5');

        expect(result).toEqual({ ok: false });
        expect(page.evaluate).not.toHaveBeenCalled();
    });

    it('returns toggled=false when the dropdown already shows the requested model', async () => {
        const page = {
            evaluate: vi.fn().mockResolvedValueOnce({ ok: true, toggled: false }),
            wait: vi.fn(),
        };

        const result = await selectModel(page, 'sonnet');

        expect(result).toEqual({ ok: true, toggled: false });
        expect(page.wait).not.toHaveBeenCalled();
    });

    it('opens the dropdown and clicks the matching radio', async () => {
        const page = {
            evaluate: vi.fn()
                .mockResolvedValueOnce({ ok: true, opened: true })
                .mockResolvedValueOnce({ ok: true, toggled: true }),
            wait: vi.fn().mockResolvedValue(undefined),
        };

        const result = await selectModel(page, 'haiku');

        expect(result).toEqual({ ok: true, toggled: true });
        expect(page.evaluate).toHaveBeenCalledTimes(2);
    });

    it('flags upgrade-required when picking a paid model on free tier', async () => {
        const page = {
            evaluate: vi.fn()
                .mockResolvedValueOnce({ ok: true, opened: true })
                .mockResolvedValueOnce({ ok: false, upgrade: true }),
            wait: vi.fn().mockResolvedValue(undefined),
        };

        const result = await selectModel(page, 'opus');

        expect(result).toEqual({ ok: false, upgrade: true });
    });
});

function createJsdomPage(html) {
    const dom = new JSDOM(html, { url: 'https://claude.ai/chat/test-1' });
    // Minimal execCommand stub for ProseMirror clear/insert in sendMessage
    dom.window.document.execCommand = vi.fn(() => true);
    return {
        dom,
        page: {
            wait: vi.fn().mockResolvedValue(undefined),
            nativeType: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn(async (script) => {
                const fn = new Function('window', 'document', 'KeyboardEvent', `return (${script});`);
                return fn(dom.window, dom.window.document, dom.window.KeyboardEvent);
            }),
        },
    };
}

describe('claude sendMessage DOM targeting', () => {
    it('clicks button[data-testid="chat-input-send"] on French UI and never clicks voice-mode-button', async () => {
        const { dom, page } = createJsdomPage(`
            <form>
                <div data-testid="chat-input" contenteditable="true"></div>
                <button data-testid="chat-input-attach" aria-label="Joindre"><svg></svg></button>
                <button aria-label="Dicter"><svg></svg></button>
                <button data-testid="chat-input-send" aria-label="Envoyer le message"></button>
                <button data-testid="voice-mode-button" aria-label="Utiliser le mode vocal"><svg></svg></button>
            </form>
        `);
        const clicked = [];
        dom.window.document.querySelectorAll('button').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                clicked.push(btn.getAttribute('data-testid') || btn.getAttribute('aria-label'));
            });
        });

        const res = await sendMessage(page, 'Bonjour');
        expect(res).toEqual({ ok: true });
        expect(clicked).toEqual(['chat-input-send']);
    });

    it('uses unambiguous composer form submit button on unknown locales without touching voice button', async () => {
        const { dom, page } = createJsdomPage(`
            <form>
                <div data-testid="chat-input" contenteditable="true"></div>
                <button type="button" data-testid="voice-mode-button"><svg></svg></button>
                <button type="submit" aria-label="Wyslij"></button>
            </form>
        `);
        const clicked = [];
        dom.window.document.querySelectorAll('button').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                clicked.push(btn.getAttribute('aria-label') || btn.getAttribute('data-testid'));
            });
        });

        const res = await sendMessage(page, 'Czesc');
        expect(res).toEqual({ ok: true, method: 'form-submit' });
        expect(clicked).toEqual(['Wyslij']);
    });

    it('falls back to Enter instead of clicking rightmost SVG voice-mode button when send button is disabled', async () => {
        const { dom, page } = createJsdomPage(`
            <div>
                <div data-testid="chat-input" contenteditable="true"></div>
                <button data-testid="chat-input-send" disabled aria-label="Envoyer le message"></button>
                <button data-testid="voice-mode-button" aria-label="Utiliser le mode vocal"><svg></svg></button>
            </div>
        `);
        const clicked = [];
        let enterFired = false;
        dom.window.document.querySelectorAll('button').forEach((btn) => {
            btn.addEventListener('click', () => clicked.push(btn.getAttribute('data-testid')));
        });
        dom.window.document.querySelector('[data-testid="chat-input"]').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') enterFired = true;
        });

        const res = await sendMessage(page, 'Bonjour');
        expect(res).toEqual({ ok: true, method: 'enter' });
        expect(clicked).toEqual([]);
        expect(enterFired).toBe(true);
    });
});

describe('claude assistant message selectors and extraction', () => {
    it('supports new data-testid="assistant-message" while stripping sr-only heading and trailing time', async () => {
        const { page } = createJsdomPage(`
            <div data-testid="user-message">Bonjour</div>
            <div data-testid="assistant-message" data-is-streaming="false">
                <span class="sr-only">Claude a répondu :</span>
                <div>Salut ! Comment puis-je t'aider ?</div>
                <time>à l'instant</time>
            </div>
        `);

        expect(await getBubbleCount(page)).toBe(1);
        expect(await getVisibleMessages(page)).toEqual([
            { Index: 0, Role: 'user', Text: 'Bonjour' },
            { Index: 1, Role: 'assistant', Text: "Salut ! Comment puis-je t'aider ?" },
        ]);
    });

    it('deduplicates nested .font-claude-response inside data-testid="assistant-message" and strips thinking headers', async () => {
        const { page } = createJsdomPage(`
            <div data-testid="user-message">Explain 2+2</div>
            <div data-testid="assistant-message" data-is-streaming="false">
                <span class="sr-only">Claude said:</span>
                <div class="font-claude-response">Thought process\n\n2 + 2 equals 4.</div>
                <time>just now</time>
            </div>
        `);

        expect(await getBubbleCount(page)).toBe(1);
        expect(await getVisibleMessages(page)).toEqual([
            { Index: 0, Role: 'user', Text: 'Explain 2+2' },
            { Index: 1, Role: 'assistant', Text: '2 + 2 equals 4.' },
        ]);

        const waited = await waitForResponse(page, 0, 'Explain 2+2', 10000);
        expect(waited).toBe('2 + 2 equals 4.');
    });

    it('still supports legacy .font-claude-response nodes without assistant-message wrapper', async () => {
        const { page } = createJsdomPage(`
            <div data-testid="user-message">Hi</div>
            <div class="font-claude-response">Legacy reply</div>
        `);

        expect(await getBubbleCount(page)).toBe(1);
        expect(await getVisibleMessages(page)).toEqual([
            { Index: 0, Role: 'user', Text: 'Hi' },
            { Index: 1, Role: 'assistant', Text: 'Legacy reply' },
        ]);
    });
});
