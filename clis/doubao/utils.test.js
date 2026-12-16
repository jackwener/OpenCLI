import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
    __test__,
    collectDoubaoTranscriptAdditions,
    mergeTranscriptSnapshots,
    parseDoubaoConversationId,
    sendDoubaoMessage,
    waitForDoubaoResponse,
} from './utils.js';

function createPageMock() {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn(),
        getCookies: vi.fn().mockResolvedValue([]),
        snapshot: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        typeText: vi.fn().mockResolvedValue(undefined),
        pressKey: vi.fn().mockResolvedValue(undefined),
        scrollTo: vi.fn().mockResolvedValue(undefined),
        getFormState: vi.fn().mockResolvedValue({}),
        wait: vi.fn().mockResolvedValue(undefined),
        tabs: vi.fn().mockResolvedValue([]),
        selectTab: vi.fn().mockResolvedValue(undefined),
        networkRequests: vi.fn().mockResolvedValue([]),
        consoleMessages: vi.fn().mockResolvedValue([]),
        scroll: vi.fn().mockResolvedValue(undefined),
        autoScroll: vi.fn().mockResolvedValue(undefined),
        installInterceptor: vi.fn().mockResolvedValue(undefined),
        getInterceptedRequests: vi.fn().mockResolvedValue([]),
        waitForCapture: vi.fn().mockResolvedValue(undefined),
        screenshot: vi.fn().mockResolvedValue(''),
        nativeType: vi.fn().mockResolvedValue(undefined),
        nativeKeyPress: vi.fn().mockResolvedValue(undefined),
    };
}

describe('parseDoubaoConversationId', () => {
    it('extracts the numeric id from a full conversation URL', () => {
        expect(parseDoubaoConversationId('https://www.doubao.com/chat/1234567890123')).toBe('1234567890123');
    });
    it('keeps a raw id unchanged', () => {
        expect(parseDoubaoConversationId('1234567890123')).toBe('1234567890123');
    });
});
describe('doubao send strategy', () => {
    it.each(['nativeType', 'nativeKeyPress', 'ambiguous result'])('stops on interrupted %s', async phase => {
        const page = createPageMock();
        const error = Object.assign(new Error('interrupted'), { code: 'command_result_unknown' });
        if (page[phase]) page[phase].mockRejectedValueOnce(error);
        const state = { hasText: true, text: 'hello' };
        page.evaluate.mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(state).mockResolvedValueOnce(state)
            .mockResolvedValueOnce(phase === 'ambiguous result' ? null : false);
        await expect(sendDoubaoMessage(page, 'hello')).rejects.toThrow(phase === 'ambiguous result' ? /submit/i : 'interrupted');
        expect(page.pressKey).not.toHaveBeenCalled();
        expect(page.nativeKeyPress).toHaveBeenCalledTimes(phase === 'nativeKeyPress' ? 1 : 0);
    });

    it('does not send a prompt to an unrelated URL containing the chat URL', async () => {
        const page = createPageMock();
        page.evaluate.mockResolvedValue('https://example.org/?next=https://www.doubao.com/chat');
        page.tabs.mockResolvedValue([{ url: 'https://example.org/?next=https://www.doubao.com/chat' }]);
        await expect(sendDoubaoMessage(page, 'hello')).rejects.toThrow();
        expect(page.goto).toHaveBeenCalled();
        expect(page.selectTab).not.toHaveBeenCalled();
        expect(page.nativeType).not.toHaveBeenCalled();
    });
    it.each([false, true])('verifies the current prompt before clicking only its form button (changed=%s)', async changed => {
        const dom = new JSDOM('<button id="flow-end-msg-send"></button><form><textarea data-testid="chat_input_input"></textarea><button type="button">发送</button></form>',
            { url: 'https://www.doubao.com/chat/42', runScripts: 'outside-only' });
        try {
            const { document } = dom.window;
            for (const el of document.querySelectorAll('*')) el.getBoundingClientRect = () => ({ width: 10, height: 20 });
            const wrong = document.querySelector('#flow-end-msg-send');
            const right = document.querySelector('form button');
            right.onclick = vi.fn();
            wrong.onclick = vi.fn();
            const page = {
                evaluate: async js => dom.window.eval(js),
                nativeType: async text => { document.activeElement.value = changed ? 'different' : text; },
                wait: async () => {},
            };
            const result = sendDoubaoMessage(page, 'hello\nthere');
            if (changed) await expect(result).rejects.toThrow(/composer/);
            else await expect(result).resolves.toBe('button');
            expect(right.onclick).toHaveBeenCalledTimes(changed ? 0 : 1);
            expect(wrong.onclick).not.toHaveBeenCalled();
        } finally { dom.window.close(); }
    });

    it('prefers native CDP text insertion and button submission when a send button is available', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        const nativeType = vi.mocked(page.nativeType);
        const nativeKeyPress = vi.mocked(page.nativeKeyPress);
        evaluate
            .mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce({ ok: true })
            .mockResolvedValueOnce({ hasText: true, text: '你好' })
            .mockResolvedValueOnce({ hasText: true, text: '你好' })
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce({ detected: false });
        const result = await sendDoubaoMessage(page, '你好');
        expect(nativeType).toHaveBeenCalledWith('你好');
        expect(nativeKeyPress).not.toHaveBeenCalled();
        expect(result).toBe('button');
    });
    it('falls back to DOM insertion when native insertion does not update the composer', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        const nativeType = vi.mocked(page.nativeType);
        evaluate
            .mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce({ ok: true })
            .mockResolvedValueOnce({ hasText: false, text: '' })
            .mockResolvedValueOnce({ hasText: false, text: '' })
            .mockResolvedValueOnce({ hasText: true, text: '你好' })
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce({ detected: false });
        const result = await sendDoubaoMessage(page, '你好');
        expect(nativeType).toHaveBeenCalledWith('你好');
        expect(evaluate).toHaveBeenCalledTimes(7);
        expect(result).toBe('button');
    });
    it('falls back to DOM insertion when native insertion text does not match the requested prompt', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        evaluate
            .mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce({ ok: true })
            .mockResolvedValueOnce({ hasText: true, text: '你' })
            .mockResolvedValueOnce({ hasText: true, text: '你好' })
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce({ detected: false });
        const result = await sendDoubaoMessage(page, '你好');
        expect(result).toBe('button');
    });
    it('falls back to native Enter when no clickable submit button is found', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        const nativeKeyPress = vi.mocked(page.nativeKeyPress);
        evaluate
            .mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce({ ok: true })
            .mockResolvedValueOnce({ hasText: true, text: '你好' })
            .mockResolvedValueOnce({ hasText: true, text: '你好' })
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce({ detected: false });
        const result = await sendDoubaoMessage(page, '你好');
        expect(nativeKeyPress).toHaveBeenCalledWith('Enter');
        expect(result).toBe('enter');
    });
    it('does not throw verification errors just because the prompt mentions verification terms', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        evaluate
            .mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce({ ok: true })
            .mockResolvedValueOnce({ hasText: true, text: '请解释 CAPTCHA verification 是什么' })
            .mockResolvedValueOnce({ hasText: true, text: '请解释 CAPTCHA verification 是什么' })
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce({ detected: false, reason: '' });
        await expect(sendDoubaoMessage(page, '请解释 CAPTCHA verification 是什么')).resolves.toBe('button');
    });
    it('does not throw verification errors for ordinary chinese prompts mentioning security terms', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        evaluate
            .mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce({ ok: true })
            .mockResolvedValueOnce({ hasText: true, text: '请解释人机验证和完成安全验证的区别' })
            .mockResolvedValueOnce({ hasText: true, text: '请解释人机验证和完成安全验证的区别' })
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce({ detected: false, reason: '' });
        await expect(sendDoubaoMessage(page, '请解释人机验证和完成安全验证的区别')).resolves.toBe('button');
    });
    it('throws a command error when Doubao shows a verification challenge after submit', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        evaluate
            .mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce({ ok: true })
            .mockResolvedValueOnce({ hasText: true, text: '你好' })
            .mockResolvedValueOnce({ hasText: true, text: '你好' })
            .mockResolvedValueOnce(true)
            .mockResolvedValueOnce({ detected: true, reason: '请完成安全验证' });
        await expect(sendDoubaoMessage(page, '你好')).rejects.toBeInstanceOf(CommandExecutionError);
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
describe('collectDoubaoTranscriptAdditions', () => {
    it('ignores landing-page capability chips that are not assistant content', () => {
        const before = ['older'];
        const current = [
            'older',
            '测试一下，只回复OK快速视频生成深入研究图像生成帮我写作音乐生成更多',
            '测试一下，只回复OK',
        ];
        expect(collectDoubaoTranscriptAdditions(before, current, '测试一下，只回复OK')).toBe('');
    });
    it('filters prompt-contaminated chip lines for arbitrary prompts', () => {
        const before = ['older'];
        const current = [
            'older',
            '你好快速视频生成深入研究图像生成帮我写作音乐生成更多',
        ];
        expect(collectDoubaoTranscriptAdditions(before, current, '你好')).toBe('');
    });
    it('filters whitespace-normalized multiline prompt echoes and prompt-plus-chip artifacts', () => {
        const before = ['older'];
        const prompt = '第一行\n第二行';
        expect(collectDoubaoTranscriptAdditions(before, ['older', '第一行 第二行'], prompt)).toBe('');
        expect(collectDoubaoTranscriptAdditions(before, ['older', '第一行 第二行快速视频生成深入研究图像生成帮我写作音乐生成更多'], prompt)).toBe('');
    });
    it('keeps legitimate replies that discuss Doubao features', () => {
        const before = ['older'];
        const current = [
            'older',
            '图像生成和音乐生成目前都支持，但适用场景不同。',
        ];
        expect(collectDoubaoTranscriptAdditions(before, current, 'irrelevant prompt')).toBe('图像生成和音乐生成目前都支持，但适用场景不同。');
    });
    it('keeps an exact chip string when it is the assistant reply rather than prompt contamination', () => {
        const before = ['older'];
        const current = [
            'older',
            '快速视频生成深入研究图像生成帮我写作音乐生成更多',
        ];
        expect(collectDoubaoTranscriptAdditions(before, current, '测试一下，只回复OK')).toBe('快速视频生成深入研究图像生成帮我写作音乐生成更多');
    });
    it('filters combined sidebar chrome that appears as a new transcript line', () => {
        const before = ['older'];
        const current = [
            'older',
            'AI 创作云盘更多历史对话',
        ];
        expect(collectDoubaoTranscriptAdditions(before, current, '测试一下，只回复OK')).toBe('');
    });
    it('filters transcript lines that only differ because the prompt was appended to existing page chrome', () => {
        const before = [
            '有什么我能帮你的吗？资讯：韩国三大运营商允许超流量用基本数据服务快速视频生成深入研究图像生成帮我写作音乐生成更多',
        ];
        const current = [
            '有什么我能帮你的吗？资讯：韩国三大运营商允许超流量用基本数据服务快速视频生成深入研究图像生成帮我写作音乐生成更多测试一下，只回复OK',
        ];
        expect(collectDoubaoTranscriptAdditions(before, current, '测试一下，只回复OK', (value) => value.replace('测试一下，只回复OK', '').trim())).toBe('');
    });

});
describe('waitForDoubaoResponse', () => {
    it('allows transcript fallback on local chat urls when new transcript lines appear', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        const wait = vi.mocked(page.wait);
        evaluate
            .mockResolvedValueOnce({ detected: false })
            .mockResolvedValueOnce('https://www.doubao.com/chat/local_123')
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce('https://www.doubao.com/chat/local_123')
            .mockResolvedValueOnce(['older', '真正的回答']);
        const result = await waitForDoubaoResponse(page, ['older'], [], '测试一下，只回复OK', 2);
        expect(wait).toHaveBeenCalled();
        expect(result).toBe('真正的回答');
    });
    it('does not suppress assistant turns that happen to match landing-page chip text', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        evaluate
            .mockResolvedValueOnce({ detected: false })
            .mockResolvedValueOnce('https://www.doubao.com/chat')
            .mockResolvedValueOnce([
            { Role: 'Assistant', Text: '快速视频生成深入研究图像生成帮我写作音乐生成更多' },
        ]);
        const result = await waitForDoubaoResponse(page, [], [], '测试一下，只回复OK', 2);
        expect(result).toBe('快速视频生成深入研究图像生成帮我写作音乐生成更多');
    });
    it('raises a command error when a verification challenge appears during polling', async () => {
        const page = createPageMock();
        const evaluate = vi.mocked(page.evaluate);
        evaluate.mockResolvedValueOnce({ detected: true, reason: '请完成安全验证' });
        await expect(waitForDoubaoResponse(page, [], [], '你好', 2)).rejects.toBeInstanceOf(CommandExecutionError);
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
