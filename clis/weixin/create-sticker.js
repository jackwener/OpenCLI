import * as fs from 'node:fs';
import * as path from 'node:path';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';

const WEIXIN_DOMAIN = 'mp.weixin.qq.com';
const WEIXIN_HOME = 'https://mp.weixin.qq.com/';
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

function readStickerImage(imagePath) {
    const absPath = path.resolve(imagePath);
    if (!fs.existsSync(absPath)) {
        throw new CommandExecutionError(`Image not found: ${absPath}`);
    }
    const ext = path.extname(absPath).toLowerCase();
    const mime = MIME_TYPES[ext];
    if (!mime) {
        throw new CommandExecutionError(`Unsupported sticker image format "${ext}". Supported: ${Object.keys(MIME_TYPES).join(', ')}`);
    }

    return {
        name: path.basename(absPath),
        mime,
        base64: fs.readFileSync(absPath).toString('base64'),
    };
}

async function uploadStickerImageFile(page, image) {
    return evaluate(page, `
        (async img => {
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

            const binary = atob(img.base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            const file = new File([new Blob([bytes], { type: img.mime })], img.name, { type: img.mime });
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
        })(${JSON.stringify(image)})
    `);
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

async function uploadStickerImages(page, imagePaths) {
    const uploadedList = [];
    for (const imagePath of imagePaths) {
        const uploaded = await uploadStickerImageFile(page, readStickerImage(imagePath));
        if (!uploaded?.ok) {
            throw new CommandExecutionError(`Sticker image upload failed (${path.basename(imagePath)}): ${uploaded?.error || 'unknown'}`);
        }
        uploadedList.push(uploaded);
    }

    const attached = await attachStickerImages(page, uploadedList);
    if (!attached?.ok) {
        throw new CommandExecutionError(`Sticker images did not attach to editor: ${attached?.error || `attached ${attached?.count}/${uploadedList.length}`}`);
    }
}

async function clickSaveDraft(page) {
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
        const saved = await evaluate(page, `(() => {
            var text = document.body.innerText || '';
            return text.includes('已保存') || text.includes('保存成功') || !!document.querySelector('#js_save_success');
        })()`);
        if (saved) return true;
    }
    return false;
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

        await navigateToStickerEditor(page);
        await uploadStickerImages(page, imagePaths);
        if (!(await fillTitle(page, title))) throw new CommandExecutionError('Failed to fill sticker title');
        if (!(await fillDescription(page, content))) throw new CommandExecutionError('Failed to fill sticker description');
        const success = await clickSaveDraft(page);

        return [{
            status: success ? 'sticker draft saved' : 'save attempted, check browser to confirm',
            detail: `"${title || path.basename(imagePaths[0])}" (sticker, ${imagePaths.length} images)`,
        }];
    },
});