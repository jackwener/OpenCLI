import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
      const handlers = this.handlers.get(event) ?? [];
      handlers.push(handler);
      this.handlers.set(event, handlers);
    }

    send(_message: string): void {}

    close(): void {
      this.readyState = 3;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(...args);
      }
    }
  }

  return { MockWebSocket };
});

vi.mock('ws', () => ({
  WebSocket: MockWebSocket,
}));

import { CDPBridge, CDP_REQUEST_BODY_CAPTURE_LIMIT } from './cdp.js';

it('reports a direct CDP timeout as uncertain once a command was sent', async () => {
  const bridge = new CDPBridge();
  const init = vi.spyOn(bridge, 'send').mockResolvedValue({});
  await bridge.connect({ cdpEndpoint: 'ws://127.0.0.1:9222/devtools/page/1' });
  init.mockRestore();
  try {
    await expect(bridge.send('Runtime.evaluate', { expression: '1' }, 5)).rejects.toMatchObject({ code: 'cdp_timeout' });
  } finally {
    await bridge.close();
  }
});

describe('CDPBridge cookies', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  it('filters cookies by actual domain match instead of substring match', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({
      cookies: [
        { name: 'good', value: '1', domain: '.example.com' },
        { name: 'exact', value: '2', domain: 'example.com' },
        { name: 'child', value: '4', domain: 'account.example.com' },
        { name: 'bad', value: '3', domain: 'notexample.com' },
      ],
    });

    const page = await bridge.connect();
    const cookies = await page.getCookies({ domain: 'example.com' });

    expect(bridge.send).toHaveBeenCalledWith('Storage.getCookies', {});
    expect(cookies).toEqual([
      { name: 'good', value: '1', domain: '.example.com' },
      { name: 'exact', value: '2', domain: 'example.com' },
      { name: 'child', value: '4', domain: 'account.example.com' },
    ]);
  });

  it('does not query storage without a scope', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({ cookies: [] });
    const page = await bridge.connect();
    await expect(page.getCookies()).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(bridge.send).not.toHaveBeenCalledWith('Storage.getCookies', expect.anything());
    await bridge.close();
  });

  it.each([{}, { cookies: null }, { cookies: [null] }])('rejects malformed cookie responses %j', async result => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue(result);
    const page = await bridge.connect();
    await expect(page.getCookies({ domain: 'example.com' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    await bridge.close();
  });

  it('matches Chrome domain filtering rather than URL applicability', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({ cookies: [
      { name: 'parent', value: '1', domain: '.example.com' },
      { name: 'exact', value: '2', domain: 'account.example.com' },
      { name: 'child', value: '3', domain: 'secure.account.example.com' },
    ] });
    const page = await bridge.connect();
    expect((await page.getCookies({ domain: 'account.example.com' })).map(c => c.name)).toEqual(['exact', 'child']);
    await bridge.close();
  });

  it('retains URL/path scoping for URL cookie queries', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({ cookies: [] });
    const page = await bridge.connect();
    await page.getCookies({ url: 'https://example.com/account' });
    expect(bridge.send).toHaveBeenCalledWith('Network.getCookies', { urls: ['https://example.com/account'] });
    await bridge.close();
  });

  it('exposes native input helpers on direct CDP pages', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockResolvedValue({ result: { value: 'visible' } });

    const page = await bridge.connect();
    send.mockClear();

    expect(page.nativeType).toBeTypeOf('function');
    expect(page.nativeKeyPress).toBeTypeOf('function');
    expect(page.nativeClick).toBeTypeOf('function');
    expect(page.handleJavaScriptDialog).toBeTypeOf('function');
    expect(page.cdp).toBeTypeOf('function');

    await page.nativeType!('hello');
    await page.nativeKeyPress!('a', ['Ctrl']);
    await page.nativeClick!(10, 20);
    await page.handleJavaScriptDialog!(true, 'ok');
    await page.cdp!('Page.getLayoutMetrics', {});

    expect(send.mock.calls.filter(([method]) => method !== 'Runtime.evaluate')).toEqual([
      ['Input.insertText', { text: 'hello' }],
      ['Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 }],
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 20 }],
      ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 }],
      ['Input.dispatchMouseEvent', { type: 'mouseReleased', x: 10, y: 20, button: 'left', clickCount: 1 }],
      ['Page.handleJavaScriptDialog', { accept: true, promptText: 'ok' }],
      ['Page.getLayoutMetrics', {}],
    ]);
  });

  it('dispatches native Enter with keyCode 13, code and keypress text (#2751)', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockResolvedValue({ result: { value: 'visible' } });

    const page = await bridge.connect();
    send.mockClear();

    await page.pressKey('Enter');

    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0 };
    expect(send.mock.calls.filter(([method]) => method === 'Input.dispatchKeyEvent')).toEqual([
      ['Input.dispatchKeyEvent', { type: 'keyDown', ...enter, text: '\r', unmodifiedText: '\r' }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', ...enter }],
    ]);
    await bridge.close();
  });

  it.each(['hidden', 'prerender', undefined])('blocks native input when visibility is %s', async visibility => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockResolvedValue({ result: { value: visibility } });
    const page = await bridge.connect();
    send.mockClear();
    await expect(page.nativeClick!(10, 20)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    await expect(page.nativeKeyPress!('Enter')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    await expect(page.pressKey('Enter')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(send.mock.calls.every(([method]) => method === 'Runtime.evaluate')).toBe(true);
    await bridge.close();
  });

  it('captures request headers and bounded post data on direct CDP pages', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    const fullBody = 'x'.repeat(CDP_REQUEST_BODY_CAPTURE_LIMIT + 5);
    vi.spyOn(bridge, 'send').mockImplementation(async (method: string) => {
      if (method === 'Network.getRequestPostData') return { postData: fullBody };
      return {};
    });

    const page = await bridge.connect();
    await page.startNetworkCapture?.();
    MockWebSocket.lastInstance?.emit('message', Buffer.from(JSON.stringify({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'request-1',
        request: {
          method: 'POST',
          url: 'https://example.test/rsc-action/actions/pagination',
          headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
          hasPostData: true,
        },
      },
    })));

    const entries = await page.readNetworkCapture?.() as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      method: 'POST',
      requestHeaders: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
      requestBodyKind: 'string',
      requestBodyFullSize: fullBody.length,
      requestBodyTruncated: true,
    });
    expect(String(entries[0].requestBodyPreview)).toHaveLength(CDP_REQUEST_BODY_CAPTURE_LIMIT);
  });

  it('retains one redirect chain and drains it after the final response', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({ body: 'final answer', base64Encoded: false });
    const page = await bridge.connect();
    await page.startNetworkCapture?.('api.example');
    const fire = (method: string, params: unknown) => MockWebSocket.lastInstance?.emit('message',
      Buffer.from(JSON.stringify({ method, params })));
    fire('Network.requestWillBeSent', { requestId: 'redirect', request: {
      method: 'POST', url: 'https://api.example/start', hasPostData: true, postData: 'original payload',
    } });
    await page.readNetworkCapture?.({ retainIncomplete: true });
    fire('Network.requestWillBeSent', { requestId: 'redirect', redirectResponse: { status: 302 }, request: {
      method: 'GET', url: 'https://api.example/finish',
    } });
    fire('Network.responseReceived', { requestId: 'redirect', response: { status: 200 } });
    fire('Network.loadingFinished', { requestId: 'redirect' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await page.readNetworkCapture?.({ retainIncomplete: true })).toEqual([
      expect.objectContaining({ requestId: 'redirect', method: 'POST', requestBodyPreview: 'original payload',
        responsePreview: 'final answer', captureComplete: true }),
    ]);
    expect(await page.readNetworkCapture?.({ retainIncomplete: true })).toEqual([]);
  });

  it('reindexes remaining requests after a completed entry is drained', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({ body: 'body', base64Encoded: false });
    const page = await bridge.connect();
    await page.startNetworkCapture?.('api.example');
    const fire = (method: string, params: unknown) => MockWebSocket.lastInstance?.emit('message',
      Buffer.from(JSON.stringify({ method, params })));
    for (const requestId of ['done', 'pending']) {
      fire('Network.requestWillBeSent', { requestId, request: { method: 'GET', url: 'https://api.example/' + requestId } });
    }
    fire('Network.loadingFailed', { requestId: 'done' });
    expect(await page.readNetworkCapture?.({ retainIncomplete: true })).toHaveLength(2);
    fire('Network.responseReceived', { requestId: 'pending', response: { status: 201 } });
    fire('Network.loadingFinished', { requestId: 'pending' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await page.readNetworkCapture?.({ retainIncomplete: true })).toEqual([
      expect.objectContaining({ requestId: 'pending', responseStatus: 201, responsePreview: 'body', captureComplete: true }),
    ]);
    expect(await page.readNetworkCapture?.({ retainIncomplete: true })).toEqual([]);
  });

  it('retains an early-read request until the delayed response body completes', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    let releaseBody!: (value: unknown) => void;
    const body = new Promise(resolve => { releaseBody = resolve; });
    vi.spyOn(bridge, 'send').mockImplementation(async (method: string) =>
      method === 'Network.getResponseBody' ? body : {});
    const page = await bridge.connect();
    await page.startNetworkCapture?.('api.example');
    const fire = (method: string, params: unknown) => MockWebSocket.lastInstance?.emit('message',
      Buffer.from(JSON.stringify({ method, params })));
    fire('Network.requestWillBeSent', { requestId: 'r2', request: { method: 'POST', url: 'https://api.example/gen', postData: '{}', hasPostData: true } });
    const early = await page.readNetworkCapture?.({ retainIncomplete: true }) as Array<Record<string, unknown>>;
    expect(early[0].responsePreview).toBeUndefined();
    fire('Network.responseReceived', { requestId: 'r2', response: { status: 200 } });
    fire('Network.loadingFinished', { requestId: 'r2' });
    releaseBody({ body: '{"clips":[]}', base64Encoded: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    const completed = await page.readNetworkCapture?.({ retainIncomplete: true }) as Array<Record<string, unknown>>;
    expect(completed[0]).toMatchObject({ responseStatus: 200, responsePreview: '{"clips":[]}', captureComplete: true });
    expect(completed[0].requestId).toBe('r2');
    expect(await page.readNetworkCapture?.({ retainIncomplete: true })).toEqual([]);
  });

  it('does not complete a capture before its delayed request post data arrives', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    let releasePostData!: (value: unknown) => void;
    const postData = new Promise(resolve => { releasePostData = resolve; });
    vi.spyOn(bridge, 'send').mockImplementation(async (method: string) =>
      method === 'Network.getRequestPostData' ? postData : { body: '{"ok":1}', base64Encoded: false });
    const page = await bridge.connect();
    await page.startNetworkCapture?.('api.example');
    const fire = (method: string, params: unknown) => MockWebSocket.lastInstance?.emit('message',
      Buffer.from(JSON.stringify({ method, params })));
    fire('Network.requestWillBeSent', { requestId: 'r3', request: { method: 'POST', url: 'https://api.example/gen', hasPostData: true } });
    fire('Network.responseReceived', { requestId: 'r3', response: { status: 200 } });
    fire('Network.loadingFinished', { requestId: 'r3' });
    await new Promise(resolve => setTimeout(resolve, 0));
    // Response body is settled, but the request body fetch has not landed:
    // the entry must stay incomplete so a retaining read keeps it.
    const beforePostData = await page.readNetworkCapture?.({ retainIncomplete: true }) as Array<Record<string, unknown>>;
    expect(beforePostData[0].responsePreview).toBe('{"ok":1}');
    expect(beforePostData[0].captureComplete).toBe(false);
    releasePostData({ postData: '{"mv":"v6"}' });
    await new Promise(resolve => setTimeout(resolve, 0));
    const complete = await page.readNetworkCapture?.({ retainIncomplete: true }) as Array<Record<string, unknown>>;
    expect(complete[0]).toMatchObject({ requestBodyPreview: '{"mv":"v6"}', captureComplete: true });
    expect(await page.readNetworkCapture?.({ retainIncomplete: true })).toEqual([]);
  });

  it('returns a retaining snapshot without waiting on a stalled response body fetch', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockImplementation(async (method: string) =>
      method === 'Network.getResponseBody' ? new Promise(() => {}) : {});
    const page = await bridge.connect();
    await page.startNetworkCapture?.('api.example');
    const fire = (method: string, params: unknown) => MockWebSocket.lastInstance?.emit('message',
      Buffer.from(JSON.stringify({ method, params })));
    fire('Network.requestWillBeSent', { requestId: 'r4', request: { method: 'POST', url: 'https://api.example/gen', postData: '{}', hasPostData: true } });
    fire('Network.responseReceived', { requestId: 'r4', response: { status: 200 } });
    fire('Network.loadingFinished', { requestId: 'r4' });
    const reading = page.readNetworkCapture?.({ retainIncomplete: true }) as Promise<Array<Record<string, unknown>>>;
    const snapshot = await Promise.race([
      reading,
      new Promise((_, reject) => setTimeout(() => reject(new Error('retaining read blocked on a stalled body fetch')), 50)),
    ]) as Array<Record<string, unknown>>;
    expect(snapshot[0]).toMatchObject({ requestId: 'r4', responseStatus: 200 });
    expect(snapshot[0].responsePreview).toBeUndefined();
  });
});

describe('CDPBridge init script', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  const initScripts = (calls: unknown[][]) => calls
    .filter(([method]) => method === 'Page.addScriptToEvaluateOnNewDocument')
    .map(([, params]) => (params as { source: string }).source);

  it('registers OPENCLI_CDP_INIT_SCRIPT after the stealth script', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const dir = mkdtempSync(join(tmpdir(), 'opencli-init-'));
    tempDirs.push(dir);
    const file = join(dir, 'init.js');
    writeFileSync(file, 'window.__opencliInit = 1;');
    vi.stubEnv('OPENCLI_CDP_INIT_SCRIPT', file);

    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockResolvedValue({});
    await bridge.connect();

    const sources = initScripts(send.mock.calls);
    expect(sources).toHaveLength(2);
    expect(sources[1]).toBe('window.__opencliInit = 1;');
    await bridge.close();
  });

  it.skipIf(process.platform === 'win32')('rejects a FIFO before opening a CDP connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opencli-init-'));
    tempDirs.push(dir);
    const file = join(dir, 'init.pipe');
    execFileSync('mkfifo', [file]);
    vi.stubEnv('OPENCLI_CDP_INIT_SCRIPT', file);
    const previousSocket = MockWebSocket.lastInstance;
    await expect(new CDPBridge().connect({ cdpEndpoint: 'ws://127.0.0.1:9222' }))
      .rejects.toThrow('regular JavaScript file');
    expect(MockWebSocket.lastInstance).toBe(previousSocket);
  });

  it('registers only the stealth script when unset', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockResolvedValue({});
    await bridge.connect();

    expect(initScripts(send.mock.calls)).toHaveLength(1);
    await bridge.close();
  });
});

describe('CDPPage.evaluateOnce', () => {
  it('does not resend Runtime.evaluate after a target navigation', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockResolvedValue({});
    const page = await bridge.connect();
    send.mockClear();
    const error = new Error('Inspected target navigated or closed');
    send.mockRejectedValue(error);
    await expect(page.evaluateOnce!('publishComment()')).rejects.toBe(error);
    expect(send).toHaveBeenCalledTimes(1);
    await bridge.close();
    vi.unstubAllEnvs();
  });
});

describe('CDPPage Wave 2 parity: clickWithQuads, OOPIF param stripping, frames, multi-pattern network, and dialogs', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('shares clickWithQuads from CDPBasePage on direct CDP pages', async () => {
    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('document.visibilityState')) return { result: { value: 'visible' } };
        if (expr.includes('data-opencli-cdp-target')) return { result: { value: { ok: true } } };
        return { result: { value: { ok: true, matches_n: 1, match_level: 'exact' } } };
      }
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (method === 'DOM.querySelectorAll') return { nodeIds: [55] };
      if (method === 'DOM.getContentQuads') return { quads: [[10, 20, 50, 20, 50, 40, 10, 40]] };
      return {};
    });

    const page = await bridge.connect();
    send.mockClear();

    await page.clickWithQuads!('#inline-link');
    expect(send).toHaveBeenCalledWith('DOM.getContentQuads', { nodeId: 55 });
    expect(send).toHaveBeenCalledWith('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: 30,
      y: 30,
      button: 'left',
      clickCount: 1,
    });
    await bridge.close();
  });

  it('strips synthetic { frameId, sessionId: "target", targetUrl } routing keys in CDPPage.cdp() without -32602 errors', async () => {
    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockImplementation(async (method: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://main.example/' },
            childFrames: [
              { frame: { id: 'oopif-1', url: 'https://checkout.other.example/pay' } },
            ],
          },
        };
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2'] },
            { nodeId: '2', role: { value: 'button' }, name: { value: 'Pay' }, backendDOMNodeId: 88 },
          ],
        };
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [100, 100, 140, 100, 140, 120, 100, 120] } };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: 'visible' } };
      }
      return {};
    });

    const page = await bridge.connect();
    send.mockClear();

    await page.snapshot({ source: 'ax' });
    await page.cdp!('DOM.getBoxModel', {
      backendNodeId: 88,
      frameId: 'oopif-1',
      sessionId: 'target',
      targetUrl: 'https://checkout.other.example/pay',
    });

    for (const [, params] of send.mock.calls) {
      expect(params).not.toHaveProperty('sessionId');
      expect(params).not.toHaveProperty('targetUrl');
    }
    expect(send).toHaveBeenCalledWith('DOM.getBoxModel', { backendNodeId: 88 });
    await bridge.close();
  });

  it('implements frames(), evaluateInFrame(fnOrJs, frameIndex, ...args), and locatorClick on CDPPage', async () => {
    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://app.example/' },
            childFrames: [
              { frame: { id: 'same-1', url: 'https://app.example/inner' } },
              { frame: { id: 'cross-0', url: 'https://embed.other.example/widget', name: 'widget-frame' } },
            ],
          },
        };
      }
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 'cross-0', type: 'iframe', url: 'https://embed.other.example/widget' },
          ],
        };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: 'flat-session-1' };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('document.visibilityState')) return { result: { value: 'visible' } };
        if (expr.includes('WAIT_STATE')) {
          return {
            result: {
              value: {
                ok: true,
                state: 'visible',
                matches_n: 1,
                match_level: 'exact',
                rect: { x: 60, y: 80, left: 30, top: 65, w: 60, h: 30 },
                tag: 'button',
                visible: true,
              },
            },
          };
        }
        if (expr.includes('forClick') || expr.includes('FOR_CLICK')) {
          return {
            result: {
              value: { x: 60, y: 80, w: 60, h: 30, visible: true, hit: 'target' },
            },
          };
        }
        return { result: { value: `eval:${expr}` } };
      }
      return {};
    });

    const page = await bridge.connect();
    send.mockClear();

    const frames = await page.frames!();
    expect(frames).toEqual([
      { index: 0, frameId: 'cross-0', url: 'https://embed.other.example/widget', name: 'widget-frame' },
    ]);

    const frameVal = await page.evaluateInFrame!((a: number, b: number) => a + b, 0, 10, 32);
    expect(String(frameVal)).toContain('(...[10,32])');
    expect(send).toHaveBeenCalledWith('Runtime.evaluate', expect.anything(), expect.any(Number), 'flat-session-1');

    await expect(page.evaluateInFrame!('1 + 1', 5)).rejects.toMatchObject({ code: 'frame_out_of_range' });

    const clickRes = await page.locatorClick!({ role: 'button', name: 'Submit' });
    expect(clickRes).toEqual({ matches_n: 1, match_level: 'exact', click_method: 'cdp' });
    await bridge.close();
  });

  it('appends tab-scoped and nested OOPIF targets while keeping same-URL siblings distinct (#2223)', async () => {
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockImplementation(async (method: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://main.example/' },
            childFrames: [
              { frame: { id: 'same-1', url: 'https://main.example/inner' } },
            ],
          },
        };
      }
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 'oopif-b', type: 'iframe', parentFrameId: 'same-1', url: 'https://shared.example/embed', title: 'B' },
            { targetId: 'oopif-a', type: 'iframe', parentFrameId: 'root', url: 'https://shared.example/embed', title: 'A' },
            { targetId: 'oopif-nested', type: 'iframe', parentFrameId: 'oopif-b', url: 'https://deep.example/sub', title: 'Nested' },
            { targetId: 'oopif-other-tab', type: 'iframe', parentFrameId: 'other-tab-root', url: 'https://other.example/', title: 'Other' },
            { targetId: 'oopif-no-parent', type: 'iframe', url: 'https://orphan.example/', title: 'Orphan' },
            { targetId: 'devtools-target', type: 'iframe', parentFrameId: 'root', url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools' },
            { targetId: 'root-url-dup', type: 'iframe', parentFrameId: 'root', url: 'https://main.example/', title: 'RootDup' },
            { targetId: 'root', type: 'iframe', parentFrameId: 'root', url: 'https://dup-id.example/', title: 'DupId' },
          ],
        };
      }
      return {};
    });

    const page = await bridge.connect();
    const frames = await page.frames!();
    expect(frames).toEqual([
      { index: 0, frameId: 'oopif-a', url: 'https://shared.example/embed', name: 'A' },
      { index: 1, frameId: 'oopif-b', url: 'https://shared.example/embed', name: 'B' },
      { index: 2, frameId: 'oopif-nested', url: 'https://deep.example/sub', name: 'Nested' },
    ]);
    await bridge.close();
  });

  it('refuses URL-based OOPIF fallback when a frame target is replaced at the same URL (#2223)', async () => {
    const bridge = new CDPBridge();
    let targetCalls = 0;
    const send = vi.spyOn(bridge, 'send').mockImplementation(async (method: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://main.example/' },
            childFrames: [
              { frame: { id: 'stale-frame', url: 'https://shared.example/embed' } },
            ],
          },
        };
      }
      if (method === 'Target.getTargets') {
        targetCalls += 1;
        if (targetCalls === 1) {
          return {
            targetInfos: [
              { targetId: 'stale-frame', type: 'iframe', parentFrameId: 'root', url: 'https://shared.example/embed' },
            ],
          };
        }
        return {
          targetInfos: [
            { targetId: 'replacement-frame', type: 'iframe', parentFrameId: 'root', url: 'https://shared.example/embed' },
          ],
        };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: 'wrong-session' };
      }
      if (method === 'Page.createIsolatedWorld') {
        return {};
      }
      return {};
    });

    const page = await bridge.connect();
    await expect(page.evaluateInFrame!('location.href', 0)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(send).not.toHaveBeenCalledWith('Target.attachToTarget', expect.objectContaining({ targetId: 'replacement-frame' }));
    await bridge.close();
  });

  it('clears cached OOPIF session on Target.detachedFromTarget instead of reusing a stale session (#2223)', async () => {
    const bridge = new CDPBridge();
    let targetPresent = true;
    const send = vi.spyOn(bridge, 'send').mockImplementation(async (method: string, params?: Record<string, unknown>, _t?: number, sessionId?: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://main.example/' },
            childFrames: [
              { frame: { id: 'oopif-a', url: 'https://embed.example/' } },
            ],
          },
        };
      }
      if (method === 'Target.getTargets') {
        return {
          targetInfos: targetPresent
            ? [{ targetId: 'oopif-a', type: 'iframe', parentFrameId: 'root', url: 'https://embed.example/' }]
            : [],
        };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: 'sess-a' };
      }
      if (method === 'Runtime.evaluate' && sessionId === 'sess-a') {
        return { result: { value: 'alive' } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return {};
      }
      return {};
    });

    const page = await bridge.connect();
    expect(await page.evaluateInFrame!('1', 0)).toBe('alive');

    targetPresent = false;
    const rawListeners = (bridge as unknown as {
      _eventListeners: Map<string, Set<(params: unknown, sessionId?: string) => void>>;
    })._eventListeners.get('Target.detachedFromTarget');
    for (const fn of rawListeners ?? []) fn({ sessionId: 'sess-a', targetId: 'oopif-a' });

    send.mockClear();
    await expect(page.evaluateInFrame!('2', 0)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(send).not.toHaveBeenCalledWith('Runtime.evaluate', expect.anything(), expect.anything(), 'sess-a');
    await bridge.close();
  });

  it('ignores OOPIF-session Runtime.executionContext* events so main-page _frameContexts stays clean (#2223)', async () => {
    const bridge = new CDPBridge();
    let targetPresent = true;
    const emit = (method: string, params: unknown, sessionId?: string) => {
      const listeners = (bridge as unknown as {
        _eventListeners: Map<string, Set<(p: unknown, sid?: string) => void>>;
      })._eventListeners.get(method);
      for (const fn of listeners ?? []) fn(params, sessionId);
    };

    const send = vi.spyOn(bridge, 'send').mockImplementation(async (method: string, params?: Record<string, unknown>, _t?: number, sessionId?: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://main.example/' },
            childFrames: [
              { frame: { id: 'local-cross', url: 'https://local.example/' } },
              { frame: { id: 'oopif-a', url: 'https://embed.example/' } },
            ],
          },
        };
      }
      if (method === 'Target.getTargets') {
        return {
          targetInfos: targetPresent
            ? [{ targetId: 'oopif-a', type: 'iframe', parentFrameId: 'root', url: 'https://embed.example/' }]
            : [],
        };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: 'sess-a' };
      }
      if (method === 'Runtime.enable' && sessionId === 'sess-a') {
        emit('Runtime.executionContextCreated', {
          context: { id: 1, auxData: { frameId: 'oopif-a', isDefault: true } },
        }, 'sess-a');
        return {};
      }
      if (method === 'Runtime.evaluate') {
        if (sessionId === 'sess-a') return { result: { value: 'from-oopif' } };
        if (params?.contextId === 1 && !sessionId) return { result: { value: 'WRONG-main-page' } };
        if (params?.contextId === 42 && !sessionId) return { result: { value: 'from-local' } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return {};
      }
      return {};
    });

    const page = await bridge.connect();
    emit('Runtime.executionContextCreated', {
      context: { id: 42, auxData: { frameId: 'local-cross', isDefault: true } },
    });

    expect(await page.evaluateInFrame!('1', 1)).toBe('from-oopif');
    emit('Runtime.executionContextsCleared', {}, 'sess-a');
    expect(await page.evaluateInFrame!('local', 0)).toBe('from-local');
    expect(await page.evaluateInFrame!('2', 1)).toBe('from-oopif');

    targetPresent = false;
    emit('Target.detachedFromTarget', { sessionId: 'sess-a', targetId: 'oopif-a' });
    send.mockClear();
    await expect(page.evaluateInFrame!('3', 1)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(send).not.toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({ contextId: 1 }), expect.anything());
    await bridge.close();
  });

  it('handles rootUrl parent nesting, cycles, id-only targetInfos, nullish entries, and same-URL sibling dispatch (#2223)', async () => {
    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockImplementation(async (method: string, params?: Record<string, unknown>, _t?: number, sessionId?: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://main.example/' },
          },
        };
      }
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            null,
            { id: 'root-iframe', type: 'iframe', parentFrameId: 'root', url: 'https://main.example/' },
            { id: 'nested-under-root-url', type: 'iframe', parentFrameId: 'root-iframe', url: 'https://deep.example/', title: 'Deep' },
            { targetId: 'cycle-a', type: 'iframe', parentFrameId: 'cycle-b', url: 'https://cycle.example/' },
            { targetId: 'cycle-b', type: 'iframe', parentFrameId: 'cycle-a', url: 'https://cycle.example/' },
            { id: 'sib-1', type: 'iframe', parentFrameId: 'root', url: 'https://shared.example/', title: 'S1' },
            { id: 'sib-2', type: 'iframe', parentFrameId: 'root', url: 'https://shared.example/', title: 'S2' },
            { id: '', type: 'iframe', parentFrameId: 'root', url: 'https://empty-id.example/' },
          ],
        };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: `sess-${String(params?.targetId)}` };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: sessionId } };
      }
      return {};
    });

    const page = await bridge.connect();
    const frames = await page.frames!();
    expect(frames).toEqual([
      { index: 0, frameId: 'nested-under-root-url', url: 'https://deep.example/', name: 'Deep' },
      { index: 1, frameId: 'sib-1', url: 'https://shared.example/', name: 'S1' },
      { index: 2, frameId: 'sib-2', url: 'https://shared.example/', name: 'S2' },
    ]);
    expect(await page.evaluateInFrame!('who', 1)).toBe('sess-sib-1');
    expect(await page.evaluateInFrame!('who', 2)).toBe('sess-sib-2');
    expect(send).toHaveBeenCalledWith('Target.attachToTarget', { targetId: 'sib-1', flatten: true });
    expect(send).toHaveBeenCalledWith('Target.attachToTarget', { targetId: 'sib-2', flatten: true });
    await bridge.close();
  });

  it('supports pipe-separated multi-pattern a|b network capture and records responseHeaders', async () => {
    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({ body: '{"ok":true}', base64Encoded: false });

    const page = await bridge.connect();
    await page.startNetworkCapture!('/api/users | /graphql');

    const fire = (method: string, params: unknown) =>
      MockWebSocket.lastInstance?.emit('message', Buffer.from(JSON.stringify({ method, params })));

    fire('Network.requestWillBeSent', {
      requestId: 'r-users',
      request: { method: 'GET', url: 'https://app.example/api/users?page=1' },
    });
    fire('Network.requestWillBeSent', {
      requestId: 'r-ignored',
      request: { method: 'GET', url: 'https://app.example/static/logo.png' },
    });
    fire('Network.requestWillBeSent', {
      requestId: 'r-gql',
      request: { method: 'POST', url: 'https://app.example/graphql', hasPostData: true, postData: '{}' },
    });

    fire('Network.responseReceived', {
      requestId: 'r-users',
      response: { status: 200, mimeType: 'application/json', headers: { 'X-Request-Id': 'req-123' } },
    });
    fire('Network.loadingFinished', { requestId: 'r-users' });

    fire('Network.responseReceived', {
      requestId: 'r-gql',
      response: { status: 200, mimeType: 'application/json', headers: { 'X-Trace': 'tr-999' } },
    });
    fire('Network.loadingFinished', { requestId: 'r-gql' });

    const captured = await page.readNetworkCapture!() as Array<Record<string, unknown>>;
    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      requestId: 'r-users',
      responseHeaders: { 'X-Request-Id': 'req-123' },
    });
    expect(captured[1]).toMatchObject({
      requestId: 'r-gql',
      responseHeaders: { 'X-Trace': 'tr-999' },
    });
    await bridge.close();
  });

  it('aborts wedged evaluations immediately on Page.javascriptDialogOpening without leaking defaultPrompt and resolves via handleDialog', async () => {
    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockImplementation((method: string) => {
      if (method === 'Runtime.evaluate') {
        // Simulate wedged evaluation blocked by native modal alert/prompt
        return new Promise(() => {});
      }
      return Promise.resolve({});
    });

    const page = await bridge.connect();
    send.mockClear();

    const wedgedEval = page.evaluate('alert("blocking")');
    queueMicrotask(() => {
      MockWebSocket.lastInstance?.emit('message', Buffer.from(JSON.stringify({
        method: 'Page.javascriptDialogOpening',
        params: {
          type: 'prompt',
          message: 'Enter OTP',
          url: 'https://app.example/verify',
          defaultPrompt: 'SECRET_DEFAULT_MUST_NOT_LEAK',
        },
      })));
    });

    // Must abort immediately instead of hanging 30s
    await expect(wedgedEval).rejects.toMatchObject({
      code: 'command_result_unknown',
    });

    // Subsequent evaluate while dialog is open fails fast with javascript_dialog_open without dispatching
    send.mockClear();
    await expect(page.evaluate('document.title')).rejects.toMatchObject({
      code: 'javascript_dialog_open',
    });
    expect(send).not.toHaveBeenCalled();

    // Status exposes type/message/url without defaultPrompt (#2725)
    const status = await page.handleDialog!('status');
    expect(status.open).toBe(true);
    expect(status.dialog).toMatchObject({
      type: 'prompt',
      message: 'Enter OTP',
      url: 'https://app.example/verify',
    });
    expect(status.dialog).not.toHaveProperty('defaultPrompt');

    // Accept prompt via handleDialog
    const handled = await page.handleDialog!('accept', '123456');
    expect(handled).toMatchObject({
      open: false,
      handled: 'accept',
    });
    expect(send).toHaveBeenCalledWith('Page.handleJavaScriptDialog', {
      accept: true,
      promptText: '123456',
    });

    // Evaluation resumes immediately after dialog handling
    send.mockResolvedValueOnce({ result: { value: 'Unlocked' } });
    await expect(page.evaluate('document.title')).resolves.toBe('Unlocked');
    await bridge.close();
  });
});
