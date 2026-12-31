import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { __test__ } from './composer.js';

function makeDom(html) {
    const dom = new JSDOM(html, { url: 'https://x.com/compose/post?in_reply_to=123', runScripts: 'outside-only' });
    dom.window.Element.prototype.getClientRects = function () {
        return this.hasAttribute('hidden') ? [] : [{}];
    };
    return dom;
}

function runPrepare(dom) {
    const script = __test__.actionScript({
        mode: 'reply',
        id: '123',
        mark: 'mark',
        fallback: false,
        images: 0,
    }, 'prepare', '');
    return dom.window.eval(script);
}

describe('twitter composer dialog guard', () => {
    it('does not treat nested X reply dialogs as multiple open modals', async () => {
        const dom = makeDom(`
            <div role="dialog" id="outer">
                <div role="dialog" id="inner">
                    <textarea data-testid="tweetTextarea_0"></textarea>
                    <button data-testid="tweetButton">Reply</button>
                </div>
            </div>
        `);
        const result = await runPrepare(dom);
        expect(result).toEqual({ ok: true });
    });

    it('still rejects genuinely separate open dialogs', async () => {
        const dom = makeDom(`
            <div role="dialog" id="first">
                <textarea data-testid="tweetTextarea_0"></textarea>
                <button data-testid="tweetButton">Reply</button>
            </div>
            <div role="dialog" id="second"></div>
        `);
        const result = await runPrepare(dom);
        expect(result).toMatchObject({ ok: false, message: 'Multiple X dialogs are open.' });
    });
});
