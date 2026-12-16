import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import './post.js';
import './reply.js';
import './quote.js';

const source = 'https://x.com/alice/status/123';
const card = '<div data-testid="quoteTweet"><a href="/alice/status/123"><time>today</time></a></div>';
const success = '<div role="alert">Your post was sent. <a href="/me/status/456">View</a></div>';
const legacy = '<div tabindex="0" contenteditable="true" data-testid="tweetTextarea_0"></div><button data-testid="tweetButton">Post</button>';
const modern = '<textarea aria-label="What’s happening?"></textarea><input type="file" multiple><button>Post</button>';
const command = mode => getRegistry().get('twitter/' + mode);
const windows = [];
afterEach(() => {
    for (const window of windows.splice(0)) window.close();
    vi.unstubAllGlobals();
});

function fixture({ editor = modern, mode = 'post', before = '', after = success, redirect, capture, onType, onClick } = {}) {
    const dom = new JSDOM(`<!doctype html><body>${before}<div role="dialog">${editor}</div>`,
        { url: 'https://x.com', runScripts: 'outside-only' });
    const { window } = dom;
    windows.push(window);
    const doc = window.document;
    window.HTMLElement.prototype.getClientRects = () => [{ width: 10, height: 10 }];
    window.setTimeout = callback => callback();
    const clicks = [];
    const type = vi.fn(text => {
        const box = doc.activeElement;
        if (box instanceof window.HTMLTextAreaElement) box.value += text;
        else box.textContent += text;
        onType?.(doc);
    });
    doc.execCommand = (_, __, text) => { type(text); return true; };
    doc.addEventListener('click', event => {
        clicks.push(event.target);
        if (after) doc.body.insertAdjacentHTML('beforeend', after);
        onClick?.(doc);
    });
    const run = async script => ({ session: 'twitter', data: await window.eval(script) });
    const page = {
        goto: vi.fn(async url => dom.reconfigure({ url: redirect || url })),
        wait: vi.fn(), sleep: vi.fn(), nativeType: type, insertText: vi.fn(),
        evaluate: vi.fn(run), evaluateOnce: vi.fn(run),
        startNetworkCapture: vi.fn(async () => !!capture),
        readNetworkCapture: vi.fn(async () => clicks.length ? capture() : []),
        getCookies: vi.fn(), setFileInput: vi.fn(),
    };
    const send = (text = 'message', args = {}) => command(mode).func(page, { text, ...(mode === 'post' ? {} : { url: source }), ...args });
    return { doc, send, page, clicks, type, window };
}

function receipt({ text = 'message', responseText = text, id = '456', variables, result, ...entry } = {}) {
    return {
        url: 'https://x.com/i/api/graphql/rotating-id/CreateTweet', method: 'POST', responseStatus: 200, timestamp: Date.now(),
        requestBodyPreview: JSON.stringify({ variables: { tweet_text: text, ...variables } }),
        responsePreview: JSON.stringify({ data: { create_tweet: { tweet_results: { result: {
            rest_id: id, legacy: { full_text: responseText }, core: { user_results: { result: { legacy: { screen_name: 'me' } } } }, ...result,
        } } } } }),
        ...entry,
    };
}

describe('X composer identity and receipts', () => {
    it.each(['post', 'reply', 'quote'])('uses the active redesigned dialog for %s, ignoring a background composer', async mode => {
        const f = fixture({ mode, before: legacy, editor: (mode === 'quote' ? card : '') + modern.replace('Post', mode === 'reply' ? '回复' : '发布') });
        await expect(f.send()).resolves.toMatchObject([{ status: 'success', text: 'message' }]);
        expect(f.clicks).toEqual([f.doc.querySelector('[role="dialog"] button')]);
        expect(f.doc.querySelector('textarea').value).toBe('message');
        expect(f.doc.querySelector('[contenteditable]').textContent).toBe('');
    });

    it.each(['post', 'reply', 'quote'])('classifies login on %s without reading cookies, reflecting page details or opening another route', async mode => {
        const f = fixture({ mode, redirect: 'https://x.com/i/flow/login?next=private', editor: '<input autocomplete="username">' });
        const error = await f.send().catch(e => e);
        expect(error).toMatchObject({ code: 'AUTH_REQUIRED' });
        expect(error.message + error.hint).not.toContain('private');
        expect(f.page.goto).toHaveBeenCalledTimes(1);
        expect(f.page.getCookies).not.toHaveBeenCalled();
        expect(f.clicks).toHaveLength(0);
    });

    it.each([
        ['draft', { editor: modern.replace('</textarea>', 'unfinished</textarea>') }],
        ['pending media', { editor: modern + '<img src="blob:other">' }],
        ['two editors', { editor: legacy + modern }],
        ['two actions', { editor: modern + '<button>Post</button>' }],
        ['redirect to home', { redirect: 'https://x.com/home' }],
        ['different reply', { mode: 'reply', redirect: 'https://x.com/compose/post?in_reply_to=999' }],
        ['quote only outside the dialog', { mode: 'quote', before: card }],
        ['wrong quote', { mode: 'quote', editor: card.replace('123', '999') + modern }],
        ['changed dialog', { onType: doc => doc.querySelector('[role="dialog"]').replaceWith(doc.querySelector('[role="dialog"]').cloneNode(true)) }],
        ['extra text', { onType: doc => { doc.querySelector('textarea').value += '!'; } }],
        ['truncated draft', { onType: doc => { doc.querySelector('textarea').value = 'last'; } }],
        ['disabled action', { editor: modern.replace('<button>', '<button disabled>') }],
    ])('stops before submission on %s', async (_, options) => {
        const f = fixture({ capture: () => [], ...options });
        await expect(f.send('first\n\nlast')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(f.clicks).toHaveLength(0);
        expect(f.type.mock.calls.length).toBeLessThanOrEqual(1);
        expect(f.page.insertText).not.toHaveBeenCalled();
    });

    it('uses one matching CreateTweet result for a multiline post without installing page hooks', async () => {
        const text = 'first\n\nlast';
        const f = fixture({ after: '', capture: () => [receipt({ text })] });
        const open = f.window.XMLHttpRequest.prototype.open;
        await expect(f.send(text)).resolves.toMatchObject([{ id: '456', url: 'https://x.com/me/status/456', text }]);
        expect(f.window.XMLHttpRequest.prototype.open).toBe(open);
        expect(f.clicks).toHaveLength(1);
    });

    it.each([
        ['earlier request', { timestamp: 1 }],
        ['unrelated domain', { url: 'https://example.com/i/api/graphql/a/CreateTweet' }],
        ['similar operation', { url: 'https://x.com/i/api/graphql/a/CreateTweetDraft' }],
        ['partial post', { responseText: 'last' }],
        ['wrong parent', { variables: { reply: { in_reply_to_tweet_id: '999' } } }],
        ['rejected result', { responseStatus: 403 }],
        ['missing id', { id: null }],
    ])('does not accept this receipt (%s)', async (_, overrides) => {
        const f = fixture({ after: '', capture: () => [receipt(overrides)] });
        await expect(f.send()).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(f.clicks).toHaveLength(1);
    });

    it('does not confirm a quote just because the dialog disappeared', async () => {
        const f = fixture({ mode: 'quote', editor: card + legacy, after: '', onClick: doc => doc.querySelector('[role="dialog"]').remove() });
        await expect(f.send()).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(f.clicks).toHaveLength(1);
    });
});

describe('single submit on the legacy and current X composer', () => {
    it.each(['post','quote','reply'])('accepts a fresh localized acknowledgement for %s', async mode => {
        const f = fixture({ mode, editor: (mode === 'quote' ? card : '') + legacy, after: success.replace('Your post was sent.', '你的帖子已发送。') });
        await expect(f.send()).resolves.toMatchObject([{ status: 'success', id: '456', url: 'https://x.com/me/status/456' }]);
        expect(f.clicks).toHaveLength(1);
    });

    it.each(['post', 'reply', 'quote'])('does not trust stale toasts, background links or a cleared draft for %s', async mode => {
        const f = fixture({ mode, editor: (mode === 'quote' ? card : '') + modern, before: success,
            after: '<article><a href="/other/status/999">timeline</a></article>',
            onClick: doc => { doc.querySelector('textarea').value = ''; } });
        await expect(f.send()).rejects.toMatchObject({ code: 'command_result_unknown', hint: expect.stringContaining('may already be live') });
        expect(f.clicks).toHaveLength(1);
    });

    it.each(['Your post was not sent.', '发送失败，请重试'])('gives a fresh error priority over success (%s)', async message => {
        const f = fixture({ after: success + `<div role="alert">${message}</div>` });
        await expect(f.send()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(f.clicks).toHaveLength(1);
    });

    it.each(['https://example.com/a/status/999', 'http://x.com/me/status/4'])('omits an untrusted permalink (%s)', async href => {
        const f = fixture({ after: success.replace('/me/status/456', href) });
        await expect(f.send()).resolves.toEqual([{ status: 'success', message: 'Tweet posted successfully.', text: 'message' }]);
    });

    it('recovers from collection of the read-only observation without another submit', async () => {
        const f = fixture({ mode: 'reply' });
        f.page.evaluate.mockRejectedValueOnce(new Error('Promise was collected'));
        await expect(f.send()).resolves.toMatchObject([{ id: '456' }]);
        expect(f.clicks).toHaveLength(1);
    });

    it('does not replay an interrupted submit even if a fresh notice exists', async () => {
        const f = fixture();
        const execute = f.page.evaluateOnce.getMockImplementation();
        f.page.evaluateOnce.mockImplementation(async source => {
            const value = await execute(source);
            if (f.clicks.length) throw new Error('interrupted');
            return value;
        });
        await expect(f.send()).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(f.clicks).toHaveLength(1);
    });

    it.each([{ id: '999' }, { id: 999, url: 'https://x.com/u/status/999' },
        { id: '999', url: 'https://x.com/u/status/4' }, { id: '999', url: 'https://example.com/u/status/999' }])(
        'rejects an invalid id/URL receipt %#', async pair => {
            const f = fixture();
            f.page.evaluate.mockResolvedValue({ kind: 'success', ...pair });
            await expect(f.send()).rejects.toMatchObject({ code: 'command_result_unknown' });
            expect(f.clicks).toHaveLength(1);
        });

    it('falls back to DOM insertion only on an explicit unsupported action', async () => {
        const f = fixture({ editor: legacy });
        f.page.nativeType = vi.fn().mockRejectedValue(new Error('Unknown action: cdp'));
        f.page.insertText.mockRejectedValue(new Error('Unknown action: insert-text'));
        await expect(f.send()).resolves.toMatchObject([{ text: 'message' }]);
        expect(f.type).toHaveBeenCalledTimes(1);
        expect(f.clicks).toHaveLength(1);
    });

    it('does not insert twice on an unacknowledged native write', async () => {
        const f = fixture();
        const error = Object.assign(new Error('Unknown action: cdp'), { code: 'command_result_unknown' });
        f.page.nativeType.mockRejectedValue(error);
        await expect(f.send()).rejects.toBe(error);
        expect(f.page.insertText).not.toHaveBeenCalled();
        expect(f.clicks).toHaveLength(0);
    });

    it('keeps an application load failure distinct from an auth wall', async () => {
        const f = fixture({ mode: 'reply', editor: '<div id="ScriptLoadFailure"></div>' });
        await expect(f.send()).rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('load') });
        expect(f.page.goto).toHaveBeenCalledTimes(1);
        expect(f.type).not.toHaveBeenCalled();
    });
});

function previewFiles(f) {
    f.page.setFileInput.mockImplementation((paths, selector) => {
        const inputs = f.doc.querySelectorAll(selector);
        expect(inputs).toHaveLength(1);
        expect(inputs[0]).toBe(f.doc.querySelector('[role="dialog"] input'));
        expect(f.type).not.toHaveBeenCalled();
        for (const index of paths.keys()) {
            inputs[0].insertAdjacentHTML('afterend', `<img src="blob:${index}">`);
        }
    });
}

describe('X media and input boundaries', () => {
    it.each(['post', 'reply', 'quote'])('attaches only to the %s dialog, then fills the final editor', async mode => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-twitter-'));
        try {
            const paths = (mode === 'quote' ? ['a.jpg'] : ['a.jpg', 'b.png', 'c.webp', 'd.jpg']).map(n => path.join(dir, n));
            for (const file of paths) fs.writeFileSync(file, 'fixture');
            const f = fixture({ mode, before: '<input type="file" data-testid="fileInput">', editor: (mode === 'quote' ? card : '') + modern });
            previewFiles(f);
            const rows = await f.send('with images', mode === 'quote' ? { image: paths[0] } : { images: paths.join(',') });
            expect(f.page.setFileInput).toHaveBeenCalledWith(paths, expect.any(String));
            expect(rows[0]).toMatchObject({ status: 'success', text: 'with images' });
            if (mode === 'reply') expect(rows[0].images).toBe(paths.join(','));
            if (mode === 'quote') expect(rows[0].image).toBe(paths[0]);
            expect(f.clicks).toHaveLength(1);
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    it.each(['reply', 'quote'])('cleans up a remote %s image on success and when preview times out', async mode => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('test', { headers: { 'content-type': 'image/png' } })));
        const url = 'https://example.com/image.png';
        for (const render of [true, false]) {
            const f = fixture({ mode, editor: (mode === 'quote' ? card : '') + modern });
            if (render) previewFiles(f);
            const pending = f.send('image', { 'image-url': url });
            if (render) await expect(pending).resolves.toMatchObject([{ image_url: url }]);
            else await expect(pending).rejects.toMatchObject({ code: 'TIMEOUT', exitCode: 75 });
            const file = f.page.setFileInput.mock.calls[0][0][0];
            expect(path.basename(file)).toBe('image.png');
            expect(fs.existsSync(file)).toBe(false);
            expect(f.clicks).toHaveLength(Number(render));
        }
    });

    it.each(['a.png,b.png,c.png,d.png,e.png', 'missing.png', 'a.bmp', 'a.png,'])('validates images before navigation (%s)', async images => {
        const f = fixture();
        await expect(f.send('content', { images })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(f.page.goto).not.toHaveBeenCalled();
    });
});

it('does not treat an unrelated alert with a status link as a success receipt', async () => {
    const f = fixture({ after: '<div role="alert">New mention <a href="/other/status/987">Open</a></div>' });
    await expect(f.send()).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(f.clicks).toHaveLength(1);
});

it('requires a way to verify paragraphs before submitting multiline text', async () => {
    const f = fixture();
    await expect(f.send('first\n\nlast')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.clicks).toHaveLength(0);
});

it('rejects a partial multiline result even when a success banner appears', async () => {
    const text = 'first\n\nlast';
    const f = fixture({ capture: () => [receipt({ text, responseText: 'last' })] });
    await expect(f.send(text)).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(f.clicks).toHaveLength(1);
});

it('does not start typing when the parent query is ambiguous', async () => {
    const f = fixture({ mode: 'reply', redirect: 'https://x.com/compose/post?in_reply_to=123&in_reply_to=456' });
    await expect(f.send()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(f.type).not.toHaveBeenCalled();
});

it('waits for both capture bodies, including a late request, before trusting a success notification', async () => {
    let reads = 0;
    const f = fixture({ capture: () => {
        reads++;
        if (reads === 1) return [receipt({ responseStatus: undefined, responsePreview: undefined })];
        if (reads === 2) return [receipt({ requestBodyPending: true, requestBodyPreview: undefined, captureComplete: false })];
        return [receipt({ captureComplete: true })];
    } });
    await expect(f.send()).resolves.toMatchObject([{ id: '456' }]);
    expect(reads).toBe(3);
    expect(f.clicks).toHaveLength(1);
});
