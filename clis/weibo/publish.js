/**
 * Weibo publish — post a new Weibo update via browser UI automation.
 *
 * Flow:
 *   1. Navigate to weibo.com and wait for the feed
 *   2. Check login state (getSelfUid)
 *   3. Click "发微博" button to open the inline compose editor
 *   4. Wait for textarea editor to appear
 *   5. Fill text content via CDP type
 *   6. Optionally upload images via CDP setFileInput
 *   7. Click the publish button
 *   8. Poll for success/failure feedback
 *
 * Usage:
 *   opencli weibo publish "Hello from OpenCLI! #opencli"  # publishes immediately
 *   opencli weibo publish "Check this out" --images /path/a.jpg,/path/b.jpg
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getSelfUid, unwrapEvaluateResult } from './utils.js';

const MAX_IMAGES = 9;
const UPLOAD_POLL_MS = 1500;
const UPLOAD_TIMEOUT_MS = 30_000;
const COMPOSE_POLL_MS = 300;
const COMPOSE_TIMEOUT_MS = 10_000;
const COMPOSE_MODAL_WAIT_POLLS = 10;
const SUBMIT_POLL_MS = 500;
const SUBMIT_TIMEOUT_MS = 20_000;
const SUPPORTED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

// Weibo PC UI selectors. The CSS-module hash drifts on every frontend
// rebuild (#1602), so match on the stable placeholder text and keep the
// legacy hash as a last-resort fallback. All compose interactions (image
// upload, text insertion, and submit) are scoped to the same composer
// container resolved from the LAST visible textarea so the compose modal
// never splits work across the underlying home-feed strip.
const TEXTAREA_SELECTORS = [
    'textarea[placeholder*="有什么新鲜事"]',
    'textarea[placeholder*="新鲜事"]',
    'textarea._input_13iqr_8',
];
const FILE_INPUT_SELECTOR = 'input[type="file"][class*="_file_"]';
const SEND_LABELS = ['发送', '发布'];
const COMPOSER_MARKER_ATTR = 'data-opencli-weibo-composer';
const COMPOSER_MARKER_SELECTOR = `[${COMPOSER_MARKER_ATTR}="1"]`;
const FILE_INPUT_MARKER_ATTR = 'data-opencli-weibo-file-input';
const FILE_INPUT_MARKER_SELECTOR = `[${FILE_INPUT_MARKER_ATTR}="1"]`;
const EXISTING_PIC_MARKER_ATTR = 'data-opencli-weibo-existing-pic';
const EXISTING_UPLOADING_MARKER_ATTR = 'data-opencli-weibo-existing-uploading';
const UPLOAD_PIC_SELECTOR = 'img[class*="pic"], [class*="imgItem"], [class*="picture"] img';
const UPLOADING_SELECTOR = '[class*="upload"], [class*="progress"], [class*="_loading_"], [class*="spinner"]';

function buildComposerHelpersJs({ minVisibleTextareas = 0 } = {}) {
    return `
        const TEXTAREA_SELECTORS = ${JSON.stringify(TEXTAREA_SELECTORS)};
        const COMBINED_TEXTAREA_SELECTOR = TEXTAREA_SELECTORS.join(', ');
        const FILE_INPUT_SELECTOR = ${JSON.stringify(FILE_INPUT_SELECTOR)};
        const SEND_LABELS = ${JSON.stringify(SEND_LABELS)};
        const COMPOSER_MARKER_ATTR = ${JSON.stringify(COMPOSER_MARKER_ATTR)};
        const COMPOSER_MARKER_SELECTOR = ${JSON.stringify(COMPOSER_MARKER_SELECTOR)};
        const MIN_VISIBLE_TEXTAREAS = ${JSON.stringify(minVisibleTextareas)};

        const isVisible = el => !!el && el.offsetParent !== null;
        const findVisibleTextareas = (root = document) =>
            Array.from(root.querySelectorAll(COMBINED_TEXTAREA_SELECTOR)).filter(isVisible);
        const findFileInputIn = (root) =>
            root.querySelector(FILE_INPUT_SELECTOR + ':not([disabled])')
            || root.querySelector('input[type="file"]:not([disabled])');
        const findSendButtonIn = (root, requireEnabled) => {
            for (const label of SEND_LABELS) {
                for (const btn of root.querySelectorAll('button, [role="button"]')) {
                    const t = (btn.innerText || btn.textContent || '').trim();
                    if (t === label && isVisible(btn) && (!requireEnabled || !btn.disabled)) {
                        return { btn, label };
                    }
                }
            }
            return null;
        };
        const findComposerRootFor = (ta) => {
            if (!ta) return null;
            let bestWithSend = null;
            let bestWithFile = null;
            let lastSingleRoot = null;
            let cur = ta.parentElement;
            while (cur && cur !== document.documentElement) {
                // Stop before climbing into a shared wrapper that encloses
                // multiple composers (e.g. both the home-feed strip and modal).
                if (findVisibleTextareas(cur).length > 1) break;
                lastSingleRoot = cur;
                const hasFile = !!findFileInputIn(cur);
                const hasSend = !!findSendButtonIn(cur, false);
                if (hasFile && hasSend) return cur;
                if (hasSend && !bestWithSend) bestWithSend = cur;
                if (hasFile && !bestWithFile) bestWithFile = cur;
                cur = cur.parentElement;
            }
            return bestWithSend || bestWithFile || lastSingleRoot;
        };
        const resolveActiveComposer = () => {
            const pinned = document.querySelector(COMPOSER_MARKER_SELECTOR);
            if (pinned) {
                const pinnedTas = findVisibleTextareas(pinned);
                if (pinnedTas.length === 1) {
                    return { root: pinned, textarea: pinnedTas[0] };
                }
            }
            const visibleTas = findVisibleTextareas(document);
            if (MIN_VISIBLE_TEXTAREAS > 0 && visibleTas.length < MIN_VISIBLE_TEXTAREAS) {
                return { root: null, textarea: null };
            }
            const textarea = visibleTas[visibleTas.length - 1] || null;
            if (!textarea) return { root: null, textarea: null };
            const root = findComposerRootFor(textarea);
            if (root) {
                document.querySelectorAll(COMPOSER_MARKER_SELECTOR)
                    .forEach(el => el.removeAttribute(COMPOSER_MARKER_ATTR));
                root.setAttribute(COMPOSER_MARKER_ATTR, '1');
            }
            return { root, textarea };
        };
    `;
}

function validateText(text) {
    const t = String(text ?? '').trim();
    if (!t) throw new ArgumentError('weibo publish text cannot be empty');
    if (t.length > 2000) throw new ArgumentError('weibo publish text exceeds 2000 characters');
    return t;
}

function validateImagePaths(raw) {
    if (!raw) return [];
    const paths = raw.split(',').map(s => s.trim()).filter(Boolean);
    if (paths.length > MAX_IMAGES) {
        throw new ArgumentError(`Too many images: ${paths.length} (max ${MAX_IMAGES})`);
    }
    return paths.map(p => {
        const absPath = path.resolve(p);
        const ext = path.extname(absPath).toLowerCase();
        if (!SUPPORTED_EXTENSIONS.has(ext)) {
            throw new ArgumentError(`Unsupported image format "${ext}". Supported: jpg, png, gif, webp`);
        }
        const stat = fs.statSync(absPath, { throwIfNoEntry: false });
        if (!stat || !stat.isFile()) {
            throw new ArgumentError(`Not a valid file: ${absPath}`);
        }
        return absPath;
    });
}

cli({
    site: 'weibo',
    name: 'publish',
    access: 'write',
    description: 'Publish a new Weibo post immediately',
    domain: 'weibo.com',
    strategy: Strategy.UI,
    browser: true,
    args: [
        {
            name: 'text',
            type: 'string',
            required: true,
            positional: true,
            help: 'Weibo text content (max 2000 chars)',
        },
        {
            name: 'images',
            type: 'string',
            required: false,
            help: `Image paths, comma-separated, max ${MAX_IMAGES} (jpg/png/gif/webp)`,
        },
    ],
    columns: ['status', 'message', 'text'],
    func: async (page, kwargs) => {
        if (!page) throw new CommandExecutionError('Browser session required for weibo publish');

        const text = validateText(kwargs.text);
        const absPaths = validateImagePaths(kwargs.images);

        // Step 1: Navigate to weibo.com and wait for feed to load
        await page.goto('https://weibo.com', { waitUntil: 'load', settleMs: 2000 });
        await page.wait({ time: 2 });

        // Step 2: Check login
        try {
            await getSelfUid(page);
        } catch (err) {
            if (err instanceof AuthRequiredError) throw err;
            throw new CommandExecutionError('Not logged into Weibo. Please login at weibo.com in your Chrome browser.');
        }

        // Step 3: Click "发微博" button to open compose modal
        const clickResult = unwrapEvaluateResult(await page.evaluate(`
            (() => {
                const visible = el => !!el && el.offsetParent !== null && !el.disabled;
                for (const attr of ${JSON.stringify([COMPOSER_MARKER_ATTR, FILE_INPUT_MARKER_ATTR, EXISTING_PIC_MARKER_ATTR, EXISTING_UPLOADING_MARKER_ATTR])}) {
                    document.querySelectorAll('[' + attr + ']').forEach(el => el.removeAttribute(attr));
                }
                const combinedTextareaSelector = ${JSON.stringify(TEXTAREA_SELECTORS)}.join(', ');
                const beforeCount = Array.from(document.querySelectorAll(combinedTextareaSelector))
                    .filter(el => el.offsetParent !== null).length;
                const buttons = document.querySelectorAll('button[title="发微博"], button[title="写微博"]');
                for (const btn of buttons) {
                    if (visible(btn)) {
                        btn.click();
                        return { ok: true, beforeCount };
                    }
                }
                return { ok: false, message: 'Could not find 发微博 button' };
            })()
        `));
        if (!clickResult?.ok) {
            throw new CommandExecutionError(clickResult?.message ?? 'Could not open compose editor.');
        }

        // Step 4: Wait for the compose editor to appear and pin its container
        const beforeCount = typeof clickResult.beforeCount === 'number' ? clickResult.beforeCount : 0;
        let editorFound = false;
        let expectedMinComposers = 0;
        for (let i = 0; i < Math.ceil(COMPOSE_TIMEOUT_MS / COMPOSE_POLL_MS); i++) {
            const waitForModal = beforeCount > 0 && i < COMPOSE_MODAL_WAIT_POLLS;
            const result = unwrapEvaluateResult(await page.evaluate(`
                (() => {
                    ${buildComposerHelpersJs()}
                    const visibleTas = findVisibleTextareas(document);
                    const last = visibleTas[visibleTas.length - 1] || null;
                    if (!last) return { found: false, count: 0 };
                    const rectTop = last.getBoundingClientRect().top;
                    const ready = rectTop >= 0 && (!${JSON.stringify(waitForModal)} || visibleTas.length > ${JSON.stringify(beforeCount)});
                    if (ready) {
                        document.querySelectorAll(COMPOSER_MARKER_SELECTOR)
                            .forEach(el => el.removeAttribute(COMPOSER_MARKER_ATTR));
                        const root = findComposerRootFor(last);
                        if (root) root.setAttribute(COMPOSER_MARKER_ATTR, '1');
                    }
                    return { found: true, visible: true, rectTop, count: visibleTas.length };
                })()
            `));
            const modalReady = !waitForModal || typeof result?.count !== 'number' || result.count > beforeCount;
            if (result?.found && result.visible && result.rectTop >= 0 && modalReady) {
                editorFound = true;
                if (beforeCount > 0 && typeof result.count === 'number' && result.count > beforeCount) {
                    expectedMinComposers = result.count;
                }
                break;
            }
            await page.wait({ time: COMPOSE_POLL_MS / 1000 });
        }
        if (!editorFound) {
            throw new CommandExecutionError('Weibo compose editor did not appear');
        }

        const composerScopeOpts = { minVisibleTextareas: expectedMinComposers };

        // Step 5: Upload images first (before text to avoid editor reset)
        if (absPaths.length > 0) {
            if (!page.setFileInput) {
                throw new CommandExecutionError('Browser extension does not support file upload. Please update the extension.');
            }

            // Locate and mark the file input inside the active compose container so
            // setFileInput's document.querySelector() targets the modal rather than
            // the earlier home-feed strip composer.
            const fileInputFound = unwrapEvaluateResult(await page.evaluate(`
                (() => {
                    ${buildComposerHelpersJs(composerScopeOpts)}
                    const FILE_INPUT_MARKER_ATTR = ${JSON.stringify(FILE_INPUT_MARKER_ATTR)};
                    const FILE_INPUT_MARKER_SELECTOR = ${JSON.stringify(FILE_INPUT_MARKER_SELECTOR)};
                    const EXISTING_PIC_MARKER_ATTR = ${JSON.stringify(EXISTING_PIC_MARKER_ATTR)};
                    const EXISTING_UPLOADING_MARKER_ATTR = ${JSON.stringify(EXISTING_UPLOADING_MARKER_ATTR)};
                    const UPLOAD_PIC_SELECTOR = ${JSON.stringify(UPLOAD_PIC_SELECTOR)};
                    const UPLOADING_SELECTOR = ${JSON.stringify(UPLOADING_SELECTOR)};

                    document.querySelectorAll(FILE_INPUT_MARKER_SELECTOR)
                        .forEach(el => el.removeAttribute(FILE_INPUT_MARKER_ATTR));
                    document.querySelectorAll('[' + EXISTING_PIC_MARKER_ATTR + ']')
                        .forEach(el => el.removeAttribute(EXISTING_PIC_MARKER_ATTR));
                    document.querySelectorAll('[' + EXISTING_UPLOADING_MARKER_ATTR + ']')
                        .forEach(el => el.removeAttribute(EXISTING_UPLOADING_MARKER_ATTR));

                    const { root } = resolveActiveComposer();
                    if (!root) return false;
                    const input = findFileInputIn(root);
                    if (!input) return false;

                    input.setAttribute(FILE_INPUT_MARKER_ATTR, '1');
                    // Snapshot pre-existing images inside this composer (e.g. VIP badge
                    // icons rendered as img.woo-picture-img) so upload polling only
                    // counts newly uploaded thumbnails.
                    root.querySelectorAll(UPLOAD_PIC_SELECTOR)
                        .forEach(el => el.setAttribute(EXISTING_PIC_MARKER_ATTR, '1'));
                    // Snapshot pre-existing visible upload/progress/spinner elements so
                    // static toolbar buttons or containers whose class includes "upload"
                    // do not stall upload readiness polling until timeout.
                    Array.from(root.querySelectorAll(UPLOADING_SELECTOR))
                        .filter(isVisible)
                        .forEach(el => el.setAttribute(EXISTING_UPLOADING_MARKER_ATTR, '1'));
                    return true;
                })()
            `));
            if (!fileInputFound) {
                throw new CommandExecutionError('Could not find image file input on Weibo compose page. UI may have changed.');
            }

            await page.setFileInput(absPaths, FILE_INPUT_MARKER_SELECTOR);

            // Wait for upload to complete inside the active composer
            let uploadResult = null;
            for (let i = 0; i < Math.ceil(UPLOAD_TIMEOUT_MS / UPLOAD_POLL_MS); i++) {
                await page.wait({ time: UPLOAD_POLL_MS / 1000 });
                uploadResult = unwrapEvaluateResult(await page.evaluateWithArgs(`
                    (() => {
                        ${buildComposerHelpersJs(composerScopeOpts)}
                        const FILE_INPUT_MARKER_ATTR = ${JSON.stringify(FILE_INPUT_MARKER_ATTR)};
                        const FILE_INPUT_MARKER_SELECTOR = ${JSON.stringify(FILE_INPUT_MARKER_SELECTOR)};
                        const EXISTING_PIC_MARKER_ATTR = ${JSON.stringify(EXISTING_PIC_MARKER_ATTR)};
                        const EXISTING_UPLOADING_MARKER_ATTR = ${JSON.stringify(EXISTING_UPLOADING_MARKER_ATTR)};
                        const UPLOAD_PIC_SELECTOR = ${JSON.stringify(UPLOAD_PIC_SELECTOR)};
                        const UPLOADING_SELECTOR = ${JSON.stringify(UPLOADING_SELECTOR)};
                        document.querySelectorAll(FILE_INPUT_MARKER_SELECTOR)
                            .forEach(el => el.removeAttribute(FILE_INPUT_MARKER_ATTR));
                        const expectedCount = expected;
                        const { root } = resolveActiveComposer();
                        if (!root) return null;
                        const uploading = Array.from(root.querySelectorAll(UPLOADING_SELECTOR))
                            .find(el => isVisible(el) && !el.hasAttribute(EXISTING_UPLOADING_MARKER_ATTR));
                        if (uploading) return null;
                        const matchedPics = Array.from(root.querySelectorAll(UPLOAD_PIC_SELECTOR))
                            .filter(el => !el.hasAttribute(EXISTING_PIC_MARKER_ATTR) && !el.closest('[' + EXISTING_PIC_MARKER_ATTR + ']'));
                        const matchedPicSet = new Set(matchedPics);
                        const pics = matchedPics.filter(el => {
                            let parent = el.parentElement;
                            while (parent && parent !== root) {
                                if (matchedPicSet.has(parent)) return false;
                                parent = parent.parentElement;
                            }
                            return true;
                        });
                        if (pics.length >= expectedCount) return { ok: true, count: pics.length };
                        return null;
                    })()
                `, { expected: absPaths.length }));
                if (uploadResult !== null) break;
            }

            if (!uploadResult?.ok) {
                throw new CommandExecutionError(uploadResult?.message ?? 'Image upload did not complete before timeout');
            }
        }

        // Step 6: Insert text using native DOM setter (preserves Weibo internal state)
        // IMPORTANT: Using nativeSetter preserves the textarea's reactive/internal state.
        // Direct ta.value= assignment bypasses Weibo's Vue reactivity and causes "undefined" content.
        const insertResult = unwrapEvaluateResult(await page.evaluateWithArgs(`
            (() => {
                ${buildComposerHelpersJs(composerScopeOpts)}
                const { textarea: ta } = resolveActiveComposer();
                if (!ta) return { ok: false, message: 'textarea not visible' };
                ta.focus();
                const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
                if (nativeSetter) {
                    nativeSetter.call(ta, textContent);
                } else {
                    ta.value = textContent;
                }
                ta.dispatchEvent(new Event('input', { bubbles: true }));
                ta.dispatchEvent(new Event('change', { bubbles: true }));
                return { ok: true, valueLength: ta.value.length };
            })()
        `, { textContent: text }));

        if (!insertResult?.ok) {
            throw new CommandExecutionError(insertResult?.message ?? 'Could not insert text.');
        }

        // Step 7: Click the send button inside the active compose editor
        // Try 发送 first (compose editor's submit), then 发布 (fallback)
        await page.wait({ time: 0.5 });
        const publishResult = unwrapEvaluateResult(await page.evaluate(`
            (() => {
                ${buildComposerHelpersJs(composerScopeOpts)}
                const EXISTING_PIC_MARKER_ATTR = ${JSON.stringify(EXISTING_PIC_MARKER_ATTR)};
                const EXISTING_UPLOADING_MARKER_ATTR = ${JSON.stringify(EXISTING_UPLOADING_MARKER_ATTR)};
                const { root } = resolveActiveComposer();
                if (!root) return { ok: false, message: 'Could not find active compose editor' };
                const found = findSendButtonIn(root, true);
                if (!found) return { ok: false, message: 'Could not find send button' };
                found.btn.click();
                root.removeAttribute(COMPOSER_MARKER_ATTR);
                root.querySelectorAll('[' + EXISTING_PIC_MARKER_ATTR + ']')
                    .forEach(el => el.removeAttribute(EXISTING_PIC_MARKER_ATTR));
                root.querySelectorAll('[' + EXISTING_UPLOADING_MARKER_ATTR + ']')
                    .forEach(el => el.removeAttribute(EXISTING_UPLOADING_MARKER_ATTR));
                return { ok: true, label: found.label };
            })()
        `));
        if (!publishResult?.ok) {
            throw new CommandExecutionError(publishResult?.message ?? 'Could not click publish.');
        }

        // Step 8: Wait for success/failure result
        // Use page.evaluate (not evaluateWithArgs): the IIFE doesn't reference
        // any outer args, and evaluateWithArgs would re-declare its const
        // bindings each loop iteration in the same page context, throwing
        // "Identifier already declared" after the first iteration.
        let finalResult = null;
        for (let i = 0; i < Math.ceil(SUBMIT_TIMEOUT_MS / SUBMIT_POLL_MS); i++) {
            await page.wait({ time: SUBMIT_POLL_MS / 1000 });
            finalResult = unwrapEvaluateResult(await page.evaluate(`
                (() => {
                    const successMarkers = ['发布成功', '已发布', '发送成功'];
                    const errorMarkers = ['发布失败', '发送失败', '内容违规', '请稍后再试', '频繁'];
                    for (const el of document.querySelectorAll('*')) {
                        if (el.children.length > 3) continue;
                        const txt = (el.innerText || '').trim();
                        if (!txt || txt.length > 100) continue;
                        for (const m of successMarkers) {
                            if (txt.includes(m) && (txt.includes('成功') || txt.includes('微博'))) {
                                return { ok: true, message: txt };
                            }
                        }
                        for (const m of errorMarkers) {
                            if (txt.includes(m)) {
                                return { ok: false, message: txt };
                            }
                        }
                    }
                    return null;
                })()
            `));
            if (finalResult !== null) break;
        }

        if (!finalResult) {
            throw new CommandExecutionError('Publish button clicked but result was unclear. Check Weibo manually.');
        }

        if (!finalResult.ok) {
            throw new CommandExecutionError(finalResult.message || 'Weibo publish failed');
        }

        return [{
            status: 'success',
            message: finalResult.message || 'Published successfully',
            text,
        }];
    },
});

export const __test__ = {
    validateText,
    validateImagePaths,
};
