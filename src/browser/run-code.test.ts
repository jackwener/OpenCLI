import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { BasePage } from './base-page.js';
import { runBrowserCode } from './run-code.js';
import { buildEvaluateExpression } from './utils.js';
import { ArgumentError, TimeoutError } from '../errors.js';
import type {
  BrowserCookie,
  BrowserDialogResult,
  BrowserEvaluateFunction,
  IPage,
  ScreenshotOptions,
} from '../types.js';

const doms: JSDOM[] = [];
afterEach(() => {
  for (const d of doms.splice(0)) d.window.close();
});

class RunCodeTestPage extends BasePage {
  readonly dom: JSDOM;
  dialogState: BrowserDialogResult = { open: false, dialog: null };

  constructor(html: string, initialUrl = 'https://app.example/edit') {
    super();
    this.dom = new JSDOM(html, { url: initialUrl, runScripts: 'dangerously' });
    doms.push(this.dom);
    this._lastUrl = initialUrl;
    this.dom.window.Element.prototype.getBoundingClientRect = function () {
      return new this.ownerDocument.defaultView!.DOMRect(10, 10, 100, 30);
    };
    this.dom.window.Element.prototype.scrollIntoView = function () {};
  }

  async goto(url: string): Promise<void> {
    this._lastUrl = url;
    this.dom.reconfigure({ url });
  }

  async evaluate<T = unknown>(js: string): Promise<T>;
  async evaluate<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;
  async evaluate(input: string | BrowserEvaluateFunction<unknown[], unknown>, ...args: unknown[]): Promise<unknown> {
    if (this.dialogState.open) {
      throw Object.assign(new Error('JavaScript dialog is open'), { code: 'javascript_dialog_open' });
    }
    return await this.dom.window.eval(buildEvaluateExpression(input, args));
  }

  async handleDialog(action: 'status' | 'accept' | 'dismiss' = 'status'): Promise<BrowserDialogResult> {
    if (action === 'status') return this.dialogState;
    const prev = this.dialogState.dialog;
    this.dialogState = { open: false, dialog: null };
    return { open: false, handled: action, dialog: prev };
  }

  async getCookies(): Promise<BrowserCookie[]> { return []; }
  async screenshot(_opts?: ScreenshotOptions): Promise<string> { return ''; }
  async tabs(): Promise<unknown[]> { return []; }
  async selectTab(): Promise<void> {}
}

describe('runBrowserCode', () => {
  it('supports async (page, arg) => { ... } function expressions with console capture and post-run changes', async () => {
    const page = new RunCodeTestPage(`
      <!DOCTYPE html>
      <html>
        <head><title>Draft Post</title></head>
        <body>
          <label for="title-in">Post Title</label>
          <input id="title-in" value="" />
          <button id="save-btn" type="button">Save</button>
        </body>
      </html>
    `);

    page.dom.window.document.getElementById('save-btn')!.addEventListener('click', () => {
      const val = (page.dom.window.document.getElementById('title-in') as HTMLInputElement).value;
      page.dom.window.document.title = `Saved: ${val}`;
      page.dom.reconfigure({ url: 'https://app.example/posts/42' });
    });

    const stdoutSpy = vi.spyOn(process.stdout, 'write');
    try {
      const res = await runBrowserCode(
        page,
        `async (page, arg) => {
          console.log('filling', arg.title);
          await page.getByLabel('Post Title').fill(arg.title);
          await page.getByRole('button', { name: 'Save', exact: true }).click();
          console.warn('done', { ok: true });
          return { savedTitle: await page.title() };
        };`,
        { arg: { title: 'Hello Playwright' } },
      );

      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(res).toEqual({
        result: { savedTitle: 'Saved: Hello Playwright' },
        logs: [
          { level: 'log', text: 'filling Hello Playwright' },
          { level: 'warn', text: 'done {"ok":true}' },
        ],
        changes: {
          url: 'https://app.example/posts/42',
          title: 'Saved: Hello Playwright',
          navigated: true,
          dialog: null,
        },
      });
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('supports top-level await bodies and single expressions without function wrappers', async () => {
    const page = new RunCodeTestPage(`
      <!DOCTYPE html>
      <html>
        <head><title>Initial</title></head>
        <body>
          <button id="btn" type="button">Save</button>
        </body>
      </html>
    `);
    page.dom.window.document.getElementById('btn')!.addEventListener('click', () => {
      page.dom.window.document.title = 'Updated Title';
    });

    const multi = await runBrowserCode(
      page,
      `await page.getByRole('button', { name: 'Save' }).click(); return await page.title();`,
    );
    expect(multi.result).toBe('Updated Title');
    expect(multi.changes).toEqual({
      url: 'https://app.example/edit',
      title: 'Updated Title',
      navigated: false,
      dialog: null,
    });

    const singleExpr = await runBrowserCode(page, `await page.title()`);
    expect(singleExpr.result).toBe('Updated Title');
  });

  it('reports an open JS dialog in changes.dialog without hanging on blocked Runtime.evaluate', async () => {
    const page = new RunCodeTestPage(`
      <html><head><title>Danger Zone</title></head><body><button>Delete</button></body></html>
    `);
    page.dom.window.document.querySelector('button')!.addEventListener('click', () => {
      page.dialogState = {
        open: true,
        dialog: {
          type: 'confirm',
          message: 'Delete permanently?',
          url: 'https://app.example/edit',
          openedAt: 1000,
        },
      };
    });

    const res = await runBrowserCode(page, `await page.getByRole('button', { name: 'Delete' }).click();`);
    expect(res.changes).toEqual({
      url: 'https://app.example/edit',
      title: '',
      navigated: false,
      dialog: {
        type: 'confirm',
        open: true,
        message: 'Delete permanently?',
      },
    });
  });

  it('enforces maxChars budget on both string and object results and reports truncated + totalChars', async () => {
    const page = new RunCodeTestPage('<html><head><title>Budget</title></head><body></body></html>');

    const strRes = await runBrowserCode(page, `return 'x'.repeat(500);`, { maxChars: 100 });
    expect(strRes.truncated).toBe(true);
    expect(strRes.totalChars).toBe(500);
    expect(typeof strRes.result).toBe('string');
    expect((strRes.result as string).length).toBe(100);

    const objRes = await runBrowserCode(
      page,
      `return { items: Array.from({ length: 50 }, (_, i) => ({ id: i, name: 'item-' + i })) };`,
      { maxChars: 80 },
    );
    expect(objRes.truncated).toBe(true);
    expect(objRes.totalChars).toBeGreaterThan(80);
    expect((objRes.result as string).length).toBe(80);
  });

  it('enforces timeoutMs with TimeoutError and rejects empty or invalid JS syntax with ArgumentError', async () => {
    const page = new RunCodeTestPage('<html><body></body></html>');

    await expect(runBrowserCode(page, '   ')).rejects.toBeInstanceOf(ArgumentError);
    await expect(runBrowserCode(page, 'async (page) => { const = ; }')).rejects.toBeInstanceOf(ArgumentError);

    await expect(
      runBrowserCode(page, `await new Promise((r) => setTimeout(r, 500));`, { timeoutMs: 25 }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it('supports lightweight mock IPage objects that do not inherit from BasePage', async () => {
    const minimalMock: IPage = {
      goto: vi.fn(),
      evaluate: vi.fn().mockResolvedValue('Minimal Title'),
      fetchJson: vi.fn(),
      getCookies: vi.fn().mockResolvedValue([]),
      snapshot: vi.fn(),
      click: vi.fn(),
      typeText: vi.fn(),
      fillText: vi.fn(),
      pressKey: vi.fn(),
      scrollTo: vi.fn(),
      getFormState: vi.fn(),
      wait: vi.fn(),
      sleep: vi.fn(),
      tabs: vi.fn().mockResolvedValue([]),
      selectTab: vi.fn(),
      networkRequests: vi.fn().mockResolvedValue([]),
      consoleMessages: vi.fn().mockResolvedValue([]),
      scroll: vi.fn(),
      autoScroll: vi.fn(),
      installInterceptor: vi.fn(),
      getInterceptedRequests: vi.fn().mockResolvedValue([]),
      waitForCapture: vi.fn(),
      screenshot: vi.fn().mockResolvedValue(''),
    };

    const out = await runBrowserCode(minimalMock, `async (page) => {
      const loc = page.getByRole('button', { name: 'Go' });
      console.info('steps:', loc.steps.length);
      return await page.title();
    }`);

    expect(out.result).toBe('Minimal Title');
    expect(out.logs).toEqual([{ level: 'info', text: 'steps: 1' }]);
  });

  it('preserves shared non-circular references while still marking true cycles as [Circular]', async () => {
    const page = new RunCodeTestPage('<html><head><title>Refs</title></head><body></body></html>');

    const dag = await runBrowserCode(
      page,
      `const tag = { name: 'news' };
       console.log({ a: tag, b: tag });
       return [{ tag }, { tag }];`,
    );
    expect(dag.result).toEqual([{ tag: { name: 'news' } }, { tag: { name: 'news' } }]);
    expect(dag.logs).toEqual([{ level: 'log', text: '{"a":{"name":"news"},"b":{"name":"news"}}' }]);

    const cyc = await runBrowserCode(
      page,
      `const node = { id: 1 };
       node.self = node;
       console.log(node);
       return node;`,
    );
    expect(cyc.result).toEqual({ id: 1, self: '[Circular]' });
    expect(cyc.logs).toEqual([{ level: 'log', text: '{"id":1,"self":"[Circular]"}' }]);
  });
});
