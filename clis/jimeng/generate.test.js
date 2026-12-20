/**
 * Jimeng image generation.
 *
 * The run loop is exercised against a JSDOM page with scripted DOM steps: the
 * feed here mimics the virtualized result list, where the image count can stay
 * flat while src values rotate (#2421).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import './generate.js';

const command = getRegistry().get('jimeng/generate');

const PROMPT = '一只在窗台晒太阳的猫';

const pages = [];
afterEach(() => { for (const page of pages.splice(0)) page.window.close(); });

function createHarness({
    before = ['https://p3-sign.dreamina-sign/before-1.jpg'],
    steps = [],
    waitSec = 40,
    withEditor = true,
    withButton = true,
} = {}) {
    const dom = new JSDOM(`<body>
      ${withEditor ? '<div id="editor" contenteditable="true"></div>' : ''}
      ${withButton ? '<button id="generate" class="lv-btn lv-btn-primary circle">生成</button>' : ''}
      <div id="feed">${before.map((src) => `<img src="${src}" />`).join('')}</div>
    </body>`, { url: 'https://jimeng.jianying.com/ai-tool/generate?type=image&workspace=0', runScripts: 'outside-only' });
    pages.push(dom);
    const doc = dom.window.document;
    const editor = doc.querySelector('#editor');
    const button = doc.querySelector('#generate');
    const feed = doc.querySelector('#feed');
    const inputEvents = [];
    let clicks = 0;
    if (editor) editor.addEventListener('input', (event) => inputEvents.push(event));
    if (button) button.addEventListener('click', () => { clicks += 1; });
    let clock = 0;
    let stepIndex = 0;
    const sleep = async (ms) => {
        clock += ms;
        const step = steps[stepIndex];
        stepIndex += 1;
        if (step) step({ doc, editor, button, feed });
    };
    dom.window.Element.prototype.getClientRects = () => [{}];
    dom.window.Date.now = () => clock;
    dom.window.setTimeout = (resolve, ms) => sleep(ms).then(resolve);
    const result = command.func({
        wait: async () => {},
        evaluateOnce: js => dom.window.eval(js),
    }, { prompt: PROMPT, wait: waitSec });
    return { dom, doc, editor, button, feed, inputEvents, result, clicks: () => clicks };
}

describe('jimeng generate', () => {
    it('inserts the prompt through an InputEvent instead of execCommand', async () => {
        const harness = createHarness({
            steps: [
                () => {},
                () => {},
                ({ button, feed }) => {
                    button.textContent = '生成';
                    feed.innerHTML = '<img src="https://p3-sign.dreamina-sign/after-1.jpg" />';
                },
            ],
        });
        const rows = await harness.result;
        expect(rows[0].status).toBe('success');
        expect(harness.editor.textContent).toBe(PROMPT);
        expect(harness.inputEvents).toHaveLength(1);
        expect(harness.inputEvents[0].inputType).toBe('insertText');
        expect(harness.inputEvents[0].data).toBe(PROMPT);
    });

    it('waits for the 生成中 indicator to start and finish before reading results', async () => {
        const harness = createHarness({
            steps: [
                () => {},
                () => {},
                ({ button }) => { button.textContent = '生成中'; },
                ({ button }) => { button.textContent = '生成'; },
                ({ feed }) => { feed.innerHTML = '<img src="https://p3-sign.dreamina-sign/after-1.jpg" />'; },
            ],
        });
        const rows = await harness.result;
        expect(rows[0]).toMatchObject({
            status: 'success',
            image_count: 1,
            image_urls: 'https://p3-sign.dreamina-sign/after-1.jpg',
        });
        expect(harness.button.textContent).toBe('生成');
    });

    it('detects a new image by src even when the virtualized list keeps the same node count (#2421)', async () => {
        const before = [
            'https://p3-sign.dreamina-sign/old-1.jpg',
            'https://p3-sign.dreamina-sign/old-2.jpg',
            'https://p3-sign.dreamina-sign/old-3.jpg',
            'https://p3-sign.dreamina-sign/old-4.jpg',
        ];
        const after = [
            'https://p3-sign.dreamina-sign/new-1.jpg',
            'https://p3-sign.dreamina-sign/new-2.jpg',
            'https://p3-sign.dreamina-sign/new-3.jpg',
            'https://p3-sign.dreamina-sign/new-4.jpg',
        ];
        const harness = createHarness({
            before,
            steps: [
                () => {},
                () => {},
                ({ feed }) => { feed.innerHTML = after.map((src) => `<img src="${src}" />`).join(''); },
            ],
        });
        const rows = await harness.result;
        expect(rows[0].status).toBe('success');
        // Image count is unchanged (4 -> 4); only the src values rotated.
        expect(harness.feed.querySelectorAll('img')).toHaveLength(4);
        expect(rows[0].image_count).toBe(4);
        for (const src of after) expect(rows[0].image_urls).toContain(src);
    });

    it('reports a timeout without new images', async () => {
        const harness = createHarness({ waitSec: 2 });
        await expect(harness.result).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(harness.clicks()).toBe(1);
    });

    it('fails before clicking when the prompt editor is missing', async () => {
        const harness = createHarness({ withEditor: false });
        await expect(harness.result).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(harness.clicks()).toBe(0);
    });

    it('fails before clicking when the generate button is missing', async () => {
        const harness = createHarness({ withButton: false });
        await expect(harness.result).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(harness.inputEvents).toHaveLength(0);
    });

    it.each([{ model: 'other' }, { wait: -1 }, { prompt: ' ' }])('rejects unsupported input before editing the page %o', async args => {
        await expect(command.func({}, { prompt: PROMPT, ...args })).rejects.toMatchObject({ code: 'ARGUMENT' });
    });

    it('preserves a draft restored on focus', async () => {
        const h = createHarness({ steps: [({ editor }) => { editor.textContent = 'Draft'; }] });
        await expect(h.result).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(h.editor.textContent).toBe('Draft');
        expect(h.clicks()).toBe(0);
    });

    it.each(['busy', 'refresh', 'history'])('never treats %s as a completed generation', async scenario => {
        const h = createHarness({ waitSec: 2, steps: [() => {}, () => {}, ({ button, feed }) => {
            if (scenario === 'history') feed.insertAdjacentHTML('beforeend', '<img src="https://p3-sign.dreamina-sign/other.jpg">');
            if (scenario === 'refresh') feed.firstElementChild.src += '?size=900';
            if (scenario === 'busy') {
                button.textContent = '生成中';
                feed.firstElementChild.src = 'https://p3-sign.dreamina-sign/preview.jpg';
            }
        }] });
        await expect(h.result).rejects.toMatchObject({ code: 'command_result_unknown' });
        expect(h.clicks()).toBe(1);
    });
});

it.each([0, 1, 2])('stops on a workspace switch during step %s', async index => {
    const steps = [() => {}, () => {}, () => {}];
    steps[index] = ({ doc }) => doc.defaultView.history.replaceState({}, '', '/ai-tool/generate?type=image&workspace=2');
    steps.push(({ feed }) => { feed.innerHTML = '<img src="https://p3-sign.dreamina-sign/elsewhere.jpg">'; });
    const h = createHarness({ steps, waitSec: 3 });
    await expect(h.result).rejects.toMatchObject({ code: index < 2 ? 'COMMAND_EXEC' : 'command_result_unknown' });
    expect(h.clicks()).toBe(index < 2 ? 0 : 1);
    if (!index) expect(h.inputEvents).toHaveLength(0);
});

it('treats transport loss during generation as uncertain', async () => {
    const evaluateOnce = async () => { throw new Error('page changed'); };
    await expect(command.func({ wait: async () => {}, evaluateOnce }, { prompt: PROMPT }))
        .rejects.toMatchObject({ code: 'command_result_unknown' });
});