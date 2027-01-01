import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function createChromeMock() {
  const debuggerEventListeners: Array<(source: { tabId?: number }, method: string, params: any) => void> = [];
  const tabRemovedListeners: Array<(tabId: number) => void> = [];
  const tabs = {
    get: vi.fn(async (_tabId: number) => ({
      id: 1,
      windowId: 1,
      url: 'https://x.com/home',
    })),
    onRemoved: { addListener: vi.fn((fn: (tabId: number) => void) => { tabRemovedListeners.push(fn); }) },
    onUpdated: { addListener: vi.fn() },
  };

  const debuggerApi = {
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    getTargets: vi.fn(async () => [] as Array<{ id: string; type: string; url: string; title?: string; tabId?: number }>),
    sendCommand: vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.evaluate') return { result: { value: 'ok' } };
      return {};
    }),
    onDetach: { addListener: vi.fn() },
    onEvent: { addListener: vi.fn((fn: (source: { tabId?: number }, method: string, params: any) => void) => { debuggerEventListeners.push(fn); }) },
  };

  const scripting = {
    executeScript: vi.fn(async () => [{ result: { removed: 1 } }]),
  };

  return {
    chrome: {
      tabs,
      debugger: debuggerApi,
      scripting,
      runtime: { id: 'opencli-test' },
    },
    debuggerApi,
    scripting,
    debuggerEventListeners,
    tabRemovedListeners,
  };
}

describe('cdp attach recovery', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([{ discarded: true }, { status: 'unloaded' }])('stops on a sleeping target %o without changing browser policy or reloading', async state => {
    const { chrome, debuggerApi } = createChromeMock();
    const update = vi.fn(), reload = vi.fn();
    Object.assign(chrome.tabs, { update, reload });
    const tab = await chrome.tabs.get(1);
    chrome.tabs.get.mockResolvedValue({ ...tab, ...state });
    vi.stubGlobal('chrome', chrome);
    const { ensureAttached } = await import('./cdp');
    await expect(ensureAttached(1)).rejects.toMatchObject({ code: 'tab_discarded' });
    expect(debuggerApi.attach).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    chrome.tabs.get.mockResolvedValue(tab);
    await ensureAttached(1);
    expect(debuggerApi.attach).toHaveBeenCalledTimes(1);
  });

  it('reports a restricted attachment without retrying it or guessing which extension was responsible', async () => {
    const { chrome, debuggerApi } = createChromeMock();
    debuggerApi.attach.mockRejectedValue(new Error('Cannot access a chrome-extension:// URL of different extension.'));
    vi.stubGlobal('chrome', chrome);
    const { ensureAttached } = await import('./cdp');
    await expect(ensureAttached(1)).rejects.toMatchObject({ code: 'attach_restricted', hint: expect.stringContaining('tab') });
    expect(debuggerApi.attach).toHaveBeenCalledTimes(1);
  });

  it('keeps owned tabs rendering in the background and leaves borrowed tabs alone', async () => {
    const { chrome, debuggerApi } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./cdp');
    mod.registerListeners(tabId => tabId === 1);
    await mod.ensureAttached(1);
    await mod.ensureAttached(2);
    const emulated = debuggerApi.sendCommand.mock.calls.filter(([, method]) => method.startsWith('Emulation.'));
    expect(emulated).toEqual([[{ tabId: 1 }, 'Emulation.setFocusEmulationEnabled', { enabled: true }]]);
  });

  it('gives an owned tab a viewport when its minimized window has none', async () => {
    const { chrome, debuggerApi } = createChromeMock();
    debuggerApi.sendCommand.mockImplementation(async (_target: unknown, method: string) =>
      (method === 'Page.getLayoutMetrics' ? { cssLayoutViewport: { clientWidth: 0 } } : {}) as never);
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./cdp');
    mod.registerListeners(() => true);
    await mod.ensureAttached(1);
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith({ tabId: 1 }, 'Emulation.setDeviceMetricsOverride', expect.objectContaining({ width: 1280, height: 900 }));
  });

  it('gives the viewport back after a screenshot clears its own size', async () => {
    const { chrome, debuggerApi } = createChromeMock();
    const metrics = (clientWidth: number) => async (_target: unknown, method: string) =>
      (method === 'Page.getLayoutMetrics' ? { cssLayoutViewport: { clientWidth } } : {}) as never;
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./cdp');
    mod.registerListeners(() => true);
    const lastEmulation = () => debuggerApi.sendCommand.mock.calls.filter(([, method]) => method.startsWith('Emulation.')).at(-1);

    debuggerApi.sendCommand.mockImplementation(metrics(0));
    await mod.ensureAttached(1);
    await mod.screenshot(1, { width: 700 });
    expect(lastEmulation()).toEqual([{ tabId: 1 }, 'Emulation.setDeviceMetricsOverride', expect.objectContaining({ width: 1280, height: 900 })]);

    debuggerApi.sendCommand.mockImplementation(metrics(1000));
    await mod.screenshot(2, { width: 700 });
    expect(lastEmulation()).toEqual([{ tabId: 2 }, 'Emulation.clearDeviceMetricsOverride']);
  });

  it('lets an idle owned tab stop rendering and wakes it for the next command', async () => {
    vi.useFakeTimers();
    try {
      const { chrome, debuggerApi } = createChromeMock();
      vi.stubGlobal('chrome', chrome);
      const mod = await import('./cdp');
      mod.registerListeners(() => true);
      await mod.ensureAttached(1);
      const calls = () => (debuggerApi.sendCommand.mock.calls as unknown as Array<[unknown, string, { enabled?: boolean }?]>)
        .map(([, method, params]) => method === 'Emulation.setFocusEmulationEnabled' ? `emulation ${params?.enabled}` : method);

      let finish = (_value: object) => {};
      debuggerApi.sendCommand.mockClear();
      debuggerApi.sendCommand.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }) as never);
      const slow = mod.sendDebuggerCommand({ tabId: 1 }, 'Runtime.evaluate', {}, 600_000);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(calls()).toEqual(['Runtime.evaluate']); // A running command keeps the page rendering.
      finish({});
      await slow;

      await vi.advanceTimersByTimeAsync(120_000);
      await mod.sendDebuggerCommand({ tabId: 1 }, 'Page.getFrameTree');
      expect(calls()).toEqual(['Runtime.evaluate', 'emulation false', 'emulation true', 'Page.getFrameTree']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a tab alone once it is handed to the user', async () => {
    vi.useFakeTimers();
    try {
      const { chrome, debuggerApi } = createChromeMock();
      debuggerApi.sendCommand.mockImplementation(async (_target: unknown, method: string) =>
        (method === 'Page.getLayoutMetrics' ? { cssLayoutViewport: { clientWidth: 0 } } : {}) as never);
      vi.stubGlobal('chrome', chrome);
      const mod = await import('./cdp');
      let owned = true;
      mod.registerListeners(() => owned);
      await mod.ensureAttached(1);
      await mod.detach(1);
      owned = false;
      await mod.ensureAttached(1);
      debuggerApi.sendCommand.mockClear();
      await vi.advanceTimersByTimeAsync(200_000);
      await mod.screenshot(1, { width: 700 });
      const calls = debuggerApi.sendCommand.mock.calls as unknown as Array<[unknown, string, { width?: number }?]>;
      expect(calls.filter(([, method]) => method === 'Emulation.setFocusEmulationEnabled')).toEqual([]);
      expect(calls.filter(([, method]) => method.startsWith('Emulation.')).at(-1)?.[1]).toBe('Emulation.clearDeviceMetricsOverride');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mutate the DOM before a successful attach', async () => {
    const { chrome, debuggerApi, scripting } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    const result = await mod.evaluate(1, '1');

    expect(result).toBe('ok');
    expect(debuggerApi.attach).toHaveBeenCalledTimes(1);
    expect(scripting.executeScript).not.toHaveBeenCalled();
  });

  it('uses the default execution context for a frame when isolated worlds also exist', async () => {
    const { chrome, debuggerApi, debuggerEventListeners } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    mod.registerFrameTracking();

    expect(debuggerEventListeners.length).toBeGreaterThanOrEqual(1);
    for (const listener of debuggerEventListeners) {
      listener(
        { tabId: 1 },
        'Runtime.executionContextCreated',
        { context: { id: 11, auxData: { frameId: 'frame-1', isDefault: false } } },
      );
      listener(
        { tabId: 1 },
        'Runtime.executionContextCreated',
        { context: { id: 22, auxData: { frameId: 'frame-1', isDefault: true } } },
      );
    }

    await mod.evaluateInFrame(1, 'document.title', 'frame-1');

    expect(debuggerApi.sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      'Runtime.evaluate',
      expect.objectContaining({ contextId: 22 }),
    );
  });

  it('falls back to a frame target when no same-target execution context exists', async () => {
    const { chrome, debuggerApi, debuggerEventListeners } = createChromeMock();
    debuggerApi.getTargets = vi.fn(async () => [
      { id: 'oopif-frame', type: 'other', url: 'https://frame.test', tabId: 1 },
    ]);
    debuggerApi.sendCommand = vi.fn(async (target: any, method: string, _params?: any) => {
      if (target?.targetId === 'oopif-frame' && method === 'Runtime.enable') return {};
      if (target?.targetId === 'oopif-frame' && method === 'Runtime.evaluate') {
        return { result: { value: 'frame-ok' } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: 'root-ok' } };
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    mod.registerFrameTracking();

    const result = await mod.evaluateInFrame(1, 'document.title', 'oopif-frame');

    expect(result).toBe('frame-ok');
    expect(debuggerApi.attach).toHaveBeenCalledWith({ targetId: 'oopif-frame' }, '1.3');
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith(
      { targetId: 'oopif-frame' },
      'Runtime.evaluate',
      expect.any(Object),
    );
    // CDP Target.getTargets is forbidden for extension clients — it must not be called.
    expect(debuggerApi.sendCommand).not.toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 1 }),
      'Target.getTargets',
      expect.anything(),
    );
  });

  it('does not fall back by URL when a same-src frame has a different target id (#2223)', async () => {
    const { chrome, debuggerApi } = createChromeMock();
    debuggerApi.getTargets = vi.fn(async () => [
      { id: 'other-frame', type: 'other', url: 'https://frame.test', tabId: 1 },
    ]);
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    mod.registerFrameTracking();

    await expect(mod.evaluateInFrame(1, 'document.title', 'wanted-frame'))
      .rejects.toThrow(/No iframe target found for frame wanted-frame.*other-frame https:\/\/frame\.test/);
    // tab-level attach is legitimate; no frame target may be attached
    expect(debuggerApi.attach).not.toHaveBeenCalledWith(
      expect.objectContaining({ targetId: expect.anything() }),
      expect.anything(),
    );
  });

  it('resolves a frame only inside its own tab and only for frame-like target types', async () => {
    const { chrome, debuggerApi } = createChromeMock();
    debuggerApi.getTargets = vi.fn(async () => [
      // exact id match, but the target belongs to another tab — must not resolve
      { id: 'frame-1', type: 'other', url: 'https://elsewhere.test', tabId: 2 },
      // exact id match, but page/service_worker targets are not frames
      { id: 'frame-1', type: 'page', url: 'https://page.test', tabId: 1 },
      { id: 'frame-1', type: 'service_worker', url: 'chrome-extension://x/sw.js', tabId: 1 },
    ]);
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    mod.registerFrameTracking();

    await expect(mod.evaluateInFrame(1, 'document.title', 'frame-1'))
      .rejects.toThrow(/No iframe target found for frame frame-1/);
    expect(debuggerApi.attach).not.toHaveBeenCalledWith(
      expect.objectContaining({ targetId: expect.anything() }),
      expect.anything(),
    );
  });

});

function chromeMockForScreenshot(content: { width: number; height: number } = { width: 1024, height: 2048 }) {
  const calls: Array<{ method: string; params?: unknown }> = [];
  const debuggerApi = {
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async (_target: unknown, method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === 'Page.captureScreenshot') return { data: 'BASE64DATA' };
      if (method === 'Page.getLayoutMetrics') return { cssContentSize: content };
      return {};
    }),
    onDetach: { addListener: vi.fn() },
    onEvent: { addListener: vi.fn() },
  };
  const tabs = {
    get: vi.fn(async () => ({ id: 1, windowId: 1, url: 'https://example.com' })),
    onRemoved: { addListener: vi.fn() },
    onUpdated: { addListener: vi.fn() },
  };
  return {
    chrome: { tabs, debugger: debuggerApi, scripting: {}, runtime: { id: 'opencli-test' } },
    debuggerApi,
    calls,
  };
}

describe('cdp screenshot', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('takes a viewport screenshot without overriding device metrics by default', async () => {
    const { chrome, calls } = chromeMockForScreenshot();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    const data = await mod.screenshot(1);

    expect(data).toBe('BASE64DATA');
    const methods = calls.map((c) => c.method);
    expect(methods).not.toContain('Emulation.setDeviceMetricsOverride');
    expect(methods).not.toContain('Emulation.clearDeviceMetricsOverride');
    expect(methods).toContain('Page.captureScreenshot');
  });

  it('overrides only width when --width is given without --full-page', async () => {
    const { chrome, calls } = chromeMockForScreenshot();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    await mod.screenshot(1, { width: 1080 });

    const overrides = calls.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(overrides).toHaveLength(1);
    expect(overrides[0].params).toEqual({ mobile: false, width: 1080, height: 0, deviceScaleFactor: 1 });
    expect(calls.some((c) => c.method === 'Page.getLayoutMetrics')).toBe(false);
    expect(calls.at(-1)?.method).toBe('Emulation.clearDeviceMetricsOverride');
  });

  it('overrides only height when --height is given without --full-page', async () => {
    const { chrome, calls } = chromeMockForScreenshot();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    await mod.screenshot(1, { height: 720 });

    const overrides = calls.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(overrides).toHaveLength(1);
    expect(overrides[0].params).toEqual({ mobile: false, width: 0, height: 720, deviceScaleFactor: 1 });
    expect(calls.at(-1)?.method).toBe('Emulation.clearDeviceMetricsOverride');
  });

  it('uses content size for fullPage screenshots without explicit dimensions', async () => {
    const { chrome, calls } = chromeMockForScreenshot({ width: 1024, height: 2048 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    await mod.screenshot(1, { fullPage: true });

    const overrides = calls.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(overrides).toHaveLength(1);
    expect(overrides[0].params).toEqual({ mobile: false, width: 1024, height: 2048, deviceScaleFactor: 1 });
    expect(calls.at(-1)?.method).toBe('Emulation.clearDeviceMetricsOverride');
  });

  it('ignores --height under --full-page so the existing measure-from-content path is preserved', async () => {
    const { chrome, calls } = chromeMockForScreenshot({ width: 1024, height: 2048 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    await mod.screenshot(1, { fullPage: true, height: 600 });

    const overrides = calls.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(overrides).toHaveLength(1);
    expect(overrides[0].params).toEqual({ mobile: false, width: 1024, height: 2048, deviceScaleFactor: 1 });
    expect(calls.at(-1)?.method).toBe('Emulation.clearDeviceMetricsOverride');
  });

  it('reflows at the requested width before measuring full-page height', async () => {
    // Simulate that at width=1080 the page reflows to a different content height.
    const { chrome, calls } = chromeMockForScreenshot({ width: 1080, height: 1500 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    await mod.screenshot(1, { fullPage: true, width: 1080 });

    const overrides = calls.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(overrides).toHaveLength(2);
    expect(overrides[0].params).toEqual({ mobile: false, width: 1080, height: 0, deviceScaleFactor: 1 });
    expect(overrides[1].params).toEqual({ mobile: false, width: 1080, height: 1500, deviceScaleFactor: 1 });

    const layoutBetween = calls.findIndex((c) => c.method === 'Page.getLayoutMetrics');
    const firstOverride = calls.findIndex((c) => c.method === 'Emulation.setDeviceMetricsOverride');
    expect(layoutBetween).toBeGreaterThan(firstOverride);
    expect(calls.at(-1)?.method).toBe('Emulation.clearDeviceMetricsOverride');
  });

  it('releases a capture that hangs because Chrome presents nothing', async () => {
    const { chrome, debuggerApi, calls } = chromeMockForScreenshot();
    const respond = debuggerApi.sendCommand.getMockImplementation()!;
    let starts = 0;
    let present = () => {};
    debuggerApi.sendCommand.mockImplementation(async (target, method, params) => {
      const response = await respond(target, method, params);
      if (method === 'Page.captureScreenshot') await new Promise<void>(resolve => { present = resolve; });
      if (method === 'Page.startScreencast' && ++starts === 2) present(); // The first one can land too early.
      return response;
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    await expect(mod.screenshot(1)).resolves.toBe('BASE64DATA');
    await new Promise(resolve => setTimeout(resolve, 120));

    expect(calls.filter(c => c.method === 'Page.startScreencast')).toHaveLength(2);
    expect(calls.at(-1)?.method).toBe('Page.stopScreencast');
  });

  it('clears the device metrics override even when capture throws', async () => {
    const debuggerApi = {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async (_t: unknown, method: string) => {
        if (method === 'Page.captureScreenshot') throw new Error('capture-failed');
        if (method === 'Page.getLayoutMetrics') return { cssContentSize: { width: 800, height: 600 } };
        return {};
      }),
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: vi.fn() },
    };
    const chrome = {
      tabs: {
        get: vi.fn(async () => ({ id: 1, windowId: 1, url: 'https://example.com' })),
        onRemoved: { addListener: vi.fn() },
        onUpdated: { addListener: vi.fn() },
      },
      debugger: debuggerApi,
      scripting: {},
      runtime: { id: 'opencli-test' },
    };
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    await expect(mod.screenshot(1, { width: 800 })).rejects.toThrow('capture-failed');

    expect(debuggerApi.sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      'Emulation.clearDeviceMetricsOverride',
    );
  });
});

function chromeMockForDownloads(initialItems: chrome.downloads.DownloadItem[] = []) {
  const items = new Map(initialItems.map((item) => [item.id, item]));
  const createdListeners: Array<(item: chrome.downloads.DownloadItem) => void> = [];
  const changedListeners: Array<(delta: chrome.downloads.DownloadDelta) => void> = [];
  const downloads = {
    search: vi.fn(async (query: chrome.downloads.DownloadQuery) => {
      if (typeof query.id === 'number') {
        const item = items.get(query.id);
        return item ? [item] : [];
      }
      return [...items.values()];
    }),
    onCreated: {
      addListener: vi.fn((fn: (item: chrome.downloads.DownloadItem) => void) => { createdListeners.push(fn); }),
      removeListener: vi.fn((fn: (item: chrome.downloads.DownloadItem) => void) => {
        const idx = createdListeners.indexOf(fn);
        if (idx >= 0) createdListeners.splice(idx, 1);
      }),
    },
    onChanged: {
      addListener: vi.fn((fn: (delta: chrome.downloads.DownloadDelta) => void) => { changedListeners.push(fn); }),
      removeListener: vi.fn((fn: (delta: chrome.downloads.DownloadDelta) => void) => {
        const idx = changedListeners.indexOf(fn);
        if (idx >= 0) changedListeners.splice(idx, 1);
      }),
    },
  };
  return {
    chrome: { downloads },
    downloads,
    setItem(item: chrome.downloads.DownloadItem) {
      items.set(item.id, item);
    },
    emitCreated(item: chrome.downloads.DownloadItem) {
      items.set(item.id, item);
      for (const listener of [...createdListeners]) listener(item);
    },
    emitChanged(delta: chrome.downloads.DownloadDelta) {
      for (const listener of [...changedListeners]) listener(delta);
    },
  };
}

describe('cdp download waits', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('returns a recent completed download matching filename or URL', async () => {
    const { chrome, downloads } = chromeMockForDownloads([
      {
        id: 7,
        filename: '/tmp/receipt.pdf',
        url: 'https://app.example/download?id=receipt',
        finalUrl: 'https://cdn.example/receipt.pdf',
        mime: 'application/pdf',
        state: 'complete',
        totalBytes: 1234,
        danger: 'safe',
        startTime: new Date().toISOString(),
      } as chrome.downloads.DownloadItem,
    ]);
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    const result = await mod.waitForDownload('receipt', 1000);

    expect(result).toMatchObject({
      downloaded: true,
      id: 7,
      filename: '/tmp/receipt.pdf',
      state: 'complete',
    });
    expect(downloads.onCreated.removeListener).toHaveBeenCalledTimes(1);
    expect(downloads.onChanged.removeListener).toHaveBeenCalledTimes(1);
  });

  it('waits for a matching in-progress download to complete', async () => {
    const mock = chromeMockForDownloads();
    vi.stubGlobal('chrome', mock.chrome);

    const mod = await import('./cdp');
    const promise = mod.waitForDownload('invoice', 1000);
    await Promise.resolve();

    const started = {
      id: 42,
      filename: '/tmp/invoice.crdownload',
      url: 'https://app.example/invoice',
      finalUrl: 'https://app.example/invoice',
      mime: 'application/pdf',
      state: 'in_progress',
      totalBytes: 0,
      danger: 'safe',
      startTime: new Date().toISOString(),
    } as chrome.downloads.DownloadItem;
    mock.emitCreated(started);
    mock.setItem({ ...started, filename: '/tmp/invoice.pdf', state: 'complete', totalBytes: 4567 });
    mock.emitChanged({ id: 42, state: { current: 'complete', previous: 'in_progress' } } as chrome.downloads.DownloadDelta);

    await expect(promise).resolves.toMatchObject({
      downloaded: true,
      id: 42,
      filename: '/tmp/invoice.pdf',
      state: 'complete',
    });
  });
});

describe('cdp network capture survives forced re-attach', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createReattachMock() {
    const onDetachListeners: Array<(source: { tabId?: number }) => void> = [];
    let failNextHealthCheck = false;
    let networkEnableCount = 0;
    const debuggerApi = {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async ({ tabId }: { tabId?: number }) => {
        // Chrome fires onDetach whenever the debugger detaches from a tab.
        for (const fn of onDetachListeners) fn({ tabId });
      }),
      sendCommand: vi.fn(async (_target: unknown, method: string, params?: any) => {
        if (method === 'Runtime.evaluate' && params?.expression === '1') {
          if (failNextHealthCheck) {
            failNextHealthCheck = false;
            throw new Error('Inspected target navigated or closed');
          }
          return { result: { value: '1' } };
        }
        if (method === 'Network.enable') {
          networkEnableCount += 1;
          return {};
        }
        return {};
      }),
      onDetach: { addListener: vi.fn((fn: (s: { tabId?: number }) => void) => { onDetachListeners.push(fn); }) },
      onEvent: { addListener: vi.fn() },
    };
    const tabs = {
      get: vi.fn(async () => ({ id: 1, windowId: 1, url: 'https://x.com/home' })),
      onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
    };
    return {
      chrome: { tabs, debugger: debuggerApi, scripting: {}, runtime: { id: 'opencli-test' } },
      debuggerApi,
      failNextHealthCheck: () => { failNextHealthCheck = true; },
      networkEnableCount: () => networkEnableCount,
    };
  }

  it('preserves armed network capture and re-enables Network across a forced re-attach', async () => {
    const mock = createReattachMock();
    vi.stubGlobal('chrome', mock.chrome);

    const mod = await import('./cdp');
    // Wire the onDetach handler that wipes networkCaptures on detach.
    mod.registerListeners();

    await mod.startNetworkCapture(1);
    expect(mod.hasActiveNetworkCapture(1)).toBe(true);
    const enablesAfterStart = mock.networkEnableCount();

    // The next ensureAttached health-check throws, forcing a detach + re-attach.
    // The detach fires onDetach (which deletes the capture) and disables the
    // Network domain — the capture must be restored, not silently dropped.
    mock.failNextHealthCheck();
    await mod.ensureAttached(1);

    expect(mod.hasActiveNetworkCapture(1)).toBe(true);
    expect(mock.networkEnableCount()).toBeGreaterThan(enablesAfterStart);
  });
});

describe('cdp network capture correctness', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createNetworkMock() {
    const onEventListeners: Array<(source: chrome.debugger.Debuggee, method: string, params: Record<string, unknown>) => void | Promise<void>> = [];
    const debuggerApi = {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async (_target: unknown, method: string, params?: { expression?: string }): Promise<unknown> => {
        if (method === 'Runtime.evaluate' && params?.expression === '1') return { result: { value: '1' } };
        if (method === 'Network.getRequestPostData') return {}; // no override; use inline postData
        return {};
      }),
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: vi.fn((fn) => { onEventListeners.push(fn); }) },
    };
    const tabs = {
      get: vi.fn(async () => ({ id: 1, windowId: 1, url: 'https://x.com/home' })),
      onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
    };
    const fire = async (method: string, params: Record<string, unknown>) => {
      for (const fn of onEventListeners) await fn({ tabId: 1 }, method, params);
    };
    return {
      chrome: { tabs, debugger: debuggerApi, scripting: {}, runtime: { id: 'opencli-test' } },
      fire,
    };
  }

  it('preserves the original POST body when a captured request follows a redirect', async () => {
    const mock = createNetworkMock();
    vi.stubGlobal('chrome', mock.chrome);
    const mod = await import('./cdp');
    mod.registerListeners();
    await mod.startNetworkCapture(1, 'api.example');

    // Initial POST with a body.
    await mock.fire('Network.requestWillBeSent', {
      requestId: 'r1',
      request: { url: 'https://api.example/login', method: 'POST', postData: 'user=a&pass=b', hasPostData: true },
    });
    // The 302 target re-fires with the SAME requestId, carried via redirectResponse,
    // as a GET with no postData — this must NOT wipe the captured body.
    await mock.fire('Network.requestWillBeSent', {
      requestId: 'r1',
      redirectResponse: { status: 302, url: 'https://api.example/login' },
      request: { url: 'https://api.example/home', method: 'GET' },
    });

    const entries = await mod.readNetworkCapture(1);
    expect(entries).toHaveLength(1);
    expect(entries[0].requestBodyPreview).toBe('user=a&pass=b');
    expect(entries[0].requestBodyKind).toBe('string');
  });

  it('keeps default drain behavior and does not resurrect a late response', async () => {
    const mock = createNetworkMock();
    vi.stubGlobal('chrome', mock.chrome);
    const mod = await import('./cdp');
    mod.registerListeners();
    await mod.startNetworkCapture(1, 'api.example');
    await mock.fire('Network.requestWillBeSent', { requestId: 'drain', request: { url: 'https://api.example/x', method: 'GET' } });
    expect(await mod.readNetworkCapture(1)).toHaveLength(1);
    await mock.fire('Network.responseReceived', { requestId: 'drain', response: { status: 200 } });
    await mock.fire('Network.loadingFinished', { requestId: 'drain' });
    expect(await mod.readNetworkCapture(1, true)).toEqual([]);
  });

  it('reindexes pending requests after failed captures are drained', async () => {
    const mock = createNetworkMock();
    mock.chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) =>
      method === 'Network.getResponseBody' ? { body: 'body' } : {});
    vi.stubGlobal('chrome', mock.chrome);
    const mod = await import('./cdp');
    mod.registerListeners();
    await mod.startNetworkCapture(1, 'api.example');
    for (const requestId of ['done', 'pending']) {
      await mock.fire('Network.requestWillBeSent', { requestId, request: { url: 'https://api.example/' + requestId, method: 'GET' } });
    }
    await mock.fire('Network.loadingFailed', { requestId: 'done' });
    expect(await mod.readNetworkCapture(1, true)).toHaveLength(2);
    await mock.fire('Network.responseReceived', { requestId: 'pending', response: { status: 201 } });
    await mock.fire('Network.loadingFinished', { requestId: 'pending' });
    expect(await mod.readNetworkCapture(1, true)).toEqual([
      expect.objectContaining({ requestId: 'pending', responseStatus: 201, responsePreview: 'body', captureComplete: true }),
    ]);
    expect(await mod.readNetworkCapture(1, true)).toEqual([]);
  });

  it('retains an in-flight entry until its response body is captured', async () => {
    const mock = createNetworkMock();
    let releaseBody!: (value: unknown) => void;
    const body = new Promise(resolve => { releaseBody = resolve; });
    mock.chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) =>
      method === 'Network.getResponseBody' ? body : {});
    vi.stubGlobal('chrome', mock.chrome);
    const mod = await import('./cdp');
    mod.registerListeners();
    await mod.startNetworkCapture(1, 'api.example');

    await mock.fire('Network.requestWillBeSent', {
      requestId: 'r2',
      request: { url: 'https://api.example/x', method: 'GET' },
    });
    const first = await mod.readNetworkCapture(1, true);
    expect(first).toHaveLength(1);
    expect(first[0].captureComplete).not.toBe(true);

    await mock.fire('Network.responseReceived', {
      requestId: 'r2',
      response: { url: 'https://api.example/x', status: 200, mimeType: 'text/html' },
    });
    const finishing = mock.fire('Network.loadingFinished', { requestId: 'r2' });
    const second = await mod.readNetworkCapture(1, true);
    expect(second[0].responseStatus).toBe(200);
    expect(second[0].responsePreview).toBeUndefined();
    releaseBody({ body: '{"ok":true}', base64Encoded: false });
    await finishing;
    const completed = await mod.readNetworkCapture(1, true);
    expect(completed).toHaveLength(1);
    expect(completed[0].responsePreview).toBe('{"ok":true}');
    expect(completed[0].captureComplete).toBe(true);
    expect(completed[0].requestId).toBe('r2');
    expect(await mod.readNetworkCapture(1, true)).toEqual([]);
  });

  it('does not drain a response before delayed request post data arrives', async () => {
    const mock = createNetworkMock();
    let releasePostData!: (value: unknown) => void;
    const postData = new Promise(resolve => { releasePostData = resolve; });
    mock.chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Network.getRequestPostData') return postData;
      if (method === 'Network.getResponseBody') return { body: '{"clips":[]}', base64Encoded: false };
      return {};
    });
    vi.stubGlobal('chrome', mock.chrome);
    const mod = await import('./cdp');
    mod.registerListeners();
    await mod.startNetworkCapture(1, 'api.example');
    const requesting = mock.fire('Network.requestWillBeSent', {
      requestId: 'r3',
      request: { url: 'https://api.example/generate', method: 'POST', hasPostData: true },
    });
    await mock.fire('Network.responseReceived', {
      requestId: 'r3', response: { url: 'https://api.example/generate', status: 200 },
    });
    await mock.fire('Network.loadingFinished', { requestId: 'r3' });
    const early = await mod.readNetworkCapture(1, true);
    expect(early[0].responsePreview).toBe('{"clips":[]}');
    expect(early[0].requestBodyPreview).toBe('');
    expect(early[0].captureComplete).not.toBe(true);
    releasePostData({ postData: '{"prompt":"test"}' });
    await requesting;
    const completed = await mod.readNetworkCapture(1, true);
    expect(completed[0].requestBodyPreview).toBe('{"prompt":"test"}');
    expect(completed[0].captureComplete).toBe(true);
    expect(await mod.readNetworkCapture(1, true)).toEqual([]);
  });
});

describe('cdp evaluateInFrame stale context fallback', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to the frame target when the cached context id went stale', async () => {
    const debuggerEventListeners: Array<(source: chrome.debugger.Debuggee, method: string, params: Record<string, unknown>) => void> = [];
    const debuggerApi = {
      attach: vi.fn(async () => {}),
      detach: vi.fn(async () => {}),
      getTargets: vi.fn(async () => [
        { id: 'stale-frame', type: 'other', url: 'https://frame.test', tabId: 1 },
      ]),
      sendCommand: vi.fn(async (target, method, params) => {
        if (method === 'Runtime.enable') return {};
        // The cached context id is stale after the frame navigated: CDP rejects.
        if (method === 'Runtime.evaluate' && params?.contextId === 99) {
          throw new Error('Cannot find context with specified id');
        }
        if (target?.targetId === 'stale-frame' && method === 'Runtime.evaluate') {
          return { result: { value: 'frame-ok' } };
        }
        return {};
      }),
      onDetach: { addListener: vi.fn() },
      onEvent: { addListener: vi.fn((fn) => { debuggerEventListeners.push(fn); }) },
    };
    const tabs = {
      get: vi.fn(async () => ({ id: 1, windowId: 1, url: 'https://x.com/home' })),
      onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
    };
    vi.stubGlobal('chrome', { tabs, debugger: debuggerApi, scripting: {}, runtime: { id: 'opencli-test' } });

    const mod = await import('./cdp');
    mod.registerFrameTracking();
    // Cache a context id (99) for the frame, which then goes stale.
    for (const fn of debuggerEventListeners) {
      fn({ tabId: 1 }, 'Runtime.executionContextCreated', {
        context: { id: 99, auxData: { frameId: 'stale-frame', isDefault: true } },
      });
    }

    const result = await mod.evaluateInFrame(1, 'document.title', 'stale-frame');

    expect(result).toBe('frame-ok');
    expect(debuggerApi.attach).toHaveBeenCalledWith({ targetId: 'stale-frame' }, '1.3');
  });
});

describe('cdp command deadline', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function createHangingChromeMock() {
    const { chrome, debuggerApi } = createChromeMock();
    // A page-blocking native dialog (alert/confirm) makes Runtime.evaluate
    // never resolve; every other command still works.
    debuggerApi.sendCommand = vi.fn((_target: unknown, method: string) => {
      if (method === 'Runtime.evaluate') return new Promise<never>(() => {});
      return Promise.resolve({});
    }) as typeof debuggerApi.sendCommand;
    return { chrome, debuggerApi };
  }

  it('evaluate rejects instead of hanging forever when Runtime.evaluate never resolves', async () => {
    vi.useFakeTimers();
    const { chrome } = createHangingChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    const pending = mod.evaluate(1, 'alert("blocked")');
    const assertion = expect(pending).rejects.toThrow(/timed out after 60s/);
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });

  it('evaluate honors a caller-supplied deadline from the command timeout', async () => {
    vi.useFakeTimers();
    const { chrome } = createHangingChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    const pending = mod.evaluate(1, 'alert("blocked")', false, 10_000);
    const assertion = expect(pending).rejects.toThrow(/timed out after 10s/);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });
});

describe('frame dispatch boundaries', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('does not evaluate again when a running frame context is destroyed', async () => {
    const { chrome, debuggerApi, debuggerEventListeners } = createChromeMock();
    const evaluations = vi.fn();
    debuggerApi.getTargets = vi.fn(async () => [{ id: 'checkout', type: 'other', tabId: 1, url: 'https://pay.example/' }]);
    debuggerApi.sendCommand = vi.fn(async (_target: unknown, method: string, params?: any) => {
      if (method === 'Runtime.evaluate' && params?.expression === 'submit()') {
        evaluations();
        if (params.contextId) throw new Error('Execution context was destroyed.');
      }
      return { result: { value: 'ok' } };
    });
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./cdp');
    mod.registerFrameTracking();
    for (const listener of debuggerEventListeners) {
      listener({ tabId: 1 }, 'Runtime.executionContextCreated',
        { context: { id: 22, auxData: { frameId: 'checkout', isDefault: true } } });
    }
    await expect(mod.evaluateInFrame(1, 'submit()', 'checkout')).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(evaluations).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch after frame resolution consumed the command budget', async () => {
    vi.useFakeTimers();
    const { chrome, debuggerApi } = createChromeMock();
    debuggerApi.getTargets = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 1000);
      return [{ id: 'checkout', type: 'other', tabId: 1, url: 'https://pay.example/' }];
    });
    debuggerApi.sendCommand = vi.fn(async () => ({ result: { value: 'ok' } }));
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./cdp');
    await expect(mod.evaluateInFrame(1, 'submit()', 'checkout', false, 500)).rejects.toMatchObject({ code: 'command_expired' });
    expect(debuggerApi.sendCommand).not.toHaveBeenCalledWith(expect.anything(), 'Runtime.evaluate',
      expect.objectContaining({ expression: 'submit()' }));
  });
});

describe('OOPIF dialog tracking, handleJavaScriptDialog, and console ring buffer', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('maps OOPIF frameTarget dialog events back to parent tabId, aborts in-flight frame eval immediately, and never leaks defaultPrompt', async () => {
    const { chrome, debuggerApi, debuggerEventListeners } = createChromeMock();
    let resolveHangingEval: (() => void) | undefined;
    debuggerApi.getTargets = vi.fn(async () => [
      { id: 'oopif-dialog-target', type: 'other', tabId: 1, url: 'https://frame.example/pay' },
    ]);
    debuggerApi.sendCommand = vi.fn(async (target: any, method: string, params?: any): Promise<any> => {
      if (target?.targetId === 'oopif-dialog-target' && method === 'Runtime.evaluate' && params?.expression === 'triggerConfirm()') {
        return new Promise<any>((resolve) => {
          resolveHangingEval = () => resolve({});
          setTimeout(() => {
            for (const fn of debuggerEventListeners) {
              // Chrome fires OOPIF dialog event with source.targetId and NO source.tabId!
              (fn as any)(
                { targetId: 'oopif-dialog-target' },
                'Page.javascriptDialogOpening',
                {
                  type: 'prompt',
                  message: 'Enter verification code',
                  url: 'https://frame.example/pay',
                  defaultPrompt: 'SUPER_SECRET_DEFAULT_PROMPT',
                },
              );
            }
          }, 10);
        });
      }
      if (method === 'Runtime.evaluate') return { result: { value: 'resumed-ok' } };
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    mod.registerListeners();
    mod.registerFrameTracking();

    // In-flight OOPIF evaluation aborts immediately instead of hanging 60s
    await expect(mod.evaluateInFrame(1, 'triggerConfirm()', 'oopif-dialog-target')).rejects.toMatchObject({
      code: 'command_result_unknown',
    });
    resolveHangingEval?.();

    // Subsequent evaluate on parent tab is blocked with exact #2725 message (no defaultPrompt leak!)
    await expect(mod.evaluate(1, 'document.title')).rejects.toThrow(/^JavaScript dialog is open on tab 1\.$/);

    // Status exposes { type, message, url, openedAt } without defaultPrompt
    const status = await mod.handleJavaScriptDialog(1, 'status');
    expect(status.open).toBe(true);
    expect(status.dialog).toMatchObject({
      type: 'prompt',
      message: 'Enter verification code',
      url: 'https://frame.example/pay',
    });
    expect(status.dialog).not.toHaveProperty('defaultPrompt');
    expect(JSON.stringify(status)).not.toContain('SUPER_SECRET_DEFAULT_PROMPT');

    // Accepting routes Page.handleJavaScriptDialog to the OOPIF targetId and unblocks tab 1 immediately
    const accepted = await mod.handleJavaScriptDialog(1, 'accept', '123456');
    expect(accepted).toMatchObject({ open: false, handled: 'accept' });
    expect(debuggerApi.sendCommand).toHaveBeenCalledWith(
      { targetId: 'oopif-dialog-target' },
      'Page.handleJavaScriptDialog',
      { accept: true, promptText: '123456' },
    );
    await expect(mod.evaluate(1, 'document.title')).resolves.toBe('resumed-ok');
  });

  it('buffers Runtime.consoleAPICalled & Runtime.exceptionThrown up to 200 entries per tab and filters by level', async () => {
    const { chrome, debuggerEventListeners } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./cdp');
    mod.registerListeners();
    await mod.ensureAttached(1);

    const emit = (method: string, params: Record<string, unknown>) => {
      for (const fn of debuggerEventListeners) fn({ tabId: 1 }, method, params);
    };

    for (let i = 0; i < 205; i++) {
      emit('Runtime.consoleAPICalled', {
        type: i === 203 ? 'warning' : 'log',
        args: [{ type: 'string', value: `msg-${i}` }],
        timestamp: 1_760_000_000_000 + i,
        stackTrace: { callFrames: [{ url: 'https://x.com/app.js', lineNumber: i }] },
      });
    }
    emit('Runtime.exceptionThrown', {
      timestamp: 1_760_000_000_999,
      exceptionDetails: {
        text: 'Uncaught',
        url: 'https://x.com/crash.js',
        lineNumber: 42,
        exception: { description: 'TypeError: boom' },
      },
    });

    // Ring buffer capped at 200 (entries 0..5 evicted)
    const all = mod.readConsoleMessages(1);
    expect(all).toHaveLength(200);
    expect(all[0].text).toBe('msg-6');
    expect(all.at(-1)).toMatchObject({
      type: 'exception',
      text: 'TypeError: boom',
      url: 'https://x.com/crash.js',
      lineNumber: 42,
    });

    const warnings = mod.readConsoleMessages(1, { level: 'warn' });
    expect(warnings).toHaveLength(1);
    expect(warnings[0].text).toBe('msg-203');

    const errors = mod.readConsoleMessages(1, { level: 'error' });
    expect(errors).toHaveLength(1);
    expect(errors[0].text).toBe('TypeError: boom');

    await mod.detach(1);
    expect(mod.readConsoleMessages(1)).toEqual([]);
  });
});
