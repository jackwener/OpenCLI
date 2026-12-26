import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const { sendCommandMock, sendCommandFullMock } = vi.hoisted(() => ({
  sendCommandMock: vi.fn(),
  sendCommandFullMock: vi.fn(),
}));

const { MockWebSocket } = vi.hoisted(() => {
  class MockWebSocket {
    static OPEN = 1;
    static lastInstance: MockWebSocket | undefined;
    readyState = 1;
    private handlers = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(_url: string) {
      MockWebSocket.lastInstance = this;
      queueMicrotask(() => this.emit('open'));
    }
    on(event: string, handler: (...args: unknown[]) => void): void {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
    }
    send(_msg: string): void {}
    close(): void { this.readyState = 3; }
    emit(event: string, ...args: unknown[]): void {
      for (const h of this.handlers.get(event) ?? []) h(...args);
    }
  }
  return { MockWebSocket };
});

vi.mock('./daemon-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./daemon-client.js')>();
  return {
    ...actual,
    sendCommand: sendCommandMock,
    sendCommandFull: sendCommandFullMock,
  };
});

vi.mock('ws', () => ({
  WebSocket: MockWebSocket,
}));

import { BasePage } from './base-page.js';
import { CDPBridge } from './cdp.js';
import { BrowserCommandError } from './daemon-client.js';
import { Page } from './page.js';
import { runBrowserCode } from './run-code.js';
import { TargetError } from './target-errors.js';
import { buildEvaluateExpression } from './utils.js';
import { ArgumentError, CliError } from '../errors.js';
import type { BrowserCookie, BrowserEvaluateFunction, ScreenshotOptions } from '../types.js';

const domInstances: JSDOM[] = [];

afterEach(() => {
  for (const dom of domInstances.splice(0)) {
    dom.window.close();
  }
  vi.unstubAllEnvs();
});

function installLayoutRects(win: JSDOM['window']): void {
  win.Element.prototype.getBoundingClientRect = function (this: Element) {
    const el = this as HTMLElement;
    const tag = el.tagName?.toLowerCase();
    if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'file' && el.hasAttribute('data-hidden-file')) {
      return new win.DOMRect(0, 0, 0, 0);
    }
    if (
      el.hasAttribute('hidden')
      || el.style?.display === 'none'
      || el.style?.visibility === 'hidden'
      || el.closest('[hidden], [style*="display:none"], [style*="display: none"]')
    ) {
      return new win.DOMRect(0, 0, 0, 0);
    }
    const x = Number(el.getAttribute('data-x') ?? 20);
    const y = Number(el.getAttribute('data-y') ?? 40);
    const w = Number(el.getAttribute('data-w') ?? 120);
    const h = Number(el.getAttribute('data-h') ?? 36);
    return new win.DOMRect(x, y, w, h);
  };
  if (!win.Element.prototype.scrollIntoView) {
    win.Element.prototype.scrollIntoView = function () {};
  }
}

class JsdomPage extends BasePage {
  readonly dom: JSDOM;
  uploadedFiles: Array<{ files: string[]; selector?: string }> = [];
  frameDoms: Array<{ frameId: string; url: string; name: string; dom: JSDOM }> = [];
  cdp?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;

  constructor(html: string, url = 'https://app.example/form') {
    super();
    this.dom = new JSDOM(html, { url, runScripts: 'dangerously' });
    domInstances.push(this.dom);
    this._lastUrl = url;
    installLayoutRects(this.dom.window);
  }

  async goto(url: string): Promise<void> {
    this._lastUrl = url;
  }

  async evaluate<T = unknown>(js: string): Promise<T>;
  async evaluate<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;
  async evaluate(input: string | BrowserEvaluateFunction<unknown[], unknown>, ...args: unknown[]): Promise<unknown> {
    const expr = buildEvaluateExpression(input, args);
    return await this.dom.window.eval(expr);
  }

  async setFileInput(files: string[], selector?: string): Promise<void> {
    this.uploadedFiles.push({ files, selector });
  }

  async frames(): Promise<Array<{ index: number; frameId: string; url: string; name: string }>> {
    return this.frameDoms.map((f, index) => ({
      index,
      frameId: f.frameId,
      url: f.url,
      name: f.name,
    }));
  }

  async evaluateInFrame<T = unknown>(
    input: string | BrowserEvaluateFunction<any[], any>,
    frameIndex: number,
    ...args: unknown[]
  ): Promise<T> {
    const target = this.frameDoms[frameIndex];
    if (!target) throw new CliError('frame_out_of_range', `Frame ${frameIndex} out of range`);
    const expr = buildEvaluateExpression(input, args);
    return (await target.dom.window.eval(expr)) as T;
  }

  async getCookies(): Promise<BrowserCookie[]> { return []; }
  async screenshot(_options?: ScreenshotOptions): Promise<string> { return ''; }
  async tabs(): Promise<unknown[]> { return []; }
  async selectTab(): Promise<void> {}
}

describe('Locator & FrameLocator against real JSDOM DOM + Shadow DOM', () => {
  it('supports all factory methods, chaining, filter({ hasText, hasNotText, has }), first/last/nth, and reads', async () => {
    const page = new JsdomPage(`
      <!DOCTYPE html>
      <html>
        <head><title>Checkout</title></head>
        <body>
          <h1>Order Summary</h1>
          <h2>Shipping Details</h2>
          <div class="card" data-testid="tier-free">
            <span class="badge">Free Plan</span>
            <button type="button">Select</button>
          </div>
          <div class="card" data-testid="tier-pro">
            <span class="badge">Pro Plan</span>
            <span class="status">Recommended</span>
            <button type="button" data-plan="pro">Select</button>
          </div>
          <div class="card" data-testid="tier-draft">
            <span class="badge">Pro Draft</span>
            <button type="button" disabled>Select</button>
          </div>

          <form id="profile-form">
            <label for="email-input">Work Email</label>
            <input id="email-input" type="email" placeholder="you@company.com" value="old@company.com" />

            <input id="search-box" placeholder="Search invoices..." />
            <img id="avatar" alt="User Avatar" src="/a.png" />
            <button id="help-btn" title="Open Help Center" type="button">?</button>
          </form>
        </body>
      </html>
    `);

    // getByRole with level
    expect(await page.getByRole('heading', { level: 2 }).textContent()).toBe('Shipping Details');

    // getByLabel / inputValue / fill / clear
    const email = page.getByLabel('Work Email');
    expect(await email.inputValue()).toBe('old@company.com');
    await email.fill('alice@company.com');
    expect(await email.inputValue()).toBe('alice@company.com');
    await email.clear();
    expect(await email.inputValue()).toBe('');

    // getByPlaceholder / type / pressSequentially
    const search = page.getByPlaceholder(/search invoices/i);
    await search.pressSequentially('INV-42', { delay: 1 });
    expect(await search.inputValue()).toBe('INV-42');

    // getByAltText & getAttribute
    expect(await page.getByAltText('User Avatar').getAttribute('src')).toBe('/a.png');
    expect(await page.getByAltText('User Avatar').getAttribute('data-missing')).toBeNull();

    // getByTitle
    expect(await page.getByTitle('Open Help Center').textContent()).toBe('?');

    // getByTestId (string & RegExp) + count + all + allTextContents + allInnerTexts
    expect(await page.getByTestId(/^tier-/).count()).toBe(3);
    const cards = await page.locator('.card').all();
    expect(cards).toHaveLength(3);
    expect(await cards[0].locator('.badge').textContent()).toBe('Free Plan');
    expect(await page.locator('.card >> .badge').allTextContents()).toEqual([
      'Free Plan',
      'Pro Plan',
      'Pro Draft',
    ]);
    expect(await page.locator('.card >> .badge').allInnerTexts()).toEqual([
      'Free Plan',
      'Pro Plan',
      'Pro Draft',
    ]);
    expect(await page.locator('.card').first().getAttribute('data-testid')).toBe('tier-free');
    expect(await page.locator('.card').last().getAttribute('data-testid')).toBe('tier-draft');

    // Chained filter({ hasText, hasNotText, has }) + click
    let selectedPlan = '';
    page.dom.window.document.querySelector('[data-plan="pro"]')!.addEventListener('click', () => {
      selectedPlan = 'pro';
    });

    const proCard = page
      .locator('.card', { hasText: 'Pro' })
      .filter({ hasNotText: 'Draft', has: page.getByText('Recommended', { exact: true }) });
    expect(await proCard.count()).toBe(1);
    expect(await proCard.innerHTML()).toContain('Recommended');
    await proCard.getByRole('button', { name: 'Select', exact: true }).click();
    expect(selectedPlan).toBe('pro');
  });

  it('handles check/uncheck/isChecked, isEnabled/isDisabled, isVisible/isHidden, selectOption, setInputFiles, and boundingBox', async () => {
    const page = new JsdomPage(`
      <div>
        <label><input id="tos" type="checkbox" /> Agree to Terms</label>
        <input id="plan-a" type="radio" name="plan" checked />
        <button id="disabled-btn" disabled>Unavailable</button>
        <div id="hidden-banner" style="display: none">Secret</div>
        <select id="country">
          <option value="us">United States</option>
          <option value="jp">Japan</option>
          <option value="de">Germany</option>
        </select>
        <select id="tags" multiple>
          <option value="a">Alpha</option>
          <option value="b">Beta</option>
          <option value="c">Gamma</option>
        </select>
        <input id="single-upload" type="file" data-hidden-file />
        <input id="multi-upload" type="file" multiple data-hidden-file />
        <button id="box-btn" data-x="15" data-y="25" data-w="80" data-h="40">Box</button>
      </div>
    `);

    const tos = page.getByLabel('Agree to Terms');
    expect(await tos.isChecked()).toBe(false);
    await tos.check();
    expect(await tos.isChecked()).toBe(true);
    // Idempotent check
    await tos.check();
    expect(await tos.isChecked()).toBe(true);
    await tos.uncheck();
    expect(await tos.isChecked()).toBe(false);

    // Unchecking a radio button throws TargetError('not_checkable')
    await expect(page.locator('#plan-a').uncheck()).rejects.toMatchObject({
      code: 'not_checkable',
    });

    expect(await page.locator('#disabled-btn').isDisabled()).toBe(true);
    expect(await page.locator('#disabled-btn').isEnabled()).toBe(false);
    expect(await page.locator('#box-btn').isEnabled()).toBe(true);

    expect(await page.locator('#hidden-banner').isVisible()).toBe(false);
    expect(await page.locator('#hidden-banner').isHidden()).toBe(true);
    expect(await page.locator('#box-btn').isVisible()).toBe(true);
    expect(await page.locator('#missing-node').isVisible()).toBe(false);

    // selectOption by value, label, index, and multi-select
    expect(await page.locator('#country').selectOption('Japan')).toEqual(['jp']);
    expect(await page.locator('#country').inputValue()).toBe('jp');
    expect(await page.locator('#country').selectOption({ index: 2 })).toEqual(['de']);
    expect(await page.locator('#tags').selectOption([{ value: 'a' }, { label: 'Gamma' }])).toEqual(['a', 'c']);

    // setInputFiles works even on visually hidden 0x0 file inputs and enforces `multiple`
    await page.locator('#single-upload').setInputFiles('/tmp/a.pdf');
    expect(page.uploadedFiles).toHaveLength(1);
    expect(page.uploadedFiles[0].files).toEqual(['/tmp/a.pdf']);

    await expect(
      page.locator('#single-upload').setInputFiles(['/tmp/a.pdf', '/tmp/b.pdf']),
    ).rejects.toMatchObject({ code: 'not_file_input' });

    await page.locator('#multi-upload').setInputFiles(['/tmp/a.pdf', '/tmp/b.pdf']);
    expect(page.uploadedFiles).toHaveLength(2);
    expect(page.uploadedFiles[1].files).toEqual(['/tmp/a.pdf', '/tmp/b.pdf']);

    // boundingBox
    expect(await page.locator('#box-btn').boundingBox()).toEqual({
      x: 15,
      y: 25,
      width: 80,
      height: 40,
    });
    expect(await page.locator('#hidden-banner').boundingBox()).toBeNull();
  });

  it('auto-waits in waitFor() across visible/hidden/attached/detached transitions and fails with locator_timeout', async () => {
    const page = new JsdomPage(`
      <div id="root">
        <div id="spinner">Loading...</div>
      </div>
    `);

    setTimeout(() => {
      const doc = page.dom.window.document;
      const btn = doc.createElement('button');
      btn.id = 'ready-btn';
      btn.textContent = 'Continue';
      doc.getElementById('root')!.appendChild(btn);

      const spinner = doc.getElementById('spinner')!;
      spinner.style.display = 'none';
    }, 35);

    await page.getByRole('button', { name: 'Continue' }).waitFor({ state: 'visible', timeout: 1000 });
    await page.locator('#spinner').waitFor({ state: 'hidden', timeout: 1000 });

    setTimeout(() => {
      page.dom.window.document.getElementById('spinner')?.remove();
    }, 25);
    await page.locator('#spinner').waitFor({ state: 'detached', timeout: 1000 });

    await expect(
      page.getByRole('button', { name: 'Never Renders' }).waitFor({ state: 'visible', timeout: 60 }),
    ).rejects.toMatchObject({
      name: 'TargetError',
      code: 'locator_timeout',
    });
  });

  it('pierces open Shadow DOM, same-origin FrameLocator, and cross-origin FrameLocator', async () => {
    const page = new JsdomPage(`
      <div>
        <div id="shadow-host"></div>
        <iframe id="same-frame" data-x="100" data-y="200" data-w="300" data-h="200"></iframe>
      </div>
    `);

    // Attach open shadow root
    const host = page.dom.window.document.getElementById('shadow-host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<button id="shadow-save">Shadow Save</button>`;
    let shadowClicked = false;
    shadow.getElementById('shadow-save')!.addEventListener('click', () => {
      shadowClicked = true;
    });

    await page.getByRole('button', { name: 'Shadow Save' }).click();
    expect(shadowClicked).toBe(true);

    // Populate same-origin iframe
    const sameFrame = page.dom.window.document.getElementById('same-frame') as HTMLIFrameElement;
    const frameDoc = sameFrame.contentDocument!;
    installLayoutRects(sameFrame.contentWindow as unknown as JSDOM['window']);
    frameDoc.body.innerHTML = `<input id="card-num" placeholder="Card Number" /><button id="pay">Pay $10</button>`;
    let framePaid = false;
    frameDoc.getElementById('pay')!.addEventListener('click', () => {
      framePaid = true;
    });

    const fl = page.frameLocator('#same-frame');
    await fl.getByPlaceholder('Card Number').fill('4242');
    expect((frameDoc.getElementById('card-num') as HTMLInputElement).value).toBe('4242');
    await fl.getByRole('button', { name: 'Pay $10' }).click();
    expect(framePaid).toBe(true);

    // Cross-origin frameLocator(0)
    const crossDom = new JSDOM(`<button id="cross-btn">Authorize</button>`, {
      url: 'https://payments.example/frame',
      runScripts: 'dangerously',
    });
    domInstances.push(crossDom);
    installLayoutRects(crossDom.window);
    let crossClicked = false;
    crossDom.window.document.getElementById('cross-btn')!.addEventListener('click', () => {
      crossClicked = true;
    });
    page.frameDoms.push({
      frameId: 'oopif-1',
      url: 'https://payments.example/frame',
      name: 'payments',
      dom: crossDom,
    });

    expect(await page.frameLocator(0).getByRole('button', { name: 'Authorize' }).textContent()).toBe('Authorize');
    await page.frameLocator(0).getByRole('button', { name: 'Authorize' }).click();
    expect(crossClicked).toBe(true);
  });

  it('scopes locator.ariaSnapshot() to arbitrary CSS containers via backendNodeId subtree extraction', async () => {
    const page = new JsdomPage(`
      <main>
        <div id="nav-box"><a href="/home">Home</a></div>
        <div id="dialog-box"><button>Confirm Delete</button></div>
      </main>
    `);

    page.cdp = vi.fn(async (method: string) => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelectorAll') return { nodeIds: [42] };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 500 } };
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3'], backendDOMNodeId: 100 },
            { nodeId: '2', role: { value: 'link' }, name: { value: 'Home' }, backendDOMNodeId: 200 },
            // Container #dialog-box is ignored in AX tree, bridging to button child '4'
            { nodeId: '3', ignored: true, role: { value: 'generic' }, childIds: ['4'], backendDOMNodeId: 500 },
            { nodeId: '4', role: { value: 'button' }, name: { value: 'Confirm Delete' }, backendDOMNodeId: 501 },
          ],
        };
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'root', url: 'https://app.example/form' } } };
      }
      return {};
    });

    const snap = await page.locator('#dialog-box').ariaSnapshot();
    expect(snap).toContain('button "Confirm Delete"');
    expect(snap).not.toContain('Home');
  });

  it('validates invalid arguments on getByRef, nth, and locator', () => {
    const page = new JsdomPage('<div></div>');
    expect(() => page.getByRef('.not-a-ref')).toThrow(ArgumentError);
    expect(() => page.locator('   ')).toThrow(ArgumentError);
    expect(() => page.locator('div').nth(1.5)).toThrow(ArgumentError);
    expect(() => page.frameLocator(-1)).toThrow(ArgumentError);
  });

  it('resolves instant queries (count, isVisible, isHidden, all, allTextContents, allInnerTexts) across cross-process --source ax refs', async () => {
    const html = `
      <!DOCTYPE html>
      <html>
        <body>
          <button id="pub-btn">Publish Article</button>
          <button id="hidden-btn" hidden>Hidden Draft</button>
        </body>
      </html>
    `;
    const page1 = new JsdomPage(html);
    const pubBtn = page1.dom.window.document.getElementById('pub-btn')!;
    const hiddenBtn = page1.dom.window.document.getElementById('hidden-btn')!;

    const attachAxCdp = (p: JsdomPage) => {
      p.cdp = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Editor' }, childIds: ['2', '3'] },
              { nodeId: '2', role: { value: 'button' }, name: { value: 'Publish Article' }, backendDOMNodeId: 101 },
              { nodeId: '3', role: { value: 'button' }, name: { value: 'Hidden Draft' }, backendDOMNodeId: 102 },
            ],
          };
        }
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'root', url: 'https://app.example/form' } } };
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression ?? '');
          return { result: { value: p.dom.window.eval(expr) } };
        }
        if (method === 'DOM.resolveNode') {
          if (params?.backendNodeId === 101) return { object: { objectId: 'obj-101' } };
          if (params?.backendNodeId === 102) return { object: { objectId: 'obj-102' } };
        }
        if (method === 'Runtime.callFunctionOn') {
          const targetEl = params?.objectId === 'obj-101' ? pubBtn : hiddenBtn;
          const fnDecl = String(params?.functionDeclaration ?? '');
          const fn = p.dom.window.eval(`(${fnDecl})`) as () => unknown;
          return { result: { value: fn.call(targetEl) } };
        }
        return {};
      });
    };

    attachAxCdp(page1);
    const snap = await page1.snapshot({ source: 'ax', interactiveOnly: true });
    expect(String(snap)).toContain('[1]button "Publish Article"');

    // Simulate a second CLI process (`page2`) sharing the same live in-page window (no in-memory `_axRefs`, no `__opencli_ref_identity`)
    const page2 = new JsdomPage('<div></div>');
    (page2 as unknown as { dom: JSDOM }).dom = page1.dom;
    attachAxCdp(page2);
    expect((page1.dom.window as unknown as Record<string, unknown>).__opencli_ref_identity).toBeUndefined();

    const ref1 = page2.getByRef('e1');
    expect(await ref1.count()).toBe(1);
    expect(await ref1.isVisible()).toBe(true);
    expect(await ref1.isHidden()).toBe(false);
    expect(await ref1.allTextContents()).toEqual(['Publish Article']);
    expect(await ref1.allInnerTexts()).toEqual(['Publish Article']);

    const items = await ref1.all();
    expect(items).toHaveLength(1);
    expect(await items[0].textContent()).toBe('Publish Article');
    expect(await ref1.nth(1).count()).toBe(0);

    const ref2 = page2.getByRef('ax2');
    expect(await ref2.count()).toBe(1);
    expect(await ref2.isVisible()).toBe(false);
    expect(await ref2.isHidden()).toBe(true);
  });
});

describe('Locator routing on Page (Extension Bridge) & CDPPage (Direct CDP)', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
  });

  it('reports hidden run-code clicks without retrying or falling back to the DOM', async () => {
    const page = new Page('a');
    sendCommandMock.mockImplementation(async action => {
      if (action === 'interact') throw new BrowserCommandError('Hidden page', 'native_input_hidden');
      return null;
    });
    await expect(runBrowserCode(page, "async (page) => { await page.locator('#b').click() }")).rejects.toMatchObject({
      code: 'COMMAND_EXEC', message: 'Hidden page', hint: expect.stringContaining('opencli browser tab select <page>'),
    });
    const actions = sendCommandMock.mock.calls.map(([action]) => action);
    expect(actions.slice(actions.indexOf('interact'))).toEqual(['interact']);
  });

  it('dispatches atomic interact on Page, tracks pageMeta.url, and maps BrowserCommandError to TargetError', async () => {
    const page = new Page('session-1');

    sendCommandMock.mockResolvedValueOnce({
      clicked: true,
      matches_n: 1,
      match_level: 'exact',
      click_method: 'cdp',
      pageMeta: { url: 'https://example.com/saved', title: 'Saved', dialog: null },
    });

    await page
      .locator('form#settings')
      .getByRole('button', { name: /save/i, exact: true })
      .first()
      .click({ timeout: 5000 });

    expect(sendCommandMock).toHaveBeenCalledExactlyOnceWith('interact', expect.objectContaining({
      op: 'click',
      timeoutMs: 5000,
      locator: {
        chain: [
          { css: 'form#settings' },
          { role: 'button', nameRegex: { source: 'save', flags: 'i' }, exact: true, nth: 0 },
        ],
      },
    }));
    expect(page.url()).toBe('https://example.com/saved');

    // Structured error mapping from BrowserCommandError -> TargetError
    sendCommandMock.mockRejectedValueOnce(
      new BrowserCommandError('Matched 2 buttons', 'semantic_ambiguous', 'Use --nth'),
    );
    const err = await page.getByRole('button', { name: 'Delete' }).click().catch((e) => e);
    expect(err).toBeInstanceOf(TargetError);
    expect((err as TargetError).code).toBe('semantic_ambiguous');
  });

  it('falls back cleanly when older extension replies Unknown action: interact', async () => {
    const page = new Page('legacy-ext');
    sendCommandMock
      // 1. interact -> unsupported
      .mockRejectedValueOnce(new Error('Unknown action: interact'))
      // 2. _waitAndResolveInPage -> resolved
      .mockResolvedValueOnce({
        ok: true,
        state: 'visible',
        matches_n: 1,
        match_level: 'exact',
        rect: { x: 40, y: 50, left: 10, top: 35, w: 60, h: 30 },
        tag: 'button',
        visible: true,
      })
      // 3. boundingRectResolvedJs
      .mockResolvedValueOnce({ x: 40, y: 50, w: 60, h: 30, visible: true, hit: 'target' })
      // 4. assertNativeInputVisible
      .mockResolvedValueOnce('visible')
      // 5..7. CDP mouseMoved, mousePressed, mouseReleased
      .mockResolvedValue({});

    await page.getByRole('button', { name: 'Save' }).click();
    expect(sendCommandMock.mock.calls[0]?.[0]).toBe('interact');
    expect(sendCommandMock).toHaveBeenCalledWith('cdp', expect.objectContaining({
      cdpMethod: 'Input.dispatchMouseEvent',
    }));
  });

  it('executes Locator actions via Direct CDP on CDPPage', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('document.visibilityState')) {
          return { result: { value: 'visible' } };
        }
        if (expr.includes('WAIT_STATE')) {
          return {
            result: {
              value: {
                ok: true,
                state: 'visible',
                matches_n: 1,
                match_level: 'exact',
                rect: { x: 100, y: 200, left: 50, top: 185, w: 100, h: 30 },
                tag: 'input',
                visible: true,
              },
            },
          };
        }
        if (expr.includes('nearestContentEditableHost')) {
          return { result: { value: { ok: true, mode: 'input' } } };
        }
        if (expr.includes('actual ===')) {
          return { result: { value: { ok: true, actual: 'hello cdp', expected: 'hello cdp', length: 9, mode: 'input' } } };
        }
      }
      return {};
    });

    const cdpPage = await bridge.connect();
    send.mockClear();

    await cdpPage.getByPlaceholder!('Search').fill('hello cdp');

    expect(send).toHaveBeenCalledWith('Input.insertText', { text: 'hello cdp' });
    await bridge.close();
  });

  it('requires positive confirmation receipts on all extension interact verbs without DOM replay', async () => {
    const page = new Page('receipt-check');
    const loc = page.locator('#target');

    const cases: Array<{
      label: string;
      run: () => Promise<unknown>;
      badReplies: unknown[];
      goodReply: unknown;
      expectedResult?: unknown;
    }> = [
      {
        label: 'dblclick',
        run: () => loc.dblclick(),
        badReplies: [null, {}, { clicked: true, matches_n: 2, match_level: 'exact', click_method: 'cdp' }, { clicked: true, matches_n: 1, match_level: 'exact' }],
        goodReply: { clicked: true, matches_n: 1, match_level: 'exact', click_method: 'cdp' },
      },
      {
        label: 'hover',
        run: () => loc.hover(),
        badReplies: [null, {}, { hovered: false, matches_n: 1 }, { hovered: true, matches_n: 2 }],
        goodReply: { hovered: true, matches_n: 1 },
      },
      {
        label: 'focus',
        run: () => loc.focus(),
        badReplies: [null, {}, { focused: true }],
        goodReply: { focused: true, matches_n: 1 },
      },
      {
        label: 'fill',
        run: () => loc.fill('abc'),
        badReplies: [null, {}, { filled: false, matches_n: 1 }, { filled: true, matches_n: 0 }],
        goodReply: { filled: true, matches_n: 1 },
      },
      {
        label: 'press',
        run: () => loc.press('Enter'),
        badReplies: [null, {}, { pressed: false }],
        goodReply: { pressed: true },
      },
      {
        label: 'pressSequentially',
        run: () => loc.pressSequentially('hi'),
        badReplies: [null, {}, { typed: true }, { typed: false, matches_n: 1 }],
        goodReply: { typed: true, matches_n: 1 },
      },
      {
        label: 'check',
        run: () => loc.check(),
        badReplies: [null, {}, { checked: false, matches_n: 1 }, { checked: true, matches_n: 2 }],
        goodReply: { checked: true, matches_n: 1 },
      },
      {
        label: 'uncheck',
        run: () => loc.uncheck(),
        badReplies: [null, {}, { checked: true, matches_n: 1 }],
        goodReply: { checked: false, matches_n: 1 },
      },
      {
        label: 'selectOption',
        run: () => loc.selectOption('pro'),
        badReplies: [null, {}, { values: ['pro'] }, { selected: 'pro', matches_n: 1 }],
        goodReply: { values: ['pro'], selected: ['pro'], matches_n: 1 },
        expectedResult: ['pro'],
      },
      {
        label: 'waitFor',
        run: () => loc.waitFor({ state: 'visible' }),
        badReplies: [null, {}, { waited: false }],
        goodReply: { waited: true, state: 'visible', matches_n: 1 },
      },
    ];

    for (const c of cases) {
      for (const bad of c.badReplies) {
        sendCommandMock.mockReset().mockResolvedValueOnce(bad);
        await expect(c.run(), `${c.label} should reject malformed receipt ${JSON.stringify(bad)}`).rejects.toMatchObject({
          code: 'command_result_unknown',
        });
        expect(sendCommandMock).toHaveBeenCalledTimes(1);
      }

      sendCommandMock.mockReset().mockResolvedValueOnce(c.goodReply);
      const out = await c.run();
      if (c.expectedResult !== undefined) {
        expect(out).toEqual(c.expectedResult);
      }
      expect(sendCommandMock).toHaveBeenCalledTimes(1);
    }
  });

  it('routes case-insensitive exact selectors (text="sign in"i and :text-is("sign in"i)) on Page through locator-engine.ts instead of extension interact', async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body><button id="signin">Sign In</button><button id="other">Sign In With SSO</button></body></html>`,
      { url: 'https://app.example/login', runScripts: 'dangerously' },
    );
    domInstances.push(dom);
    installLayoutRects(dom.window);

    let clicks = 0;
    dom.window.document.getElementById('signin')!.addEventListener('click', () => {
      clicks++;
    });

    const page = new Page('case-insensitive-exact');
    sendCommandMock.mockImplementation(async (action: string, params?: Record<string, unknown>) => {
      if (action === 'exec') {
        return await dom.window.eval(String(params?.code ?? ''));
      }
      if (action === 'cdp') {
        throw new Error('Unknown action: cdp');
      }
      throw new Error(`Unexpected daemon action: ${action}`);
    });

    await page.locator('text="sign in"i').click();
    expect(clicks).toBe(1);
    expect(sendCommandMock).not.toHaveBeenCalledWith('interact', expect.anything());

    await page.locator('button:text-is("sign in"i)').click();
    expect(clicks).toBe(2);
    expect(sendCommandMock).not.toHaveBeenCalledWith('interact', expect.anything());
  });
});
