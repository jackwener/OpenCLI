import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { JSDOM } from 'jsdom';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import './post.js';
import './reply.js';
import { parseThreadSegments } from './post-thread.js';

const cmd = getRegistry().get('twitter/post-thread');
const text = 'first\n\nparagraph\n---\nsecond\n---\nthird';
const opened = [];
afterEach(() => {
    vi.restoreAllMocks();
    for (const window of opened.splice(0)) window.close();
});

describe('explicit thread boundaries', () => {
    it('preserves paragraphs and splits only on separator lines, including CRLF input', () => {
        expect(parseThreadSegments(text.replaceAll('\n', '\r\n'))).toEqual(['first\n\nparagraph', 'second', 'third']);
    });

    it.each(['single', 'one\n\ntwo', 'one\n---\n\n---\ntwo', '---\ntwo', 'one\n---', '   '])(
        'rejects implicit or empty segments before a post (%#)', value => {
            expect(() => parseThreadSegments(value)).toThrow();
        });

    it('previews the same ordered rows from a file without touching the page', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'opencli-thread-'));
        const file = join(dir, 'thread.txt');
        writeFileSync(file, text);
        try {
            const page = { goto: vi.fn() };
            const rows = await cmd.func(page, { file, 'dry-run': true, delay: 0 });
            expect(rows.map(row => [row.index, row.status, row.text])).toEqual([
                [1, 'preview', 'first\n\nparagraph'], [2, 'preview', 'second'], [3, 'preview', 'third'],
            ]);
            await expect(cmd.func(page, { text, file, delay: 0 })).rejects.toMatchObject({ code: 'ARGUMENT' });
            expect(page.goto).not.toHaveBeenCalled();
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    it.each([-1, 1.5, 60_001])('rejects invalid delays (%s) without clamping', async delay => {
        await expect(cmd.func({}, { text, delay })).rejects.toMatchObject({ code: 'ARGUMENT' });
    });
});

function chain({ interrupt, control, capture = true } = {}) {
    const dom = new JSDOM('', { url: 'https://x.com', runScripts: 'outside-only' });
    const { window } = dom;
    opened.push(window);
    const doc = window.document;
    window.HTMLElement.prototype.getClientRects = () => [{}];
    window.setTimeout = fn => fn();
    const writes = [];
    const pending = [];
    let typed = 0;
    const evaluate = script => window.eval(script);
    const page = {
        goto: vi.fn(url => {
            dom.reconfigure({ url });
            doc.body.innerHTML = '<div role="dialog"><textarea></textarea><input type="file"><button>Post</button></div>';
            doc.querySelector('button').onclick = () => {
                const parent = new URL(url).searchParams.get('in_reply_to');
                const text = doc.querySelector('textarea').value;
                writes.push({ text, parent });
                const index = writes.length;
                const id = String(index);
                const vars = { tweet_text: text, ...(parent ? { reply: { in_reply_to_tweet_id: parent } } : {}) };
                const result = { rest_id: id, legacy: { full_text: text }, core: { user_results: { result: { legacy: { screen_name: 'me' } } } } };
                if (index === 2 && interrupt === 'duplicate') result.rest_id = '1';
                if (index === 2 && interrupt === 'partial') result.legacy.full_text = 'x';
                if (index === 2 && interrupt === 'wrong-parent') vars.reply.in_reply_to_tweet_id = '999';
                doc.body.insertAdjacentHTML('beforeend', '<div role="alert">Your post was sent.<a href="/me/status/77">View</a></div>');
                if (index === 2 && interrupt === 'missing') return;
                pending.push({
                    method: 'POST', url: 'https://x.com/i/api/graphql/demo/CreateTweet', timestamp: Date.now(), responseStatus: 200,
                    requestBodyPreview: JSON.stringify({ variables: vars }),
                    responsePreview: JSON.stringify({ data: { create_tweet: { tweet_results: { result } } } }),
                });
            };
        }),
        evaluate, evaluateOnce: evaluate, sleep: vi.fn(), wait: vi.fn(),
        startNetworkCapture: vi.fn(() => capture), readNetworkCapture: async () => pending.splice(0),
        nativeType: value => {
            typed++;
            doc.activeElement.value = value;
            control?.(typed, window);
        },
    };
    return { page, writes };
}

it('reuses the composer in an ordered chain with no extra navigations', async () => {
    const { page, writes } = chain();
    const rows = await cmd.func(page, { text, delay: 0 });
    expect(writes).toEqual([
        { text: 'first\n\nparagraph', parent: null }, { text: 'second', parent: '1' }, { text: 'third', parent: '2' },
    ]);
    expect(rows.map(r => r.id)).toEqual(['1', '2', '3']);
    expect(page.goto).toHaveBeenCalledTimes(3);
});

it.each(['duplicate', 'partial', 'wrong-parent', 'missing'])('stops on %s evidence and reports the last verified parent', async interrupt => {
    const { page, writes } = chain({ interrupt });
    await expect(cmd.func(page, { text, delay: 0 })).rejects.toMatchObject({
        code: 'command_result_unknown', hint: expect.stringContaining('https://x.com/me/status/1'),
    });
    expect(writes).toHaveLength(2);
    expect(page.goto).toHaveBeenCalledTimes(2);
});

it('refuses a thread before writing if the browser lacks creation receipts', async () => {
    const { page, writes } = chain({ capture: false });
    await expect(cmd.func(page, { text: 'a\n---\nb', delay: 0 })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(writes).toHaveLength(0);
});

it('checks the command deadline again at the final click', async () => {
    const { page, writes } = chain({ control: (index, win) => {
        if (index === 2) vi.spyOn(win.Date, 'now').mockReturnValue(Date.now() + 20_000);
    } });
    await expect(cmd.func(page, { text, delay: 0, timeout: 10 })).rejects.toMatchObject({
        hint: expect.stringContaining('https://x.com/me/status/1'),
    });
    expect(writes).toHaveLength(1);
});
