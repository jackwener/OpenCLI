import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import {
    UPLOAD_CHUNK_BYTES,
    sniffMime,
    uploadFiles,
    validateMediaFile,
    waitForVideoReady,
} from './publish-helpers.js';
import { buildReadTopicNamesScript } from './publish-video.js';
import './publish-video.js';

const tempDirs = [];

function writeMedia(name, bytes) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-xhs-video-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, Buffer.from(bytes));
    return filePath;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

const MP4_BYTES = [
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, // ....ftypisom
    0x00, 0x00, 0x02, 0x00, 0x66, 0x72, 0x65, 0x65, 0x6d, 0x70, 0x34, 0x31,
    0x00, 0x00, 0x02, 0x09, 0x6d, 0x64, 0x61, 0x74,
];
const QUICKTIME_BYTES = [
    0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, // ....ftypqt
    0x00, 0x00, 0x02, 0x00, 0x71, 0x74, 0x20, 0x20,
];
const JPG_BYTES = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46];
const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * In-memory stand-in for the creator-center video publish page.
 *
 * Topic behaviour is modelled: a typed "#query" is accepted by the next Enter,
 * picking `suggestions(query)[arrowDownSteps]` (the query itself when no
 * suggestions are given), and a wrong chip can be deleted. Each Enter that is
 * not an acceptance starts a new body line, so `lineStarts` reflects how many
 * lines the typed topics occupy.
 */
function createVideoPage({
    suggestions = () => null,
    dropdownSuggestions = null,
    topicLineCount = null,
    deleteWorks = true,
    transcode = { hasForm: true, uploading: false, done: true, failed: false },
    initialUrl = 'https://creator.xiaohongshu.com/publish/publish?from=menu_left&target=video',
    finalUrl = 'https://creator.xiaohongshu.com/publish/success',
    beforeSaveText = '',
    successMsg = '发布成功',
    coverPreviews = [
        { hasPreview: true, value: 'https://cdn.example/default-frame.jpg' },
        { hasPreview: true, value: 'https://cdn.example/custom-cover.jpg' },
    ],
    uploadPage = null,
    answer,
} = {}) {
    const state = {
        chips: [],
        lineStarts: 0,
        pendingAccept: null,
        arrowDownSteps: 0,
        submitted: false,
        coverPreviewIndex: 0,
    };
    const accept = () => {
        if (!state.pendingAccept) return;
        const { query } = state.pendingAccept;
        const names = suggestions(query);
        const chosen = names ? names[state.arrowDownSteps] : query;
        if (chosen) state.chips.push(chosen);
        state.pendingAccept = null;
    };
    const insertText = vi.fn(async (text) => {
        if (text.startsWith('#')) {
            state.pendingAccept = { query: text.slice(1) };
            state.arrowDownSteps = 0;
        }
    });
    const pressKey = vi.fn(async (key) => {
        if (key === 'Enter') {
            if (state.pendingAccept) accept();
            else state.lineStarts += 1;
        }
        else if (key === 'ArrowDown') {
            state.arrowDownSteps += 1;
        }
    });
    const evaluate = vi.fn(async (code) => {
        if (code.includes('__opencliXhsUpload_')) return uploadPage.evaluate(code);
        if (answer) {
            const answered = answer(code, state);
            if (answered !== undefined) return answered;
        }
        if (code.includes('__opencli_xhs_topic_suggestion')) {
            if (dropdownSuggestions && state.pendingAccept) {
                const list = dropdownSuggestions(state.pendingAccept.query) || [];
                const idx = list.findIndex((item) => item.replace(/^#/, '') === state.pendingAccept.query);
                const isClick = code.includes('__opencli_xhs_topic_suggestion_click = true');
                if (isClick && idx >= 0) {
                    state.chips.push(list[idx].replace(/^#/, ''));
                    state.pendingAccept = null;
                    return { container: true, count: list.length, names: list, placeholder: '', matchIndex: idx, clicked: true, name: list[idx], index: idx };
                }
                return { container: true, count: list.length, names: list, placeholder: '', matchIndex: idx, clicked: false };
            }
            return { container: false, count: 0, names: [], placeholder: '', matchIndex: -1, clicked: false };
        }
        if (code.includes('data-opencli-video-input')) return 'input[data-opencli-video-input="1"]';
        if (code.includes("'上传中'")) return transcode;
        if (code.includes('__opencli_xhs_fill_phase = "locate"')) return { ok: true, sel: 'input[x]', kind: 'input' };
        if (code.includes('__opencli_xhs_fill_phase = "apply"')) return { ok: true, actual: 'filled' };
        if (code.includes('const markers = []')) return [...state.chips];
        if (code.includes("execCommand('delete')")) {
            if (!deleteWorks) return false;
            state.chips.pop();
            return true;
        }
        if (code.includes('range.collapse(false)')) return true;
        if (code.includes('__opencli_xhs_topic_line_count')) return topicLineCount ?? Math.max(1, state.lineStarts);
        if (code.includes('__opencli_xhs_cover_preview')) {
            const idx = Math.min(state.coverPreviewIndex, coverPreviews.length - 1);
            state.coverPreviewIndex += 1;
            return coverPreviews[idx];
        }
        if (code.includes('data-opencli-cover-input')) return 'input[data-opencli-cover-input="1"]';
        if (code.includes('cover-edit-entry')) return true;
        if (code.includes('.d-button')) return true;
        if (code.includes('添加内容类型声明')) return true;
        if (code.includes('.d-option')) return true;
        if (code.includes('host.innerText')) return true;
        if (code.includes('__opencli_xhs_save_marker')) return beforeSaveText;
        if (code.includes('xhs-publish-btn')) {
            state.submitted = true;
            return { ok: true, via: 'method', name: '_onPublish' };
        }
        if (code.includes('__opencli_xhs_click_label')) return { ok: true, text: 'clicked' };
        if (code.includes('location.href')) return state.submitted ? finalUrl : initialUrl;
        if (code.includes('markers =>')) return successMsg;
        throw new Error(`Unhandled evaluate call: ${code.slice(0, 120)}`);
    });
    const evaluateOnce = vi.fn(async (code) => evaluate(code));
    const page = {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate,
        evaluateOnce,
        setFileInput: vi.fn().mockResolvedValue(undefined),
        insertText,
        pressKey,
        screenshot: vi.fn().mockResolvedValue(''),
    };
    return { page, state, insertText, pressKey };
}

/** A page whose evaluate runs the upload scripts for real against a stub input. */
function createUploadPage({ selector = 'input[x]' } = {}) {
    const window = {};
    const events = [];
    const input = { files: [], dispatchEvent: (event) => events.push(event.type) };
    const context = vm.createContext({
        window,
        document: { querySelector: (sel) => (sel === selector ? input : null) },
        DataTransfer: function DataTransfer() {
            this.files = [];
            this.items = { add: (file) => { this.files.push(file); } };
        },
        File,
        atob,
        Event: function Event(type) { this.type = type; },
    });
    const evaluate = vi.fn(async (code) => vm.runInContext(code, context));
    return { page: { evaluate }, evaluate, window, input, events };
}

describe('xiaohongshu publish-video', () => {
    let videoPath;
    let coverPath;
    beforeEach(() => {
        videoPath = writeMedia('demo.mp4', MP4_BYTES);
        coverPath = writeMedia('cover.jpg', JPG_BYTES);
    });

    const run = (page, extra = {}) => getRegistry().get('xiaohongshu/publish-video')
        .func(page, { content: '正文', title: '标题', video: videoPath, ...extra });

    const cmd = () => getRegistry().get('xiaohongshu/publish-video');

    it('registers the command', () => {
        expect(cmd()?.func).toBeTypeOf('function');
        expect(cmd()?.access).toBe('write');
    });

    it('rejects a video whose bytes are not mp4/quicktime before navigating', async () => {
        const fake = writeMedia('renamed.mp4', Buffer.from('plain text, not a video at all'));
        const { page } = createVideoPage();
        await expect(run(page, { video: fake })).rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
        expect(page.setFileInput).not.toHaveBeenCalled();
    });

    it('rejects a cover that is not png/jpeg before navigating', async () => {
        const fakeCover = writeMedia('cover.txt', Buffer.from('not an image'));
        const { page } = createVideoPage();
        await expect(run(page, { cover: fakeCover })).rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('rejects an unsupported declaration value before navigating', async () => {
        const { page } = createVideoPage();
        await expect(run(page, { declaration: 'ad' })).rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('rejects a topic name carrying its own "#" before navigating', async () => {
        const { page } = createVideoPage();
        await expect(run(page, { topics: '梦核,#怀旧' })).rejects.toThrow(/must not contain "#"/);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('fails closed when the transcode wait times out', async () => {
        const { page } = createVideoPage({ transcode: { hasForm: false, uploading: true, done: false, failed: false } });
        await expect(waitForVideoReady(page, { timeoutMs: 50, pollSeconds: 0.01 }))
            .rejects.toThrow(/did not finish within 0s.*Nothing was published/);
        expect(page.pressKey).not.toHaveBeenCalled();
    });

    it('fails closed when the site reports a transcode failure', async () => {
        const page = createVideoPage({ transcode: { hasForm: false, uploading: false, done: false, failed: true } }).page;
        await expect(waitForVideoReady(page, { timeoutMs: 5_000, pollSeconds: 0.01 }))
            .rejects.toThrow(/upload\/transcode failure/i);
    });

    it('uploads the video through the native file input and saves a draft end to end', async () => {
        const { page } = createVideoPage({ finalUrl: 'https://creator.xiaohongshu.com/publish/success', successMsg: '暂存成功' });
        const result = await run(page, { draft: true });
        expect(page.goto).toHaveBeenCalledWith('https://creator.xiaohongshu.com/publish/publish?from=menu_left&target=video');
        expect(page.setFileInput).toHaveBeenCalledWith([videoPath], 'input[data-opencli-video-input="1"]');
        expect(result).toEqual([{ status: '✅ 暂存成功', detail: '"标题" · demo.mp4 · 暂存成功' }]);
    });

    it('uploads through chunked staging when the native file input cannot be set', async () => {
        const uploadPage = createUploadPage({ selector: 'input[data-opencli-video-input="1"]' });
        const { page } = createVideoPage({ uploadPage });
        page.setFileInput.mockRejectedValue(new Error('Page.fileChooserOpened not received within 5s'));
        const result = await run(page, { topics: '梦核' });
        expect(result[0].detail).toContain('话题: 梦核');
        expect(uploadPage.input.files).toHaveLength(1);
        expect(uploadPage.input.files[0].name).toBe('demo.mp4');
        expect(uploadPage.input.files[0].type).toBe('video/mp4');
        expect(uploadPage.events).toEqual(['change', 'input']);
    });

    it('keeps every topic on one line: Enter once, then a space before each later topic', async () => {
        const { page, insertText, pressKey } = createVideoPage();
        const result = await run(page, { topics: '梦核,怀旧,千禧年' });
        expect(insertText.mock.calls.map(args => args[0])).toEqual(['#梦核', ' ', '#怀旧', ' ', '#千禧年']);
        // One Enter opens the topic line; three more accept the suggestions.
        expect(pressKey.mock.calls.filter(args => args[0] === 'Enter')).toHaveLength(4);
        expect(result[0].detail).toContain('话题: 梦核 怀旧 千禧年');
    });

    it('drops a wrongly suggested topic and takes the next suggestion', async () => {
        const { page, pressKey } = createVideoPage({ suggestions: (query) => (query === '梦核' ? ['梦核世界', '梦核'] : null) });
        const result = await run(page, { topics: '梦核,怀旧' });
        expect(pressKey.mock.calls.filter(args => args[0] === 'ArrowDown')).toHaveLength(1);
        expect(result[0].detail).toContain('话题: 梦核 怀旧');
    });

    it('fails closed when a requested topic never matches exactly', async () => {
        const { page, insertText } = createVideoPage({ suggestions: () => ['无关话题'] });
        const error = await run(page, { topics: '梦核' }).catch((err) => err);
        expect(error).toBeInstanceOf(CommandExecutionError);
        expect(error.message).toContain('could not be attached with an exact name match');
        // Nothing after the topic step runs: no publish action is triggered.
        expect(page.evaluate.mock.calls.some(args => args[0].includes('xhs-publish-btn'))).toBe(false);
        // A wrong chip is deleted and the query is typed again on the same line,
        // one suggestion further down; the step that yields no chip ends it.
        expect(insertText.mock.calls.filter(args => args[0] === '#梦核')).toHaveLength(2);
        expect(insertText.mock.calls.some(args => args[0] === ' ')).toBe(false);
    });

    it('fails closed when a wrong chip cannot be removed before a retry', async () => {
        const { page } = createVideoPage({ suggestions: () => ['无关话题'], deleteWorks: false });
        await expect(run(page, { topics: '梦核' })).rejects.toThrow(/could not be removed/);
    });

    it('fails typed when attached topics end up on more than one line', async () => {
        const { page } = createVideoPage({ topicLineCount: 3 });
        await expect(run(page, { topics: '梦核,怀旧,千禧年' }))
            .rejects.toThrow('not on a single line (found on 3 lines)');
        expect(page.evaluate.mock.calls.some(args => args[0].includes('xhs-publish-btn'))).toBe(false);
    });

    it('applies a custom cover and the AI declaration end to end', async () => {
        const { page } = createVideoPage();
        const result = await run(page, { cover: coverPath, declaration: 'ai' });
        expect(page.setFileInput).toHaveBeenCalledWith([coverPath], 'input[data-opencli-cover-input="1"]');
        expect(result[0].detail).toContain('封面:cover.jpg');
        expect(result[0].detail).toContain('声明:ai');
    });

    it('fails closed when the cover editor cannot be opened', async () => {
        const { page } = createVideoPage({ answer: (code) => (code.includes('cover-edit-entry') ? false : undefined) });
        await expect(run(page, { cover: coverPath })).rejects.toThrow(/Cover editor entry/i);
        expect(page.evaluate.mock.calls.some(args => args[0].includes('xhs-publish-btn'))).toBe(false);
    });

    it('fails closed when the cover upload input is missing', async () => {
        const { page } = createVideoPage({ answer: (code) => (code.includes('data-opencli-cover-input') ? null : undefined) });
        await expect(run(page, { cover: coverPath })).rejects.toThrow(/Cover upload input/i);
    });

    it('fails closed when the declaration option is missing', async () => {
        const { page } = createVideoPage({ answer: (code) => (code.includes('.d-option') ? false : undefined) });
        await expect(run(page, { declaration: 'ai' })).rejects.toThrow(/Declaration option/i);
    });

    it('fails typed when no submit path can be triggered', async () => {
        const { page } = createVideoPage({
            answer: (code) => {
                if (code.includes('xhs-publish-btn')) return { ok: false, via: 'none', hosts: 1 };
                if (code.includes('labels.some') || code.includes("'草稿箱('")) return false;
                return undefined;
            },
        });
        await expect(run(page)).rejects.toThrow('Could not trigger "发布" action (via=none).');
    });

    it('fails closed when success cannot be verified after the click', async () => {
        const { page } = createVideoPage({
            finalUrl: 'https://creator.xiaohongshu.com/publish/publish?target=video',
            successMsg: '',
        });
        await expect(run(page)).rejects.toThrow(/could not be verified/i);
    });

    it('treats a post-submit bounce to login as AuthRequiredError, not success', async () => {
        const { page } = createVideoPage({
            finalUrl: 'https://creator.xiaohongshu.com/login?redirect=/publish',
            successMsg: '',
        });
        await expect(run(page)).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('detects pre-upload login redirect and throws AuthRequiredError before uploading', async () => {
        const { page } = createVideoPage({
            initialUrl: 'https://creator.xiaohongshu.com/login?redirect=/publish',
        });
        await expect(run(page)).rejects.toBeInstanceOf(AuthRequiredError);
        expect(page.setFileInput).not.toHaveBeenCalled();
    });

    it('clicks exact light-DOM topic suggestion via evaluateOnce and invokes publish via evaluateOnce', async () => {
        const { page } = createVideoPage({
            dropdownSuggestions: (q) => (q === '梦核' ? ['#梦核世界', '#梦核'] : ['#怀旧']),
        });
        const result = await run(page, { topics: '梦核,怀旧' });
        expect(result[0].detail).toContain('话题: 梦核 怀旧');
        expect(page.evaluateOnce.mock.calls.some(([c]) => c.includes('__opencli_xhs_topic_suggestion_click = true'))).toBe(true);
        expect(page.evaluateOnce.mock.calls.some(([c]) => c.includes('xhs-publish-btn'))).toBe(true);
    });

    it('fails closed when custom cover preview did not change from the default frame', async () => {
        const { page } = createVideoPage({
            coverPreviews: [
                { hasPreview: true, value: 'https://cdn.example/default-frame.jpg' },
                { hasPreview: true, value: 'https://cdn.example/default-frame.jpg' },
            ],
        });
        await expect(run(page, { cover: coverPath })).rejects.toThrow(/did not change/i);
        expect(page.evaluate.mock.calls.some(([c]) => c.includes('xhs-publish-btn'))).toBe(false);
    });

    it('ignores stale pre-submit auto-save banner when verifying draft save', async () => {
        const { page } = createVideoPage({
            finalUrl: 'https://creator.xiaohongshu.com/publish/publish?target=video',
            beforeSaveText: '保存于 12:00',
            successMsg: '保存于 12:00',
        });
        await expect(run(page, { draft: true })).rejects.toThrow(/could not be verified/i);
    });

    it('extracts text-form #topic[话题] markers accurately in VM (preserving lowercase s and literal brackets)', () => {
        const editor = {
            offsetParent: {},
            isContentEditable: true,
            innerText: '正文 #status[话题] #梦核[话题] #假话题',
            textContent: '正文 #status[话题] #梦核[话题] #假话题',
            querySelectorAll: () => [],
        };
        const context = vm.createContext({
            document: { querySelectorAll: () => [editor] },
        });
        const extracted = vm.runInContext(buildReadTopicNamesScript(['.tiptap.ProseMirror']), context);
        expect(extracted).toEqual(['status', '梦核']);
    });
});

describe('publish-helpers sniffMime / validateMediaFile / uploadFiles', () => {
    it('sniffs mp4, quicktime, jpeg and png from file bytes', () => {
        expect(sniffMime(writeMedia('a.mp4', MP4_BYTES))).toBe('video/mp4');
        expect(sniffMime(writeMedia('b.mov', QUICKTIME_BYTES))).toBe('video/quicktime');
        expect(sniffMime(writeMedia('c.jpg', JPG_BYTES))).toBe('image/jpeg');
        expect(sniffMime(writeMedia('d.png', PNG_BYTES))).toBe('image/png');
        expect(sniffMime(writeMedia('e.bin', [1, 2, 3, 4, 5, 6, 7, 8]))).toBeNull();
    });

    it('validateMediaFile checks existence, type and size', () => {
        const filePath = writeMedia('ok.mp4', MP4_BYTES);
        expect(validateMediaFile(filePath, { accepted: ['video/mp4'], maxBytes: 1024, label: 'Video' }).mime).toBe('video/mp4');
        expect(() => validateMediaFile('/nonexistent/x.mp4', { accepted: ['video/mp4'], label: 'Video' })).toThrow(ArgumentError);
        expect(() => validateMediaFile(writeMedia('x.mp4', [1, 2, 3]), { accepted: ['video/mp4'], label: 'Video' })).toThrow(/not a supported file type/i);
        expect(() => validateMediaFile(filePath, { accepted: ['video/mp4'], maxBytes: 4, label: 'Video' })).toThrow(ArgumentError);
        expect(() => validateMediaFile(writeMedia('empty.mp4', []), { accepted: ['video/mp4'], label: 'Video' })).toThrow(/empty/i);
    });

    it('uploadFiles prefers setFileInput and reports a hard failure when no fallback exists', async () => {
        const filePath = writeMedia('f.mp4', MP4_BYTES);
        const okPage = { setFileInput: vi.fn().mockResolvedValue(undefined) };
        expect(await uploadFiles(okPage, [filePath], 'input[x]')).toEqual({ ok: true, count: 1, via: 'setFileInput' });

        const blocked = { setFileInput: vi.fn().mockRejectedValue(new Error('-32000 Not allowed')) };
        expect(await uploadFiles(blocked, [filePath], 'input[x]')).toMatchObject({ ok: false });
        expect(blocked.setFileInput).toHaveBeenCalledWith([filePath], 'input[x]');
    });

    it('stages a multi-chunk file and hands the input a byte-identical File', async () => {
        // An mp4 header followed by varying bytes so no chunk is trivially repeated.
        const bytes = Buffer.alloc(UPLOAD_CHUNK_BYTES * 2 + 1000);
        bytes.set(MP4_BYTES);
        for (let i = MP4_BYTES.length; i < bytes.length; i += 1) bytes[i] = (i * 2654435761 + 12345) % 251;
        const filePath = writeMedia('demo.mp4', bytes);
        const upload = createUploadPage();
        const page = { evaluate: upload.evaluate, setFileInput: vi.fn().mockRejectedValue(new Error('-32000 Not allowed')) };

        expect(await uploadFiles(page, [filePath], 'input[x]')).toEqual({ ok: true, count: 1, via: 'chunkedDataTransfer' });

        const pushes = upload.evaluate.mock.calls.map(args => args[0]).filter(code => code.includes('.push('));
        expect(pushes).toHaveLength(3);
        // The daemon rejects command bodies over 1 MB.
        for (const code of upload.evaluate.mock.calls.map(args => args[0])) {
            expect(code.length).toBeLessThan(1024 * 1024);
        }
        const [file] = upload.input.files;
        expect(file.name).toBe('demo.mp4');
        expect(file.type).toBe('video/mp4');
        expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true);
        expect(upload.events).toEqual(['change', 'input']);
        // Staged property is deleted once assembled.
        expect(Object.keys(upload.window)).toEqual([]);
    });

    it('refuses to assemble a short staging array and still drops the bytes', async () => {
        const bytes = Buffer.alloc(UPLOAD_CHUNK_BYTES + 10, 7);
        bytes.set(MP4_BYTES);
        const filePath = writeMedia('demo.mp4', bytes);
        const upload = createUploadPage();
        let pushes = 0;
        const page = {
            evaluate: vi.fn(async (code) => {
                const value = await upload.evaluate(code);
                if (code.includes('.push(')) pushes += 1;
                // The second chunk is reported as never arriving.
                return code.includes('.push(') && pushes === 2 ? 1 : value;
            }),
        };
        expect(await uploadFiles(page, [filePath], 'input[x]')).toEqual({
            ok: false,
            count: 0,
            error: 'staged 1 of 2 chunks for demo.mp4',
        });
        expect(upload.input.files).toHaveLength(0);
        expect(Object.keys(upload.window)).toEqual([]);
    });

    it('keeps every file separate when several are staged together', async () => {
        const first = Buffer.alloc(UPLOAD_CHUNK_BYTES + 5, 1);
        first.set(MP4_BYTES);
        const second = Buffer.from(PNG_BYTES);
        const paths = [writeMedia('a.mp4', first), writeMedia('b.png', second)];
        const upload = createUploadPage();
        const page = { evaluate: upload.evaluate };

        expect(await uploadFiles(page, paths, 'input[x]')).toEqual({ ok: true, count: 2, via: 'chunkedDataTransfer' });
        expect(upload.input.files.map(file => [file.name, file.type])).toEqual([['a.mp4', 'video/mp4'], ['b.png', 'image/png']]);
        expect(Buffer.from(await upload.input.files[0].arrayBuffer()).equals(first)).toBe(true);
        expect(Buffer.from(await upload.input.files[1].arrayBuffer()).equals(second)).toBe(true);
    });

    it('reports a missing input together with the setFileInput failure', async () => {
        const filePath = writeMedia('f.mp4', MP4_BYTES);
        const upload = createUploadPage({ selector: 'input[video]' });
        const page = {
            evaluate: upload.evaluate,
            setFileInput: vi.fn().mockRejectedValue(new Error('Page.fileChooserOpened not received within 5s')),
        };
        expect(await uploadFiles(page, [filePath], 'input[x]')).toEqual({
            ok: false,
            count: 0,
            error: 'File input not found: input[x] (setFileInput: Page.fileChooserOpened not received within 5s)',
        });
    });
});
