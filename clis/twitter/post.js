import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { unwrapBrowserResult } from './shared.js';
import { buildTwitterToastClassifierSource, isRecoverableFileInputError } from './utils.js';

const MAX_IMAGES = 4;
const UPLOAD_POLL_MS = 500;
const UPLOAD_TIMEOUT_MS = 30_000;
const COMPOSER_POLL_MS = 250;
const COMPOSER_TIMEOUT_MS = 10_000;
const SUBMIT_POLL_MS = 500;
const SUBMIT_TIMEOUT_MS = 15_000;
const COMPOSE_URL = 'https://x.com/compose/post';
const COMPOSER_SELECTOR = '[data-testid="tweetTextarea_0"], [role="dialog"] textarea, [role="dialog"] [role="textbox"][contenteditable="true"]';
const FILE_INPUT_SELECTOR = 'input[type="file"][data-testid="fileInput"], [role="dialog"] input[type="file"]';
const CREATE_TWEET_STATE_KEY = '__opencli_tw_create_tweet';
const SUPPORTED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

function buildComposerLookupJs() {
    return `
        const visible = (el) => !!el
            && !el.hidden
            && !(typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"], [inert]'))
            && (el.offsetParent !== null || el.getClientRects().length > 0);
        const findComposerBox = () => {
            const legacy = Array.from(document.querySelectorAll('[data-testid="tweetTextarea_0"]'));
            if (legacy.length > 0) return legacy.find(visible) || legacy[0];
            const textareas = Array.from(document.querySelectorAll('[role="dialog"] textarea'))
                .filter((el) => !el.disabled && !el.readOnly);
            if (textareas.length > 0) return textareas.find(visible) || textareas[0];
            const textboxes = Array.from(document.querySelectorAll('[role="dialog"] [role="textbox"][contenteditable="true"]'));
            if (textboxes.length > 0) return textboxes.find(visible) || textboxes[0];
            return null;
        };
        const readComposerText = (box) => {
            if (!box) return '';
            const tag = String(box.tagName || '').toUpperCase();
            if (tag === 'TEXTAREA' || tag === 'INPUT') {
                return typeof box.value === 'string' ? box.value : '';
            }
            return box.innerText || box.textContent || '';
        };
        const findFileInput = () =>
            document.querySelector('input[type="file"][data-testid="fileInput"]')
            || document.querySelector('[role="dialog"] input[type="file"]');
        const isButtonEnabled = (el) => !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
        const postLabelRe = /^(?:post|tweet|发帖|发布|發佈|ポストする|ポスト|게시하기|publicar|publier|posten|pubblica|опубликовать|gönder)$/i;
        const findPostButton = (requireEnabled = false) => {
            const legacy = Array.from(document.querySelectorAll('[data-testid="tweetButtonInline"], [data-testid="tweetButton"]'));
            const legacyMatch = legacy.find((el) => visible(el) && (!requireEnabled || isButtonEnabled(el)));
            if (legacyMatch) return legacyMatch;
            const dialogButtons = Array.from(document.querySelectorAll('[role="dialog"] button, [role="dialog"] [role="button"]'));
            return dialogButtons.find((el) => {
                if (!visible(el)) return false;
                if (requireEnabled && !isButtonEnabled(el)) return false;
                if (el.getAttribute('aria-haspopup')) return false;
                const label = String(el.textContent || '').replace(/\\s+/g, ' ').trim();
                return postLabelRe.test(label);
            }) || null;
        };
    `;
}

function validateImagePaths(raw) {
    const paths = raw.split(',').map(s => s.trim()).filter(Boolean);
    if (paths.length > MAX_IMAGES) {
        throw new CommandExecutionError(`Too many images: ${paths.length} (max ${MAX_IMAGES})`);
    }
    return paths.map(p => {
        const absPath = path.resolve(p);
        const ext = path.extname(absPath).toLowerCase();
        if (!SUPPORTED_EXTENSIONS.has(ext)) {
            throw new CommandExecutionError(`Unsupported image format "${ext}". Supported: jpg, png, gif, webp`);
        }
        const stat = fs.statSync(absPath, { throwIfNoEntry: false });
        if (!stat || !stat.isFile()) {
            throw new CommandExecutionError(`Not a valid file: ${absPath}`);
        }
        return absPath;
    });
}

function isUnsupportedInsertTextError(err) {
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();
    return lower.includes('unknown action') || lower.includes('not supported') || lower.includes('inserttext returned no inserted flag');
}

function requirePostActionResult(value, context) {
    const result = unwrapBrowserResult(value);
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.ok !== 'boolean') {
        throw new CommandExecutionError(`${context} returned a malformed result.`);
    }
    if (Object.prototype.hasOwnProperty.call(result, 'message') && result.message != null && typeof result.message !== 'string') {
        throw new CommandExecutionError(`${context} returned a malformed message.`);
    }
    if (Object.prototype.hasOwnProperty.call(result, 'error') && result.error != null && typeof result.error !== 'string') {
        throw new CommandExecutionError(`${context} returned a malformed error.`);
    }
    return result;
}

function validateSubmitStatusPair(result) {
    if ((result.id && !result.url) || (!result.id && result.url)) {
        throw new CommandExecutionError('Twitter post completion returned only one of id/url.');
    }
    if (!result.id && !result.url) return;
    if (typeof result.id !== 'string' || !/^\d+$/.test(result.id)) {
        throw new CommandExecutionError('Twitter post completion returned a malformed status id.');
    }
    if (typeof result.url !== 'string') {
        throw new CommandExecutionError('Twitter post completion returned a malformed status url.');
    }
    let url;
    try {
        url = new URL(result.url);
    } catch {
        throw new CommandExecutionError('Twitter post completion returned a malformed status url.');
    }
    const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    const match = url.pathname.match(/^\/([^/]+)\/status\/(\d+)\/?$/);
    if (!['x.com', 'twitter.com', 'mobile.twitter.com'].includes(hostname) || !match || match[2] !== result.id) {
        throw new CommandExecutionError('Twitter post completion returned a malformed status url.');
    }
}

async function focusComposer(page) {
    return requirePostActionResult(await page.evaluate(`(() => {
        ${buildComposerLookupJs()}
        const box = findComposerBox();
        if (!box) return { ok: false, message: 'Could not find the tweet composer text area. Are you logged in?' };
        box.focus();
        return { ok: true };
    })()`), 'Twitter composer focus');
}

async function verifyComposerText(page, text) {
    const iterations = Math.ceil(COMPOSER_TIMEOUT_MS / COMPOSER_POLL_MS);
    return requirePostActionResult(await page.evaluate(`(async () => {
        ${buildComposerLookupJs()}
        const expected = ${JSON.stringify(text)};
        const normalize = s => String(s || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
        const normalizedExpected = normalize(expected);
        for (let i = 0; i < ${JSON.stringify(iterations)}; i++) {
            const box = findComposerBox();
            const actual = readComposerText(box);
            if (box && normalize(actual).includes(normalizedExpected)) return { ok: true };
            await new Promise(r => setTimeout(r, ${JSON.stringify(COMPOSER_POLL_MS)}));
        }
        const box = findComposerBox();
        return {
            ok: false,
            message: 'Could not verify tweet text in the composer after typing.',
            actualText: readComposerText(box)
        };
    })()`), 'Twitter composer text verification');
}

async function insertComposerText(page, text) {
    const focusResult = await focusComposer(page);
    if (!focusResult?.ok) return focusResult;

    const nativeInserters = [
        page.nativeType?.bind(page),
        page.insertText?.bind(page),
    ].filter(Boolean);

    for (const insert of nativeInserters) {
        try {
            // Native CDP Input.insertText updates Twitter/X's Draft.js editor much more
            // reliably than synthetic paste/input events. Prefer the Page CDP helper
            // when available because older Browser Bridge insert-text can report
            // inserted while the editor state does not change after media upload.
            await insert(text);
            const verified = await verifyComposerText(page, text);
            if (verified?.ok) return verified;
        }
        catch (err) {
            if (!isUnsupportedInsertTextError(err)) throw err;
            // Older Browser Bridge versions do not expose this insertion path; try the next one.
        }
    }

    return requirePostActionResult(await page.evaluate(`(async () => {
        try {
            ${buildComposerLookupJs()}
            const box = findComposerBox();
            if (!box) return { ok: false, message: 'Could not find the tweet composer text area. Are you logged in?' };
            const textToInsert = ${JSON.stringify(text)};
            const normalize = s => String(s || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
            box.focus();
            let inserted = false;
            try {
                inserted = typeof document.execCommand === 'function' && document.execCommand('insertText', false, textToInsert);
            } catch { /* execCommand unsupported */ }
            const tag = String(box.tagName || '').toUpperCase();
            if (!inserted || !normalize(readComposerText(box)).includes(normalize(textToInsert))) {
                if (tag === 'TEXTAREA' || tag === 'INPUT') {
                    const proto = tag === 'TEXTAREA' ? window.HTMLTextAreaElement?.prototype : window.HTMLInputElement?.prototype;
                    const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                    const nextValue = (typeof box.value === 'string' ? box.value : '') + textToInsert;
                    if (setter) setter.call(box, nextValue);
                    else box.value = nextValue;
                    box.dispatchEvent(new Event('input', { bubbles: true }));
                    box.dispatchEvent(new Event('change', { bubbles: true }));
                } else {
                    const dt = new DataTransfer();
                    dt.setData('text/plain', textToInsert);
                    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
                }
            }
            await new Promise(r => setTimeout(r, 500));
            const actual = readComposerText(box);
            if (normalize(actual).includes(normalize(textToInsert))) return { ok: true };
            return { ok: false, message: 'Could not verify tweet text in the composer after typing.', actualText: actual };
        } catch (e) { return { ok: false, message: String(e) }; }
    })()`), 'Twitter composer DOM insertion');
}

async function waitForImageUpload(page, expectedCount) {
    const iterations = Math.ceil(UPLOAD_TIMEOUT_MS / UPLOAD_POLL_MS);
    return requirePostActionResult(await page.evaluate(`(async () => {
        ${buildComposerLookupJs()}
        const expected = ${JSON.stringify(expectedCount)};
        for (let i = 0; i < ${JSON.stringify(iterations)}; i++) {
            await new Promise(r => setTimeout(r, ${JSON.stringify(UPLOAD_POLL_MS)}));
            const attachments = document.querySelector('[data-testid="attachments"]');
            const previewCount = Math.max(
                attachments ? attachments.querySelectorAll('[role="group"], img, video').length : 0,
                document.querySelectorAll('[data-testid="tweetPhoto"], img[src^="blob:"], video[src^="blob:"]').length,
                Array.from(document.querySelectorAll('button,[role="button"]')).filter((el) =>
                    /remove media|remove image|remove/i.test((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || ''))
                ).length
            );
            const button = findPostButton(false);
            const buttonReady = isButtonEnabled(button);
            if (previewCount >= expected && buttonReady) return { ok: true, previewCount };
        }
        return { ok: false, message: 'Image upload timed out (${UPLOAD_TIMEOUT_MS / 1000}s).' };
    })()`), 'Twitter image upload verification');
}

async function attachImagesViaDataTransfer(page, absPaths) {
    const files = absPaths.map((absPath) => {
        const ext = path.extname(absPath).toLowerCase();
        const mime = ext === '.png'
            ? 'image/png'
            : ext === '.gif'
                ? 'image/gif'
                : ext === '.webp'
                    ? 'image/webp'
                    : 'image/jpeg';
        return {
            name: path.basename(absPath),
            mime,
            base64: fs.readFileSync(absPath).toString('base64'),
        };
    });
    const upload = requirePostActionResult(await page.evaluate(`(() => {
        ${buildComposerLookupJs()}
        const input = findFileInput();
        if (!input) return { ok: false, error: 'No file input found' };
        const dt = new DataTransfer();
        for (const file of ${JSON.stringify(files)}) {
            const bin = atob(file.base64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            dt.items.add(new File([bytes], file.name, { type: file.mime }));
        }
        let assigned = false;
        try {
            Object.defineProperty(input, 'files', { value: dt.files, writable: false, configurable: true });
            assigned = input.files && input.files.length >= ${JSON.stringify(absPaths.length)};
        } catch(e) {
            try {
                const nativeInputFileSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'files');
                if (nativeInputFileSetter && nativeInputFileSetter.set) {
                    nativeInputFileSetter.set.call(input, dt.files);
                    assigned = input.files && input.files.length >= ${JSON.stringify(absPaths.length)};
                }
            } catch(e2) { /* ignore */ }
        }
        if (!assigned) return { ok: false, error: 'Could not assign files to input' };
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return { ok: true };
    })()`), 'Twitter image upload fallback');
    if (!upload?.ok) {
        throw new CommandExecutionError(`Image upload failed (base64 fallback): ${upload?.error ?? 'unknown error'}`);
    }
}

async function submitTweet(page, text) {
    const clickResult = requirePostActionResult(await page.evaluate(`(async () => {
        try {
            ${buildComposerLookupJs()}
            const STATE_KEY = ${JSON.stringify(CREATE_TWEET_STATE_KEY)};
            for (const toast of Array.from(document.querySelectorAll('[role="alert"], [data-testid="toast"]'))) {
                if (visible(toast)) toast.setAttribute('data-opencli-before-submit-toast', 'true');
            }
            const btn = findPostButton(true);
            if (!btn) return { ok: false, message: 'Tweet button is disabled or not found.' };

            // Install a temporary, self-restoring read-only observer for X's
            // CreateTweet GraphQL response before clicking Post (#2861).
            try { window[STATE_KEY]?.restore?.(); } catch {}
            const isCreateTweetUrl = (url) => /\\/graphql\\/[^/]+\\/CreateTweet(?:$|[/?#])/i.test(String(url || ''));
            const state = { result: null, restored: false, restore: null };
            const recordResponse = (status, rawText) => {
                if (state.result) return;
                let json = null;
                try { json = JSON.parse(String(rawText || '')); } catch {}
                const rawResult = json?.data?.create_tweet?.tweet_results?.result;
                const tweetNode = rawResult?.tweet || rawResult;
                const restId = typeof tweetNode?.rest_id === 'string' && /^\\d+$/.test(tweetNode.rest_id)
                    ? tweetNode.rest_id
                    : null;
                if (restId) {
                    const userResult = tweetNode?.core?.user_results?.result;
                    const rawHandle = userResult?.legacy?.screen_name || userResult?.core?.screen_name || '';
                    const handle = typeof rawHandle === 'string' && /^[A-Za-z0-9_]+$/.test(rawHandle) ? rawHandle : 'i';
                    state.result = {
                        kind: 'success',
                        id: restId,
                        url: 'https://x.com/' + handle + '/status/' + restId,
                    };
                    return;
                }
                if (Array.isArray(json?.errors) && json.errors.length > 0) {
                    const errMsg = String(json.errors[0]?.message || 'Tweet failed to post.').trim();
                    state.result = { kind: 'error', message: errMsg || 'Tweet failed to post.' };
                    return;
                }
                if (typeof status === 'number' && status >= 400) {
                    state.result = { kind: 'error', message: 'CreateTweet failed: HTTP ' + status };
                }
            };
            const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
            const origOpen = proto ? proto.open : null;
            const origSend = proto ? proto.send : null;
            const origFetch = typeof window.fetch === 'function' ? window.fetch : null;
            state.restore = () => {
                if (state.restored) return;
                state.restored = true;
                if (proto && origOpen) proto.open = origOpen;
                if (proto && origSend) proto.send = origSend;
                if (origFetch) window.fetch = origFetch;
                if (window[STATE_KEY] === state) {
                    try { delete window[STATE_KEY]; } catch { window[STATE_KEY] = undefined; }
                }
            };
            if (proto && origOpen && origSend) {
                proto.open = function(method, url) {
                    this.__opencliCreateTweetUrl = String(url || '');
                    return origOpen.apply(this, arguments);
                };
                proto.send = function() {
                    if (isCreateTweetUrl(this.__opencliCreateTweetUrl)) {
                        this.addEventListener('load', () => {
                            let body = '';
                            try { body = String(this.responseText || ''); } catch {}
                            recordResponse(this.status, body);
                        });
                    }
                    return origSend.apply(this, arguments);
                };
            }
            if (origFetch) {
                window.fetch = async function(input) {
                    const url = typeof input === 'string'
                        ? input
                        : (input && typeof input.url === 'string' ? input.url : '');
                    const response = await origFetch.apply(this, arguments);
                    if (isCreateTweetUrl(url) && response && typeof response.clone === 'function') {
                        response.clone().text().then((body) => recordResponse(response.status, body), () => {});
                    }
                    return response;
                };
            }
            window[STATE_KEY] = state;

            btn.click();
            return { ok: true };
        } catch (e) { return { ok: false, message: String(e) }; }
    })()`), 'Twitter post click');
    if (!clickResult?.ok) return clickResult;

    const iterations = Math.ceil(SUBMIT_TIMEOUT_MS / SUBMIT_POLL_MS);
    let rawPollResult;
    try {
        rawPollResult = await page.evaluate(`(async () => {
        const STATE_KEY = ${JSON.stringify(CREATE_TWEET_STATE_KEY)};
        const visible = (el) => !!el && (el.offsetParent !== null || el.getClientRects().length > 0);
        ${buildTwitterToastClassifierSource(null)}
        try {
            for (let i = 0; i < ${JSON.stringify(iterations)}; i++) {
                await new Promise(r => setTimeout(r, ${JSON.stringify(SUBMIT_POLL_MS)}));
                const captured = window[STATE_KEY]?.result;
                if (captured?.kind === 'error') {
                    return { ok: false, message: captured.message || 'Tweet failed to post.' };
                }
                if (captured?.kind === 'success') {
                    return {
                        ok: true,
                        message: 'Tweet posted successfully.',
                        id: captured.id,
                        url: captured.url,
                    };
                }
                const toasts = Array.from(document.querySelectorAll('[role="alert"], [data-testid="toast"]'))
                    .filter((el) => visible(el) && !el.hasAttribute('data-opencli-before-submit-toast'));
                const classified = __twClassifySubmitToasts(toasts);
                if (classified?.kind === 'error') return { ok: false, message: classified.message || 'Tweet failed to post.' };
                if (classified?.kind === 'success') {
                    return {
                        ok: true,
                        message: 'Tweet posted successfully.',
                        ...(classified.url ? { url: classified.url } : {}),
                        ...(classified.id ? { id: classified.id } : {}),
                    };
                }

                // Composer disappearance or text clearing alone is not a reliable
                // postcondition: X may close/rewrite the modal after failed submits.
                // Require either a CreateTweet GraphQL rest_id or a fresh success toast.
            }
            return { ok: false, unconfirmed: true, message: 'Tweet submission did not complete before timeout.' };
        } finally {
            try { window[STATE_KEY]?.restore?.(); } catch {}
        }
    })()`);
    } catch (err) {
        await page.evaluate(`(() => { try { window[${JSON.stringify(CREATE_TWEET_STATE_KEY)}]?.restore?.(); } catch {} })()`).catch(() => {});
        throw err;
    }
    const result = requirePostActionResult(rawPollResult, 'Twitter post completion');
    validateSubmitStatusPair(result);
    return result;
}

cli({
    site: 'twitter',
    name: 'post',
    access: 'write',
    description: 'Post a new tweet/thread',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    args: [
        { name: 'text', type: 'string', required: true, positional: true, help: 'The text content of the tweet' },
        { name: 'images', type: 'string', required: false, help: 'Image paths, comma-separated, max 4 (jpg/png/gif/webp)' },
    ],
    columns: ['status', 'message', 'text', 'id', 'url'],
    func: async (page, kwargs) => {
        if (!page)
            throw new CommandExecutionError('Browser session required for twitter post');

        // Validate images upfront before any browser interaction.
        const absPaths = kwargs.images ? validateImagePaths(String(kwargs.images)) : [];
        const text = String(kwargs.text ?? '');

        // The current X standalone composer is /compose/post. It keeps a single,
        // visible composer and is the same route used by the reply command.
        await page.goto(COMPOSE_URL, { waitUntil: 'load', settleMs: 2500 });
        await page.wait({ selector: COMPOSER_SELECTOR, timeout: 15 });

        // Attach media before inserting text. Uploading media after Draft.js has
        // text can re-render/reset the editor, causing image-only posts.
        if (absPaths.length > 0) {
            await page.wait({ selector: FILE_INPUT_SELECTOR, timeout: 20 });
            if (page.setFileInput) {
                try {
                    await page.setFileInput(absPaths, FILE_INPUT_SELECTOR);
                } catch (err) {
                    if (!isRecoverableFileInputError(err)) {
                        throw err;
                    }
                    await attachImagesViaDataTransfer(page, absPaths);
                }
            } else {
                await attachImagesViaDataTransfer(page, absPaths);
            }
            const uploadState = await waitForImageUpload(page, absPaths.length);
            if (!uploadState?.ok) {
                throw new TimeoutError('twitter image upload', UPLOAD_TIMEOUT_MS / 1000, 'Nothing was posted. Retry, or attach a smaller image.');
            }
        }

        // Insert and verify the text after media upload so text + images are in
        // the final composer state immediately before clicking Post.
        const typeResult = await insertComposerText(page, text);
        if (!typeResult?.ok) {
            throw new CommandExecutionError(typeResult?.message ?? 'Could not type tweet text.', 'Open the composer in the browser and check whether X is asking you to log in.');
        }

        await page.wait(1);
        const result = await submitTweet(page, text);
        if (result?.unconfirmed) {
            // The poll expiring does not mean the tweet stayed in the composer,
            // so this must not read as a definite failure: the agent workflow
            // retries CommandExecutionError and would post twice (#2255).
            throw new TimeoutError('twitter post', SUBMIT_TIMEOUT_MS / 1000, `${result.message} Check \`opencli twitter tweets --limit 1\` before retrying; the post may already be live.`);
        }
        if (!result?.ok) {
            throw new CommandExecutionError(result?.message ?? 'Tweet failed to post.', 'Nothing was posted. Open the composer in the browser and retry.');
        }
        return [{
            status: 'success',
            message: result.message,
            text,
            ...(result.id ? { id: result.id } : {}),
            ...(result.url ? { url: result.url } : {}),
        }];
    }
});
