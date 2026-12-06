import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';

const WEIXIN_DOMAIN = 'mp.weixin.qq.com';
const WEIXIN_HOME = 'https://mp.weixin.qq.com/';
const UPLOAD_CHUNK_BYTES = 192 * 1024;
const MIME_TYPES = {
    '.bmp': 'image/bmp',
    '.gif': 'image/gif',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
};

function unwrapEvaluateResult(payload) {
    if (payload && typeof payload === 'object' && typeof payload.session === 'string' && Object.hasOwn(payload, 'data')) {
        return payload.data;
    }
    return payload;
}

async function evaluate(page, script) {
    return unwrapEvaluateResult(await page.evaluate(script));
}

async function getToken(page) {
    return evaluate(page, `(window.location.href.match(/token=(\\d+)/)||[])[1]`);
}

async function navigateToStickerEditor(page) {
    await page.goto(WEIXIN_HOME);
    await page.wait(3);
    const token = await getToken(page);
    if (!token) {
        throw new AuthRequiredError(WEIXIN_DOMAIN, 'Please log in to the WeChat Official Account platform and retry.');
    }
    await page.goto(`https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=1&type=77&createType=8&token=${token}&lang=zh_CN`);
    await page.wait(4);
    const ready = await evaluate(page, `!!document.querySelector('.image-selector')`);
    if (!ready) {
        throw new CommandExecutionError('Sticker editor did not load. Session may have expired');
    }
}

async function fillTitle(page, title) {
    if (!title) return true;
    const result = await evaluate(page, `(() => {
        var title = ${JSON.stringify(title)};
        var el = document.querySelector('textarea#title, #title, .js_title');
        if (el) {
            el.focus();
            var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            var setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(el, title);
            else el.value = title;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, data: title }));
            el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
            el.blur();
        }

        if (window.wx && window.wx.ueditor && window.wx.ueditor.titleEditor) {
            window.wx.ueditor.titleEditor.setContent(title);
        }
        if (window.wx && window.wx.ueditor && typeof window.wx.ueditor.fireEvent === 'function') {
            window.wx.ueditor.fireEvent('setCurrentAritleTitle', title);
            window.wx.ueditor.fireEvent('updateTitleStatus', { title });
        }

        var titlePlace = document.querySelector('.js_title_place');
        if (titlePlace) titlePlace.textContent = title;
        var parent = document.querySelector('#js_content_top')?.__vue__ || document.querySelector('.image-selector')?.__vue__?.$parent;
        if (parent && parent.articleData) {
            parent.articleData.title = title;
            parent.articleData.is_user_title = 1;
        }
        return { ok: !!(el || (window.wx && window.wx.ueditor && window.wx.ueditor.titleEditor) || (parent && parent.articleData)) };
    })()`);
    return result === true || result?.ok === true;
}

async function fillDescription(page, text) {
    if (!text) return true;
    // The description box is a ProseMirror editor where Enter inserts a hard break (<br>), and
    // the save request turns each <br> into "\n". Mimic typing: paste each line as plain text
    // (the paste handler turns "#tag" into topic links) and press Enter between lines, so a
    // blank line becomes two breaks. execCommand('insertText') and one multi-line paste both
    // lose line breaks. Afterwards read the text back from the DOM and compare.
    return evaluate(page, `(() => {
        var lines = ${JSON.stringify(text)}.split('\\n').map(function (line) { return line.trim(); });
        var editor = document.querySelector('.share-text__input .ProseMirror');
        if (!editor) return false;
        var paste = function (value) {
            var data = new DataTransfer();
            data.setData('text/plain', value);
            editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        };
        var pressEnter = function () {
            editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        };
        var currentText = function () {
            var copy = editor.cloneNode(true);
            copy.querySelectorAll('br.ProseMirror-trailingBreak').forEach(function (br) { br.remove(); });
            copy.querySelectorAll('br').forEach(function (br) { br.replaceWith('\\n'); });
            return (copy.textContent || '').split('\\n').map(function (line) { return line.trim(); }).join('\\n').trim();
        };

        editor.focus();
        if (currentText()) {
            document.execCommand('selectAll', false, null);
            document.execCommand('delete', false, null);
        }
        lines.forEach(function (line, index) {
            if (index > 0) pressEnter();
            if (line) paste(line);
        });
        return currentText() === lines.join('\\n').trim();
    })()`);
}

function resolveStickerImage(imagePath) {
    const absPath = path.resolve(imagePath);
    let stat;
    try {
        stat = fs.statSync(absPath);
    } catch {
        throw new ArgumentError(`Sticker image not found: ${absPath}`);
    }
    if (!stat.isFile()) {
        throw new ArgumentError(`Sticker image path is not a file: ${absPath}`);
    }
    if (stat.size === 0) {
        throw new ArgumentError(`Sticker image is empty: ${absPath}`);
    }
    const ext = path.extname(absPath).toLowerCase();
    const mime = MIME_TYPES[ext];
    if (!mime) {
        throw new ArgumentError(`Unsupported sticker image format "${ext}". Supported: ${Object.keys(MIME_TYPES).join(', ')}`);
    }

    return {
        absPath,
        name: path.basename(absPath),
        mime,
    };
}

function buildUploadTransferScript(sourceExpr, meta) {
    return `
        (async () => {
            try {
                const data = (window.wx && window.wx.commonData && window.wx.commonData.data)
                    || (window.wx && window.wx.data)
                    || {};
                const selector = document.querySelector('.image-selector');
                const vm = selector && selector.__vue__;
                const query = (vm && vm.uploadQuery) || { scene: 5, writetype: 'doublewrite', groupid: 1 };
                if (!data.user_name || !data.ticket || !data.time) {
                    return { ok: false, error: 'WeChat upload ticket is unavailable' };
                }

                const params = new URLSearchParams({
                    ticket_id: data.user_name,
                    ticket: data.ticket,
                    svr_time: data.time,
                });
                Object.keys(query).forEach(key => params.set(key, query[key]));
                const url = new URL('/cgi-bin/filetransfer?action=upload_material&f=json&' + params.toString(), location.origin).toString();

                const chunks = ${sourceExpr};
                if (!Array.isArray(chunks) || !chunks.length || chunks.some(chunk => typeof chunk !== 'string')) {
                    return { ok: false, error: 'incomplete staged image chunks' };
                }
                const parts = chunks.map(chunk => {
                    const binary = atob(chunk);
                    const bytes = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                    return bytes;
                });
                const file = new File([new Blob(parts, { type: ${JSON.stringify(meta.mime)} })], ${JSON.stringify(meta.name)}, { type: ${JSON.stringify(meta.mime)} });
                const form = new FormData();
                form.append('file', file);

                const response = await fetch(url, { method: 'POST', body: form, credentials: 'include' });
                const text = await response.text();
                let json = null;
                try { json = JSON.parse(text); } catch (_) {}
                if (!response.ok) {
                    return { ok: false, error: 'HTTP ' + response.status, body: text.slice(0, 500) };
                }
                if (!json || !json.base_resp || json.base_resp.ret !== 0) {
                    return {
                        ok: false,
                        error: (json && json.base_resp && (json.base_resp.err_msg || json.base_resp.ret)) || 'unknown upload error',
                        response: json,
                    };
                }
                if (!json.content || !json.cdn_url) {
                    return { ok: false, error: 'upload response missing file id or cdn url', response: json };
                }

                if (window.wx && typeof window.wx.getSeq === 'function') {
                    fetch('/cgi-bin/modifyfile?oper=updaterecent&fileid=' + encodeURIComponent(json.content) + '&seq=' + encodeURIComponent(window.wx.getSeq()), {
                        credentials: 'include',
                    }).catch(() => {});
                }
                return { ok: true, fileId: Number(json.content), cdnUrl: json.cdn_url };
            } finally {
                delete window.__opencliStickerUpload;
            }
        })()
    `;
}

async function uploadStickerImageFile(page, image) {
    const bytes = fs.readFileSync(image.absPath);
    if (bytes.length <= UPLOAD_CHUNK_BYTES) {
        return evaluate(page, buildUploadTransferScript(JSON.stringify([bytes.toString('base64')]), image));
    }

    // Stage larger images in bounded chunks so each Browser Bridge evaluate stays
    // well below the daemon's 1 MB HTTP body limit.
    const count = Math.ceil(bytes.length / UPLOAD_CHUNK_BYTES);
    try {
        await evaluate(page, `(() => { window.__opencliStickerUpload = new Array(${count}); return true; })()`);
        for (let index = 0; index < count; index += 1) {
            const chunk = bytes.subarray(index * UPLOAD_CHUNK_BYTES, (index + 1) * UPLOAD_CHUNK_BYTES).toString('base64');
            await evaluate(page, `(() => { window.__opencliStickerUpload[${index}] = ${JSON.stringify(chunk)}; return true; })()`);
        }
        return await evaluate(page, buildUploadTransferScript('window.__opencliStickerUpload', image));
    } catch (error) {
        await evaluate(page, `(() => { delete window.__opencliStickerUpload; return true; })()`).catch(() => {});
        throw error;
    }
}

async function attachStickerImages(page, uploadedList) {
    return evaluate(page, `
        (async uploadedList => {
            const selector = document.querySelector('.image-selector');
            const vm = selector && selector.__vue__;
            if (!vm) return { ok: false, error: 'sticker image selector not found' };

            vm.innerList = uploadedList.map(uploaded => ({
                file_id: uploaded.fileId,
                cdn_url: uploaded.cdnUrl,
                url: uploaded.cdnUrl,
                loading: false,
            }));
            if (typeof vm.formatList === 'function') await vm.formatList();
            await new Promise(resolve => vm.$nextTick(resolve));
            if (vm.innerList.length) vm.selected = vm.innerList[0].seq;
            if (typeof vm.onChange === 'function') vm.onChange();
            if (typeof vm.updateRecommendTopic === 'function') vm.updateRecommendTopic();
            await new Promise(resolve => vm.$nextTick(resolve));

            return {
                ok: vm.innerList.length === uploadedList.length && vm.innerList.every(item => typeof item.file_id === 'number'),
                count: vm.innerList.length,
            };
        })(${JSON.stringify(uploadedList)})
    `);
}

async function uploadStickerImages(page, images) {
    const uploadedList = [];
    for (const image of images) {
        const uploaded = await uploadStickerImageFile(page, image);
        if (!uploaded?.ok) {
            throw new CommandExecutionError(`Sticker image upload failed (${image.name}): ${uploaded?.error || 'unknown'}`);
        }
        uploadedList.push(uploaded);
    }

    const attached = await attachStickerImages(page, uploadedList);
    if (!attached?.ok) {
        throw new CommandExecutionError(`Sticker images did not attach to editor: ${attached?.error || `attached ${attached?.count}/${uploadedList.length}`}`);
    }
}

async function readSaveState(page) {
    return evaluate(page, `(() => {
        var elements = Array.from(document.querySelectorAll('#js_save_success, .weui-desktop-toast, .weui-desktop-tips'));
        var text = elements.filter(function(el) {
            return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        }).map(function(el) {
            return (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        }).find(function(value) { return /已保存|保存成功/.test(value); }) || '';
        return { visible: !!text, text: text };
    })()`);
}

async function clickSaveDraft(page) {
    const before = await readSaveState(page);
    const result = await evaluate(page, `(() => {
        var btn = document.querySelector('#js_submit button') || document.querySelector('#js_submit');
        if (btn) { btn.click(); return { ok: true }; }
        var nodes = document.querySelectorAll('span, button, a');
        for (var i = 0; i < nodes.length; i++) {
            if ((nodes[i].textContent || '').trim() === '保存为草稿') { nodes[i].click(); return { ok: true }; }
        }
        return { ok: false };
    })()`);
    if (!result?.ok) throw new CommandExecutionError('Save sticker draft button not found');

    for (let attempt = 0; attempt < 5; attempt++) {
        await page.wait(2);
        const state = await readSaveState(page);
        if (state?.visible && (!before?.visible || state.text !== before.text)) return;
    }
    throw new CommandExecutionError('WeChat sticker draft save was not confirmed by a fresh success status.');
}

export const createStickerCommand = cli({
    site: 'weixin',
    name: 'create-sticker',
    access: 'write',
    description: '创建微信公众号贴图草稿（支持多图，描述按换行分段）',
    example: 'opencli weixin create-sticker "描述" --images a.png,b.png --title 标题',
    domain: WEIXIN_DOMAIN,
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'content', required: false, positional: true, help: '贴图描述 (最多1000字)' },
        { name: 'images', required: true, help: '贴图图片路径，逗号分隔，按顺序上传 (bmp/gif/jpg/png/webp)' },
        { name: 'title', required: false, help: '贴图标题 (最多20字，选填)' },
        { name: 'timeout', type: 'int', required: false, default: 180, help: 'Max seconds for the overall command (default: 180)' },
    ],
    columns: ['status', 'detail'],

    func: async (page, kwargs) => {
        const title = String(kwargs.title || '').trim();
        const content = String(kwargs.content || '').trim();
        const imagePaths = String(kwargs.images || '').split(',').map(p => p.trim()).filter(Boolean);
        if (!imagePaths.length) throw new ArgumentError('--images is required');
        if (title.length > 20) throw new ArgumentError('Sticker title must be ≤ 20 chars');
        if (content.length > 1000) throw new ArgumentError('Sticker description must be ≤ 1000 chars');
        const images = imagePaths.map(resolveStickerImage);

        await navigateToStickerEditor(page);
        await uploadStickerImages(page, images);
        if (!(await fillTitle(page, title))) throw new CommandExecutionError('Failed to fill sticker title');
        if (!(await fillDescription(page, content))) throw new CommandExecutionError('Failed to fill sticker description');
        await clickSaveDraft(page);

        return [{
            status: 'sticker draft saved',
            detail: `"${title || images[0].name}" (sticker, ${images.length} images)`,
        }];
    },
});