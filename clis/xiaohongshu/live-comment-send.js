/**
 * Xiaohongshu live-comment-send — post one comment into a live room.
 *
 * UI-driving write: focus the room's contenteditable composer, insert the
 * text (verifying the box shows exactly what was requested before anything
 * is clicked), click the send control that appears, then poll a
 * postcondition — the input cleared AND the comment appeared in the
 * structured liveStream.comments store — before reporting success.
 * Navigates with a plain goto so a live-comments watcher on the same warm
 * tab stays alive.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { unwrapEvaluateResult } from './shared.js';
import { parseRoomUrl } from './live-comments.js';

const MAX_COMMENT_LENGTH = 200;

export function buildSendPrepareJs(text, expectedRoomId = '') {
    return `
    (() => {
      const expectedRoom = ${JSON.stringify(String(expectedRoomId || ''))};
      if (/\\/login(?:[/?#]|$)/i.test(location.pathname)) {
        return { ok: false, authRequired: true, reason: 'auth_required' };
      }
      const loginModal = document.querySelector('.login-container, .login-modal, [class*="login-modal"]');
      if (loginModal && !loginModal.hidden && loginModal.getAttribute('aria-hidden') !== 'true') {
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(loginModal) : null;
        if ((!style || (style.display !== 'none' && style.visibility !== 'hidden')) && !document.querySelector('.input-editable')) {
          return { ok: false, authRequired: true, reason: 'auth_required' };
        }
      }
      if (expectedRoom && !new RegExp('^/livestream/' + expectedRoom + '(?:[/?#]|$)').test(location.pathname)) {
        return { ok: false, reason: 'wrong_page', pathname: location.pathname };
      }
      const box = document.querySelector('.input-editable');
      if (!box) return { ok: false, reason: 'no_input_box' };
      const ls = window.__INITIAL_STATE__?.liveStream;
      const rawComments = ls?.comments?._value ?? ls?.comments;
      const existingComments = Array.isArray(rawComments) ? rawComments : [];
      window.__opencli_live_send_baseline = {
        seenNodes: new WeakSet(document.querySelectorAll('.virtual-list-item')),
        storeIds: new Set(existingComments.map((c) => String(c?.commentId ?? '')).filter(Boolean)),
        storeCount: existingComments.length,
      };
      box.focus();
      const selection = window.getSelection();
      selection.selectAllChildren(box);
      document.execCommand('delete', false, null);
      document.execCommand('insertText', false, ${JSON.stringify(text)});
      const sendButton = [...document.querySelectorAll('button, [class*="send"]')]
        .find((el) => el.getBoundingClientRect().width > 0 && /发送/.test(el.innerText || ''));
      return { ok: true, content: (box.innerText || '').trim(), sendVisible: Boolean(sendButton) };
    })()
  `;
}

export function buildSendClickJs() {
    return `
    (() => { // __send_click
      const sendButton = [...document.querySelectorAll('button, [class*="send"]')]
        .find((el) => el.getBoundingClientRect().width > 0 && /发送/.test(el.innerText || ''));
      if (!sendButton) return { clicked: false, reason: 'send_button_not_found' };
      sendButton.click();
      return { clicked: true };
    })()
  `;
}

export function buildSendVerifyJs(text, expectedRoomId = '') {
    return `
    (() => { // __send_verify
      const expectedRoom = ${JSON.stringify(String(expectedRoomId || ''))};
      if (expectedRoom && !new RegExp('^/livestream/' + expectedRoom + '(?:[/?#]|$)').test(location.pathname)) {
        return { sent: false, cleared: false, reason: 'wrong_page', commentId: '' };
      }
      const box = document.querySelector('.input-editable');
      const cleared = Boolean(box) && (box.textContent || '').trim() === '';
      const baseline = window.__opencli_live_send_baseline || null;
      // Primary evidence: a NEW chat DOM node with our own nickname + exact text.
      // The store echo is unreliable (the liveStream.comments store freezes
      // after the SSR batch — observed live: real sends "failed" verification
      // while the watcher saw them land in chat).
      const userInfo = window.__INITIAL_STATE__?.user?.userInfo;
      const userObj = userInfo?._value ?? userInfo;
      const ownNick = String(userObj?.nickname ?? userObj?.nickName ?? '').trim();
      const ownUserId = String(userObj?.userId ?? userObj?.user_id ?? '').trim();
      const domHit = ownNick !== '' && [...document.querySelectorAll('.virtual-list-item')].some((item) => {
        if (baseline?.seenNodes?.has(item)) return false;
        const nickEl = item.querySelector('.nickname');
        if (!nickEl || (nickEl.textContent || '').trim() !== ownNick) return false;
        const contentEl = item.querySelector('.msg-content') ?? item;
        let msg = '';
        for (const node of contentEl.childNodes) {
          if (node === nickEl || (node.nodeType === 1 && node.contains(nickEl))) continue;
          msg += node.textContent ?? '';
        }
        return msg.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(text)};
      });
      // Secondary: a NEW sender-matched store echo, when it happens, carries the server id.
      const ls = window.__INITIAL_STATE__?.liveStream;
      const raw = ls?.comments?._value ?? ls?.comments;
      const allComments = Array.isArray(raw) ? raw : [];
      const mine = [];
      for (let i = 0; i < allComments.length; i += 1) {
        const c = allComments[i];
        const cid = String(c?.commentId ?? '');
        if (baseline) {
          if (cid && baseline.storeIds?.has(cid)) continue;
          if (!cid && i < (baseline.storeCount ?? 0)) continue;
        }
        if (String(c?.msg ?? '').replace(/\\s+/g, ' ').trim() !== ${JSON.stringify(text)}) continue;
        const cUserId = String(c?.userId ?? c?.user_id ?? '').trim();
        const cNick = String(c?.nickName ?? c?.nickname ?? '').trim();
        const senderMatches = (ownUserId !== '' && cUserId === ownUserId) || (ownNick !== '' && cNick === ownNick);
        if (!senderMatches) continue;
        mine.push(cid);
      }
      const matchedIds = mine.filter(Boolean);
      return { sent: cleared && (domHit || mine.length > 0), cleared, commentId: matchedIds[matchedIds.length - 1] ?? '' };
    })()
  `;
}

function parseCommentText(raw) {
    const text = String(raw ?? '').trim();
    if (!text) {
        throw new ArgumentError('live-comment-send text cannot be empty');
    }
    if (text.length > MAX_COMMENT_LENGTH) {
        throw new ArgumentError(`live-comment-send text must be at most ${MAX_COMMENT_LENGTH} characters`);
    }
    return text;
}

export const command = cli({
    site: 'xiaohongshu',
    name: 'live-comment-send',
    access: 'write',
    description: '在小红书直播间发送一条评论（发送后以输入框清空 + 评论流出现为后置证据）',
    domain: 'www.xiaohongshu.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    siteSession: 'persistent',
    args: [
        { name: 'room-url', required: true, positional: true, help: 'Live room URL (https://www.xiaohongshu.com/livestream/<room_id>) or bare numeric room id' },
        { name: 'text', required: true, positional: true, help: `Comment text (max ${MAX_COMMENT_LENGTH} chars)` },
    ],
    columns: ['status', 'room_id', 'msg', 'comment_id'],
    func: async (page, kwargs) => {
        const url = parseRoomUrl(kwargs['room-url']);
        const text = parseCommentText(kwargs.text);
        const roomId = (/\/livestream\/(\d+)/.exec(url) ?? [])[1] ?? '';
        // Plain goto: a warm tab in this room keeps a live-comments watcher
        // (and the composer state) intact.
        await page.goto(url);
        await page.wait({ time: 2 });
        const prepared = unwrapEvaluateResult(await page.evaluate(buildSendPrepareJs(text, roomId)));
        if (prepared && typeof prepared === 'object' && prepared.authRequired === true) {
            throw new AuthRequiredError('www.xiaohongshu.com', 'Run: opencli xiaohongshu login');
        }
        if (!prepared || typeof prepared !== 'object' || prepared.ok !== true) {
            throw new CommandExecutionError(`xiaohongshu live-comment-send: comment box unavailable (${String(prepared?.reason ?? 'unknown')})`, 'Log into www.xiaohongshu.com in Chrome and confirm the room is still live.');
        }
        if (String(prepared.content ?? '') !== text) {
            throw new CommandExecutionError(`xiaohongshu live-comment-send: typed content mismatch (expected ${JSON.stringify(text)}, box shows ${JSON.stringify(String(prepared.content ?? ''))}) — refusing to send`, 'The composer may have interfered with the input; retry.');
        }
        const clicked = unwrapEvaluateResult(await evaluateOnce(page, buildSendClickJs()));
        if (!clicked || clicked.clicked !== true) {
            throw new CommandExecutionError(`xiaohongshu live-comment-send: send control not clickable (${String(clicked?.reason ?? 'unknown')})`);
        }
        let verified = null;
        for (let i = 0; i < 5; i += 1) {
            await page.wait({ time: 1 });
            verified = unwrapEvaluateResult(await page.evaluate(buildSendVerifyJs(text, roomId)));
            if (verified?.sent === true) break;
        }
        if (verified?.sent !== true) {
            throw new CommandExecutionError('xiaohongshu live-comment-send: send not confirmed — the input did not clear or the comment never appeared in the stream', 'The room may have comment restrictions (fans-only chat, slow mode, or muted account).');
        }
        return [{ status: 'sent', room_id: roomId, msg: text, comment_id: String(verified.commentId ?? '') }];
    },
});

