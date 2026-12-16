import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './hide-reply.js';
import { createPageMock } from '../test-utils.js';

function makeVisibleDom(html, url) {
    const dom = new JSDOM(html, {
        url,
        runScripts: 'outside-only',
    });
    dom.window.setTimeout = (callback) => {
        callback();
        return 0;
    };
    dom.window.HTMLElement.prototype.getClientRects = function getClientRects() {
        return [{ width: 1, height: 1, top: 0, left: 0, right: 1, bottom: 1 }];
    };
    return dom;
}

function createMultiPageDomPage(pages, initialUrl) {
    let current = pages[initialUrl];
    return {
        goto: vi.fn(async (url) => {
            current = pages[url];
            if (!current) throw new Error(`Unexpected navigation: ${url}`);
        }),
        wait: vi.fn(async () => undefined),
        evaluate: vi.fn(async (script) => current.window.eval(String(script))),
    };
}

describe('twitter hide-reply command', () => {
    function attachHide(dom, row) {
        const doc = dom.window.document;
        doc.querySelector('#reply button').onclick = () => {
            doc.body.insertAdjacentHTML('beforeend', row);
            doc.body.lastElementChild.onclick = () => doc.body.insertAdjacentHTML('beforeend', '<div role="alert">回复已隐藏。</div>');
        };
    }

    it('retries in the parent conversation when standalone reply page lacks the hide menu item', async () => {
        const cmd = getRegistry().get('twitter/hide-reply');
        const replyUrl = 'https://x.com/bob/status/222';
        const parentUrl = 'https://x.com/alice/status/111';
        const pages = {
            [replyUrl]: makeVisibleDom(`
                <main data-testid="primaryColumn">
                    <article id="parent"><a href="${parentUrl}"><time datetime="2026-08-23">parent</time></a></article>
                    <article id="reply">
                        <a href="${replyUrl}"><time>reply</time></a>
                        <button aria-label="更多">menu</button>
                    </article>
                </main>
            `, replyUrl),
            [parentUrl]: makeVisibleDom(`
                <main data-testid="primaryColumn">
                    <article id="parent"><a href="${parentUrl}"><time datetime="2026-08-23">parent</time></a></article>
                    <article id="reply">
                        <a href="${replyUrl}"><time>reply</time></a>
                        <button aria-label="更多">menu</button>
                    </article>
                </main>
            `, parentUrl),
        };
        attachHide(pages[parentUrl], '<div role="menuitem" data-testid="hideReply">隐藏回复</div>');
        const page = createMultiPageDomPage(pages, replyUrl);

        const result = await cmd.func(page, { url: replyUrl });

        expect(page.goto).toHaveBeenNthCalledWith(1, replyUrl);
        expect(page.goto).toHaveBeenNthCalledWith(2, parentUrl);
        expect(page.wait).toHaveBeenCalledTimes(2);
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(result).toEqual([
            { status: 'success', message: 'Reply successfully hidden.' },
        ]);
    });

    it('uses the parent tweet time permalink instead of an earlier quoted status link', async () => {
        const cmd = getRegistry().get('twitter/hide-reply');
        const replyUrl = 'https://x.com/bob/status/222';
        const parentUrl = 'https://x.com/alice/status/111';
        const quotedUrl = 'https://x.com/quoted/status/999';
        const pages = {
            [replyUrl]: makeVisibleDom(`
                <main data-testid="primaryColumn">
                    <article id="parent">
                        <a href="${quotedUrl}">quoted card</a>
                        <a href="${parentUrl}"><time datetime="2026-08-23">parent</time></a>
                    </article>
                    <article id="reply">
                        <a href="${replyUrl}"><time>reply</time></a>
                        <button aria-label="More">menu</button>
                    </article>
                </main>
            `, replyUrl),
            [parentUrl]: makeVisibleDom(`
                <main data-testid="primaryColumn">
                    <article id="parent"><a href="${parentUrl}"><time datetime="2026-08-23">parent</time></a></article>
                    <article id="reply">
                        <a href="${replyUrl}"><time>reply</time></a>
                        <button aria-label="More">menu</button>
                    </article>
                </main>
            `, parentUrl),
        };
        attachHide(pages[parentUrl], '<div role="menuitem">Hide reply</div>');
        const page = createMultiPageDomPage(pages, replyUrl);

        const result = await cmd.func(page, { url: replyUrl });

        expect(page.goto).toHaveBeenNthCalledWith(1, replyUrl);
        expect(page.goto).toHaveBeenNthCalledWith(2, parentUrl);
        expect(page.goto).not.toHaveBeenCalledWith(quotedUrl);
        expect(result).toEqual([
            { status: 'success', message: 'Reply successfully hidden.' },
        ]);
    });

    it('does not retry a parent conversation URL from a different Twitter/X origin', async () => {
        const cmd = getRegistry().get('twitter/hide-reply');
        const replyUrl = 'https://x.com/bob/status/222';
        const crossOriginParentUrl = 'https://twitter.com/alice/status/111';
        const pages = {
            [replyUrl]: makeVisibleDom(`
                <main data-testid="primaryColumn">
                    <article id="parent"><a href="${crossOriginParentUrl}"><time datetime="2026-08-23">parent</time></a></article>
                    <article id="reply">
                        <a href="${replyUrl}"><time>reply</time></a>
                        <button aria-label="More">menu</button>
                    </article>
                </main>
            `, replyUrl),
        };
        const page = createMultiPageDomPage(pages, replyUrl);

        await expect(cmd.func(page, { url: replyUrl })).rejects.toMatchObject({
            name: 'CommandExecutionError',
            code: 'COMMAND_EXEC',
            exitCode: 1,
            message: 'Could not find "Hide reply" option. This may not be a reply on your tweet.',
        });
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
    });

    it('typed-fails without re-waiting when the hide-reply script reports a UI mismatch', async () => {
        const cmd = getRegistry().get('twitter/hide-reply');
        const page = createPageMock([
            {
                ok: false,
                message: 'Could not find "Hide reply" option. This may not be a reply on your tweet.',
            },
        ]);
        await expect(cmd.func(page, {
            url: 'https://x.com/alice/status/2040254679301718161',
        })).rejects.toMatchObject({
            name: 'CommandExecutionError',
            code: 'COMMAND_EXEC',
            exitCode: 1,
            message: 'Could not find "Hide reply" option. This may not be a reply on your tweet.',
        });
        expect(page.wait).toHaveBeenCalledTimes(1);
    });

    it('throws CommandExecutionError when no page is provided', async () => {
        const cmd = getRegistry().get('twitter/hide-reply');
        await expect(cmd.func(undefined, {
            url: 'https://x.com/alice/status/2040254679301718161',
        })).rejects.toThrow(CommandExecutionError);
    });

    it('rejects invalid tweet URLs before navigation', async () => {
        const cmd = getRegistry().get('twitter/hide-reply');
        const page = createPageMock([]);
        await expect(cmd.func(page, {
            url: 'https://x.com.evil.com/alice/status/2040254679301718161',
        })).rejects.toThrow(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
        expect(page.evaluate).not.toHaveBeenCalled();
    });
});

describe('hide-reply confirmation on the requested post', () => {
    const url = 'https://x.com/bob/status/222';
    const menu = '<div role="menuitem" data-testid="hideReply">Hide reply</div>';
    const receipt = '<div role="alert">Reply hidden.</div>';
    function scenario(mode) {
        const dom = makeVisibleDom(`<main data-testid="primaryColumn">
            <article><a href="${url}"><time>now</time></a>
            ${mode === 'confirmed' ? '<div data-testid="quoteTweet"><button aria-label="More"></button></div>' : ''}
            <button data-testid="caret" aria-label="More"></button></article>
            ${mode === 'stale menu' ? menu : ''}${mode === 'stale alert' ? receipt : ''}
        </main>`, url);
        const doc = dom.window.document;
        const reveal = vi.fn();
        doc.querySelector('[data-testid="quoteTweet"] button')?.addEventListener('click', reveal);
        const hide = vi.fn(() => {
            if (mode === 'confirmed') doc.body.insertAdjacentHTML('beforeend', receipt);
        });
        doc.querySelector('[role="menuitem"]')?.addEventListener('click', hide);
        doc.querySelector('[data-testid="caret"]').onclick = () => {
            if (mode === 'stale menu') return;
            if (mode === 'changed target') doc.querySelector('a').href = '/alice/status/111';
            if (mode === 'changed route') dom.window.history.pushState({}, '', '/alice/status/111');
            const html = mode === 'inverse' ? '<div role="menuitem">Undo Hide reply</div>' : menu;
            doc.body.insertAdjacentHTML('beforeend', html);
            doc.body.lastElementChild.onclick = hide;
            if (mode === 'duplicate') doc.body.insertAdjacentHTML('beforeend', menu);
        };
        const page = createMultiPageDomPage({ [url]: dom }, url);
        page.evaluateOnce = vi.fn(script => dom.window.eval(script));
        const result = getRegistry().get('twitter/hide-reply').func(page, { url });
        return { page, result, reveal, hide };
    }

    it.each(['changed target', 'changed route', 'stale menu', 'inverse', 'duplicate'])('stops before submitting for %s', async mode => {
        const { result, hide, reveal } = scenario(mode);
        await expect(result).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(hide).not.toHaveBeenCalled();
        expect(reveal).not.toHaveBeenCalled();
    });

    it.each(['missing alert', 'stale alert', 'confirmed'])('checks for a fresh outcome with %s', async mode => {
        const { page, result, hide, reveal } = scenario(mode);
        if (mode === 'confirmed') await expect(result).resolves.toEqual([{ status: 'success', message: 'Reply successfully hidden.' }]);
        else await expect(result).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(reveal).not.toHaveBeenCalled();
        expect(hide).toHaveBeenCalledTimes(1);
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
        expect(page.evaluate).not.toHaveBeenCalled();
    });
});
