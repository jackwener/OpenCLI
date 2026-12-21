import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { ArgumentError, AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { unwrapBrowserResult } from '../_shared/search-adapter.js';

const JIKE_HOME_URL = 'https://web.okjike.com';
const FORM_SELECTOR = '[class*="_postForm_"]';
const FILE_INPUT_SELECTOR = '[class*="_postForm_"] input[type="file"][accept*="image"], [class*="_postForm_"] input[type="file"]';
const MAX_IMAGES = 9;
const MAX_IMAGE_SIZE_BYTES = 20 * 1024 * 1024;
const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const MEDIA_UPLOAD_POLL_MS = 500;
const MEDIA_UPLOAD_TIMEOUT_MS = 30_000;

function getImageMimeType(absPath) {
    const ext = path.extname(absPath).toLowerCase();
    if (ext === '.png') return 'image/png';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.webp') return 'image/webp';
    return 'image/jpeg';
}

export function resolveJikeImagePath(imagePath) {
    const absPath = path.resolve(imagePath);
    const ext = path.extname(absPath).toLowerCase();
    if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
        throw new ArgumentError(`Unsupported image format "${ext}". Supported: jpg, jpeg, png, gif, webp`);
    }
    const stat = fs.statSync(absPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size === 0) {
        throw new ArgumentError(`Not a valid image file: ${absPath}`);
    }
    if (stat.size > MAX_IMAGE_SIZE_BYTES) {
        throw new ArgumentError(
            `Image too large: ${(stat.size / 1024 / 1024).toFixed(1)} MB (max ${MAX_IMAGE_SIZE_BYTES / 1024 / 1024} MB)`,
        );
    }
    return absPath;
}

export function resolveJikeImagePaths(rawImages) {
    if (rawImages === undefined || rawImages === null) return [];
    const text = String(rawImages);
    if (!text.trim()) {
        throw new ArgumentError('Each entry in --images must be a non-empty image path.');
    }
    const parts = text.split(',').map((part) => part.trim());
    if (parts.some((part) => !part)) {
        throw new ArgumentError('Each entry in --images must be a non-empty image path.');
    }
    if (parts.length > MAX_IMAGES) {
        throw new ArgumentError(`Too many images: ${parts.length} (max ${MAX_IMAGES})`);
    }
    return parts.map(resolveJikeImagePath);
}

export function isRecoverableFileInputError(error) {
    if (error?.code != null) return false;
    const msg = error instanceof Error ? error.message : String(error);
    return /^(?:unknown action(?:: set-?file-?input)?|(?:set-?file-?input )?not supported)$|(?:NotAllowedError|ProtocolError)?[:\s]*not[-\s]?allowed|fileChooserOpened not received within \d+s/i.test(msg);
}

/**
 * Inspect uploaded image previews scoped strictly to Jike's composer form.
 * Excludes hidden nodes and user avatar images so only attached post previews count.
 */
export function jikeComposerMediaState(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return { count: 0, busy: false };
    const isHidden = (el) => !!el.hidden || Boolean(el.closest?.('[hidden], [aria-hidden="true"], [inert]'));
    const isAvatar = (el) => {
        const cls = typeof el.className === 'string' ? el.className : '';
        const alt = el.getAttribute('alt') || '';
        const src = el.getAttribute('src') || '';
        return /avatar/i.test(cls)
            || /avatar|头像/i.test(alt)
            || /avatar/i.test(src)
            || Boolean(el.closest?.('[class*="avatar" i]'));
    };
    const isAttachmentPreview = (el) => {
        const src = (el.getAttribute('src') || '').trim();
        if (!src) return false;
        if (src.startsWith('blob:') || src.startsWith('data:image/')) return true;
        if (/^https?:\/\/[^/]*(?:ruguoapp|okjike)\.com\//i.test(src)) return true;
        return Boolean(el.closest?.('[class*="image" i], [class*="photo" i], [class*="picture" i], [class*="upload" i], [class*="preview" i], [class*="media" i]'));
    };
    const previews = Array.from(root.querySelectorAll('img')).filter(
        (img) => !isHidden(img) && !isAvatar(img) && isAttachmentPreview(img),
    );
    const count = new Set(previews).size;
    const busy = Array.from(
        root.querySelectorAll('[role="progressbar"], [aria-busy="true"], [class*="uploading" i], [class*="loading" i]'),
    ).some((el) => !isHidden(el));
    return { count, busy };
}

async function ensureJikeComposerReady(page) {
    const state = unwrapBrowserResult(await page.evaluate(`(() => {
        const path = String(window.location?.pathname || '');
        if (/^\\/login(?:\\/|$)/i.test(path)) {
            return { kind: 'auth', detail: 'Redirected to Jike login page' };
        }
        const form = document.querySelector(${JSON.stringify(FORM_SELECTOR)});
        const editor = form
            ? (form.querySelector('[contenteditable="true"]') || form.querySelector('textarea'))
            : (document.querySelector('[contenteditable="true"]') || document.querySelector('textarea'));
        if (!editor) {
            let hasToken = true;
            try { hasToken = Boolean(localStorage.getItem('JK_ACCESS_TOKEN')); } catch {}
            if (!hasToken) return { kind: 'auth', detail: 'Jike JK_ACCESS_TOKEN missing from localStorage' };
            return { kind: 'missing', detail: '未找到发帖输入框' };
        }
        return { kind: 'ready' };
    })()`));
    if (state?.kind === 'auth') {
        throw new AuthRequiredError('web.okjike.com', state.detail || 'Not logged in to Jike');
    }
    if (state?.kind !== 'ready') {
        throw new CommandExecutionError(
            state?.detail || '未找到即刻发帖框',
            'Open web.okjike.com in Chrome, confirm you are logged in, and retry. Nothing was posted.',
        );
    }
}

async function ensureJikeFileInputMounted(page) {
    const res = unwrapBrowserResult(await evaluateOnce(page, `(async () => {
        const findInput = () => {
            const form = document.querySelector(${JSON.stringify(FORM_SELECTOR)});
            const scope = form || document;
            return scope.querySelector('input[type="file"][accept*="image"]')
                || scope.querySelector('input[type="file"]');
        };
        if (findInput()) return { ok: true, clickedTrigger: false };
        const form = document.querySelector(${JSON.stringify(FORM_SELECTOR)});
        if (!form) return { ok: false, error: '未找到发帖框容器，无法定位图片上传入口' };
        const trigger = Array.from(form.querySelectorAll('button, [role="button"], label')).find((el) => {
            if (el.disabled || el.hidden) return false;
            const text = (el.textContent || '').trim();
            if (text === '发送' || text === '发布') return false;
            const label = [
                el.getAttribute('aria-label') || '',
                el.getAttribute('title') || '',
                typeof el.className === 'string' ? el.className : '',
                text,
            ].join(' ');
            return /图片|照片|上传|image|photo|picture/i.test(label);
        });
        if (trigger) {
            trigger.click();
            await new Promise((r) => setTimeout(r, 300));
            if (findInput()) return { ok: true, clickedTrigger: true };
        }
        return { ok: false, error: '未找到即刻发帖框的图片上传 input[type="file"]' };
    })()`));
    if (res?.ok !== true) {
        throw new CommandExecutionError(
            res?.error || 'Could not find Jike composer image upload input.',
            'Nothing was posted. Open web.okjike.com and verify the composer image button is visible.',
        );
    }
}

async function attachJikeImagesViaDataTransfer(page, absPaths) {
    const files = absPaths.map((absPath) => ({
        name: path.basename(absPath),
        mimeType: getImageMimeType(absPath),
        base64: fs.readFileSync(absPath).toString('base64'),
    }));
    const upload = unwrapBrowserResult(await evaluateOnce(page, `(() => {
        const form = document.querySelector(${JSON.stringify(FORM_SELECTOR)});
        const scope = form || document;
        const input = scope.querySelector('input[type="file"][accept*="image"]')
            || scope.querySelector('input[type="file"]');
        if (!input) return { ok: false, error: 'No image file input found in Jike composer.' };
        const dt = new DataTransfer();
        for (const file of ${JSON.stringify(files)}) {
            const binary = atob(file.base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            const blob = new Blob([bytes], { type: file.mimeType });
            dt.items.add(new File([blob], file.name, { type: file.mimeType }));
        }
        let assigned = false;
        try {
            input.files = dt.files;
            assigned = input.files?.length === ${absPaths.length};
        } catch {}
        if (!assigned) {
            try {
                Object.defineProperty(input, 'files', { value: dt.files, writable: false, configurable: true });
                assigned = input.files?.length === ${absPaths.length};
            } catch {}
        }
        if (!assigned) {
            try {
                const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'files')?.set;
                if (setter) {
                    setter.call(input, dt.files);
                    assigned = input.files?.length === ${absPaths.length};
                }
            } catch {}
        }
        if (!assigned) return { ok: false, error: 'Could not assign files to Jike file input.' };
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true };
    })()`));
    if (upload?.ok !== true) {
        throw new CommandExecutionError(
            upload?.error || 'Could not attach images to Jike composer.',
            'Nothing was posted. Verify the Jike composer is open and retry.',
        );
    }
}

async function waitForJikeMediaReady(page, expectedCount, { timeoutMs = MEDIA_UPLOAD_TIMEOUT_MS, pollMs = MEDIA_UPLOAD_POLL_MS } = {}) {
    const iterations = Math.max(1, Math.ceil(timeoutMs / pollMs));
    const state = unwrapBrowserResult(await page.evaluate(`(async () => {
        const expected = ${JSON.stringify(expectedCount)};
        const mediaState = (${jikeComposerMediaState.toString()});
        for (let i = 0; i < ${iterations}; i++) {
            await new Promise((r) => setTimeout(r, ${pollMs}));
            const form = document.querySelector(${JSON.stringify(FORM_SELECTOR)});
            const input = document.querySelector(${JSON.stringify(FILE_INPUT_SELECTOR)});
            const root = form || input?.closest('form') || input?.parentElement;
            if (!root) continue;
            const { count, busy } = mediaState(root);
            if (!busy && count === expected) return { ok: true, previewCount: count };
        }
        return { ok: false };
    })()`));
    if (state?.ok !== true || state.previewCount !== expectedCount) {
        throw new TimeoutError(
            'jike image upload',
            Math.round(timeoutMs / 1000),
            'Image upload timed out before previews appeared. Nothing was posted.',
        );
    }
}

async function attachJikeImages(page, absPaths, waitOpts) {
    await ensureJikeFileInputMounted(page);
    let uploaded = false;
    if (page.setFileInput) {
        try {
            await page.setFileInput(absPaths, FILE_INPUT_SELECTOR);
            uploaded = true;
        } catch (err) {
            if (!isRecoverableFileInputError(err)) throw err;
        }
    }
    if (!uploaded) {
        await attachJikeImagesViaDataTransfer(page, absPaths);
    }
    await waitForJikeMediaReady(page, absPaths.length, waitOpts);
}

/**
 * 发布即刻动态（支持可选 --images 上传最多 9 张本地图片）
 *
 * 即刻首页 /following 顶部有内联发帖框（"分享你的想法..."），
 * 若携带 --images，先上传并等待预览就绪，再输入文本并点击"发送"按钮发布。
 */
cli({
    site: 'jike',
    name: 'create',
    access: 'write',
    description: '发布即刻动态（支持可选 --images 本地配图）',
    domain: 'web.okjike.com',
    strategy: Strategy.UI,
    browser: true,
    args: [
        { name: 'text', type: 'string', required: true, positional: true, help: '动态正文内容' },
        { name: 'images', type: 'string', required: false, help: '本地图片路径，逗号分隔，最多 9 张（jpg/png/gif/webp）' },
    ],
    columns: ['status', 'message', 'images'],
    func: async (page, kwargs) => {
        if (!page) {
            throw new CommandExecutionError('Browser session required for jike create');
        }
        const text = String(kwargs.text ?? '').trim();
        if (!text) {
            throw new ArgumentError('jike create text cannot be empty');
        }
        // Validate images upfront before any browser navigation.
        const absPaths = kwargs.images !== undefined && kwargs.images !== null
            ? resolveJikeImagePaths(kwargs.images)
            : [];

        // 1. 导航到首页并确认发帖框和登录态就绪
        await page.goto(JIKE_HOME_URL);
        await ensureJikeComposerReady(page);

        // 2. 若带图，先上传图片并等待预览渲染完成，避免上传过程重置输入状态 (#2311)
        if (absPaths.length > 0) {
            await attachJikeImages(page, absPaths);
        }

        // 3. 在发帖框中输入文本
        const textResult = unwrapBrowserResult(await evaluateOnce(page, `(async () => {
      try {
        const textToInsert = ${JSON.stringify(text)};
        const form = document.querySelector(${JSON.stringify(FORM_SELECTOR)});
        const editor = form
          ? form.querySelector('[contenteditable="true"]')
          : document.querySelector('[contenteditable="true"]');

        if (editor) {
          editor.focus();
          const dt = new DataTransfer();
          dt.setData('text/plain', textToInsert);
          editor.dispatchEvent(new ClipboardEvent('paste', {
            clipboardData: dt, bubbles: true, cancelable: true,
          }));
          await new Promise((r) => setTimeout(r, 800));
          const inserted = (editor.textContent || '').trim();
          if (inserted.length > 0) {
            return { ok: true, message: 'contenteditable' };
          }
        }

        const textarea = form
          ? form.querySelector('textarea')
          : document.querySelector('textarea');

        if (textarea) {
          textarea.focus();
          const setter = Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype, 'value',
          )?.set;
          if (setter) setter.call(textarea, textToInsert);
          else textarea.value = textToInsert;
          textarea.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 500));
          if ((textarea.value || '').trim().length > 0) {
            return { ok: true, message: 'textarea' };
          }
        }

        return { ok: false, message: '未找到发帖输入框或文本未能写入' };
      } catch (e) {
        return { ok: false, message: String(e) };
      }
    })()`));
        if (textResult?.ok !== true) {
            throw new CommandExecutionError(
                textResult?.message || '未找到发帖输入框',
                'Nothing was posted. Open web.okjike.com and verify the composer is ready.',
            );
        }

        // 4. 点击发帖框内的"发送"/"发布"按钮
        const submitResult = unwrapBrowserResult(await evaluateOnce(page, `(async () => {
      try {
        await new Promise((r) => setTimeout(r, 500));
        const form = document.querySelector(${JSON.stringify(FORM_SELECTOR)});
        const scope = form || document;
        const candidates = Array.from(scope.querySelectorAll('button')).filter((btn) => {
          if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
          const label = (btn.textContent || '').trim();
          return label === '发送' || label === '发布';
        });

        if (candidates.length === 0) {
          return { ok: false, message: '未找到可用的发送按钮（按钮可能因内容为空或图片仍在上传而禁用）' };
        }

        candidates[0].click();
        return { ok: true };
      } catch (e) {
        return { ok: false, message: String(e) };
      }
    })()`));
        if (submitResult?.ok !== true) {
            throw new CommandExecutionError(
                submitResult?.message || '未找到可用的发送按钮',
                'Nothing was posted. Open web.okjike.com and check the composer state.',
            );
        }

        await page.wait(3);
        return [{
            status: 'success',
            message: absPaths.length > 0 ? `动态发布成功（附带 ${absPaths.length} 张图片）` : '动态发布成功',
            images: absPaths.length,
        }];
    },
});

export const __test__ = {
    resolveJikeImagePath,
    resolveJikeImagePaths,
    isRecoverableFileInputError,
    jikeComposerMediaState,
    attachJikeImages,
};
