import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { __test__, mergeTranscriptSnapshots, parseDoubaoConversationId } from './utils.js';

describe('parseDoubaoConversationId', () => {
    it('extracts the numeric id from a full conversation URL', () => {
        expect(parseDoubaoConversationId('https://www.doubao.com/chat/1234567890123')).toBe('1234567890123');
    });
    it('keeps a raw id unchanged', () => {
        expect(parseDoubaoConversationId('1234567890123')).toBe('1234567890123');
    });
});
describe('doubao receive strategy', () => {
    function runTurnsScript(html) {
        const dom = new JSDOM(html, { url: 'https://www.doubao.com/chat', runScripts: 'outside-only' });
        Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
            configurable: true,
            get() {
                return this.textContent || '';
            },
        });
        dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({
            width: 100,
            height: 24,
            top: 0,
            left: 0,
            right: 100,
            bottom: 24,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });
        return dom.window.eval(__test__.getTurnsScript());
    }

    it('extracts clean assistant turns from the 2026-05 wrapper DOM without using whole-page chrome', () => {
        const turns = runTurnsScript(`
          <main>
            <aside>历史对话</aside>
            <section class="message-list-S2Fv2S">
              <div class="top-item-user">
                <div class="inner-item-user">
                  <div class="bg-g-send-msg-bubble">测试一下，只回复OK</div>
                </div>
              </div>
              <div class="top-item-assistant">
                <div class="inner-item-assistant">
                  <div class="flow-markdown-body"><p>OK</p></div>
                </div>
              </div>
            </section>
          </main>
        `);

        expect(turns).toEqual([
            { Role: 'User', Text: '测试一下，只回复OK' },
            { Role: 'Assistant', Text: 'OK' },
        ]);
    });

    it('extracts turns from the current hashed message list and markdown box DOM', () => {
        const turns = runTurnsScript(`
          <main>
            <aside>历史对话</aside>
            <section class="message-list-zLoNs1 opacity-100">
              <div class="top-item-bAlX0F"></div>
              <div class="inner-item-BjaxFt">
                <div data-message-id="46370507058831106" class="flex-row flex w-full justify-end">
                  <div class="bg-g-send-msg-bubble-bg">请联网查找太原红星天铂</div>
                </div>
              </div>
              <div class="inner-item-BjaxFt">
                <div data-message-id="46370507058842882" class="relative flex-row flex w-full">
                  <div class="container-qX9Csx md-box-root"><h3>太原红星天铂公开信息整理</h3><p>项目位于南内环东街与东中环交汇处东北角。</p></div>
                </div>
              </div>
            </section>
          </main>
        `);

        expect(turns).toEqual([
            { Role: 'User', Text: '请联网查找太原红星天铂' },
            { Role: 'Assistant', Text: '太原红星天铂公开信息整理项目位于南内环东街与东中环交汇处东北角。' },
        ]);
    });

    it('does not let a stale hidden hashed message list mask the visible current one', () => {
        const turns = runTurnsScript(`
          <main>
            <section class="message-list-old" style="display:none">
              <div class="inner-item-old">
                <div class="bg-g-send-msg-bubble-bg">旧问题</div>
              </div>
            </section>
            <section class="message-list-current">
              <div class="inner-item-current">
                <div class="bg-g-send-msg-bubble-bg">当前问题</div>
              </div>
              <div class="inner-item-current">
                <div class="md-box-root"><p>当前回答</p></div>
              </div>
            </section>
          </main>
        `);

        expect(turns).toEqual([
            { Role: 'User', Text: '当前问题' },
            { Role: 'Assistant', Text: '当前回答' },
        ]);
    });

});
describe('doubao verification detection', () => {
    // Each element reports its box via a data-rect="left,top,width,height" attribute.
    function runVerificationScript(html) {
        const dom = new JSDOM(html, { url: 'https://www.doubao.com/chat', runScripts: 'outside-only' });
        Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', {
            configurable: true,
            get() {
                return this.textContent || '';
            },
        });
        dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
            const [left, top, width, height] = (this.getAttribute('data-rect') || '0,0,0,0').split(',').map(Number);
            return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) };
        };
        try {
            return dom.window.eval(__test__.detectDoubaoVerificationScript());
        } finally {
            dom.window.close();
        }
    }
    it('detects a captcha iframe that is actually shown to the user', () => {
        const result = runVerificationScript('<body><iframe src="https://verify.example/captcha" data-rect="300,200,340,280"></iframe></body>');
        expect(result.detected).toBe(true);
        expect(result.reason).toBe('iframe[src*="captcha"]');
    });
    it('ignores a preloaded captcha iframe that is fully transparent', () => {
        const result = runVerificationScript('<body><div style="opacity:0"><iframe src="https://verify.example/captcha" data-rect="300,200,340,280"></iframe></div></body>');
        expect(result.detected).toBe(false);
    });
    it('ignores a captcha iframe parked off-screen', () => {
        const result = runVerificationScript('<body><iframe src="https://verify.example/captcha" data-rect="-9999,-9999,340,280"></iframe></body>');
        expect(result.detected).toBe(false);
    });
    it('ignores a tiny captcha iframe used only as a tracking pixel', () => {
        const result = runVerificationScript('<body><iframe src="https://verify.example/captcha" data-rect="10,10,1,1"></iframe></body>');
        expect(result.detected).toBe(false);
    });
    it('ignores an invisible challenge dialog and detects a visible compact verification field', () => {
        expect(runVerificationScript('<div role="dialog" style="opacity:0" data-rect="20,30,300,200">完成安全验证</div>').detected).toBe(false);
        expect(runVerificationScript('<input placeholder="验证码" data-rect="20,30,160,18">').detected).toBe(true);
    });
    it('reports no challenge on a normal page', () => {
        const result = runVerificationScript('<body><div data-rect="0,0,100,100">hello</div></body>');
        expect(result.detected).toBe(false);
    });
});
describe('mergeTranscriptSnapshots', () => {
    it('extends the transcript when the next snapshot overlaps with the tail', () => {
        const merged = mergeTranscriptSnapshots('Alice 00:00\nHello team\nBob 00:05\nHi', 'Bob 00:05\nHi\nAlice 00:10\nNext topic');
        expect(merged).toBe('Alice 00:00\nHello team\nBob 00:05\nHi\nAlice 00:10\nNext topic');
    });
    it('does not duplicate a snapshot that is already contained in the transcript', () => {
        const merged = mergeTranscriptSnapshots('Alice 00:00\nHello team\nBob 00:05\nHi', 'Bob 00:05\nHi');
        expect(merged).toBe('Alice 00:00\nHello team\nBob 00:05\nHi');
    });
    it('keeps both windows when a virtualized panel returns adjacent chunks without full history', () => {
        const merged = mergeTranscriptSnapshots('Alice 00:00\nHello team\nBob 00:05\nHi', 'Alice 00:10\nNext topic\nBob 00:15\nAction items');
        expect(merged).toBe('Alice 00:00\nHello team\nBob 00:05\nHi\nAlice 00:10\nNext topic\nBob 00:15\nAction items');
    });
});
