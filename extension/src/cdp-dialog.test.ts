import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (source: { tabId?: number }, method: string, params: unknown) => void;

function createChromeMock() {
  const events: Listener[] = [];
  const debuggerApi = {
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.evaluate') return { result: { value: 'ok' } };
      return {};
    }),
    onDetach: { addListener: vi.fn() },
    onEvent: { addListener: vi.fn((fn: Listener) => { events.push(fn); }) },
  };
  const chrome = {
    tabs: {
      get: vi.fn(async () => ({ id: 1, windowId: 1, url: 'https://example.test/' })),
      onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
    },
    debugger: debuggerApi,
    runtime: { id: 'opencli-test' },
  };
  const fire = (method: string, params: unknown) => { for (const fn of events) fn({ tabId: 1 }, method, params); };
  return { chrome, debuggerApi, fire };
}

describe('cdp native dialog detection', () => {
  beforeEach(() => { vi.resetModules(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('enables Page events on attach', async () => {
    const mock = createChromeMock();
    vi.stubGlobal('chrome', mock.chrome);
    const mod = await import('./cdp');
    await mod.ensureAttached(1);
    expect(mock.debuggerApi.sendCommand).toHaveBeenCalledWith({ tabId: 1 }, 'Page.enable');
  });

  it('blocks the affected tab only, without reading dialog content or consenting to leave', async () => {
    const mock = createChromeMock();
    vi.stubGlobal('chrome', mock.chrome);
    const mod = await import('./cdp');
    mod.registerListeners();
    await mod.ensureAttached(1);
    mock.debuggerApi.sendCommand.mockClear();
    mock.fire('Page.javascriptDialogOpening', { type: 'beforeunload', message: 'private', url: 'https://example.test/?private' });

    await expect(mod.evaluate(1, 'document.title')).rejects.toThrow(/^JavaScript dialog is open on tab 1[.]$/);
    await expect(mod.insertText(1, 'hi')).rejects.toThrow(/JavaScript dialog/);
    expect(mock.debuggerApi.sendCommand).not.toHaveBeenCalled();
    await expect(mod.evaluate(2, 'document.title')).resolves.toBe('ok');
    await mod.sendDebuggerCommand({ tabId: 1 }, 'Page.handleJavaScriptDialog', { accept: false });
    expect(mock.debuggerApi.sendCommand).toHaveBeenCalledWith({ tabId: 1 }, 'Page.handleJavaScriptDialog', { accept: false });
    mock.fire('Page.javascriptDialogClosed', { result: false });
    await expect(mod.evaluate(1, 'document.title')).resolves.toBe('ok');
  });

  it('interrupts an already dispatched action without replaying it and forgets dialogs on detach', async () => {
    const mock = createChromeMock();
    vi.stubGlobal('chrome', mock.chrome);
    const mod = await import('./cdp');
    mod.registerListeners();
    await mod.ensureAttached(1);
    mock.debuggerApi.sendCommand.mockClear().mockImplementationOnce(async () => {
      mock.fire('Page.javascriptDialogOpening', { type: 'confirm' });
      return new Promise(resolve => setTimeout(() => resolve({}), 50));
    });
    await expect(mod.sendDebuggerCommand({ tabId: 1 }, 'Input.dispatchMouseEvent')).rejects.toMatchObject({ code: 'command_result_unknown', message: expect.stringContaining('outcome is unknown') });
    expect(mock.debuggerApi.sendCommand).toHaveBeenCalledOnce();
    await mod.detach(1);
    await expect(mod.evaluate(1, 'document.title')).resolves.toBe('ok');
  });
});
