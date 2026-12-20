import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { ArgumentError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './reply.js';
import { __test__ as utilsTest } from './utils.js';
import { createPageMock } from '../test-utils.js';

describe('twitter reply fallback DOM', () => {
    const targetId = '2040254679301718161';
    const targetUrl = `https://x.com/target/status/${targetId}`;
    const tweet = (id, extra = '', action = '') => `<article data-testid="tweet">
        <a href="/author/status/${id}"><time>timestamp</time></a>
        ${extra}${action || `<button data-testid="reply" data-open-id="${id}">Reply</button>`}
    </article>`;

    // Execute the exact opening, typing, submit and confirmation scripts through
    // command entry. Only the browser bridge and the failed direct route are fake.
    async function runFallback(html, { onTick, location, loseOpeningResponse = false, url = targetUrl } = {}) {
        const dom = new JSDOM('<!doctype html><body></body>', {
            url: 'https://x.com/home', runScripts: 'outside-only',
        });
        let elapsed = 0;
        let submits = 0;
        const openings = [];
        const openedAt = [];
        dom.window.HTMLElement.prototype.getClientRects = function () {
            for (let el = this; el; el = el.parentElement) {
                if (el.hidden || el.getAttribute('aria-hidden') === 'true'
                    || el.style.display === 'none' || el.style.visibility === 'hidden') return [];
            }
            return [{ width: 10, height: 10 }];
        };
        dom.window.setTimeout = (callback, ms) => {
            if (navigation === 2) {
                elapsed += Number(ms) || 0;
                onTick?.(elapsed, dom.window.document);
            }
            queueMicrotask(callback);
            return 0;
        };
        dom.window.document.execCommand = (_command, _ui, text) => {
            dom.window.document.activeElement.textContent = text;
            return true;
        };
        dom.window.document.addEventListener('click', event => {
            const opening = event.target.closest('[data-testid="reply"]');
            if (opening) {
                openings.push(opening.getAttribute('data-open-id'));
                openedAt.push(elapsed);
                dom.window.document.body.insertAdjacentHTML('beforeend', `<div role="dialog">
                    <div data-testid="tweetTextarea_0" contenteditable="true" tabindex="0"></div>
                    <button data-testid="tweetButton">Submit reply</button></div>`);
            }
            if (event.target.closest('[data-testid="tweetButton"]')) {
                submits += 1;
                dom.window.document.body.insertAdjacentHTML('beforeend',
                    '<div role="alert">Your post was sent <a href="/me/status/999">View</a></div>');
            }
        });
        let navigation = 0;
        const page = createPageMock([], {
            goto: vi.fn(async destination => {
                navigation += 1;
                dom.reconfigure({ url: navigation === 1 ? 'https://x.com/home' : location || destination });
                dom.window.document.body.innerHTML = navigation === 1
                    ? '<div role="dialog"><div role="progressbar"></div></div>' : html;
            }),
            evaluateOnce: vi.fn(async script => {
                const result = await dom.window.eval(script);
                if (loseOpeningResponse && openings.length) throw new Error('Cannot find default execution context');
                return result;
            }),
            evaluate: vi.fn(async script => dom.window.eval(script)),
        });
        try {
            const result = await getRegistry().get('twitter/reply').func(page, { url, text: 'fixture reply' })
                .then(value => ({ value }), error => ({ error }));
            return { ...result, page, openings, openedAt, submits, elapsed };
        } finally {
            dom.window.close();
        }
    }

    it('waits for the target article while ignoring the first background Reply action', async () => {
        let added = false;
        const result = await runFallback(tweet('111'), {
            onTick: (ms, document) => {
                if (ms >= 750 && !added) {
                    added = true;
                    document.body.insertAdjacentHTML('beforeend', tweet(targetId));
                }
            },
        });
        expect(result.error).toBeUndefined();
        expect(result.openings).toEqual([targetId]);
        expect(result.openedAt).toEqual([750]);
        expect(result.submits).toBe(1);
    });

    it('waits for the target action to become enabled', async () => {
        const html = tweet(targetId, '', `<button data-testid="reply" data-open-id="${targetId}" disabled>Reply</button>`);
        const result = await runFallback(html, {
            onTick: (ms, document) => { if (ms >= 500) document.querySelector('[data-testid="reply"]').disabled = false; },
        });
        expect(result.openings).toEqual([targetId]);
        expect(result.openedAt).toEqual([500]);
        expect(result.submits).toBe(1);
    });

    it('waits for a delayed Reply button on an already rendered target article', async () => {
        let added = false;
        const result = await runFallback(tweet(targetId, '', '<div>Actions loading</div>'), {
            onTick: (ms, document) => {
                if (ms >= 1000 && !added) {
                    added = true;
                    document.querySelector('article').insertAdjacentHTML('beforeend',
                        `<button data-testid="reply" data-open-id="${targetId}">Reply</button>`);
                }
            },
        });
        expect(result.openings).toEqual([targetId]);
        expect(result.openedAt).toEqual([1000]);
        expect(result.submits).toBe(1);
    });

    it('ignores quoted Reply actions even when they precede the target action', async () => {
        const quote = `<div role="link" tabindex="0"><a href="/quoted/status/222"><time>quoted</time></a>
            <button data-testid="reply" data-open-id="222">Reply to quote</button></div>`;
        const result = await runFallback(tweet(targetId, quote));
        expect(result.openings).toEqual([targetId]);
        expect(result.submits).toBe(1);
    });

    it.each([
        ['missing target', tweet('111')],
        ['quoted target without a nested article', tweet('111', `<div role="link" tabindex="0"><a href="/target/status/${targetId}"><time>quote</time></a></div>`)],
        ['nested quoted article', tweet('111', `<div data-testid="quoteTweet">${tweet(targetId)}</div>`)],
        ['hidden ancestor', `<div hidden>${tweet(targetId)}</div>`],
        ['aria-hidden ancestor', `<div aria-hidden="true">${tweet(targetId)}</div>`],
        ['CSS-hidden ancestor', `<div style="display:none">${tweet(targetId)}</div>`],
        ['duplicate target articles', tweet(targetId) + tweet(targetId)],
        ['two own timestamps', tweet(targetId, '<a href="/other/status/333"><time>other</time></a>')],
        ['duplicate actions, only one enabled', tweet(targetId, '', `<button data-testid="reply" disabled>Disabled</button><button data-testid="reply" data-open-id="${targetId}">Reply</button>`)],
        ['unexpected dialog', tweet(targetId) + '<div role="dialog">Another composer</div>'],
    ])('refuses %s without typing or submitting', async (_name, html) => {
        const result = await runFallback(html);
        expect(result.error).toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('unique ready Reply action') });
        expect(result.openings).toEqual([]);
        expect(result.submits).toBe(0);
        expect(result.page.evaluate).not.toHaveBeenCalled();
        expect(result.elapsed).toBe(15_000);
    });

    it.each(['https://x.com/home', 'https://x.com/other/status/111', `https://example.com/target/status/${targetId}`])(
        'refuses a redirected page at %s despite a matching background article', async location => {
            const result = await runFallback(tweet(targetId), { location });
            expect(result.error).toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('page changed') });
            expect(result.openings).toEqual([]);
            expect(result.submits).toBe(0);
            expect(result.page.evaluate).not.toHaveBeenCalled();
        }
    );

    it('canonicalizes an accepted alias and removes query/hash before fallback navigation', async () => {
        const result = await runFallback(tweet(targetId), { url: `https://mobile.twitter.com/target/status/${targetId}?s=20#fragment` });
        expect(result.page.goto).toHaveBeenLastCalledWith(`https://x.com/i/status/${targetId}`, { waitUntil: 'load', settleMs: 2500 });
        expect(result.openings).toEqual([targetId]);
    });

    it('does not replay opening or continue typing/upload/submission after a lost opening response', async () => {
        const result = await runFallback(tweet(targetId), { loseOpeningResponse: true });
        expect(result.error?.message).toBe('Cannot find default execution context');
        expect(result.openings).toEqual([targetId]);
        expect(result.page.evaluate).not.toHaveBeenCalled();
        expect(result.page.setFileInput).not.toHaveBeenCalled();
        expect(result.submits).toBe(0);
    });
});

describe('twitter image helpers (utils.js)', () => {
    it('rejects invalid image paths early', () => {
        expect(() => utilsTest.resolveImagePath(path.join(os.tmpdir(), `opencli-twitter-does-not-exist-${process.pid}.png`)))
            .toThrow(ArgumentError);
    });
    it('prefers content-type when resolving remote image extensions', () => {
        expect(utilsTest.resolveImageExtension('https://example.com/no-ext', 'image/webp')).toBe('.webp');
        expect(utilsTest.resolveImageExtension('https://example.com/a.jpeg?x=1', null)).toBe('.jpeg');
    });

    it('classifies CDP NotAllowed file-input failures as recoverable', () => {
        expect(utilsTest.isRecoverableFileInputError(new Error('NotAllowedError: Not allowed'))).toBe(true);
        expect(utilsTest.isRecoverableFileInputError(new Error('ProtocolError: not-allowed'))).toBe(true);
        expect(utilsTest.isRecoverableFileInputError(new Error('Permission denied'))).toBe(false);
    });

    it('fails closed when a composer image preview never appears', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-twitter-helper-'));
        const imagePath = path.join(tempDir, 'missing-preview.png');
        fs.writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        const page = createPageMock([{ ok: false, message: 'Image upload timed out (30s).' }], {
            setFileInput: vi.fn().mockResolvedValue(undefined),
        });

        await expect(utilsTest.attachComposerImages(page, [imagePath])).rejects.toMatchObject({ code: 'TIMEOUT' });
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('never repeats an upload after a missing acknowledgement or typed interruption', async () => {
        const missing = new Error('setFileInput returned no count — command may not be supported by the extension');
        const interrupted = Object.assign(new Error('Unknown action: setFileInput'), { code: 'cdp_timeout' });
        for (const error of [missing, interrupted]) {
            const page = createPageMock([], { setFileInput: vi.fn().mockRejectedValue(error) });
            await expect(utilsTest.attachComposerImages(page, [path.join(os.tmpdir(), 'fixture.png')])).rejects.toBe(error);
            expect(page.evaluate).not.toHaveBeenCalled();
        }
    });

    it('counts a rendered attachment once and ignores unrelated timeline media and in-progress uploads', async () => {
        const probe = async (count, extra = '') => {
            const dom = new JSDOM(`<article><img src="blob:other"><div data-testid="tweetPhoto"></div></article>
                <div role="dialog"><input type="file" data-testid="fileInput"><div data-testid="tweetTextarea_0"></div>
                  <div data-testid="attachments"><div role="group"><div data-testid="tweetPhoto"><img src="blob:one"></div></div>${extra}</div>
                  <button data-testid="tweetButton">Reply</button>
                </div>`, { url: 'https://x.com/compose/post', runScripts: 'outside-only' });
            dom.window.setTimeout = fn => fn();
            try {
                return await utilsTest.waitForComposerMediaReady({ evaluate: source => dom.window.eval(source) }, count);
            } finally { dom.window.close(); }
        };
        await expect(probe(2)).resolves.toMatchObject({ ok: false });
        await expect(probe(1, '<div role="progressbar"></div>')).resolves.toMatchObject({ ok: false });
        await expect(probe(1, '<img src="blob:two">')).resolves.toMatchObject({ ok: false });
        await expect(probe(2, '<img src="blob:two">')).resolves.toMatchObject({ ok: true, previewCount: 2 });
    });

    it('blocks empty entries and non-files before navigation', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-images-'));
        const image = path.join(dir, 'one.png');
        const folder = path.join(dir, 'folder.png');
        fs.writeFileSync(image, 'stub');
        fs.mkdirSync(folder);
        try {
            const page = createPageMock([]);
            for (const images of [folder, `${image},,${image}`, '   ']) {
                await expect(getRegistry().get('twitter/reply').func(page, {
                    url: 'https://x.com/alice/status/123', text: 'no', images,
                })).rejects.toBeInstanceOf(ArgumentError);
                expect(page.goto).not.toHaveBeenCalled();
            }
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });

    it('rejects --images with more than 4 images or mixed with --image', async () => {
        const cmd = getRegistry().get('twitter/reply');
        const page = createPageMock([]);
        const tmpImg = (n) => path.join(os.tmpdir(), `${n}.png`);
        await expect(cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161',
            text: 'too many',
            images: [1, 2, 3, 4, 5].map(tmpImg).join(','),
        })).rejects.toThrow(ArgumentError);

        await expect(cmd.func(page, {
            url: 'https://x.com/_kop6/status/2040254679301718161',
            text: 'mixed',
            image: tmpImg(1),
            images: [2, 3].map(tmpImg).join(','),
        })).rejects.toThrow(ArgumentError);
    });

    it('falls back to base64 DataTransfer for multiple images when setFileInput is unsupported', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-twitter-helper-multi-'));
        const img1 = path.join(tempDir, 'a.png');
        const img2 = path.join(tempDir, 'b.jpg');
        fs.writeFileSync(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        fs.writeFileSync(img2, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
        const page = createPageMock([
            { ok: true },
            { ok: true, previewCount: 2 },
        ], {
            setFileInput: vi.fn().mockRejectedValue(new Error('Unknown action: setFileInput')),
        });

        await utilsTest.attachComposerImages(page, [img1, img2]);
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(page.evaluate.mock.calls[0][0]).toContain('"a.png"');
        expect(page.evaluate.mock.calls[0][0]).toContain('"b.jpg"');
        expect(page.evaluate.mock.calls[1][0]).toContain('const expected = 2');
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('does not treat an empty attachments container as uploaded media', async () => {
        const runMediaReadyProbe = async (html) => {
            const dom = new JSDOM(`<!doctype html><body><div role="dialog"><input type="file" data-testid="fileInput">${html}</div></body>`, {
                url: 'https://x.com/compose/post',
                runScripts: 'outside-only',
            });
            dom.window.setTimeout = (callback) => {
                callback();
                return 0;
            };
            const page = {
                evaluate: vi.fn(async (script) => dom.window.eval(script)),
            };
            return utilsTest.waitForComposerMediaReady(page, 1);
        };

        await expect(runMediaReadyProbe('<div data-testid="attachments"></div>'))
            .resolves.toMatchObject({ ok: false });
        await expect(runMediaReadyProbe('<div data-testid="attachments"><img src="blob:https://x.com/1"></div>'))
            .resolves.toMatchObject({ ok: true, previewCount: 1 });
    });
});
