import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { ArgumentError, AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { __test__ } from './create.js';

const tmpDirs = [];
const doms = [];

afterEach(() => {
    for (const dom of doms.splice(0)) dom.window.close();
    for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTempImages(names) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-jike-create-'));
    tmpDirs.push(dir);
    return names.map((name) => {
        const filePath = path.join(dir, name);
        fs.writeFileSync(filePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
        return filePath;
    });
}

function makeJikeDom({
    url = 'https://web.okjike.com/',
    token = 'jwt-token',
    mountInputOnTrigger = false,
    renderPreviewsOnChange = true,
    submitDisabled = false,
    extraFeedHtml = '<article><img src="blob:https://web.okjike.com/feed-img" /></article>',
} = {}) {
    const initialInput = mountInputOnTrigger
        ? ''
        : '<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple style="display:none" />';
    const dom = new JSDOM(`<!doctype html><body>
        ${extraFeedHtml}
        <div class="Composer_postForm_abc123">
            <img class="User_avatar_123" alt="用户头像" src="https://cdn.ruguoapp.com/avatar.jpg" />
            <div contenteditable="true"></div>
            <div class="Composer_previews_xyz"></div>
            <button type="button" aria-label="添加图片">图片</button>
            ${initialInput}
            <button id="submit-btn" type="button" ${submitDisabled ? 'disabled' : ''}>发送</button>
        </div>
        <button id="outside-submit" type="button">发送</button>
    </body>`, { url, runScripts: 'outside-only' });
    doms.push(dom);
    const { window } = dom;
    window.setTimeout = (cb) => { cb(); return 0; };
    if (token) window.localStorage.setItem('JK_ACCESS_TOKEN', token);

    // Minimal DataTransfer + ClipboardEvent polyfill for JSDOM.
    window.DataTransfer = class {
        constructor() {
            this._files = [];
            this._data = {};
            this.items = { add: (f) => this._files.push(f) };
        }
        get files() { return this._files; }
        setData(type, val) { this._data[type] = val; }
        getData(type) { return this._data[type] || ''; }
    };
    window.ClipboardEvent = class extends window.Event {
        constructor(type, init = {}) {
            super(type, init);
            this.clipboardData = init.clipboardData;
        }
    };

    const form = window.document.querySelector('[class*="_postForm_"]');
    const editor = form.querySelector('[contenteditable="true"]');
    const previews = form.querySelector('.Composer_previews_xyz');
    const events = [];

    editor.addEventListener('paste', (e) => {
        editor.textContent = e.clipboardData?.getData('text/plain') || '';
        events.push('text');
    });

    const wireFileInput = (input) => {
        input.addEventListener('change', () => {
            events.push('upload');
            if (!renderPreviewsOnChange) return;
            const count = input.files?.length || 0;
            for (let i = 0; i < count; i++) {
                const img = window.document.createElement('img');
                img.setAttribute('src', `blob:https://web.okjike.com/uploaded-${i}`);
                previews.appendChild(img);
            }
        });
    };

    const existingInput = form.querySelector('input[type="file"]');
    if (existingInput) wireFileInput(existingInput);

    const imgBtn = form.querySelector('button[aria-label="添加图片"]');
    imgBtn.addEventListener('click', () => {
        events.push('trigger');
        if (!form.querySelector('input[type="file"]')) {
            const input = window.document.createElement('input');
            input.type = 'file';
            input.setAttribute('accept', 'image/*');
            form.appendChild(input);
            wireFileInput(input);
        }
    });

    const submitClicks = vi.fn(() => events.push('submit'));
    const outsideClicks = vi.fn();
    window.document.getElementById('submit-btn').addEventListener('click', submitClicks);
    window.document.getElementById('outside-submit').addEventListener('click', outsideClicks);

    const evaluate = vi.fn(async (script) => window.eval(script));
    const page = {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate,
        evaluateOnce: evaluate,
    };

    return { dom, window, page, events, submitClicks, outsideClicks };
}

describe('jike create (#2311)', () => {
    const getCommand = () => getRegistry().get('jike/create');

    it('rejects empty text and invalid --images paths before navigating', async () => {
        const page = { goto: vi.fn(), evaluate: vi.fn() };
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-jike-dir-'));
        tmpDirs.push(dir);
        const emptyFile = path.join(dir, 'empty.png');
        fs.writeFileSync(emptyFile, Buffer.alloc(0));
        const tenImages = makeTempImages(Array.from({ length: 10 }, (_, i) => `p${i}.png`));

        await expect(getCommand().func(page, { text: '   ' })).rejects.toBeInstanceOf(ArgumentError);
        await expect(getCommand().func(page, { text: 'ok', images: '' })).rejects.toBeInstanceOf(ArgumentError);
        await expect(getCommand().func(page, { text: 'ok', images: `${tenImages[0]},,${tenImages[1]}` })).rejects.toBeInstanceOf(ArgumentError);
        await expect(getCommand().func(page, { text: 'ok', images: path.join(dir, 'missing.png') })).rejects.toBeInstanceOf(ArgumentError);
        await expect(getCommand().func(page, { text: 'ok', images: dir })).rejects.toBeInstanceOf(ArgumentError);
        await expect(getCommand().func(page, { text: 'ok', images: emptyFile })).rejects.toBeInstanceOf(ArgumentError);
        await expect(getCommand().func(page, { text: 'ok', images: path.join(dir, 'bad.bmp') })).rejects.toBeInstanceOf(ArgumentError);
        await expect(getCommand().func(page, { text: 'ok', images: tenImages.join(',') })).rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('throws AuthRequiredError when redirected to /login or missing JK_ACCESS_TOKEN without composer', async () => {
        const loginDom = new JSDOM('<body><div>Login</div></body>', {
            url: 'https://web.okjike.com/login',
            runScripts: 'outside-only',
        });
        doms.push(loginDom);
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn(async (script) => loginDom.window.eval(script)),
        };

        await expect(getCommand().func(page, { text: 'hello' })).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('posts text-only dynamics cleanly and clicks the form submit button', async () => {
        const { page, submitClicks, outsideClicks } = makeJikeDom();

        const rows = await getCommand().func(page, { text: '纯文本测试' });

        expect(rows).toEqual([{ status: 'success', message: '动态发布成功', images: 0 }]);
        expect(submitClicks).toHaveBeenCalledTimes(1);
        expect(outsideClicks).not.toHaveBeenCalled();
    });

    it('falls back from CDP Not allowed to DataTransfer, uploads before text, ignores avatar/feed imgs, and publishes', async () => {
        const images = makeTempImages(['a.png', 'b.jpg']);
        const { page, events, submitClicks } = makeJikeDom({ mountInputOnTrigger: true });
        page.setFileInput = vi.fn().mockRejectedValue(new Error('NotAllowedError: Not allowed'));

        const rows = await getCommand().func(page, { text: '带图测试', images: images.join(', ') });

        expect(rows).toEqual([{ status: 'success', message: '动态发布成功（附带 2 张图片）', images: 2 }]);
        expect(page.setFileInput).toHaveBeenCalledTimes(1);
        expect(events).toEqual(['trigger', 'upload', 'text', 'submit']);
        expect(submitClicks).toHaveBeenCalledTimes(1);
    });

    it('uses native page.setFileInput without DataTransfer fallback when CDP succeeds', async () => {
        const images = makeTempImages(['solo.webp']);
        const { window, page, submitClicks } = makeJikeDom();
        page.setFileInput = vi.fn(async (paths) => {
            const previews = window.document.querySelector('.Composer_previews_xyz');
            for (let i = 0; i < paths.length; i++) {
                const img = window.document.createElement('img');
                img.setAttribute('src', `https://cdnv2.ruguoapp.com/photo-${i}.webp`);
                previews.appendChild(img);
            }
        });

        const rows = await getCommand().func(page, { text: 'CDP 直接上传', images: images[0] });

        expect(rows).toEqual([{ status: 'success', message: '动态发布成功（附带 1 张图片）', images: 1 }]);
        expect(page.setFileInput).toHaveBeenCalledTimes(1);
        expect(page.evaluate.mock.calls.some(([s]) => String(s).includes('Could not assign files'))).toBe(false);
        expect(submitClicks).toHaveBeenCalledTimes(1);
    });

    it('does not trigger a second upload via DataTransfer on typed interruption errors', async () => {
        const images = makeTempImages(['a.png']);
        const { page, submitClicks } = makeJikeDom();
        const interrupted = Object.assign(new Error('Not allowed'), { code: 'command_result_unknown' });
        page.setFileInput = vi.fn().mockRejectedValue(interrupted);

        await expect(getCommand().func(page, { text: 'no double upload', images: images[0] })).rejects.toBe(interrupted);
        expect(page.evaluate.mock.calls.some(([s]) => String(s).includes('Could not assign files'))).toBe(false);
        expect(submitClicks).not.toHaveBeenCalled();
    });

    it('times out cleanly without posting if uploaded previews never appear in composer', async () => {
        const images = makeTempImages(['a.png']);
        const { page, submitClicks } = makeJikeDom({ renderPreviewsOnChange: false });

        await expect(
            __test__.attachJikeImages(page, images, { timeoutMs: 20, pollMs: 10 }),
        ).rejects.toBeInstanceOf(TimeoutError);
        expect(submitClicks).not.toHaveBeenCalled();
    });

    it('jikeComposerMediaState ignores avatars, hidden images, and flags busy uploads', () => {
        const dom = new JSDOM(`<div class="Composer_postForm_1">
            <img class="avatar" src="https://cdn.ruguoapp.com/u.jpg" />
            <img hidden src="blob:https://web.okjike.com/hidden" />
            <img src="blob:https://web.okjike.com/real-1" />
            <div role="progressbar"></div>
        </div>`);
        doms.push(dom);
        const root = dom.window.document.querySelector('[class*="_postForm_"]');
        expect(__test__.jikeComposerMediaState(root)).toEqual({ count: 1, busy: true });

        root.querySelector('[role="progressbar"]').remove();
        expect(__test__.jikeComposerMediaState(root)).toEqual({ count: 1, busy: false });
    });

    it('throws CommandExecutionError when the form submit button is disabled', async () => {
        const { page, outsideClicks } = makeJikeDom({ submitDisabled: true });

        await expect(getCommand().func(page, { text: 'disabled test' })).rejects.toBeInstanceOf(CommandExecutionError);
        expect(outsideClicks).not.toHaveBeenCalled();
    });
});
