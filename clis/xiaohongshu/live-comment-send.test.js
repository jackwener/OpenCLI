import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { JSDOM } from 'jsdom';
import { buildSendPrepareJs, buildSendVerifyJs } from './live-comment-send.js';
import './live-comment-send.js';

const ROOM_URL = 'https://www.xiaohongshu.com/livestream/570440812909234340?xsec_token=ABtok';

describe('xiaohongshu/live-comment-send command', () => {
    const getCommand = () => getRegistry().get('xiaohongshu/live-comment-send');

    function makeSendPage({ prepare = { ok: true, content: '666', sendVisible: true }, clicked = { clicked: true }, verify = { sent: true, commentId: 'c9', cleared: true } } = {}) {
        return {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn(async (script) => {
                const s = String(script);
                if (s.includes('insertText')) return prepare;
                if (s.includes('__send_click')) return clicked;
                if (s.includes('__send_verify')) return verify;
                throw new Error(`unexpected script: ${s.slice(0, 40)}`);
            }),
        };
    }

    it('registers as a persistent write with adapter-owned navigation', () => {
        const cmd = getCommand();
        expect(cmd).toBeDefined();
        expect(cmd.access).toBe('write');
        expect(cmd.siteSession).toBe('persistent');
        expect(cmd.navigateBefore).toBe(false);
    });

    it('sends and reports the verified comment', async () => {
        const page = makeSendPage();
        const rows = await getCommand().func(page, { 'room-url': ROOM_URL, text: '666' });
        expect(rows).toEqual([{ status: 'sent', room_id: '570440812909234340', msg: '666', comment_id: 'c9' }]);
        expect(page.goto).toHaveBeenCalledWith(ROOM_URL);
    });

    it('rejects empty or over-long text before navigation', async () => {
        const page = makeSendPage();
        await expect(getCommand().func(page, { 'room-url': ROOM_URL, text: '   ' })).rejects.toMatchObject({ code: 'ARGUMENT' });
        await expect(getCommand().func(page, { 'room-url': ROOM_URL, text: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('fails typed when the comment box is missing (logged out / room ended)', async () => {
        const page = makeSendPage({ prepare: { ok: false, reason: 'no_input_box' } });
        await expect(getCommand().func(page, { 'room-url': ROOM_URL, text: '666' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('no_input_box') });
    });

    it('fails when the typed content does not match before sending (never sends garbled input)', async () => {
        const page = makeSendPage({ prepare: { ok: true, content: '66', sendVisible: true } });
        await expect(getCommand().func(page, { 'room-url': ROOM_URL, text: '666' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('mismatch') });
        expect(page.evaluate.mock.calls.every(([s]) => !String(s).includes('__send_click'))).toBe(true);
    });

    it('fails when the postcondition never confirms the comment landed', async () => {
        const page = makeSendPage({ verify: { sent: false, cleared: false } });
        await expect(getCommand().func(page, { 'room-url': ROOM_URL, text: '666' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('not confirmed') });
    });

    it('uses evaluateOnce for the send click when available and throws AuthRequiredError on login wall', async () => {
        const page = makeSendPage();
        page.evaluateOnce = vi.fn().mockResolvedValue({ clicked: true });
        await getCommand().func(page, { 'room-url': ROOM_URL, text: '666' });
        expect(page.evaluateOnce).toHaveBeenCalledTimes(1);

        const loginPage = makeSendPage({ prepare: { ok: false, authRequired: true, reason: 'auth_required' } });
        await expect(getCommand().func(loginPage, { 'room-url': ROOM_URL, text: '666' }))
            .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    });
});


describe('buildSendVerifyJs (DOM-primary confirmation, JSDOM)', () => {
    function makeVerifyDom({
        boxText = '',
        includeBox = true,
        chat = [],
        preExistingChat = [],
        storeEcho = null,
        preExistingStore = [],
        ownNick = '啊啊啊啊啊嚏',
        ownUserId = 'u-me',
        url = 'https://www.xiaohongshu.com/livestream/1',
    } = {}) {
        const boxHtml = includeBox ? '<div class="input-editable"></div>' : '';
        const dom = new JSDOM(`${boxHtml}<div class="live-chat"><div class="virtual-list"></div></div>`, {
            url,
        });
        const win = dom.window;
        if (includeBox) {
            win.document.querySelector('.input-editable').textContent = boxText;
        }
        const list = win.document.querySelector('.virtual-list');
        const appendChat = ([nick, msg]) => {
            const item = win.document.createElement('div');
            item.className = 'virtual-list-item';
            item.innerHTML = '<div class="msg-wrapper"><div class="msg-content"><span class="nickname">' + nick + '</span> ' + msg + '</div></div>';
            list.appendChild(item);
        };
        for (const entry of preExistingChat) appendChat(entry);
        win.__INITIAL_STATE__ = {
            user: { userInfo: { _value: { nickname: ownNick, userId: ownUserId } } },
            liveStream: { comments: { _value: [...preExistingStore] } },
        };
        if (preExistingChat.length > 0 || preExistingStore.length > 0) {
            win.__opencli_live_send_baseline = {
                seenNodes: new WeakSet(win.document.querySelectorAll('.virtual-list-item')),
                storeIds: new Set(preExistingStore.map((c) => String(c?.commentId ?? '')).filter(Boolean)),
                storeCount: preExistingStore.length,
            };
        }
        for (const entry of chat) appendChat(entry);
        if (storeEcho) {
            win.__INITIAL_STATE__.liveStream.comments._value.push(storeEcho);
        }
        return (script) => Function('window', 'document', 'location', 'getComputedStyle', `return (${script})`)(
            win, win.document, win.location, win.getComputedStyle.bind(win),
        );
    }

    it('confirms via the DOM when our nickname+text appear in chat (including lowercase s)', () => {
        const run = makeVerifyDom({ chat: [['路人', '好耶'], ['啊啊啊啊啊嚏', 'status pass']] });
        const v = run(buildSendVerifyJs('status pass', '1'));
        expect(v.sent).toBe(true);
        expect(v.commentId).toBe('');
    });

    it('attaches the server comment id when a sender-matched store echo exists', () => {
        const run = makeVerifyDom({
            chat: [['啊啊啊啊啊嚏', '加油']],
            storeEcho: { msg: '加油', commentId: '777', userId: 'u-me', nickName: '啊啊啊啊啊嚏' },
        });
        const v = run(buildSendVerifyJs('加油', '1'));
        expect(v).toMatchObject({ sent: true, commentId: '777' });
    });

    it('does not confirm when only someone ELSE posted the same text in DOM or store', () => {
        const run = makeVerifyDom({
            chat: [['路人', '白鹿白鹿白鹿']],
            storeEcho: { msg: '白鹿白鹿白鹿', commentId: '999', userId: 'u-other', nickName: '路人' },
        });
        expect(run(buildSendVerifyJs('白鹿白鹿白鹿', '1')).sent).toBe(false);
    });

    it('does not confirm from a pre-existing historical own comment before send', () => {
        const run = makeVerifyDom({
            preExistingChat: [['啊啊啊啊啊嚏', '666']],
            preExistingStore: [{ msg: '666', commentId: '101', userId: 'u-me', nickName: '啊啊啊啊啊嚏' }],
        });
        expect(run(buildSendVerifyJs('666', '1')).sent).toBe(false);
    });

    it('does not confirm when the input box is missing/unmounted or navigated away', () => {
        const noBox = makeVerifyDom({ includeBox: false, chat: [['啊啊啊啊啊嚏', '666']] });
        expect(noBox(buildSendVerifyJs('666', '1')).sent).toBe(false);
        const wrongRoom = makeVerifyDom({
            chat: [['啊啊啊啊啊嚏', '666']],
            url: 'https://www.xiaohongshu.com/explore',
        });
        expect(wrongRoom(buildSendVerifyJs('666', '1')).sent).toBe(false);
        expect(wrongRoom(buildSendPrepareJs('666', '1'))).toMatchObject({ ok: false, reason: 'wrong_page' });
    });

    it('does not confirm while the input box still holds the text', () => {
        const run = makeVerifyDom({ boxText: '白鹿白鹿白鹿', chat: [['啊啊啊啊啊嚏', '白鹿白鹿白鹿']] });
        expect(run(buildSendVerifyJs('白鹿白鹿白鹿', '1')).sent).toBe(false);
    });
});
