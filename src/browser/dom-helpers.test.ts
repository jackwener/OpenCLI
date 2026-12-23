import { afterEach, describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { autoScrollJs, pressKeyJs, waitForCaptureJs, waitForSelectorJs } from './dom-helpers.js';

const doms: JSDOM[] = [];
afterEach(() => {
  for (const d of doms.splice(0)) d.window.close();
});

describe('autoScrollJs', () => {
  it('returns early without error when document.body is null', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const origDoc = g.document;
    g.document = { body: null, documentElement: {} };
    g.window = g;
    const code = autoScrollJs(3, 500);
    await expect(eval(code)).resolves.not.toThrow();
    g.document = origDoc;
    delete g.window;
  });
});

describe('pressKeyJs', () => {
  function pressIn(key: string, modifiers: string[] = []) {
    const dom = new JSDOM('<input id="q">', { runScripts: 'outside-only' });
    doms.push(dom);
    const input = dom.window.document.getElementById('q') as HTMLInputElement;
    input.focus();
    const seen: Array<Record<string, unknown>> = [];
    for (const type of ['keydown', 'keypress', 'keyup']) {
      input.addEventListener(type, (e) => {
        const k = e as KeyboardEvent;
        seen.push({ type, key: k.key, code: k.code, keyCode: k.keyCode, charCode: k.charCode, ctrlKey: k.ctrlKey });
      });
    }
    dom.window.eval(pressKeyJs(key, modifiers));
    return seen;
  }

  it('fires keydown / keypress / keyup with real Enter key fields (#2751)', () => {
    expect(pressIn('Enter')).toEqual([
      { type: 'keydown', key: 'Enter', code: 'Enter', keyCode: 13, charCode: 0, ctrlKey: false },
      { type: 'keypress', key: 'Enter', code: 'Enter', keyCode: 13, charCode: 13, ctrlKey: false },
      { type: 'keyup', key: 'Enter', code: 'Enter', keyCode: 13, charCode: 0, ctrlKey: false },
    ]);
  });

  it('skips keypress for non-text keys and shortcut chords', () => {
    expect(pressIn('Escape').map(e => e.type)).toEqual(['keydown', 'keyup']);
    expect(pressIn('a', ['Ctrl'])).toEqual([
      { type: 'keydown', key: 'a', code: 'KeyA', keyCode: 65, charCode: 0, ctrlKey: true },
      { type: 'keyup', key: 'a', code: 'KeyA', keyCode: 65, charCode: 0, ctrlKey: true },
    ]);
  });
});

describe('waitForCaptureJs', () => {
  it('resolves "captured" when __opencli_xhr is populated before deadline', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const captured: unknown[] = [];
    g.__opencli_xhr = captured;
    g.window = g;
    const code = waitForCaptureJs(1000);
    const promise = eval(code) as Promise<string>;
    captured.push({ data: 'test' });
    await expect(promise).resolves.toBe('captured');
    delete g.__opencli_xhr;
    delete g.window;
  });

  it('returns empty when __opencli_xhr stays empty past deadline', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.__opencli_xhr = [];
    g.window = g;
    const code = waitForCaptureJs(50);
    const promise = eval(code) as Promise<string>;
    await expect(promise).resolves.toBe('empty');
    delete g.__opencli_xhr;
    delete g.window;
  });

  it('resolves immediately when __opencli_xhr already has data', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.__opencli_xhr = [{ data: 'already here' }];
    g.window = g;
    const code = waitForCaptureJs(1000);
    await expect(eval(code) as Promise<string>).resolves.toBe('captured');
    delete g.__opencli_xhr;
    delete g.window;
  });
});

describe('waitForSelectorJs', () => {
  it('resolves "found" immediately when selector already present', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const fakeEl = { tagName: 'DIV' };
    g.document = { querySelector: (_: string) => fakeEl };
    const code = waitForSelectorJs('[data-testid="primaryColumn"]', 1000);
    await expect(eval(code) as Promise<string>).resolves.toBe('found');
    delete g.document;
  });

  it('resolves "found" when selector appears after DOM mutation', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    let mutationCallback!: () => void;
    g.MutationObserver = class {
      constructor(cb: () => void) { mutationCallback = cb; }
      observe() {}
      disconnect() {}
    };
    let calls = 0;
    g.document = {
      querySelector: (_: string) => (calls++ > 0 ? { tagName: 'DIV' } : null),
      body: {},
    };
    const code = waitForSelectorJs('#app', 1000);
    const promise = eval(code) as Promise<string>;
    mutationCallback();
    await expect(promise).resolves.toBe('found');
    delete g.document;
    delete g.MutationObserver;
  });

  it('rejects when selector never appears within timeout', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.MutationObserver = class {
      constructor(_cb: () => void) {}
      observe() {}
      disconnect() {}
    };
    g.document = { querySelector: (_: string) => null, body: {} };
    const code = waitForSelectorJs('#missing', 50);
    await expect(eval(code) as Promise<string>).rejects.toThrow('Selector not found: #missing');
    delete g.document;
    delete g.MutationObserver;
  });

  it('supports visible, hidden, attached, and detached states and pierces open Shadow DOM', async () => {
    const dom = new JSDOM('<div id="panel" style="display:none">Ready</div><x-host id="host"></x-host>', {
      runScripts: 'outside-only',
    });
    doms.push(dom);
    dom.window.Element.prototype.getBoundingClientRect = function (this: Element) {
      const st = (this as HTMLElement).style;
      if (st?.display === 'none' || st?.visibility === 'hidden') {
        return new dom.window.DOMRect(0, 0, 0, 0);
      }
      return new dom.window.DOMRect(0, 0, 80, 24);
    };

    const panel = dom.window.document.getElementById('panel')!;
    // Attached immediately even when display:none
    await expect(dom.window.eval(waitForSelectorJs('#panel', 200, { state: 'attached' }))).resolves.toBe('found');
    // Hidden immediately when display:none or absent
    await expect(dom.window.eval(waitForSelectorJs('#panel', 200, { state: 'hidden' }))).resolves.toBe('found');
    await expect(dom.window.eval(waitForSelectorJs('#nonexistent', 200, { state: 'hidden' }))).resolves.toBe('found');

    // Visible waits until display:none is cleared
    const visiblePromise = dom.window.eval(waitForSelectorJs('#panel', 500, { state: 'visible' })) as Promise<string>;
    setTimeout(() => { panel.style.display = 'block'; }, 30);
    await expect(visiblePromise).resolves.toBe('found');

    // Detached waits until element leaves DOM (display:none alone is still attached!)
    panel.style.display = 'none';
    await expect(dom.window.eval(waitForSelectorJs('#panel', 60, { state: 'detached' }))).rejects.toThrow(/detached/);
    const detachedPromise = dom.window.eval(waitForSelectorJs('#panel', 500, { state: 'detached' })) as Promise<string>;
    setTimeout(() => { panel.remove(); }, 30);
    await expect(detachedPromise).resolves.toBe('found');

    // Open Shadow DOM piercing + Playwright selector support
    const host = dom.window.document.getElementById('host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowWait = dom.window.eval(
      waitForSelectorJs('role=button[name="Shadow Action"]', 500, { state: 'visible' }),
    ) as Promise<string>;
    setTimeout(() => {
      shadow.innerHTML = '<button class="s-btn">Shadow Action</button>';
    }, 30);
    await expect(shadowWait).resolves.toBe('found');
  });
});
