import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener<T extends (...args: any[]) => void> = {
  addListener: any;
  removeListener?: any;
};

type MockTab = {
  id: number;
  windowId: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  active?: boolean;
  status?: string;
  groupId?: number;
};

type MockTabGroup = {
  id: number;
  windowId: number;
  title?: string;
  color?: chrome.tabGroups.ColorEnum;
  collapsed?: boolean;
};

const leaseKey = (surface: 'browser' | 'adapter', session: string): string =>
  `${surface}\u0000${encodeURIComponent(session)}`;
const browserKey = (session: string): string => leaseKey('browser', session);
const adapterKey = (session: string): string => leaseKey('adapter', session);

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createChromeMock() {
  let nextTabId = 10;
  let nextGroupId = 100;
  const storageState: Record<string, unknown> = {};
  const sessionStorageState: Record<string, unknown> = {};
  const tabs: MockTab[] = [
    { id: 1, windowId: 1, url: 'https://automation.example', title: 'automation', active: true, status: 'complete', groupId: -1 },
    { id: 2, windowId: 2, url: 'https://user.example', title: 'user', active: true, status: 'complete', groupId: -1 },
    { id: 3, windowId: 1, url: 'chrome://extensions', title: 'chrome', active: false, status: 'complete', groupId: -1 },
  ];
  const groups: MockTabGroup[] = [];
  let lastFocusedWindowId = 2;

  const removeEmptyGroups = () => {
    for (let i = groups.length - 1; i >= 0; i -= 1) {
      const group = groups[i];
      if (!tabs.some((tab) => tab.groupId === group.id)) groups.splice(i, 1);
    }
  };

  const query = vi.fn(async (queryInfo: { windowId?: number; active?: boolean; lastFocusedWindow?: boolean; groupId?: number } = {}) => {
    return tabs.filter((tab) => {
      if (queryInfo.windowId !== undefined && tab.windowId !== queryInfo.windowId) return false;
      if (queryInfo.lastFocusedWindow && tab.windowId !== lastFocusedWindowId) return false;
      if (queryInfo.active !== undefined && !!tab.active !== queryInfo.active) return false;
      if (queryInfo.groupId !== undefined && tab.groupId !== queryInfo.groupId) return false;
      return true;
    });
  });
  const create = vi.fn(async ({ windowId, url, active }: { windowId?: number; url?: string; active?: boolean }) => {
    const tab: MockTab = {
      id: nextTabId++,
      windowId: windowId ?? 999,
      url,
      title: url ?? 'blank',
      active: !!active,
      status: 'complete',
      groupId: -1,
    };
    tabs.push(tab);
    return tab;
  });
  const update = vi.fn(async (tabId: number, updates: { active?: boolean; url?: string }) => {
    const tab = tabs.find((entry) => entry.id === tabId);
    if (!tab) throw new Error(`Unknown tab ${tabId}`);
    if (updates.active !== undefined) tab.active = updates.active;
    if (updates.url !== undefined) tab.url = updates.url;
    return tab;
  });

  const chrome = {
    tabs: {
      query,
      create,
      update,
      remove: vi.fn(async (_tabId: number) => {}),
      get: vi.fn(async (tabId: number) => {
        const tab = tabs.find((entry) => entry.id === tabId);
        if (!tab) throw new Error(`Unknown tab ${tabId}`);
        return tab;
      }),
      move: vi.fn(async (tabId: number, moveProps: { windowId: number; index: number }) => {
        const tab = tabs.find((entry) => entry.id === tabId);
        if (!tab) throw new Error(`Unknown tab ${tabId}`);
        tab.windowId = moveProps.windowId;
        tab.groupId = -1;
        removeEmptyGroups();
        return tab;
      }),
      group: vi.fn(async (options: { tabIds?: number | number[]; groupId?: number; createProperties?: { windowId?: number } }) => {
        const tabIds = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds].filter((id): id is number => typeof id === 'number');
        let groupId = options.groupId;
        if (groupId === undefined) {
          groupId = nextGroupId++;
          groups.push({
            id: groupId,
            windowId: options.createProperties?.windowId ?? tabs.find((tab) => tab.id === tabIds[0])?.windowId ?? 1,
            collapsed: false,
          });
        }
        for (const tabId of tabIds) {
          const tab = tabs.find((entry) => entry.id === tabId);
          if (!tab) throw new Error(`Unknown tab ${tabId}`);
          tab.groupId = groupId;
          const group = groups.find((entry) => entry.id === groupId);
          if (group) tab.windowId = group.windowId;
        }
        removeEmptyGroups();
        return groupId;
      }),
      ungroup: vi.fn(async (tabIds: number | number[]) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const tabId of ids) {
          const tab = tabs.find((entry) => entry.id === tabId);
          if (tab) tab.groupId = -1;
        }
        removeEmptyGroups();
      }),
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() } as Listener<(id: number, info: chrome.tabs.TabChangeInfo) => void>,
      onRemoved: { addListener: vi.fn() } as Listener<(tabId: number) => void>,
    },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      get: vi.fn(async (groupId: number) => {
        const group = groups.find((entry) => entry.id === groupId);
        if (!group) throw new Error(`No group with id: ${groupId}`);
        return group;
      }),
      query: vi.fn(async (queryInfo: { windowId?: number; title?: string; color?: chrome.tabGroups.ColorEnum } = {}) => groups.filter((group) => {
        if (queryInfo.windowId !== undefined && group.windowId !== queryInfo.windowId) return false;
        if (queryInfo.title !== undefined && group.title !== queryInfo.title) return false;
        if (queryInfo.color !== undefined && group.color !== queryInfo.color) return false;
        return true;
      })),
      update: vi.fn(async (groupId: number, updates: { title?: string; color?: chrome.tabGroups.ColorEnum; collapsed?: boolean }) => {
        const group = groups.find((entry) => entry.id === groupId);
        if (!group) throw new Error(`Unknown group ${groupId}`);
        Object.assign(group, updates);
        return group;
      }),
    },
    debugger: {
      getTargets: vi.fn(async () => tabs.map(t => ({
        type: 'page',
        id: `target-${t.id}`,
        tabId: t.id,
        url: t.url ?? '',
        title: t.title ?? '',
        attached: false,
      }))),
      attach: vi.fn(),
      detach: vi.fn(),
      sendCommand: vi.fn(),
      onDetach: { addListener: vi.fn(), removeListener: vi.fn() } as Listener<(source: { tabId?: number }, reason: string) => void>,
      onEvent: { addListener: vi.fn() } as Listener<(source: any, method: string, params: any) => void>,
    },
    windows: {
      get: vi.fn(async (windowId: number): Promise<{ id: number; type?: string; focused: boolean }> => ({ id: windowId, type: 'normal', focused: windowId === lastFocusedWindowId })),
      create: vi.fn(async ({ url, focused, width, height, type }: any) => ({ id: 1, url, focused, width, height, type })),
      remove: vi.fn(async (_windowId: number) => {}),
      onRemoved: { addListener: vi.fn() } as Listener<(windowId: number) => void>,
    },
    alarms: {
      create: vi.fn(),
      clear: vi.fn(),
      onAlarm: { addListener: vi.fn() } as Listener<(alarm: { name: string }) => void>,
    },
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: storageState[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(storageState, items);
        }),
        remove: vi.fn(async (key: string) => {
          delete storageState[key];
        }),
      },
      session: {
        get: vi.fn(async (key: string) => ({ [key]: sessionStorageState[key] })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(sessionStorageState, items);
        }),
      },
    },
    runtime: {
      onInstalled: { addListener: vi.fn() } as Listener<() => void>,
      onStartup: { addListener: vi.fn() } as Listener<() => void>,
      onMessage: { addListener: vi.fn() } as Listener<(msg: unknown, sender: unknown, sendResponse: (value: unknown) => void) => void>,
      getManifest: vi.fn(() => ({ version: 'test-version' })),
      getURL: vi.fn((path: string) => `chrome-extension://opencli/${path}`),
    },
    cookies: {
      getAll: vi.fn(async () => []),
    },
  };

  return {
    chrome,
    tabs,
    groups,
    query,
    create,
    update,
    setLastFocusedWindowId: (windowId: number) => { lastFocusedWindowId = windowId; },
  };
}

describe('background tab isolation', () => {
  beforeEach(() => {
    vi.doUnmock('./cdp');
    vi.resetModules();
    vi.useRealTimers();
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('__opencliTestInitialTabSettleMs', 0);
    // Most tests exercise tab/session behavior, not daemon reconnect cadence.
    // Keep the startup ping pending unless a test explicitly controls it.
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
  });

  afterEach(async () => {
    vi.useRealTimers();
    // Let each module's fire-and-forget startup recovery + connect() settle
    // under THIS test's fetch stub. Otherwise a slow recovery can spill its
    // connect into the next test and open a stray socket against that test's
    // stub, corrupting the shared MockWebSocket.instances count.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('lists only automation-window web tabs', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleTabs({ id: '1', action: 'tabs', op: 'list', session: adapterKey('twitter') }, adapterKey('twitter'));

    expect(result.ok).toBe(true);
    expect(result.data).toEqual([
      {
        index: 0,
        page: 'target-1',
        url: 'https://automation.example',
        title: 'automation',
        active: true,
      },
    ]);
  });

  it('lists cross-origin frames in the same order exposed by snapshot [F#] markers', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.enable') return {};
      if (method === 'Runtime.evaluate') return { result: { value: 1 } };
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://main.example/' },
            childFrames: [
              {
                frame: { id: 'same-origin-parent', url: 'https://main.example/embed' },
                childFrames: [
                  {
                    frame: { id: 'cross-origin-nested', url: 'https://x.example/widget', name: 'nested-x' },
                    childFrames: [
                      {
                        frame: { id: 'hidden-descendant', url: 'https://x.example/inner' },
                      },
                    ],
                  },
                ],
              },
              {
                frame: { id: 'cross-origin-sibling', url: 'https://y.example/iframe', name: 'sibling-y' },
              },
            ],
          },
        };
      }
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({ id: 'frames', action: 'frames', session: 'twitter', surface: 'adapter' });

    expect(result.ok).toBe(true);
    expect(result.data).toEqual([
      { index: 0, frameId: 'cross-origin-nested', url: 'https://x.example/widget', name: 'nested-x' },
      { index: 1, frameId: 'cross-origin-sibling', url: 'https://y.example/iframe', name: 'sibling-y' },
    ]);
  });

  it('appends out-of-process iframe targets the page frame tree cannot see (#2223)', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Page.getFrameTree') {
        // A genuine OOPIF never appears in the parent target's frame tree.
        return { frameTree: { frame: { id: 'root', url: 'http://localhost:8000/oopif.html' } } };
      }
      return {};
    });
    // chrome.debugger.getTargets lists OOPIFs as type "other"; the tab's own
    // page target, root/local frame ids, devtools targets, tab-level root-URL
    // "other" targets, and other tabs' frames must not leak in.
    (chrome.debugger.getTargets as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'target-1', type: 'page', url: 'http://localhost:8000/oopif.html', tabId: 1 },
      { id: 'root', type: 'other', url: 'https://should-be-excluded-by-tree-id.example/', tabId: 1 },
      { id: 'tab-target-other', type: 'other', url: 'http://localhost:8000/oopif.html', tabId: 1 },
      { id: 'devtools-target', type: 'other', url: 'devtools://devtools/bundled/inspector.html', tabId: 1 },
      { id: 'oopif-abc', type: 'other', url: 'https://example.com/', title: 'Example Domain', tabId: 1 },
      { id: 'oopif-other-tab', type: 'other', url: 'https://elsewhere.test/', tabId: 2 },
    ]);
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({ id: 'frames', action: 'frames', session: 'twitter', surface: 'adapter' });

    expect(result.ok).toBe(true);
    expect(result.data).toEqual([
      { index: 0, frameId: 'oopif-abc', url: 'https://example.com/', name: 'Example Domain' },
    ]);
  });

  it('orders appended OOPIF targets deterministically by target id (#2223)', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'root', url: 'https://main.example/' } } };
      }
      return {};
    });
    (chrome.debugger.getTargets as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'zzz-frame', type: 'other', url: 'https://z.example/', tabId: 1 },
      { id: 'aaa-frame', type: 'other', url: 'https://a.example/', tabId: 1 },
    ]);
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const first = await mod.__test__.handleCommand({ id: 'frames-1', action: 'frames', session: 'twitter', surface: 'adapter' });
    const second = await mod.__test__.handleCommand({ id: 'frames-2', action: 'frames', session: 'twitter', surface: 'adapter' });

    expect(first.data).toEqual(second.data);
    expect((first.data as Array<{ frameId: string }>).map((frame) => frame.frameId)).toEqual(['aaa-frame', 'zzz-frame']);
  });

  it('routes exec frameIndex into an out-of-process iframe target by exact id (#2223)', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const evaluateInFrame = vi.fn(async () => 'oopif-result');
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => [
        { targetId: 'oopif-abc', url: 'https://example.com/', name: 'Example Domain' },
      ]),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      evaluateAsync: vi.fn(async () => 'main-result'),
      evaluateInFrame,
      getFrameTree: vi.fn(async () => ({
        frameTree: { frame: { id: 'root', url: 'http://localhost:8000/oopif.html' } },
      })),
      screenshot: vi.fn(),
      setFileInputFiles: vi.fn(),
      insertText: vi.fn(),
      startNetworkCapture: vi.fn(),
      readNetworkCapture: vi.fn(async () => []),
      ensureAttached: vi.fn(),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const listResult = await mod.__test__.handleCommand({ id: 'frames', action: 'frames', session: 'twitter', surface: 'adapter' });
    const execResult = await mod.__test__.handleCommand({
      id: 'exec-in-oopif',
      action: 'exec',
      code: 'location.href',
      frameIndex: 0,
      session: 'twitter',
      surface: 'adapter',
    });

    expect(listResult.ok).toBe(true);
    expect(listResult.data).toEqual([
      { index: 0, frameId: 'oopif-abc', url: 'https://example.com/', name: 'Example Domain' },
    ]);
    expect(execResult.ok).toBe(true);
    expect(evaluateInFrame).toHaveBeenCalledWith(1, 'location.href', 'oopif-abc', false, undefined);
  });

  it('does not parse lease-key separators from command session fields', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    expect(mod.__test__.getSessionName(adapterKey('twitter'))).toBe(adapterKey('twitter'));
    expect(mod.__test__.getCommandSurface({ session: adapterKey('twitter') })).toBe('browser');
    expect(mod.__test__.getCommandSurface({ session: browserKey('work'), surface: 'adapter' })).toBe('adapter');
  });

  it('routes structured command session and surface fields without encoded lease keys', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async () => ({}));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({
      id: 'structured-cdp',
      action: 'cdp',
      session: 'twitter',
      surface: 'adapter',
      cdpMethod: 'Accessibility.enable',
      cdpParams: {},
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      'Accessibility.enable',
      {},
    );
  });

  it('does not route encoded adapter lease keys through the command session backdoor', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async () => ({}));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({
      id: 'encoded-session',
      action: 'cdp',
      session: adapterKey('twitter'),
      cdpMethod: 'Accessibility.enable',
      cdpParams: {},
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(mod.__test__.getSession(adapterKey('twitter'))).toEqual(expect.objectContaining({
      surface: 'adapter',
      session: 'twitter',
    }));
    expect(mod.__test__.getSession(browserKey(adapterKey('twitter')))).toEqual(expect.objectContaining({
      surface: 'browser',
      session: adapterKey('twitter'),
    }));
  });

  it('allows Accessibility.enable through the guarded CDP passthrough', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async () => ({}));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({
      id: 'ax-enable',
      action: 'cdp',
      session: 'twitter',
      surface: 'adapter',
      cdpMethod: 'Accessibility.enable',
      cdpParams: {},
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      'Accessibility.enable',
      {},
    );
  });

  it('routes frame-target CDP passthrough calls through the iframe target', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') return { result: { value: 1 } };
      if (method === 'Target.attachToTarget') return { sessionId: 'session-1' };
      if (method === 'Target.sendMessageToTarget') return {};
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const sendCommandInFrameTarget = vi.fn(async () => ({ nodes: [] }));
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => []),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      ensureAttached: vi.fn(async () => {}),
      sendCommandInFrameTarget,
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleCommand({
      id: 'frame-ax',
      action: 'cdp',
      session: 'twitter',
      surface: 'adapter',
      cdpMethod: 'Accessibility.getFullAXTree',
      cdpParams: { frameId: 'cross-frame', sessionId: 'target', targetUrl: 'https://frame.test/' },
    });

    expect(result).toEqual(expect.objectContaining({
      ok: true,
      data: expect.objectContaining({ nodes: [] }),
    }));
    expect(sendCommandInFrameTarget).toHaveBeenCalledWith(
      1,
      'cross-frame',
      'Accessibility.getFullAXTree',
      {},
      false,
      30_000,
      'https://frame.test/',
    );
  });

  it('routes wait-download commands to the download observer', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const waitForDownload = vi.fn(async () => ({
      downloaded: true,
      filename: '/tmp/receipt.pdf',
      state: 'complete',
      elapsedMs: 12,
    }));
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => []),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      waitForDownload,
    }));

    const mod = await import('./background');
    const result = await mod.__test__.handleCommand({
      id: 'download',
      action: 'wait-download',
      pattern: 'receipt',
      timeoutMs: 1234,
      session: 'mercury',
      surface: 'adapter',
    });

    expect(result).toEqual({
      id: 'download',
      ok: true,
      data: {
        downloaded: true,
        filename: '/tmp/receipt.pdf',
        state: 'complete',
        elapsedMs: 12,
      },
    });
    expect(waitForDownload).toHaveBeenCalledWith('receipt', 1234);
  });

  describe('set-file-input without file URL access', () => {
    const fileAccessFailure = {
      ok: false,
      errorCode: 'file_access_denied',
      error: expect.stringMatching(/^Not allowed: /),
      errorHint: expect.stringContaining('Allow access to file URLs'),
    };

    async function upload(fileAccess: (() => Promise<boolean>) | undefined, cdpError?: Error) {
      const { chrome } = createChromeMock();
      vi.stubGlobal('chrome', { ...chrome, ...(fileAccess ? { extension: { isAllowedFileSchemeAccess: fileAccess } } : {}) });
      const setFileInputFiles = vi.fn(async () => { if (cdpError) throw cdpError; });
      vi.doMock('./cdp', () => ({
        registerListeners: vi.fn(),
        registerFrameTracking: vi.fn(),
        hasActiveNetworkCapture: vi.fn(() => false),
        detach: vi.fn(async () => {}),
        setFileInputFiles,
      }));
      const mod = await import('./background');
      mod.__test__.setAutomationWindowId(adapterKey('douyin'), 1);
      const result = await mod.__test__.handleCommand({
        id: 'upload',
        action: 'set-file-input',
        files: ['/tmp/a.mp4'],
        session: 'douyin',
        surface: 'adapter',
      });
      return { result, setFileInputFiles };
    }

    it('preserves successful uploads even if file URL access is disabled', async () => {
      const probe = vi.fn(async () => false);
      const { result } = await upload(probe);
      expect(result.ok).toBe(true);
      expect(probe).not.toHaveBeenCalled();
    });

    it('explains a denied file operation when file access is off', async () => {
      const { result, setFileInputFiles } = await upload(async () => false, new Error('{"code":-32000,"message":"Not allowed"}'));
      expect(result).toMatchObject(fileAccessFailure);
      expect(setFileInputFiles).toHaveBeenCalledTimes(1);
    });

    it('preserves a denial when the permission is unknown', async () => {
      const denied = new Error('{"code":-32000,"message":"Not allowed"}');
      expect((await upload(undefined, denied)).result.error).toBe(denied.message);
    });

    it('preserves a selector failure regardless of the permission', async () => {
      const unrelated = new Error('No element found matching selector');
      expect((await upload(async () => false, unrelated)).result.error).toBe(unrelated.message);
    });

    it('keeps the original CDP error when file access is on', async () => {
      const { result, setFileInputFiles } = await upload(async () => true, new Error('{"code":-32000,"message":"Not allowed"}'));
      expect(setFileInputFiles).toHaveBeenCalledWith(1, ['/tmp/a.mp4'], undefined, undefined);
      expect(result).toMatchObject({ ok: false, error: '{"code":-32000,"message":"Not allowed"}' });
      expect(result).not.toHaveProperty('errorHint');
    });
  });

  it('routes exec frameIndex through the same cross-origin frame ordering as handleFrames', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const evaluateInFrame = vi.fn(async () => 'frame-result');
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => []),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      evaluateAsync: vi.fn(async () => 'main-result'),
      evaluateInFrame,
      getFrameTree: vi.fn(async () => ({
        frameTree: {
          frame: { id: 'root', url: 'https://main.example/' },
          childFrames: [
            {
              frame: { id: 'same-origin-parent', url: 'https://main.example/embed' },
              childFrames: [
                { frame: { id: 'cross-origin-nested', url: 'https://x.example/widget', name: 'nested-x' } },
              ],
            },
            {
              frame: { id: 'cross-origin-sibling', url: 'https://y.example/iframe', name: 'sibling-y' },
            },
          ],
        },
      })),
      screenshot: vi.fn(),
      setFileInputFiles: vi.fn(),
      insertText: vi.fn(),
      startNetworkCapture: vi.fn(),
      readNetworkCapture: vi.fn(async () => []),
      ensureAttached: vi.fn(),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const listResult = await mod.__test__.handleCommand({ id: 'frames', action: 'frames', session: 'twitter', surface: 'adapter' });
    const execResult = await mod.__test__.handleCommand({
      id: 'exec-in-frame',
      action: 'exec',
      code: 'document.title',
      frameIndex: 0,
      session: 'twitter',
      surface: 'adapter',
    });

    expect(listResult.ok).toBe(true);
    expect(listResult.data).toEqual([
      { index: 0, frameId: 'cross-origin-nested', url: 'https://x.example/widget', name: 'nested-x' },
      { index: 1, frameId: 'cross-origin-sibling', url: 'https://y.example/iframe', name: 'sibling-y' },
    ]);
    expect(execResult.ok).toBe(true);
    // Fifth arg is the CDP deadline derived from cmd.timeout (undefined here — no timeout on the command).
    expect(evaluateInFrame).toHaveBeenCalledWith(1, 'document.title', 'cross-origin-nested', false, undefined);
  });

  it('derives the CDP deadline from cmd.timeout for exec (timeout*1000 - 5s, floor 10s)', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const evaluateAsync = vi.fn(async () => 'main-result');
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => []),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
      evaluateAsync,
      evaluateInFrame: vi.fn(),
      getFrameTree: vi.fn(),
      screenshot: vi.fn(),
      setFileInputFiles: vi.fn(),
      insertText: vi.fn(),
      startNetworkCapture: vi.fn(),
      readNetworkCapture: vi.fn(async () => []),
      ensureAttached: vi.fn(),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    // 120s transport timeout → 115s CDP deadline
    await mod.__test__.handleCommand({
      id: 'exec-with-timeout',
      action: 'exec',
      code: '1',
      session: 'twitter',
      surface: 'adapter',
      timeout: 120,
    });
    expect(evaluateAsync).toHaveBeenLastCalledWith(1, '1', false, 115_000);

    // Tiny transport timeout → clamped to the 10s floor
    await mod.__test__.handleCommand({
      id: 'exec-with-tiny-timeout',
      action: 'exec',
      code: '1',
      session: 'twitter',
      surface: 'adapter',
      timeout: 8,
    });
    expect(evaluateAsync).toHaveBeenLastCalledWith(1, '1', false, 10_000);
  });

  it('creates new tabs inside the automation container', async () => {
    const { chrome, create } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleTabs({ id: '2', action: 'tabs', op: 'new', url: 'https://new.example', session: adapterKey('twitter') }, adapterKey('twitter'));

    expect(result.ok).toBe(true);
    expect(create).toHaveBeenCalledWith({ windowId: 1, url: 'https://new.example', active: true });
  });

  it('reuses the initial container tab for first tab-new lease instead of leaving a blank tab', async () => {
    const { chrome, create, update } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const result = await mod.__test__.handleTabs(
      { id: 'first-new', action: 'tabs', op: 'new', url: 'https://first.example', session: browserKey('default') },
      browserKey('default'),
    );

    expect(result.ok).toBe(true);
    expect(chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ url: 'about:blank' }));
    expect(update).toHaveBeenCalledWith(1, { url: 'https://first.example' });
    expect(create).not.toHaveBeenCalled();
  });

  it('does not adopt a saved OpenCLI group in a user window after the owned window is gone', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'about:blank', title: 'New Tab', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const targetTabId = await mod.__test__.resolveTabId(undefined, browserKey('restored-group'), 'https://target.example');

    expect(targetTabId).not.toBe(70);
    expect(tabs.find((tab) => tab.id === 70)).toMatchObject({ url: 'about:blank', groupId: 400 });
    expect(groups.find((group) => group.id === 400)).toMatchObject({ windowId: 7, title: 'OpenCLI Browser' });
    expect(chrome.windows.create).toHaveBeenCalled();
  });

  it('does not reuse a user window tab when a stale container window id survives recovery', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'about:blank', title: 'New Tab', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7, groupIds: [] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    const targetTabId = await mod.__test__.resolveTabId(undefined, browserKey('stale-window'), 'https://target.example');

    expect(targetTabId).not.toBe(70);
    expect(tabs.find((tab) => tab.id === 70)).toMatchObject({ url: 'about:blank', groupId: 400 });
    expect(groups.find((group) => group.id === 400)).toMatchObject({ windowId: 7, title: 'OpenCLI Browser' });
    expect(chrome.windows.create).toHaveBeenCalled();
  });

  it('recovers a marked idle window after session storage is cleared', async () => {
    const { chrome, tabs, groups, update } = createChromeMock();
    const token = '00000000-0000-4000-8000-000000000001';
    const url = `chrome-extension://opencli/idle.html#${token}`;
    tabs.push({ id: 70, windowId: 7, url, active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'Renamed', color: 'blue', collapsed: false });
    await chrome.storage.local.set({ opencli_idle_interactive_v1: token });
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(mod.__test__.getInteractiveContainer().windowId).toBe(7);
    expect(await mod.__test__.resolveTabId(undefined, browserKey('restored'), 'https://target.example')).toBe(70);
    expect(update).toHaveBeenCalledWith(70, { url: 'https://target.example' });
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect((await chrome.storage.local.get('opencli_idle_interactive_v1')).opencli_idle_interactive_v1).toBeUndefined();
  });

  it.each(['startup', 'update'])('never adopts an unmarked user-only saved group after %s', async (event) => {
    const { chrome, tabs, groups, update } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'https://user.example/unsaved-form', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    if (event === 'startup') chrome.runtime.onStartup.addListener.mock.calls[0][0]();
    else (chrome.runtime.onInstalled.addListener.mock.calls[0][0] as Function)({ reason: 'update' });
    await mod.__test__.reconcileTargetLeaseRegistry();
    await mod.__test__.resolveTabId(undefined, browserKey('review-startup'), 'https://target.example');
    expect(tabs.find(tab => tab.id === 70)?.url).toBe('https://user.example/unsaved-form');
    expect(update).not.toHaveBeenCalledWith(70, expect.anything());
  });

  it('reuses the ungrouped adapter window after losing the session registry', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'https://adapter.example', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);
    let mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    mod.__test__.setSession(adapterKey('owned'), { windowId: 7, owned: true, preferredTabId: 70 });
    await mod.__test__.handleCommand({ id: 'close', action: 'close-window', session: 'owned', surface: 'adapter' });

    await chrome.storage.session.set({ opencli_target_lease_registry_v2: undefined });
    vi.resetModules();
    mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(mod.__test__.getInteractiveContainer().windowId).toBeNull();
    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('again'), 'https://target.example');
    expect(tabId).toBe(70);
    expect(tabs.find(tab => tab.id === 70)?.url).toBe('https://target.example');
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(groups).toHaveLength(0);
    expect((await chrome.storage.local.get('opencli_idle_automation_v1')).opencli_idle_automation_v1).toBeUndefined();
  });

  it('marks the last interactive placeholder and recovers it after worker reload', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'https://automation.example', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);
    let mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    await mod.__test__.ensureOwnedContainerGroup('interactive', 7, [70]);
    mod.__test__.setSession(browserKey('owned'), { windowId: 7, owned: true, preferredTabId: 70 });
    await mod.__test__.handleCommand({ id: 'close', action: 'close-window', session: 'owned', surface: 'browser' });
    expect(tabs.find(tab => tab.id === 70)?.url).toMatch(/^chrome-extension:\/\/opencli\/idle.html#/);
    expect(tabs.find(tab => tab.id === 70)?.groupId).toBe(-1);
    expect(groups).toHaveLength(0);
    expect(chrome.tabs.ungroup).toHaveBeenCalledWith(70);
    await chrome.storage.session.set({ opencli_target_lease_registry_v2: undefined });
    vi.resetModules();
    mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(mod.__test__.getInteractiveContainer()).toEqual({ windowId: 7, groupId: null, groupIds: [] });
    expect(groups).toHaveLength(0);
    expect(await mod.__test__.resolveTabId(undefined, browserKey('again'), 'https://target.example')).toBe(70);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find(tab => tab.id === 70)?.groupId).not.toBe(-1);
    expect(groups.some(group => group.windowId === 7 && group.title === 'OpenCLI Browser')).toBe(true);
  });

  it('dissolves the OpenCLI Browser group on interactive releaseLease and re-groups on reuse', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.splice(0, tabs.length, { id: 2, windowId: 2, url: 'https://user.example', title: 'user', active: true, status: 'complete', groupId: -1 });
    chrome.windows.create.mockImplementationOnce(async ({ url, focused, width, height, type }: any) => {
      tabs.push({ id: 70, windowId: 7, url: url ?? 'about:blank', title: 'New Tab', active: true, status: 'complete', groupId: -1 });
      return { id: 7, url, focused, width, height, type };
    });
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const firstTabId = await mod.__test__.resolveTabId(undefined, browserKey('interactive-one'), 'https://example.com');
    expect(firstTabId).toBe(70);
    const activeGroupId = tabs.find(tab => tab.id === firstTabId)?.groupId;
    expect(activeGroupId).toBeDefined();
    expect(activeGroupId).not.toBe(-1);
    expect(groups.some(g => g.id === activeGroupId && g.title === 'OpenCLI Browser')).toBe(true);

    await mod.__test__.handleCommand({ id: 'close', action: 'close-window', session: 'interactive-one', surface: 'browser' });
    expect(chrome.tabs.ungroup).toHaveBeenCalledWith(firstTabId);
    expect(tabs.find(tab => tab.id === firstTabId)?.url).toMatch(/^chrome-extension:\/\/opencli\/idle\.html#/);
    expect(tabs.find(tab => tab.id === firstTabId)?.groupId).toBe(-1);
    expect(groups).toHaveLength(0);
    expect(mod.__test__.getInteractiveContainer()).toEqual({ windowId: 7, groupId: null, groupIds: [] });

    chrome.windows.create.mockClear();
    const reusedTabId = await mod.__test__.resolveTabId(undefined, browserKey('interactive-two'), 'https://reused.example');
    expect(reusedTabId).toBe(firstTabId);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find(tab => tab.id === firstTabId)?.groupId).not.toBe(-1);
    expect(groups.some(g => g.windowId === 7 && g.title === 'OpenCLI Browser')).toBe(true);
  });

  it('lists active owned and bound sessions without spawning tabs or refreshing idle timers', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push(
      { id: 101, windowId: 11, url: 'https://chatgpt.com', title: 'ChatGPT', active: true, status: 'complete' },
      { id: 202, windowId: 22, url: 'https://example.com/inbox', title: 'Inbox', active: false, status: 'complete' },
    );
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    const emptyRes = await mod.__test__.handleCommand({ id: 'sessions-empty', action: 'sessions' });
    expect(emptyRes).toEqual({ id: 'sessions-empty', ok: true, data: { sessions: [] } });
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();

    mod.__test__.setSession(adapterKey('site:chatgpt'), { windowId: 11, owned: true, preferredTabId: 101 });
    mod.__test__.resetWindowIdleTimer(adapterKey('site:chatgpt'));
    mod.__test__.setSession(browserKey('work'), { windowId: 22, owned: false, preferredTabId: 202 });

    const beforeDeadline = mod.__test__.getSession(adapterKey('site:chatgpt'))?.idleDeadlineAt;
    const listRes = await mod.__test__.handleCommand({ id: 'sessions-list', action: 'sessions' });
    const afterDeadline = mod.__test__.getSession(adapterKey('site:chatgpt'))?.idleDeadlineAt;

    expect(afterDeadline).toBe(beforeDeadline);
    expect(listRes.ok).toBe(true);
    const data = listRes.data as { sessions: Array<Record<string, unknown>> };
    expect(data.sessions).toHaveLength(2);
    expect(data.sessions[0]).toMatchObject({
      session: 'site:chatgpt',
      surface: 'adapter',
      ownership: 'owned',
      windowId: 11,
      tabs: [{ url: 'https://chatgpt.com', title: 'ChatGPT', active: true }],
    });
    expect(typeof data.sessions[0].lastActivityAt).toBe('number');
    expect(data.sessions[0].idleDeadlineAt).toBe(beforeDeadline);
    expect(data.sessions[1]).toMatchObject({
      session: 'work',
      surface: 'browser',
      ownership: 'borrowed',
      windowId: 22,
      tabs: [{ url: 'https://example.com/inbox', title: 'Inbox', active: false }],
    });
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it('propagates owned group recovery errors instead of creating a replacement window', async () => {
    const { chrome, groups } = createChromeMock();
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    groups[0].title = '';
    chrome.tabGroups.update.mockRejectedValueOnce(new Error('group update failed'));

    await expect(mod.__test__.resolveTabId(undefined, browserKey('recovery-error'), 'https://target.example'))
      .rejects.toThrow('group update failed');

    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('propagates cached window inspection errors instead of creating a replacement window', async () => {
    const { chrome, groups } = createChromeMock();
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.get.mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.resolveTabId(undefined, browserKey('window-inspection-error'), 'https://target.example'))
      .rejects.toThrow('permission denied');

    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('propagates owned group candidate inspection errors instead of treating the group as missing', async () => {
    const { chrome, groups } = createChromeMock();
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.get
      .mockResolvedValueOnce({ id: 7, focused: false })
      .mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.resolveTabId(undefined, browserKey('candidate-error'), 'https://target.example'))
      .rejects.toThrow('permission denied');

    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('retains owned group ids when group inspection fails unexpectedly', async () => {
    const { chrome, groups } = createChromeMock();
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.tabGroups.get.mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.resolveTabId(undefined, browserKey('group-inspection-error'), 'https://target.example'))
      .rejects.toThrow('permission denied');

    expect(mod.__test__.getInteractiveContainer().groupIds).toContain(400);
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('never enumerates unrelated groups to infer ownership from an active tab', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    mod.__test__.setSession(browserKey('moved'), { windowId: 1, owned: true, preferredTabId: 1 });
    tabs[0].groupId = 77;
    groups.push({ id: 77, windowId: 1, title: 'Private', collapsed: false });
    chrome.tabGroups.query.mockClear().mockRejectedValue(new Error('group enumeration unavailable'));
    await expect(mod.__test__.ensureOwnedContainerGroup('interactive', null, [])).resolves.toBeNull();
    expect(chrome.tabGroups.query).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
    expect(groups[0].title).toBe('Private');
  });

  it('propagates owned tab inspection errors instead of completing group recovery', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 70, windowId: 7, url: 'about:blank', title: 'blank', active: true, status: 'complete', groupId: -1 });
    groups.push({ id: 400, windowId: 7, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [400] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.tabs.get.mockRejectedValueOnce(new Error('permission denied'));

    await expect(mod.__test__.ensureOwnedContainerGroup('interactive', 7, [70]))
      .rejects.toThrow('permission denied');

    expect(chrome.tabs.group).not.toHaveBeenCalledWith({ groupId: 400, tabIds: [70] });
  });

  it('closes a tab by page identity', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleTabs(
      { id: 'close-by-page', action: 'tabs', op: 'close', session: adapterKey('twitter'), page: 'target-1' },
      adapterKey('twitter'),
    );

    expect(result).toEqual({
      id: 'close-by-page',
      ok: true,
      data: { closed: 'target-1' },
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(1);
  });

  it('closes an exact non-preferred owned page without releasing the preferred lease', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push({ id: 10, windowId: 1, url: 'https://fresh.example', title: 'fresh', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 10 });

    const result = await mod.__test__.handleTabs(
      { id: 'close-old', action: 'tabs', op: 'close', session: adapterKey('twitter'), page: 'target-1' },
      adapterKey('twitter'),
    );

    expect(result).toEqual({
      id: 'close-old',
      ok: true,
      data: { closed: 'target-1' },
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(1);
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(10, { url: 'about:blank', active: true });
    expect(mod.__test__.getSession(adapterKey('twitter'))?.preferredTabId).toBe(10);
  });

  it.each([
    ['cross-window', 'target-2'],
    ['stale', 'target-999'],
  ])('rejects an exact %s page without closing the preferred page', async (_label, page) => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    const result = await mod.__test__.handleTabs(
      { id: 'reject-close', action: 'tabs', op: 'close', session: adapterKey('twitter'), page },
      adapterKey('twitter'),
    );

    expect(result).toEqual(expect.objectContaining({ id: 'reject-close', ok: false }));
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(1, { url: 'about:blank', active: true });
    expect(mod.__test__.getSession(adapterKey('twitter'))?.preferredTabId).toBe(1);
  });

  it('keeps legacy implicit close bound to the preferred page', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    const result = await mod.__test__.handleTabs(
      { id: 'implicit-close', action: 'tabs', op: 'close', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result).toEqual({ id: 'implicit-close', ok: true, data: { closed: 'target-1' } });
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank' });
    expect(mod.__test__.getSession(adapterKey('twitter'))).toBeNull();
  });

  it('selecting an exact owned page restores it as the preferred lease target', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push({ id: 10, windowId: 1, url: 'https://fresh.example', title: 'fresh', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 10 });

    const result = await mod.__test__.handleTabs(
      { id: 'restore-old', action: 'tabs', op: 'select', session: adapterKey('twitter'), page: 'target-1' },
      adapterKey('twitter'),
    );

    expect(result).toEqual(expect.objectContaining({ id: 'restore-old', ok: true, page: 'target-1' }));
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { active: true });
    expect(mod.__test__.getSession(adapterKey('twitter'))?.preferredTabId).toBe(1);
  });

  it.each([
    ['navigate', 'new-window'], ['navigate', 'placeholder'], ['navigate', 'new-tab'], ['navigate', 'existing-tab'],
    ['tabs', 'new-window'], ['tabs', 'placeholder'], ['tabs', 'new-tab'],
  ] as const)('starts one slow navigation for %s with a %s lease', async (action, mode) => {
    vi.useFakeTimers();
    const { chrome, tabs } = createChromeMock();
    tabs[0].url = 'about:blank';
    const target = 'https://slow.example/start';
    const redirected = 'https://slow.example/done';
    const requests: string[] = [];
    const listeners = new Set<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void>();
    chrome.tabs.onUpdated.addListener = vi.fn(fn => { listeners.add(fn); });
    chrome.tabs.onUpdated.removeListener = vi.fn(fn => { listeners.delete(fn); });
    const navigate = (tab: MockTab, url: string) => {
      if (url === target) {
        requests.push(url);
        if (tab.pendingUrl === url) throw new Error('Navigation rejected.');
        tab.pendingUrl = url;
        tab.status = 'loading';
        setTimeout(() => {
          tab.url = redirected;
          tab.pendingUrl = undefined;
          tab.title = 'Done';
          tab.status = 'complete';
          for (const listener of listeners) listener(tab.id, { status: 'complete' }, tab as chrome.tabs.Tab);
        }, 1200);
      } else {
        tab.url = url;
        tab.status = 'complete';
      }
      return { ...tab };
    };
    chrome.tabs.update = vi.fn(async (id: number, updates: { url?: string; active?: boolean }) => {
      const tab = tabs.find(t => t.id === id)!;
      return updates.url ? navigate(tab, updates.url) : { ...tab };
    });
    chrome.tabs.create = vi.fn(async ({ windowId, url, active }) => {
      const tab: MockTab = { id: 10, windowId: windowId!, url: 'about:blank', active, groupId: -1 };
      tabs.push(tab);
      return navigate(tab, url!);
    });
    chrome.windows.create = vi.fn(async ({ url, focused, width, height, type }) => {
      navigate(tabs[0], url);
      return { id: 1, url, focused, width, height, type };
    });
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const initialListeners = listeners.size;
    const key = adapterKey('slow');
    if (mode === 'placeholder') mod.__test__.setAutomationWindowId(key, 1);
    if (mode === 'new-tab') mod.__test__.setSession(adapterKey('busy'), { windowId: 1, owned: true, preferredTabId: 1 });
    if (mode === 'existing-tab') mod.__test__.setSession(key, { windowId: 1, owned: true, preferredTabId: 1 });
    const result = mod.__test__.handleCommand({ id: 'slow-nav', action, op: 'new', url: target, session: 'slow', surface: 'adapter' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toMatchObject({ ok: true });
    if (action === 'navigate') expect(await result).toMatchObject({ data: { url: redirected, title: 'Done', timedOut: false } });
    expect(requests).toEqual([target]);
    expect(listeners.size).toBe(initialListeners);
  });

  it('treats normalized same-url navigate as already complete', async () => {
    const { chrome, tabs, update } = createChromeMock();
    tabs[0].url = 'https://www.bilibili.com/';
    tabs[0].title = 'bilibili';
    tabs[0].status = 'complete';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 1 });

    const result = await mod.__test__.handleNavigate(
      { id: 'same-url', action: 'navigate', url: 'https://www.bilibili.com', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result).toEqual({
      id: 'same-url',
      ok: true,
      page: 'target-1',
      data: {
        title: 'bilibili',
        url: 'https://www.bilibili.com/',
        timedOut: false,
      },
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps the debugger attached during navigation when network capture is active', async () => {
    const { chrome, tabs } = createChromeMock();
    const onUpdatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated.addListener = vi.fn((fn) => { onUpdatedListeners.push(fn); });
    chrome.tabs.onUpdated.removeListener = vi.fn((fn) => {
      const idx = onUpdatedListeners.indexOf(fn);
      if (idx >= 0) onUpdatedListeners.splice(idx, 1);
    });
    chrome.tabs.update = vi.fn(async (tabId: number, updates: { active?: boolean; url?: string }) => {
      const tab = tabs.find((entry) => entry.id === tabId);
      if (!tab) throw new Error(`Unknown tab ${tabId}`);
      if (updates.active !== undefined) tab.active = updates.active;
      if (updates.url !== undefined) tab.url = updates.url;
      tab.status = 'complete';
      for (const listener of [...onUpdatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
      return tab;
    });
    vi.stubGlobal('chrome', chrome);

    const detachMock = vi.fn(async () => {});
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => []),
      hasActiveNetworkCapture: vi.fn(() => true),
      detach: detachMock,
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const result = await mod.__test__.handleNavigate(
      { id: 'capture-nav', action: 'navigate', url: 'https://eos.douyin.com/livesite/live/current', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result.ok).toBe(true);
    expect(detachMock).not.toHaveBeenCalled();
  });

  it('keeps hash routes distinct when comparing target URLs', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    expect(mod.__test__.isTargetUrl('https://example.com/', 'https://example.com')).toBe(true);
    expect(mod.__test__.isTargetUrl('https://example.com/#feed', 'https://example.com/#settings')).toBe(false);
    expect(mod.__test__.isTargetUrl('https://example.com/app/', 'https://example.com/app')).toBe(false);
  });

  it('returns the persisted profile contextId from popup status', async () => {
    const { chrome } = createChromeMock();
    await chrome.storage.local.set({ opencli_context_id_v1: 'abc123xy' });
    vi.stubGlobal('chrome', chrome);

    await import('./background');
    const onMessageListener = chrome.runtime.onMessage.addListener.mock.calls[0][0];
    const sendResponse = vi.fn();

    const keepAlive = onMessageListener({ type: 'getStatus' }, {}, sendResponse);

    expect(keepAlive).toBe(true);
    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({
        contextId: 'abc123xy',
      }));
    });
  });

  it('keeps the active daemon connection when a superseded WebSocket closes later', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    await import('./background');
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    const firstWs = MockWebSocket.instances[0];
    firstWs.readyState = 3;

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await onAlarmListener({ name: 'keepalive' });
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(2);
    });
    const secondWs = MockWebSocket.instances[1];
    secondWs.readyState = MockWebSocket.OPEN;

    firstWs.onclose?.();
    secondWs.onmessage?.({
      data: JSON.stringify({
        id: 'sessions-after-stale-close',
        action: 'tabs',
        op: 'list',
        session: 'work',
        surface: 'browser',
      }),
    });

    await vi.waitFor(() => {
      expect(secondWs.sent.some((entry) => entry.includes('sessions-after-stale-close'))).toBe(true);
    });
  });

  it('coalesces concurrent daemon connection attempts while the probe is in flight', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const ping = deferred<{ ok: boolean }>();
    const fetchMock = vi.fn(() => ping.promise);
    vi.stubGlobal('fetch', fetchMock);

    await import('./background');
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await onAlarmListener({ name: 'keepalive' });
    await onAlarmListener({ name: 'keepalive' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(0);

    ping.resolve({ ok: true });
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
  });

  it('uses the production-safe 30s keepalive alarm period', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));

    await import('./background');

    expect(chrome.alarms.create).toHaveBeenCalledWith('keepalive', { periodInMinutes: 0.5 });
  });

  it('reconnect delay backs off exponentially with a 15s cap and resets on success', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));

    const mod = await import('./background');
    mod.__test__.resetReconnectState();

    mod.__test__.setReconnectAttempts(0);
    const first = mod.__test__.nextReconnectDelayMs();
    expect(first).toBeGreaterThanOrEqual(1_000);
    expect(first).toBeLessThan(1_500);

    mod.__test__.setReconnectAttempts(3);
    const fourth = mod.__test__.nextReconnectDelayMs();
    expect(fourth).toBeGreaterThanOrEqual(8_000);
    expect(fourth).toBeLessThan(8_500);

    mod.__test__.setReconnectAttempts(10);
    const capped = mod.__test__.nextReconnectDelayMs();
    expect(capped).toBeGreaterThanOrEqual(15_000);
    expect(capped).toBeLessThan(15_500);
  });

  it('a successful daemon ping resets the backoff before the WebSocket attempt', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    const mod = await import('./background');
    mod.__test__.resetReconnectState();
    mod.__test__.setReconnectAttempts(5);

    await mod.__test__.connectForTest();

    expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(1);
    expect(mod.__test__.getReconnectAttempts()).toBe(0);
  });

  it('pings without credentials and logs a non-OK status instead of swallowing it', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: false, status: 431 }));
    vi.stubGlobal('fetch', fetchMock);

    await import('./background');

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });

    // The ping must not attach the localhost cookie jar — that is what pushes
    // the request past Node's header limit and makes the daemon answer 431.
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: 'omit' });
    // A non-OK ping must be logged, not silently swallowed.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 431'));
    // The WebSocket must not be attempted after a failed ping.
    expect(MockWebSocket.instances).toHaveLength(0);

    warnSpy.mockRestore();
  });

  it('ignores daemon commands delivered to a superseded WebSocket', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true })));

    await import('./background');
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(1);
    });
    const firstWs = MockWebSocket.instances[0];
    firstWs.readyState = MockWebSocket.OPEN;

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    firstWs.readyState = MockWebSocket.CLOSED;
    await onAlarmListener({ name: 'keepalive' });
    await vi.waitFor(() => {
      expect(MockWebSocket.instances).toHaveLength(2);
    });
    firstWs.readyState = MockWebSocket.OPEN;

    await firstWs.onmessage?.({
      data: JSON.stringify({
        id: 'stale-command',
        action: 'tabs',
        op: 'list',
        session: 'work',
        surface: 'browser',
      }),
    });

    expect(firstWs.sent.some((entry) => entry.includes('stale-command'))).toBe(false);
  });

  it.each([
    ['transient', 2, true],
    ['second failure', 2, false],
    ['user cancellation', 1, false],
    ['target cancellation', 1, false],
    ['cancelled during redirect', 1, false],
    ['different document', 1, false],
    ['lease replaced', 1, false],
    ['deadline expired', 0, false],
    ['pending navigation', 0, false],
    ['target changed', 1, false],
    ['target lost during recovery', 2, false],
    ['page closed', 1, false],
    ['unmarked exec', 1, false],
    ['unrelated detach message', 1, false],
  ] as const)('guards post-navigation setup after a detach (%s)', async (scenario, attempts, ok) => {
    const { chrome, tabs, update, create } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const key = browserKey('test');
    mod.__test__.setSession(key, { windowId: 1, owned: true, preferredTabId: 1 });
    let evaluations = 0;
    if (scenario === 'pending navigation') Object.assign(tabs[0], { pendingUrl: 'https://next.example' });
    chrome.debugger.sendCommand = vi.fn(async (target, method, params) => {
      if (method !== 'Runtime.evaluate' || params.expression !== 'document.readyState') return {};
      expect(target).toEqual({ tabId: 1 });
      evaluations++;
      if (evaluations === 1) {
        if (scenario === 'target changed') chrome.debugger.getTargets.mockResolvedValue([]);
        if (scenario === 'different document') tabs[0].url = 'https://another.example/';
        if (scenario === 'lease replaced') mod.__test__.setSession(key, { windowId: 1, owned: true, preferredTabId: 1 });
        if (scenario === 'page closed') tabs.shift();
        if (scenario === 'user cancellation' || scenario === 'target cancellation' || scenario === 'cancelled during redirect') {
          for (const [listener] of chrome.debugger.onDetach.addListener.mock.calls) {
            listener(scenario === 'target cancellation' ? { targetId: 'target-1' } : { tabId: 1 }, 'canceled_by_user');
          }
          if (scenario === 'cancelled during redirect') throw new Error('Inspected target navigated or closed');
        }
        if (scenario === 'unrelated detach message') throw new Error('Detached iframe');
        throw new Error('Detached while handling command.');
      }
      if (scenario === 'second failure') throw new Error('Detached while handling command.');
      if (scenario === 'target lost during recovery') chrome.debugger.getTargets.mockResolvedValue([]);
      return { result: { value: 'complete' } };
    });
    const request = {
      id: 'setup', action: 'exec' as const, session: 'test', surface: 'browser' as const,
      page: 'target-1', code: 'document.readyState', navigationSettle: scenario !== 'unmarked exec',
      deadlineAt: scenario === 'deadline expired' ? Date.now() - 1 : undefined,
    };
    const result = await mod.__test__.handleExec(request, key);
    expect(evaluations).toBe(attempts);
    expect(result.ok).toBe(ok);
    if (ok) expect(result).toMatchObject({ page: 'target-1', data: 'complete' });
    else if (scenario === 'deadline expired') expect(result.errorCode).toBe('command_expired');
    else if (scenario === 'pending navigation') expect(result.errorCode).toBe('stale_page');
    else if (scenario !== 'unrelated detach message') expect(result.errorCode).toBe('detached_mid_command');
    expect(update).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps a page exception distinct from a debugger attach failure', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const key = browserKey('test');
    mod.__test__.setSession(key, { windowId: 1, owned: true, preferredTabId: 1 });
    chrome.debugger.sendCommand = vi.fn(async (_, method, params) => {
      if (method === 'Runtime.evaluate' && params.expression === 'doWork()') {
        return { exceptionDetails: { text: 'attach failed: document action' } };
      }
      return {};
    });
    const result = await mod.__test__.handleExec({ id: 'eval', action: 'exec', code: 'doWork()', page: 'target-1' }, key);
    expect(result).toMatchObject({ ok: false, errorCode: 'evaluation_failed', error: 'attach failed: document action' });
  });

  it('can execute concurrently on two pages in the same session', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push({
      id: 4,
      windowId: 1,
      url: 'https://automation-2.example',
      title: 'automation-2',
      active: false,
      status: 'complete',
    });
    vi.stubGlobal('chrome', chrome);

    let inFlight = 0;
    let maxInFlight = 0;
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => []),
      evaluateAsync: vi.fn(async (tabId: number, code: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 30));
        inFlight--;
        return { tabId, code };
      }),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const [first, second] = await Promise.all([
      mod.__test__.handleExec({ id: 'p1', action: 'exec', session: adapterKey('twitter'), page: 'target-1', code: 'window.__task = 1' }, adapterKey('twitter')),
      mod.__test__.handleExec({ id: 'p2', action: 'exec', session: adapterKey('twitter'), page: 'target-4', code: 'window.__task = 2' }, adapterKey('twitter')),
    ]);

    expect(first).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-1',
      data: { tabId: 1, code: 'window.__task = 1' },
    }));
    expect(second).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-4',
      data: { tabId: 4, code: 'window.__task = 2' },
    }));
    expect(maxInFlight).toBe(2);
  });

  it('can execute concurrently across two sessions in the shared container window', async () => {
    const { chrome, create } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    let inFlight = 0;
    let maxInFlight = 0;
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => []),
      evaluateAsync: vi.fn(async (tabId: number, code: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 30));
        inFlight--;
        return { tabId, code };
      }),
    }));

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);
    mod.__test__.setAutomationWindowId(adapterKey('zhihu'), 2);

    const [first, second] = await Promise.all([
      mod.__test__.handleExec({ id: 'w1', action: 'exec', session: adapterKey('twitter'), code: 'window.__window = 1' }, adapterKey('twitter')),
      mod.__test__.handleExec({ id: 'w2', action: 'exec', session: adapterKey('zhihu'), code: 'window.__window = 2' }, adapterKey('zhihu')),
    ]);

    expect(first).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-1',
      data: expect.objectContaining({ tabId: 1, code: 'window.__window = 1' }),
    }));
    expect(second).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-10',
      data: expect.objectContaining({ tabId: 10, code: 'window.__window = 2' }),
    }));
    expect(maxInFlight).toBe(2);
    expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({ windowId: 1, url: 'about:blank', active: true });
  });

  it.each(['about:blank', 'data:text/plain,notes'])('does not claim a user %s tab inside an active adapter window', async url => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('first'));
    tabs.push({ id: 77, windowId: 1, url, active: false, status: 'complete', groupId: -1 });
    const id = await mod.__test__.resolveTabId(undefined, adapterKey('second'), 'https://second.example');
    expect(id).not.toBe(77);
    expect(tabs.find(t => t.id === 77)?.url).toBe(url);
  });

  it('never navigates a user page added to a managed group when starting another lease', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const first = await mod.__test__.resolveTabId(undefined, browserKey('first'));
    const { windowId, groupId } = tabs.find(t => t.id === first)!;
    tabs.push({ id: 77, windowId, groupId, url: 'https://user.example', active: false, status: 'complete' });
    const id = await mod.__test__.resolveTabId(undefined, browserKey('second'), 'https://second.example');
    expect(id).not.toBe(77);
    expect(tabs.find(t => t.id === 77)?.url).toBe('https://user.example');
  });

  it.each(['storage', 'update', 'ungroup'])('does not delete the final tab when %s fails during release', async stage => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    tabs.push({ id: 70, windowId: 7, groupId: -1, url: 'https://work.example', active: true, status: 'complete' });
    await mod.__test__.ensureOwnedContainerGroup('interactive', 7, [70]);
    mod.__test__.setSession(browserKey('owner'), { windowId: 7, owned: true, preferredTabId: 70 });
    const method = stage === 'storage' ? chrome.storage.local.set : stage === 'update' ? chrome.tabs.update : chrome.tabs.ungroup;
    method.mockRejectedValueOnce(new Error('temporary interruption'));
    await mod.__test__.handleCommand({ id: 'release', action: 'close-window', session: 'owner' });
    expect(method).toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('owner'))).toBeNull();
  });

  it.each(['bound', 'moved', 'regrouped', 'navigating'])('leaves a %s tab alone during ordinary release', async kind => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    mod.__test__.setSession(browserKey('owner'), { windowId: 1, owned: true, preferredTabId: 1 });
    if (kind === 'bound') mod.__test__.setSession(browserKey('borrower'), { windowId: 1, owned: false, preferredTabId: 1 });
    if (kind === 'moved') tabs[0].windowId = 2;
    if (kind === 'regrouped') tabs[0].groupId = 99;
    if (kind === 'navigating') Object.assign(tabs[0], { pendingUrl: 'https://next.example' });
    const result = await mod.__test__.handleCommand({ id: 'release', action: 'close-window', session: 'owner' });
    expect(result.ok).toBe(true);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('owner'))).toBeNull();
    if (kind === 'bound') expect(mod.__test__.getSession(browserKey('borrower'))?.preferredTabId).toBe(1);
  });

  it('keeps the user-selected tab active in a mixed window during release', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    tabs[0].active = false;
    tabs[2].active = true;
    mod.__test__.setSession(adapterKey('owner'), { windowId: 1, owned: true, preferredTabId: 1 });
    await mod.__test__.handleCommand({ id: 'release', action: 'close-window', surface: 'adapter', session: 'owner' });
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(1, expect.objectContaining({ active: true }));
    expect(tabs[2].active).toBe(true);
  });

  it('releases owned sessions without closing the shared container', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('first'));
    await mod.__test__.resolveTabId(undefined, adapterKey('second'));
    expect(mod.__test__.getSession(adapterKey('second'))).toEqual(expect.objectContaining({ preferredTabId: 10 }));

    const closeSecond = await mod.__test__.handleCommand({ id: 'close-second', action: 'close-window', session: 'second', surface: 'adapter' });
    expect(closeSecond).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.tabs.remove).toHaveBeenCalledWith(10);
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(10, { url: 'about:blank', active: true });
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(adapterKey('first'))).not.toBeNull();
    expect(mod.__test__.getSession(adapterKey('second'))).toBeNull();

    await mod.__test__.handleCommand({ id: 'close-first', action: 'close-window', session: 'first', surface: 'adapter' });
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank' });
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it.each(['another window', 'a user group', 'a pending navigation'])('rechecks placement before explicit cleanup after %s', async destination => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const tabId = await mod.__test__.resolveTabId(undefined, browserKey('moved'));
    const tab = tabs.find(row => row.id === tabId)!;
    if (destination === 'a user group') tab.groupId = 88;
    if (destination === 'another window') tab.windowId = 2;
    if (destination === 'a pending navigation') Object.assign(tab, { pendingUrl: 'https://next.example' });
    const result = await mod.__test__.handleCommand({ id: 'cleanup', action: 'close-owned-tab', session: 'moved' });
    expect(result).toMatchObject({ ok: false });
    expect(chrome.tabs.ungroup).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('does not follow a moved lease into a user window when creating a new tab', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const key = browserKey('moved');
    const tabId = await mod.__test__.resolveTabId(undefined, key);
    Object.assign(tabs.find(tab => tab.id === tabId)!, { windowId: 2, groupId: -1 });
    const result = await mod.__test__.handleTabs({ id: 'new', action: 'tabs', op: 'new', session: 'moved' }, key);
    expect(result.ok).toBe(true);
    expect(chrome.tabs.create).not.toHaveBeenCalledWith(expect.objectContaining({ windowId: 2 }));
    expect(tabs.find(tab => tab.id === tabId)).toMatchObject({ windowId: 2, groupId: -1 });
  });

  it('opts into closing only the owned tab, preserving user pages and other sessions', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    chrome.tabs.remove.mockImplementation(async (id: number) => {
      const index = tabs.findIndex(tab => tab.id === id);
      if (index >= 0) tabs.splice(index, 1);
    });
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('first'));
    await mod.__test__.resolveTabId(undefined, browserKey('second'));
    const firstTab = mod.__test__.getSession(browserKey('first'))!.preferredTabId!;
    const secondTab = mod.__test__.getSession(browserKey('second'))!.preferredTabId!;
    const result = await mod.__test__.handleCommand({
      id: 'close-owned', action: 'close-owned-tab', session: 'first',
    });
    expect(result).toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
    expect(chrome.tabs.ungroup).toHaveBeenCalledWith(firstTab);
    expect(chrome.tabs.ungroup.mock.invocationCallOrder[0]).toBeLessThan(chrome.tabs.remove.mock.invocationCallOrder[0]);
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(firstTab);
    expect(tabs.some(tab => tab.id === firstTab)).toBe(false);
    expect(tabs.some(tab => tab.id === secondTab)).toBe(true);
    expect(tabs.some(tab => tab.url === 'https://user.example')).toBe(true);
    expect(mod.__test__.getSession(browserKey('first'))).toBeNull();
    expect(mod.__test__.getSession(browserKey('second'))).not.toBeNull();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    const again = await mod.__test__.handleCommand({
      id: 'close-again', action: 'close-owned-tab', session: 'first',
    });
    expect(again).toMatchObject({ ok: true, data: { tabCleanup: 'no-owned-tab' } });
    expect(chrome.tabs.remove).toHaveBeenCalledTimes(1);
  });

  it.each(['ungroup', 'remove'] as const)('keeps ownership and reports failure when tabs.%s rejects', async (operation) => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('retry'));
    const session = mod.__test__.getSession(browserKey('retry'))!;
    chrome.tabs[operation].mockRejectedValueOnce(new Error('Chrome refused cleanup'));
    const result = await mod.__test__.handleCommand({
      id: 'failed-close', action: 'close-owned-tab', session: 'retry',
    });
    expect(result).toMatchObject({ ok: false, error: 'Chrome refused cleanup' });
    expect(mod.__test__.getSession(browserKey('retry'))).toMatchObject({ preferredTabId: session.preferredTabId });
    if (operation === 'ungroup') expect(chrome.tabs.remove).not.toHaveBeenCalled();
    const retry = await mod.__test__.handleCommand({
      id: 'retry-close', action: 'close-owned-tab', session: 'retry',
    });
    expect(retry).toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
    expect(mod.__test__.getSession(browserKey('retry'))).toBeNull();
  });

  it('closes a one-shot adapter lease without parking its final tab', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('once'));
    const tabId = mod.__test__.getSession(adapterKey('once'))!.preferredTabId!;
    const result = await mod.__test__.handleCommand({
      id: 'close-adapter', action: 'close-owned-tab', session: 'once', surface: 'adapter',
    });
    expect(result).toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
    expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith(tabId);
    expect(chrome.tabs.update).not.toHaveBeenCalledWith(tabId, { url: 'about:blank', active: true });
    expect(mod.__test__.getSession(adapterKey('once'))).toBeNull();
  });

  it('rejects cleanup while another command is using the same session', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('busy'));
    const started = deferred<void>();
    const finish = deferred<void>();
    chrome.tabs.get.mockImplementationOnce(async (id: number) => {
      started.resolve();
      await finish.promise;
      return tabs.find(tab => tab.id === id)!;
    });
    const running = mod.__test__.handleCommand({ id: 'running', action: 'tabs', op: 'list', session: 'busy' });
    await started.promise;
    try {
      const close = await mod.__test__.handleCommand({
        id: 'busy-close', action: 'close-owned-tab', session: 'busy',
      });
      expect(close).toMatchObject({ ok: false, errorCode: 'session_busy' });
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
      expect(mod.__test__.getSession(browserKey('busy'))).not.toBeNull();
    } finally {
      finish.resolve();
      await running;
    }
  });

  it('rejects commands arriving after owned-tab cleanup starts and unlocks after failure', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('closing'));
    const started = deferred<void>();
    const finish = deferred<void>();
    chrome.tabs.remove.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      throw new Error('remove failed');
    });
    const closing = mod.__test__.handleCommand({ id: 'close', action: 'close-owned-tab', session: 'closing' });
    await started.promise;
    const owned = mod.__test__.getSession(browserKey('closing'))!;
    expect(() => mod.__test__.setSession(browserKey('new-borrower'), {
      windowId: owned.windowId, owned: false, preferredTabId: owned.preferredTabId,
    })).toThrow('This tab is closing');
    try {
      for (const action of ['tabs', 'bind', 'navigate', 'close-window', 'close-owned-tab'] as const) {
        const result = await mod.__test__.handleCommand({ id: action, action, session: 'closing', op: 'list', url: 'https://example.com' });
        expect(result).toMatchObject({ ok: false, errorCode: 'session_busy' });
      }
    } finally {
      finish.resolve();
      expect(await closing).toMatchObject({ ok: false, error: 'remove failed' });
    }
    expect(await mod.__test__.handleCommand({ id: 'retry', action: 'close-owned-tab', session: 'closing' }))
      .toMatchObject({ ok: true, data: { tabCleanup: 'closed-owned-tab' } });
  });

  it('preserves an owned tab when a different session is also bound to it', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, browserKey('owner'));
    const owned = mod.__test__.getSession(browserKey('owner'))!;
    mod.__test__.setSession(browserKey('borrower'), {
      windowId: owned.windowId, owned: false, preferredTabId: owned.preferredTabId,
    });
    expect(await mod.__test__.handleCommand({ id: 'close', action: 'close-owned-tab', session: 'owner' }))
      .toMatchObject({ ok: false, errorCode: 'session_busy' });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('borrower'))).not.toBeNull();
  });

  it('retains legacy owned leases without guessing which tab to close', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('legacy'), 1);
    const result = await mod.__test__.handleCommand({
      id: 'legacy-close', action: 'close-owned-tab', session: 'legacy',
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'owned_tab_identity_missing' });
    expect(mod.__test__.getSession(browserKey('legacy'))).not.toBeNull();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('does not remove a bound user tab when owned-tab cleanup is requested', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const bound = await mod.__test__.handleCommand({ id: 'bind', action: 'bind', session: 'bound' });
    expect(bound.ok).toBe(true);
    const result = await mod.__test__.handleCommand({
      id: 'close-bound', action: 'close-owned-tab', session: 'bound',
    });
    expect(result).toMatchObject({ ok: true, data: { tabCleanup: 'no-owned-tab' } });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.ungroup).not.toHaveBeenCalled();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('releases the current owned tab lease when tabs close targets it', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    const result = await mod.__test__.handleTabs(
      { id: 'close-current-lease', action: 'tabs', op: 'close', session: adapterKey('twitter') },
      adapterKey('twitter'),
    );

    expect(result).toEqual(expect.objectContaining({
      id: 'close-current-lease',
      ok: true,
      data: { closed: 'target-1' },
    }));
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank' });
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(adapterKey('twitter'))).toBeNull();
  });

  it('reconciles an owned adapter container with no stored leases without closing it or grouping new tabs', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1 } },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getAutomationWindowId()).toBeNull();
    chrome.windows.create.mockClear();

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'), 'https://after.example');

    expect(tabId).not.toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === 1)?.url).toBe('https://automation.example');
    expect(tabs.find((tab) => tab.id === 1)?.groupId).toBe(-1);
    expect(tabs.find((tab) => tab.id === tabId)?.url).toBe('https://after.example');
    expect(tabs.find((tab) => tab.id === tabId)?.groupId).toBe(-1);
    expect(groups).toEqual([]);
  });

  it('restores owned and borrowed leases from the registry', async () => {
    const { chrome } = createChromeMock();
    const deadline = Date.now() + 30_000;
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1 } },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: Date.now(),
          },
          [browserKey('default')]: {
            windowId: 2,
            owned: false,
            preferredTabId: 2,
            contextId: 'user-default',
            ownership: 'borrowed',
            lifecycle: 'pinned',
            windowRole: 'borrowed-user',
            idleDeadlineAt: 0,
            updatedAt: Date.now(),
          },
        },
      },
    });

    chrome.storage.session.set.mockClear();
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    expect(chrome.storage.session.set).toHaveBeenCalled();
    for (const [items] of chrome.storage.session.set.mock.calls) {
      const saved = items.opencli_target_lease_registry_v2 as { leases: Record<string, unknown> };
      expect(Object.keys(saved.leases).sort()).toEqual([adapterKey('twitter'), browserKey('default')].sort());
    }
    expect(mod.__test__.getSession(adapterKey('twitter'))).toEqual(expect.objectContaining({
      owned: true,
      ownership: 'owned',
      lifecycle: 'ephemeral',
      windowRole: 'automation',
      preferredTabId: 1,
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toEqual(expect.objectContaining({
      owned: false,
      ownership: 'borrowed',
      lifecycle: 'pinned',
      windowRole: 'borrowed-user',
      preferredTabId: 2,
      idleTimer: null,
      idleDeadlineAt: 0,
    }));
    expect(chrome.alarms.create).toHaveBeenCalledWith(
      `opencli:lease-idle:${encodeURIComponent(adapterKey('twitter'))}`,
      expect.objectContaining({ when: expect.any(Number) }),
    );
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('honors the persisted remaining idle lifetime on reconcile instead of granting a fresh full timeout', async () => {
    const { chrome } = createChromeMock();
    const now = Date.now();
    // 5s left of a 30s adapter idle timeout when the service worker restarts.
    const deadline = now + 5_000;
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1 } },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: now,
          },
        },
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    const alarmName = `opencli:lease-idle:${encodeURIComponent(adapterKey('twitter'))}`;
    const createCalls = chrome.alarms.create.mock.calls.filter((c: unknown[]) => c[0] === alarmName);
    expect(createCalls.length).toBeGreaterThan(0);
    const scheduledWhen = (createCalls.at(-1)![1] as { when: number }).when;

    // The alarm must fire after the ~5s remaining, NOT after a fresh 30s timeout.
    // Without honoring `remaining`, the lease keeps getting a full 30s on every
    // SW restart and can dodge idle expiry indefinitely.
    expect(scheduledWhen).toBeLessThan(now + 15_000);
    expect(scheduledWhen).toBeGreaterThan(now + 1_000);
    expect(mod.__test__.getSession(adapterKey('twitter'))?.idleDeadlineAt).toBeLessThan(now + 15_000);
  });

  it('releases owned leases from the idle alarm path', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('alarm'));

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await onAlarmListener({ name: `opencli:lease-idle:${encodeURIComponent(adapterKey('alarm'))}` });

    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank' });
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(adapterKey('alarm'))).toBeNull();
  });

  it('reuses the marked placeholder tab left by an idle release in a single-tab window', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.splice(2, 1);
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('first'));

    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    await onAlarmListener({ name: `opencli:lease-idle:${encodeURIComponent(adapterKey('first'))}` });

    expect(tabs[0].url).toMatch(/^chrome-extension:\/\/opencli\/idle\.html#/);
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    chrome.windows.create.mockClear();

    const reused = await mod.__test__.resolveTabId(undefined, adapterKey('next'), 'https://next.example');

    expect(reused).toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'https://next.example' });
  });

  it('deduplicates concurrent automation container creation', async () => {
    const { chrome, tabs } = createChromeMock();
    chrome.windows.create.mockImplementation(async ({ url, focused, width, height, type }: any) => {
      tabs.push({ id: 70, windowId: 7, url, active: true, status: 'complete', groupId: -1 });
      return { id: 7, url, focused, width, height, type };
    });
    chrome.windows.get = vi.fn(async (windowId: number) => {
      if (windowId === 90 || windowId === 91) throw new Error(`No window with id: ${windowId}`);
      return { id: windowId, focused: false };
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('stale-a'), { windowId: 90, owned: true, preferredTabId: null });
    mod.__test__.setSession(adapterKey('stale-b'), { windowId: 91, owned: true, preferredTabId: null });

    const [first, second] = await Promise.all([
      mod.__test__.handleTabs({ id: 'new-a', action: 'tabs', op: 'new', session: adapterKey('stale-a'), url: 'https://a.example' }, adapterKey('stale-a')),
      mod.__test__.handleTabs({ id: 'new-b', action: 'tabs', op: 'new', session: adapterKey('stale-b'), url: 'https://b.example' }, adapterKey('stale-b')),
    ]);

    expect(first).toEqual(expect.objectContaining({ ok: true }));
    expect(second).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    // The first lease uses the initial tab. No unclaimed about:blank survives.
    expect(tabs.filter(tab => tab.windowId === 7).map(tab => tab.url).sort()).toEqual(['https://a.example', 'https://b.example']);
  });

  it('does not create a visible tab group for adapter automation windows', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).toBe(1);
    expect(tabs[0].groupId).toBe(-1);
    expect(groups).toEqual([]);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
  });

  describe('browser tab group compatibility', () => {
    let mock: ReturnType<typeof createChromeMock>;

    beforeEach(() => {
      vi.useFakeTimers();
      mock = createChromeMock();
      let nextWindowId = 20;
      let nextTabId = 200;
      mock.chrome.windows.create = vi.fn(async ({ url, focused, width, height, type }: any) => {
        const windowId = nextWindowId++;
        mock.tabs.push({
          id: nextTabId++, windowId, url, title: url, active: true, status: 'complete', groupId: -1,
        });
        return { id: windowId, url, focused, width, height, type };
      });
      vi.stubGlobal('chrome', mock.chrome);
    });

    async function command(mod: typeof import('./background'), cmd: Parameters<typeof mod.__test__.handleCommand>[0]) {
      const result = mod.__test__.handleCommand(cmd);
      await vi.advanceTimersByTimeAsync(500);
      return result;
    }

    it('honors the profile grouping preference without modifying a same-name user group', async () => {
      const { chrome, tabs, groups } = mock;
      groups.push({ id: 77, windowId: 2, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
      tabs[1].groupId = 77;
      await chrome.storage.local.set({ opencli_browser_tab_groups_enabled: false });
      const mod = await import('./background');
      for (const session of ['one', 'two']) {
        expect(await command(mod, {
          id: session, action: 'navigate', surface: 'browser', session, url: 'https://site.example',
        })).toMatchObject({ ok: true });
      }
      expect(chrome.windows.create).toHaveBeenCalledTimes(1);
      expect(chrome.tabs.group).not.toHaveBeenCalled();
      expect(chrome.tabs.ungroup).not.toHaveBeenCalled();
      expect(tabs[1].groupId).toBe(77);

      await chrome.storage.local.set({ opencli_browser_tab_groups_enabled: true });
      expect(await command(mod, {
        id: 'three', action: 'navigate', surface: 'browser', session: 'three', url: 'https://other.example',
      })).toMatchObject({ ok: true });
      expect(chrome.tabs.group).toHaveBeenCalled();
      expect(tabs[1].groupId).toBe(77);
    });

    it('creates a fresh tab for another session when grouping is absent', async () => {
      const { chrome, tabs } = mock;
      Reflect.deleteProperty(chrome, 'tabGroups');
      const mod = await import('./background');
      expect(await command(mod, {
        id: 'first', action: 'navigate', surface: 'browser', session: 'a', url: 'https://first.example',
      })).toMatchObject({ ok: true });
      tabs.push({ id: 77, windowId: 20, url: 'about:blank', groupId: -1, active: false });
      expect(await command(mod, {
        id: 'next', action: 'navigate', surface: 'browser', session: 'b', url: 'https://second.example',
      })).toMatchObject({ ok: true });
      expect(tabs.find(tab => tab.id === 77)?.url).toBe('about:blank');
      expect(chrome.windows.create).toHaveBeenCalledTimes(1);
      expect(chrome.tabs.group).not.toHaveBeenCalled();
    });

    it('falls back to ungrouped tabs after Opera rejects a new group', async () => {
      const { chrome, tabs } = mock;
      const userTabs = tabs.map(tab => ({ ...tab }));
      chrome.tabGroups.update.mockRejectedValue(new Error('No group with id: 100'));
      const mod = await import('./background');

      const first = await command(mod, {
        id: 'opera-open', action: 'navigate', op: 'new', surface: 'browser', session: 'opera', url: 'https://first.example',
      });
      expect(first).toMatchObject({ ok: true, data: { url: 'https://first.example' } });
      expect(mod.__test__.getInteractiveContainer()).toEqual({ windowId: 20, groupId: null, groupIds: [] });
      expect(await mod.__test__.ensureOwnedContainerGroup('interactive', 20, [200])).toBeNull();
      const groupCalls = chrome.tabs.group.mock.calls.length;
      const updateCalls = chrome.tabGroups.update.mock.calls.length;
      const getCalls = chrome.tabGroups.get.mock.calls.length;
      const queryCalls = chrome.tabGroups.query.mock.calls.length;
      expect(groupCalls).toBe(1);
      expect(updateCalls).toBe(1);

      expect(await command(mod, {
        id: 'opera-nav', action: 'navigate', surface: 'browser', session: 'opera', url: 'https://next.example',
      })).toMatchObject({ ok: true, data: { url: 'https://next.example' } });
      expect(await command(mod, {
        id: 'opera-session', action: 'tabs', op: 'new', surface: 'browser', session: 'second', url: 'https://second.example',
      })).toMatchObject({ ok: true, data: { url: 'https://second.example' } });

      expect(chrome.tabs.group).toHaveBeenCalledTimes(groupCalls);
      expect(chrome.tabGroups.update).toHaveBeenCalledTimes(updateCalls);
      expect(chrome.tabGroups.get).toHaveBeenCalledTimes(getCalls);
      expect(chrome.tabGroups.query).toHaveBeenCalledTimes(queryCalls);
      expect(chrome.windows.create).toHaveBeenCalledTimes(1);
      expect(mod.__test__.getSession(browserKey('second'))?.windowId).toBe(20);
      expect(tabs.slice(0, userTabs.length)).toEqual(userTabs);
      expect(chrome.tabs.ungroup).not.toHaveBeenCalled();
      expect(chrome.tabs.remove).not.toHaveBeenCalled();
      expect(chrome.windows.remove).not.toHaveBeenCalled();
    });

    it('rediscovers candidates when Chrome removes a group between query and update', async () => {
      const { chrome, tabs, groups } = mock;
      const mod = await import('./background');
      expect(await command(mod, {
        id: 'initial-group', action: 'navigate', surface: 'browser', session: 'first', url: 'https://first.example',
      })).toMatchObject({ ok: true });
      groups[0].title = 'Renamed';
      chrome.tabGroups.update.mockImplementationOnce(async (id) => {
        groups.splice(0);
        for (const tab of tabs) if (tab.groupId === id) tab.groupId = -1;
        throw new Error(`No group with id: ${id}`);
      });

      expect(await command(mod, {
        id: 'race', action: 'tabs', op: 'new', surface: 'browser', session: 'first', url: 'https://next.example',
      })).toMatchObject({ ok: true, data: { url: 'https://next.example' } });
      expect(mod.__test__.getInteractiveContainer().groupId).toBe(101);
      expect(groups).toEqual([expect.objectContaining({ id: 101, title: 'OpenCLI Browser' })]);
      const stored = await chrome.storage.session.get('opencli_target_lease_registry_v2');
      expect(stored.opencli_target_lease_registry_v2).not.toHaveProperty('tabGroupsUnavailable');
      expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    });

  });

  it.each(['mac', 'win'])('keeps foreground and background creation separate on %s', async os => {
    const { chrome, tabs, groups } = createChromeMock();
    Object.assign(chrome.runtime, { getPlatformInfo: async () => ({ os }) });
    let nextWindowId = 20;
    let nextTabId = 200;
    chrome.windows.create = vi.fn(async ({ url, focused, width, height, type, state }: any) => {
      const windowId = nextWindowId++;
      const tab: MockTab = {
        id: nextTabId++,
        windowId,
        url,
        title: url ?? 'blank',
        active: true,
        status: 'complete',
        groupId: -1,
      };
      tabs.push(tab);
      return { id: windowId, url, focused, width, height, type, state };
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const browserTabId = await mod.__test__.resolveTabId(undefined, browserKey('default'));
    const adapterTabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabs.find((tab) => tab.id === browserTabId)?.windowId).toBe(20);
    expect(tabs.find((tab) => tab.id === adapterTabId)?.windowId).toBe(21);
    expect(chrome.windows.create).toHaveBeenNthCalledWith(1, {
      url: 'about:blank',
      focused: true,
      width: 1280,
      height: 900,
      type: 'normal',
    });
    const background = os === 'mac'
      ? { state: 'minimized' }
      : { focused: false, width: 1280, height: 900 };
    expect(chrome.windows.create).toHaveBeenNthCalledWith(2, {
      url: 'about:blank', type: 'normal', ...background,
    });
    expect(groups).toEqual([
      expect.objectContaining({ windowId: 20, title: 'OpenCLI Browser' }),
    ]);
    expect(tabs.find((tab) => tab.id === adapterTabId)?.groupId).toBe(-1);
  });

  it('lets adapters explicitly request a foreground automation window', async () => {
    const { chrome, tabs } = createChromeMock();
    let nextWindowId = 30;
    let nextTabId = 300;
    chrome.windows.create = vi.fn(async ({ url, focused, width, height, type }: any) => {
      const windowId = nextWindowId++;
      tabs.push({
        id: nextTabId++,
        windowId,
        url,
        title: url ?? 'blank',
        active: true,
        status: 'complete',
        groupId: -1,
      });
      return { id: windowId, url, focused, width, height, type };
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const result = await mod.__test__.handleCommand({
      id: 'new-foreground',
      action: 'tabs',
      op: 'new',
      session: 'twitter',
      surface: 'adapter',
      url: 'https://x.com',
      windowMode: 'foreground',
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ focused: true }));
  });

  it('creates additional adapter lease tabs in the owned window without grouping them', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.resolveTabId(undefined, adapterKey('first'));
    const secondTabId = await mod.__test__.resolveTabId(undefined, adapterKey('second'));

    expect(secondTabId).toBe(10);
    expect(tabs.find((tab) => tab.id === 10)?.windowId).toBe(1);
    expect(tabs.find((tab) => tab.id === 10)?.groupId).toBe(-1);
    expect(groups).toEqual([]);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
  });

  it('reuses a persisted adapter window after worker restart without recreating an adapter group', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupId: null },
          automation: { windowId: 1, groupId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.create.mockClear();

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === tabId)?.windowId).toBe(1);
    expect(tabs.find((tab) => tab.id === tabId)?.groupId).toBe(-1);
    expect(groups).toEqual([]);
  });

  it('reuses a restored adapter preferred tab when no adapter group exists after worker restart', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    const deadline = Date.now() + 30_000;
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1, groupId: 99 } },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: Date.now(),
          },
        },
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.create.mockClear();

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs[0].groupId).toBe(-1);
    expect(groups).toEqual([]);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
  });

  it('ignores legacy OpenCLI Adapter groups when choosing an adapter container', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({
      id: 77,
      windowId: 7,
      url: 'about:blank',
      title: 'blank',
      active: true,
      status: 'complete',
      groupId: 99,
    });
    groups.push({
      id: 99,
      windowId: 7,
      title: 'OpenCLI Adapter',
      color: 'orange',
      collapsed: true,
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).not.toBe(77);
    expect(mod.__test__.getAutomationWindowId(adapterKey('twitter'))).not.toBe(7);
    expect(tabs.find((tab) => tab.id === 77)?.groupId).toBe(99);
    expect(groups).toHaveLength(1);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
  });

  it('does not reuse a user http tab from an adapter-owned window without an owned lease signal', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null }, automation: { windowId: 1, groupId: 99 } },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    chrome.windows.create.mockClear();

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'), 'https://after.example');

    expect(tabId).not.toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === 1)?.url).toBe('https://automation.example');
    expect(tabs.find((tab) => tab.id === tabId)?.url).toBe('https://after.example');
    expect(tabs.find((tab) => tab.id === tabId)?.groupId).toBe(-1);
  });

  it('does not group borrowed user tabs for bound sessions', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const result = await mod.__test__.handleBind(
      { id: 'bind', action: 'bind', session: browserKey('default') },
      browserKey('default'),
    );

    expect(result.ok).toBe(true);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
  });

  it('keeps adapter:notebooklm inside its owned automation lease instead of rebinding to a user tab', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0].url = 'https://notebooklm.google.com/';
    tabs[0].title = 'NotebookLM Home';
    tabs[1].url = 'https://notebooklm.google.com/notebook/nb-live';
    tabs[1].title = 'Live Notebook';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).toBe(1);
    expect(mod.__test__.getSession(adapterKey('twitter'))).toEqual(expect.objectContaining({
      windowId: 1,
    }));
  });

  it('moves drifted legacy tab back to its automation container instead of creating a new one', async () => {
    const { chrome, tabs } = createChromeMock();
    // Tab 1 belongs to automation container 1 but drifted to window 2
    tabs[0].windowId = 2;
    tabs[0].url = 'https://twitter.com/home';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    const tabId = await mod.__test__.resolveTabId(1, adapterKey('twitter'));

    // Should have moved tab 1 back to window 1 and reused it
    expect(chrome.tabs.move).toHaveBeenCalledWith(1, { windowId: 1, index: -1 });
    expect(tabId).toBe(1);
  });

  it('falls through to re-resolve when drifted tab move fails', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0].windowId = 2;
    tabs[0].url = 'https://twitter.com/home';
    // Make move fail
    chrome.tabs.move = vi.fn(async () => { throw new Error('Cannot move tab'); });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    // Should still resolve (by finding/creating a tab in the correct window)
    const tabId = await mod.__test__.resolveTabId(1, adapterKey('twitter'));
    expect(typeof tabId).toBe('number');
  });

  it('does not fall back from an owned session to a user http tab in the same window', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(adapterKey('twitter'), { windowId: 1, owned: true, preferredTabId: 3 });

    const tabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'));

    expect(tabId).not.toBe(1);
    expect(tabs.find((tab) => tab.id === 1)?.url).toBe('https://automation.example');
    expect(tabs.find((tab) => tab.id === 1)?.groupId).toBe(-1);
    expect(tabs.find((tab) => tab.id === tabId)?.url).toBe('about:blank');
    expect(tabs.find((tab) => tab.id === tabId)?.groupId).toBe(-1);
  });

  it('idle timeout releases the automation lease for adapter:notebooklm', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0].url = 'https://notebooklm.google.com/';
    tabs[0].title = 'NotebookLM Home';
    tabs[0].active = true;

    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('twitter'), 1);

    mod.__test__.resetWindowIdleTimer(adapterKey('twitter'));
    await vi.advanceTimersByTimeAsync(30001);

    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(adapterKey('twitter'))).toBeNull();
  });

  it('keeps persistent adapter site sessions alive across adapter idle timeout', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[0].url = 'https://chatgpt.com/';
    tabs[0].title = 'ChatGPT';
    tabs[0].active = true;

    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const firstNavigation = mod.__test__.handleCommand({
      id: 'persistent-nav-1',
      action: 'navigate',
      session: 'chatgpt',
      surface: 'adapter',
      siteSession: 'persistent',
      url: 'https://chatgpt.com/',
    });
    await vi.advanceTimersByTimeAsync(1000);
    const first = await firstNavigation;
    expect(first.ok, first.error).toBe(true);
    const page = first.page;

    const session = mod.__test__.getSession(adapterKey('chatgpt'));
    expect(session).toEqual(expect.objectContaining({
      lifecycle: 'persistent',
      surface: 'adapter',
      session: 'chatgpt',
    }));
    expect(mod.__test__.getIdleTimeout(adapterKey('chatgpt'))).toBe(-1);

    await vi.advanceTimersByTimeAsync(60001);
    expect(mod.__test__.getSession(adapterKey('chatgpt'))).not.toBeNull();

    const second = await mod.__test__.handleCommand({
      id: 'persistent-nav-2',
      action: 'navigate',
      session: 'chatgpt',
      surface: 'adapter',
      siteSession: 'persistent',
      url: 'https://chatgpt.com/',
    });
    expect(second.ok).toBe(true);
    expect(second.page).toBe(page);
    expect(mod.__test__.getSession(adapterKey('chatgpt'))).not.toBeNull();
  });

  it('uses 10-minute timeout for browser:* sessions', async () => {
    const { chrome } = createChromeMock();
    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);

    mod.__test__.resetWindowIdleTimer(browserKey('default'));
    // After 30s (adapter timeout), session should still be alive
    await vi.advanceTimersByTimeAsync(30001);
    expect(mod.__test__.getSession(browserKey('default'))).not.toBeNull();

    // After 10 min total, session should be cleaned up
    await vi.advanceTimersByTimeAsync(600000 - 30001);
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
  });

  it('clears session overrides on idle expiry', async () => {
    const { chrome } = createChromeMock();
    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);

    // Set a custom timeout override
    mod.__test__.sessionOverrides.set(browserKey('default'), { idleTimeoutMs: 120_000 });
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(120_000);

    // Trigger idle timer with the custom timeout
    mod.__test__.resetWindowIdleTimer(browserKey('default'));
    await vi.advanceTimersByTimeAsync(120001);

    // Override should be cleaned up
    expect(mod.__test__.sessionOverrides.has(browserKey('default'))).toBe(false);
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
    // Should fall back to default interactive timeout
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(600_000);
  });

  it('clears session overrides on explicit close', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);
    mod.__test__.sessionOverrides.set(browserKey('default'), { idleTimeoutMs: 300_000 });

    const result = await mod.__test__.handleCommand({
      id: 'close-1',
      action: 'close-window',
      session: 'default',
      surface: 'browser',
    });

    expect(result.ok).toBe(true);
    expect(mod.__test__.sessionOverrides.has(browserKey('default'))).toBe(false);
  });

  it('applies idleTimeout from command to session override', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);

    // Default for browser:* is 10 min
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(600_000);

    // Send a benign command with custom idleTimeout (in seconds)
    await mod.__test__.handleCommand({
      id: 'custom-1',
      action: 'cookies',
      session: 'default',
      surface: 'browser',
      domain: 'example.com',
      idleTimeout: 120,
    });

    // Override should now be 120s = 120000ms
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(120_000);
  });

  it('clears session overrides when user manually closes the automation container', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    // Set up a session with window ID 42 and a custom timeout override
    mod.__test__.setAutomationWindowId(browserKey('default'), 42);
    mod.__test__.sessionOverrides.set(browserKey('default'), { idleTimeoutMs: 180_000 });
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(180_000);

    // Simulate user closing the window — invoke the onRemoved listener
    const onRemovedListener = chrome.windows.onRemoved.addListener.mock.calls[0][0];
    await onRemovedListener(42);

    // Session and override should both be cleaned up
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
    expect(mod.__test__.sessionOverrides.has(browserKey('default'))).toBe(false);
    // Should fall back to default interactive timeout
    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(600_000);
  });


  it('bind does not reach into background windows when the current window has no match', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[1].url = 'chrome://extensions';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const result = await mod.__test__.handleBind({
      id: 'bind-current-window-only',
      action: 'bind',
      session: browserKey('default'),
    }, browserKey('default'));

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_not_found',
      error: expect.stringContaining('current window'),
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
  });

  it('bind attaches the current tab to the named browser session', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const bound = await mod.__test__.handleBind({
      id: 'bind-good',
      action: 'bind',
      session: 'default',
    }, browserKey('default'));

    expect(bound).toEqual(expect.objectContaining({
      ok: true,
      data: expect.objectContaining({ session: 'default', url: 'https://user.example' }),
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toEqual(expect.objectContaining({
      windowId: 2,
      owned: false,
      preferredTabId: 2,
      idleTimer: null,
      idleDeadlineAt: 0,
    }));
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('bind attaches a named background tab by page without activating or focusing it', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push({ id: 4, windowId: 1, url: 'https://background.example', title: 'background', active: false, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const bound = await mod.__test__.handleBind({
      id: 'bind-page',
      action: 'bind',
      session: 'default',
      page: 'target-4',
    }, browserKey('default'));

    expect(bound).toEqual(expect.objectContaining({
      ok: true,
      page: 'target-4',
      data: expect.objectContaining({
        session: 'default',
        url: 'https://background.example',
        identity: expect.objectContaining({ tabId: 4, origin: 'https://background.example' }),
      }),
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toEqual(expect.objectContaining({
      windowId: 1,
      owned: false,
      kind: 'bound',
      preferredTabId: 4,
      bindIdentity: expect.objectContaining({ tabId: 4, origin: 'https://background.example' }),
    }));
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.windows.create).not.toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === 2)?.active).toBe(true);
    expect(tabs.find((tab) => tab.id === 4)?.active).toBe(false);
  });

  it('bind by exact url binds the one matching tab and refuses missing, ambiguous, mismatched, or non-debuggable targets without releasing an owned lease', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const one = await mod.__test__.handleBind({
      id: 'bind-url',
      action: 'bind',
      session: 'by-url',
      url: 'https://automation.example/',
    }, browserKey('by-url'));
    expect(one).toEqual(expect.objectContaining({ ok: true, page: 'target-1' }));
    expect(mod.__test__.getSession(browserKey('by-url'))).toEqual(expect.objectContaining({ preferredTabId: 1, windowId: 1 }));

    tabs.push({ id: 5, windowId: 2, url: 'https://automation.example', title: 'twin', active: false, status: 'complete', groupId: -1 });
    const several = await mod.__test__.handleBind({
      id: 'bind-url-ambiguous',
      action: 'bind',
      session: 'ambiguous',
      url: 'https://automation.example',
    }, browserKey('ambiguous'));
    expect(several).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_not_found',
      error: expect.stringContaining('2 tabs match'),
    }));
    expect(mod.__test__.getSession(browserKey('ambiguous'))).toBeNull();

    const internal = await mod.__test__.handleBind({
      id: 'bind-page-internal',
      action: 'bind',
      session: 'internal',
      page: 'target-3',
    }, browserKey('internal'));
    expect(internal).toEqual(expect.objectContaining({ ok: false, errorCode: 'bound_tab_not_found' }));
    expect(mod.__test__.getSession(browserKey('internal'))).toBeNull();
    expect(chrome.tabs.update).not.toHaveBeenCalled();

    // Missing page targetId returns typed bound_tab_not_found and preserves an existing owned lease.
    mod.__test__.setAutomationWindowId(browserKey('keep-owned'), 1);
    const missing = await mod.__test__.handleBind({
      id: 'bind-page-missing',
      action: 'bind',
      session: 'keep-owned',
      page: 'target-does-not-exist',
    }, browserKey('keep-owned'));
    expect(missing).toEqual(expect.objectContaining({ ok: false, errorCode: 'bound_tab_not_found' }));
    expect(mod.__test__.getSession(browserKey('keep-owned'))).toEqual(expect.objectContaining({ owned: true, windowId: 1 }));

    // Mismatched page + url fails closed and preserves the existing owned lease.
    const mismatch = await mod.__test__.handleBind({
      id: 'bind-page-url-mismatch',
      action: 'bind',
      session: 'keep-owned',
      page: 'target-1',
      url: 'https://different.example/',
    }, browserKey('keep-owned'));
    expect(mismatch).toEqual(expect.objectContaining({ ok: false, errorCode: 'bound_tab_not_found' }));
    expect(mod.__test__.getSession(browserKey('keep-owned'))).toEqual(expect.objectContaining({ owned: true, windowId: 1 }));
  });

  it('refuses a bound tab whose origin no longer matches the bind snapshot', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const bound = await mod.__test__.handleBind({
      id: 'bind-id',
      action: 'bind',
      session: 'default',
    }, browserKey('default'));
    expect(bound.ok).toBe(true);
    expect(bound.data).toEqual(expect.objectContaining({
      identity: expect.objectContaining({ origin: 'https://user.example', tabId: 2 }),
    }));

    tabs[1].url = 'https://evil.example/phish';
    const result = await mod.__test__.handleCommand({
      id: 'after-swap',
      action: 'exec',
      code: '1',
      page: bound.page,
      session: 'default',
      surface: 'browser',
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('bind_identity_mismatch');
  });

  it('refuses a bound tab origin mismatch even without an explicit page id', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mod = await import('./background');
    const bound = await mod.__test__.handleBind({
      id: 'bind-id-implicit',
      action: 'bind',
      session: 'default',
    }, browserKey('default'));
    expect(bound.ok).toBe(true);

    tabs[1].url = 'https://evil.example/phish';
    const result = await mod.__test__.handleCommand({
      id: 'after-swap-implicit',
      action: 'exec',
      code: '1',
      session: 'default',
      surface: 'browser',
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('bind_identity_mismatch');
  });

  it.each([
    ['expired locator', 'command_expired', []],
    ['changed origin', 'bind_identity_mismatch', []],
    ['covered after hover', 'target_navigated', ['mouseMoved']],
    ['expired after click', 'command_result_unknown', ['mouseMoved', 'mousePressed', 'mouseReleased']],
    ['detached on release', 'command_result_unknown', ['mouseMoved', 'mousePressed', 'mouseReleased']],
    ['unknown operation', 'invalid_interaction', []],
  ] as const)('stops an interrupted gesture (%s)', async (scenario, errorCode, expected) => {
    vi.useFakeTimers();
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const mouse: string[] = [];
    const deadlineAt = Date.now() + 5_000;
    chrome.debugger.sendCommand.mockImplementation(async (target: any, method: string, params?: any) => {
      if (method === 'Runtime.evaluate' && params?.expression.includes('nativeRole')) {
        if (scenario === 'expired locator') vi.setSystemTime(deadlineAt + 1);
        if (scenario === 'changed origin') tabs.find(tab => tab.id === target.tabId)!.url = 'https://other.example/';
        return { result: { value: { matches_n: 1, match_level: 'exact', rect: { x: 12, y: 34, w: 40, h: 10 }, visibilityState: 'visible' } } };
      }
      if (scenario === 'covered after hover' && mouse.length && method === 'Runtime.evaluate') {
        return { result: { value: false } };
      }
      if (method === 'Input.dispatchMouseEvent') {
        mouse.push(params.type);
        if (params.type === 'mouseReleased') {
          if (scenario === 'expired after click') vi.setSystemTime(deadlineAt + 1);
          if (scenario === 'detached on release') throw new Error('Debugger is not attached to the tab');
        }
      }
      return { result: { value: true } };
    });
    const { __test__: bridge } = await import('./background');
    await bridge.handleBind({ id: 'bind', action: 'bind', session: 'default' }, browserKey('default'));
    const result = await bridge.handleCommand({
      id: 'click', action: 'interact', op: scenario === 'unknown operation' ? 'select' : 'dblclick',
      deadlineAt, session: 'default', surface: 'browser', locator: { role: 'button', name: 'Save' },
    });
    expect(result).toMatchObject({ ok: false, errorCode });
    expect(mouse).toEqual(expected);
  });

  it.each(['insert-text', 'set-file-input'] as const)('does not dispatch %s after attachment uses the budget', async action => {
    vi.useFakeTimers();
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const { __test__: bridge } = await import('./background');
    await bridge.handleBind({ id: 'bind', action: 'bind', session: 'default' }, browserKey('default'));
    const deadlineAt = Date.now() + 1_000;
    chrome.debugger.sendCommand.mockResolvedValue({});
    chrome.debugger.attach.mockImplementation(async () => { vi.setSystemTime(deadlineAt + 1); });
    const result = await bridge.handleCommand({
      id: 'input', action, text: 'sample', files: ['/tmp/example.png'], session: 'default', deadlineAt, surface: 'browser',
    });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false, errorCode: 'command_expired' });
    expect(chrome.debugger.sendCommand.mock.calls.map(call => call[1])).not.toContain('Input.insertText');
    expect(chrome.debugger.sendCommand.mock.calls.map(call => call[1])).not.toContain('Page.setInterceptFileChooserDialog');
  });

  it('keeps a lost page receipt after execution out of the pre-dispatch retry path', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    chrome.debugger.sendCommand.mockResolvedValue({ result: { value: 1 } });
    const { __test__: bridge } = await import('./background');
    await bridge.handleBind({ id: 'bind', action: 'bind', session: 'default' }, browserKey('default'));
    vi.spyOn(await import('./identity'), 'resolveTargetId').mockRejectedValueOnce(new Error('No tab with id: 2'));
    const result = await bridge.handleCommand({ id: 'save', action: 'exec', session: 'default', code: 'save()' });
    expect(result).toMatchObject({ ok: false, errorCode: 'command_result_unknown' });
  });

  it('interact waits for a locator then clicks via CDP mouse events', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.mocked(chrome.debugger.sendCommand).mockImplementation(async (_target: unknown, method: string, params?: { expression?: string }) => {
      const expression = typeof params?.expression === 'string' ? params.expression : '';
      if (method === 'Runtime.evaluate' && expression.includes('nativeRole')) {
        return { result: { value: { matches_n: 1, match_level: 'exact', rect: { x: 12, y: 34, w: 40, h: 10 }, visibilityState: 'visible' } } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      return {};
    });
    const mod = await import('./background');
    await mod.__test__.handleBind({ id: 'b', action: 'bind', session: 'default' }, browserKey('default'));
    const result = await mod.__test__.handleInteract({
      id: 'click-role',
      action: 'interact',
      op: 'click',
      session: 'default',
      surface: 'browser',
      locator: { role: 'button', name: 'Save' },
    }, browserKey('default'));
    expect(result, JSON.stringify(result)).toEqual(expect.objectContaining({ ok: true }));
    expect(result.data).toEqual(expect.objectContaining({ clicked: true, click_method: 'cdp', matches_n: 1 }));
    const mouse = chrome.debugger.sendCommand.mock.calls.filter((call: unknown[]) => call[1] === 'Input.dispatchMouseEvent');
    expect(mouse.length).toBeGreaterThanOrEqual(3);
  });

  it('interact fails closed on hidden browser pages without dispatching CDP mouse events', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.mocked(chrome.debugger.sendCommand).mockImplementation(async (_target: unknown, method: string, params?: { expression?: string }) => {
      const expression = typeof params?.expression === 'string' ? params.expression : '';
      if (method === 'Runtime.evaluate' && expression.includes('nativeRole')) {
        return { result: { value: { matches_n: 1, match_level: 'exact', rect: { x: 12, y: 34, w: 40, h: 10 }, visibilityState: 'hidden' } } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: 1 } };
      return {};
    });
    const mod = await import('./background');
    await mod.__test__.handleBind({ id: 'b-hidden', action: 'bind', session: 'default' }, browserKey('default'));
    const result = await mod.__test__.handleInteract({
      id: 'click-hidden',
      action: 'interact',
      op: 'click',
      session: 'default',
      surface: 'browser',
      locator: { role: 'button', name: 'Save' },
    }, browserKey('default'));
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('native_input_hidden');
    const mouse = chrome.debugger.sendCommand.mock.calls.filter((call: unknown[]) => call[1] === 'Input.dispatchMouseEvent');
    expect(mouse).toHaveLength(0);
  });

  it('interact uses DOM click on hidden adapter tabs and reports click_method js', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.mocked(chrome.debugger.sendCommand).mockImplementation(async (_target: unknown, method: string, params?: { expression?: string }) => {
      const expression = typeof params?.expression === 'string' ? params.expression : '';
      if (method === 'Runtime.evaluate' && expression.includes('nativeRole')) {
        return { result: { value: { matches_n: 1, match_level: 'exact', rect: { x: 12, y: 34, w: 40, h: 10 }, visibilityState: 'hidden' } } };
      }
      if (method === 'Runtime.evaluate' && expression.includes('window.__resolved')) {
        return { result: { value: true } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: 1 } };
      return {};
    });
    const mod = await import('./background');
    const result = await mod.__test__.handleInteract({
      id: 'click-adapter-hidden',
      action: 'interact',
      op: 'click',
      session: 'default',
      surface: 'adapter',
      locator: { css: 'button._btnWidgetIcon' },
    }, adapterKey('default'));
    expect(result, JSON.stringify(result)).toEqual(expect.objectContaining({ ok: true }));
    expect(result.data).toEqual(expect.objectContaining({ clicked: true, click_method: 'js', matches_n: 1 }));
    const mouse = chrome.debugger.sendCommand.mock.calls.filter((call: unknown[]) => call[1] === 'Input.dispatchMouseEvent');
    expect(mouse).toHaveLength(0);
  });

  it('refreshes bound tab identity after an intentional navigate to another origin', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.mocked(chrome.debugger.sendCommand).mockImplementation(async (_target: unknown, method: string) => {
      if (method === 'Runtime.evaluate') return { result: { value: 1 } };
      return {};
    });
    const mod = await import('./background');
    const bound = await mod.__test__.handleBind({
      id: 'bind-nav',
      action: 'bind',
      session: 'default',
    }, browserKey('default'));
    expect(bound.ok).toBe(true);

    const nav = await mod.__test__.handleNavigate({
      id: 'nav-bound',
      action: 'navigate',
      url: 'https://next.example/app',
      page: bound.page,
      session: 'default',
      surface: 'browser',
    }, browserKey('default'));
    expect(nav.ok).toBe(true);
    expect(tabs[1].url).toBe('https://next.example/app');
    expect(mod.__test__.getSession(browserKey('default'))?.bindIdentity).toEqual(expect.objectContaining({
      tabId: 2,
      origin: 'https://next.example',
    }));

    const after = await mod.__test__.handleCommand({
      id: 'exec-after-nav',
      action: 'exec',
      code: '1',
      page: bound.page,
      session: 'default',
      surface: 'browser',
    });
    expect(after, JSON.stringify(after)).toEqual(expect.objectContaining({ ok: true }));
  });

  it('rebind releases an owned browser lease before binding the current user tab', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(browserKey('default'), 1);

    const result = await mod.__test__.handleBind({
      id: 'bind-overwrite',
      action: 'bind',
      session: 'default',
    }, browserKey('default'));

    expect(result).toEqual(expect.objectContaining({
      ok: true,
      data: expect.objectContaining({ session: 'default', url: 'https://user.example' }),
    }));
    expect(mod.__test__.getSession(browserKey('default'))).toEqual(expect.objectContaining({
      windowId: 2,
      owned: false,
      kind: 'bound',
    }));
  });

  it('keeps borrowed bound sessions alive without closing the user window on idle', async () => {
    const { chrome } = createChromeMock();
    vi.useFakeTimers();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    expect(mod.__test__.getIdleTimeout(browserKey('default'))).toBe(-1);
    mod.__test__.resetWindowIdleTimer(browserKey('default'));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('default'))).not.toBeNull();
  });

  it('explicit close on a borrowed bound session detaches without touching tabs or windows', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    const result = await mod.__test__.handleCommand({
      id: 'bound-close',
      action: 'close-window',
      session: 'default',
      surface: 'browser',
    });

    expect(result).toEqual(expect.objectContaining({ ok: true }));
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
  });

  it('cleans borrowed sessions when the bound tab is closed', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    const onRemovedListener = chrome.tabs.onRemoved.addListener.mock.calls[0][0];
    await onRemovedListener(2);

    expect(mod.__test__.getSession(browserKey('default'))).toBeNull();
    expect(chrome.windows.remove).not.toHaveBeenCalled();
  });

  it('fails closed when a borrowed bound tab is gone instead of creating an automation lease', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 999 });

    const result = await mod.__test__.handleCommand({
      id: 'bound-exec-gone',
      action: 'exec',
      session: 'default',
      surface: 'browser',
      code: 'document.title',
    });

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_gone',
    }));
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('fails closed when a borrowed bound tab is no longer debuggable', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs[1].url = 'chrome://settings';
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    const result = await mod.__test__.handleCommand({
      id: 'bound-exec-undebuggable',
      action: 'exec',
      session: 'default',
      surface: 'browser',
      code: 'document.title',
    });

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_not_debuggable',
    }));
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it('allows navigation but blocks tab mutation on borrowed sessions', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    vi.doMock('./cdp', () => ({
      registerListeners: vi.fn(),
      getIframeTargets: vi.fn(async () => []),
      registerFrameTracking: vi.fn(),
      hasActiveNetworkCapture: vi.fn(() => false),
      detach: vi.fn(async () => {}),
    }));

    const mod = await import('./background');
    mod.__test__.setSession(browserKey('default'), { windowId: 2, owned: false, preferredTabId: 2 });

    const nav = await mod.__test__.handleCommand({
      id: 'bound-nav',
      action: 'navigate',
      session: 'default',
      surface: 'browser',
      url: 'https://other.example',
    });
    const tabNew = await mod.__test__.handleCommand({
      id: 'bound-tab-new',
      action: 'tabs',
      session: 'default',
      surface: 'browser',
      op: 'new',
      url: 'https://other.example',
    });

    expect(nav).toEqual(expect.objectContaining({ ok: true }));
    expect(tabNew).toEqual(expect.objectContaining({
      ok: false,
      errorCode: 'bound_tab_mutation_blocked',
    }));
    expect(chrome.tabs.update).toHaveBeenCalledWith(2, expect.objectContaining({ url: 'https://other.example' }));
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  const REGISTRY_KEY = 'opencli_target_lease_registry_v2';

  // Gate the registry read (in storage.session) so the startup recovery
  // chain (workerReady) stays pending on demand. Every other storage read
  // (context id) resolves normally. `readDirect` bypasses the gate so a test
  // can inspect stored state without blocking on (or releasing) it.
  function gateRegistryRead(chrome: any) {
    const gate = deferred<void>();
    const originalGet = chrome.storage.session.get;
    chrome.storage.session.get = vi.fn(async (key: string) => {
      if (key === REGISTRY_KEY) await gate.promise;
      return originalGet(key);
    });
    return {
      gate,
      readDirect: async (key: string) => (await originalGet(key))[key],
    };
  }

  it('does not wipe the persisted registry when a lease idle alarm fires before recovery', async () => {
    const { chrome, groups } = createChromeMock();
    const deadline = Date.now() + 30_000;
    groups.push({ id: 200, windowId: 5, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [200] },
          automation: { windowId: 1, groupId: null },
        },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: Date.now(),
          },
        },
      },
    });
    const { gate, readDirect } = gateRegistryRead(chrome);

    const mod = await import('./background');

    // Wake the worker via the idle alarm before recovery has restored state.
    const onAlarmListener = chrome.alarms.onAlarm.addListener.mock.calls[0][0];
    const alarmDone = onAlarmListener({ name: `opencli:lease-idle:${encodeURIComponent(adapterKey('twitter'))}` });

    // Drain runnable tasks while recovery stays gated. A pre-fix worker would
    // have persisted its empty snapshot by now, wiping the registry; the gated
    // worker must leave storage untouched.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const midFlight = await readDirect(REGISTRY_KEY);
    expect(midFlight.ownedContainers.interactive.groupIds).toContain(200);
    expect(midFlight.leases[adapterKey('twitter')]).toBeDefined();

    gate.resolve();
    await alarmDone;

    const finalRegistry = await readDirect(REGISTRY_KEY);
    // Group ids are recovered from the browser-session ownership ledger.
    expect(finalRegistry.ownedContainers.interactive.groupId).toBeUndefined();
    expect(mod.__test__.getInteractiveContainer().groupId).toBe(200);
    // The lease was released down the proper owned-placeholder path, not wiped.
    expect(chrome.tabs.update).toHaveBeenCalledWith(1, { url: 'about:blank' });
    expect(mod.__test__.getSession(adapterKey('twitter'))).toBeNull();
  });

  it('does not wipe the persisted registry when tabs.onRemoved fires before recovery', async () => {
    const { chrome, groups } = createChromeMock();
    const deadline = Date.now() + 30_000;
    groups.push({ id: 200, windowId: 5, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [200] },
          automation: { windowId: 1, groupId: null },
        },
        leases: {
          [adapterKey('twitter')]: {
            windowId: 1,
            owned: true,
            preferredTabId: 1,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'ephemeral',
            windowRole: 'automation',
            idleDeadlineAt: deadline,
            updatedAt: Date.now(),
          },
        },
      },
    });
    const { gate, readDirect } = gateRegistryRead(chrome);

    const mod = await import('./background');

    // Wake the worker via an unrelated tab-close before recovery.
    const onRemovedListener = chrome.tabs.onRemoved.addListener.mock.calls[0][0];
    const removedDone = onRemovedListener(999);

    await new Promise((resolve) => setTimeout(resolve, 0));
    const midFlight = await readDirect(REGISTRY_KEY);
    expect(midFlight.ownedContainers.interactive.groupIds).toContain(200);
    expect(midFlight.leases[adapterKey('twitter')]).toBeDefined();

    gate.resolve();
    await removedDone;

    const finalRegistry = await readDirect(REGISTRY_KEY);
    // Group ids are recovered from the browser-session ownership ledger.
    expect(finalRegistry.ownedContainers.interactive.groupId).toBeUndefined();
    expect(mod.__test__.getInteractiveContainer().groupId).toBe(200);
    // The unrelated lease survived the unrelated tab-close.
    expect(finalRegistry.leases[adapterKey('twitter')]).toBeDefined();
  });

  it('keeps user pages in place when two known groups coexist', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    for (const id of [5, 7]) {
      groups.push({ id: id * 10, windowId: id, title: 'OpenCLI Browser', collapsed: false });
      tabs.push({ id: id * 100, windowId: id, groupId: id * 10, url: 'https://user.example', active: true });
    }
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2, contextId: 'user-default',
        ownedContainers: { interactive: { windowId: 5, groupIds: [50, 70] }, automation: { windowId: null } },
        leases: {},
      },
    });
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(chrome.tabs.move).not.toHaveBeenCalled();
    expect(tabs.find(tab => tab.id === 700)).toMatchObject({ windowId: 7, groupId: 70 });
  });

  it.each(['another window', 'a user group', 'an untitled group'])('does not reclaim an expired tab moved into %s before worker restart', async destination => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    if (destination === 'another window') tabs[0].windowId = 2;
    else {
      tabs[0].groupId = 81;
      groups.push({ id: 81, windowId: 1, title: destination === 'a user group' ? 'Planning' : '', collapsed: false });
    }
    const original = structuredClone({ tabs, groups });
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2, contextId: 'user-default',
        ownedContainers: { interactive: { windowId: 1, groupIds: [] }, automation: { windowId: null } },
        leases: {
          [browserKey('owner')]: { windowId: 1, preferredTabId: 1, contextId: 'user-default', updatedAt: Date.now(),
            surface: 'browser', session: 'owner', kind: 'owned', owned: true, idleDeadlineAt: Date.now() - 1 },
        },
      },
    });
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(mod.__test__.getSession(browserKey('owner'))).toBeNull();
    expect({ tabs, groups }).toEqual(original);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getInteractiveContainer().groupIds).toEqual([]);
  });

  it('restores a shared tab without grouping it before the borrower is known', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const tab = { windowId: 1, preferredTabId: 1, contextId: 'user-default', updatedAt: Date.now(), surface: 'browser' };
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2, contextId: 'user-default',
        ownedContainers: { interactive: { windowId: 1, groupIds: [] }, automation: { windowId: null } },
        leases: {
          [browserKey('owner')]: { ...tab, session: 'owner', kind: 'owned', owned: true, idleDeadlineAt: Date.now() - 1 },
          [browserKey('bound')]: { ...tab, session: 'bound', kind: 'bound', owned: false, idleDeadlineAt: 0,
            bindIdentity: { tabId: 1, origin: 'https://automation.example' } },
        },
      },
    });
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(mod.__test__.getSession(browserKey('bound'))?.preferredTabId).toBe(1);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  it('restores borrowers before expiring a shared owner from the registry', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    const tab = { windowId: 1, preferredTabId: 1, contextId: 'user-default', updatedAt: Date.now() };
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2, contextId: 'user-default',
        ownedContainers: { interactive: { windowId: null, groupIds: [] }, automation: { windowId: 1 } },
        leases: {
          [adapterKey('owner')]: { ...tab, surface: 'adapter', session: 'owner', kind: 'owned', owned: true, idleDeadlineAt: Date.now() - 1 },
          [browserKey('bound')]: { ...tab, surface: 'browser', session: 'bound', kind: 'bound', owned: false, idleDeadlineAt: 0,
            bindIdentity: { tabId: 1, origin: 'https://automation.example' } },
        },
      },
    });
    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect(mod.__test__.getSession(browserKey('bound'))?.preferredTabId).toBe(1);
    expect(mod.__test__.getSession(adapterKey('owner'))).toBeNull();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('adopts an untitled orphan group through the session ledger instead of creating a new one', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    tabs.push({ id: 50, windowId: 5, url: 'about:blank', title: 'blank', active: true, status: 'complete', groupId: 200 });
    groups.push({ id: 200, windowId: 5, title: '', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [200] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The orphan was adopted and titled — no second "OpenCLI Browser" spawned.
    expect(groups).toHaveLength(1);
    expect(groups[0].title).toBe('OpenCLI Browser');
    const createGroupCalls = chrome.tabs.group.mock.calls.filter((call: any[]) => call[0]?.createProperties);
    expect(createGroupCalls).toHaveLength(0);
    const container = mod.__test__.getInteractiveContainer();
    expect(container.groupId).toBe(200);
    expect(container.groupIds).toContain(200);
  });

  it('prunes a vanished group id from the session ledger on convergence', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.session.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupIds: [300] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    expect(chrome.windows.create).not.toHaveBeenCalled();
    const createGroupCalls = chrome.tabs.group.mock.calls.filter((call: any[]) => call[0]?.createProperties);
    expect(createGroupCalls).toHaveLength(0);
    expect(mod.__test__.getInteractiveContainer().groupIds).not.toContain(300);
    // The pruned id is gone from the persisted session registry too.
    const finalRegistry = (await chrome.storage.session.get(REGISTRY_KEY) as any)[REGISTRY_KEY];
    expect(finalRegistry.ownedContainers.interactive.groupIds).toEqual([]);
  });

  it('ignores legacy groupIds persisted in the local registry so a recycled id cannot hijack a user group', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    // A user-created group from THIS browser session whose id happens to match
    // a ledger entry a previous OpenCLI version persisted across restarts.
    tabs.push({ id: 70, windowId: 7, url: 'https://vacation.example', title: 'trip', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'Vacation', color: 'blue', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupId: null, groupIds: [400] },
          automation: { windowId: null, groupId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The user group is untouched: no retitle, no merge, no group mutation.
    expect(groups.find((group) => group.id === 400)?.title).toBe('Vacation');
    expect(tabs.find((tab) => tab.id === 70)?.groupId).toBe(400);
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    // And the stale id never entered the in-memory ledger.
    expect(mod.__test__.getInteractiveContainer().groupIds).not.toContain(400);
  });

  it('ignores a legacy interactive groupId persisted in the local registry so a recycled id cannot hijack a user group', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    // Same hazard as the plural groupIds ledger, through the singular cached
    // pointer: group ids are browser-session scoped, so a groupId persisted by
    // a previous browser session can collide with a user-created group here.
    tabs.push({ id: 70, windowId: 7, url: 'https://vacation.example', title: 'trip', active: true, status: 'complete', groupId: 400 });
    groups.push({ id: 400, windowId: 7, title: 'Vacation', color: 'blue', collapsed: false });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null, groupId: 400 },
          automation: { windowId: null, groupId: null },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The user group is untouched: no retitle, no merge, no group mutation.
    expect(groups.find((group) => group.id === 400)?.title).toBe('Vacation');
    expect(tabs.find((tab) => tab.id === 70)?.groupId).toBe(400);
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    // And the stale pointer was never adopted into memory.
    expect(mod.__test__.getInteractiveContainer().groupId).toBeNull();
  });

  it('ignores legacy container windowIds persisted in the local registry so recycled ids cannot claim user windows', async () => {
    const { chrome, tabs } = createChromeMock();
    // Window 7 belongs to the user in THIS browser session; a registry left in
    // storage.local by a previous browser session claims it as both OpenCLI
    // containers (window ids are browser-session scoped, just like group ids).
    tabs.push({ id: 70, windowId: 7, url: 'https://vacation.example', title: 'trip', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 7 },
          automation: { windowId: 7 },
        },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The user window was never claimed as an owned container.
    expect(mod.__test__.getInteractiveContainer().windowId).not.toBe(7);
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabGroups.update).not.toHaveBeenCalled();

    // The next adapter lease opens its own container window instead of
    // dropping automation tabs into the user's window 7.
    const leaseTabId = await mod.__test__.resolveTabId(undefined, adapterKey('twitter'), 'https://work.example');
    expect(chrome.windows.create).toHaveBeenCalled();
    expect(tabs.find((tab) => tab.id === leaseTabId)?.windowId).not.toBe(7);
    expect(tabs.find((tab) => tab.id === 70)?.groupId).toBe(-1);
  });

  it('ignores a legacy lease persisted in the local registry so a recycled tab id cannot capture a user tab', async () => {
    const { chrome, tabs } = createChromeMock();
    // Tab 70 is the user's page in THIS browser session; a stale lease from a
    // previous browser session points at the same (recycled) tab id.
    tabs.push({ id: 70, windowId: 7, url: 'https://vacation.example', title: 'trip', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: null },
          automation: { windowId: null },
        },
        leases: {
          [browserKey('work')]: {
            session: 'work',
            surface: 'browser',
            kind: 'owned',
            windowId: 7,
            owned: true,
            preferredTabId: 70,
            contextId: 'user-default',
            ownership: 'owned',
            lifecycle: 'persistent',
            windowRole: 'interactive',
            idleDeadlineAt: Date.now() + 600_000,
            updatedAt: Date.now(),
          },
        },
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    // The stale lease was not resurrected onto the user's tab, and the tab was
    // never grouped, navigated, or closed.
    expect(mod.__test__.getSession(browserKey('work'))).toBeNull();
    expect(tabs.find((tab) => tab.id === 70)?.groupId).toBe(-1);
    expect(tabs.find((tab) => tab.id === 70)?.url).toBe('https://vacation.example');
    expect(chrome.tabs.group).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('removes the legacy storage.local registry key on startup reconcile', async () => {
    const { chrome } = createChromeMock();
    vi.stubGlobal('chrome', chrome);
    await chrome.storage.local.set({
      [REGISTRY_KEY]: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: { interactive: { windowId: 7 }, automation: { windowId: 1 } },
        leases: {},
      },
    });

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();

    expect(chrome.storage.local.remove).toHaveBeenCalledWith(REGISTRY_KEY);
    const leftover = (await chrome.storage.local.get(REGISTRY_KEY) as any)[REGISTRY_KEY];
    expect(leftover).toBeUndefined();
  });

  it('creates a fresh tab instead of reusing an available automation tab on a new session when op is new-fresh', async () => {
    const { chrome, tabs, groups, create, update } = createChromeMock();
    tabs[0].url = 'https://example.com/';
    tabs[0].title = 'Example';
    tabs[0].status = 'complete';
    tabs[0].groupId = 100;
    groups.push({ id: 100, windowId: 1, title: 'OpenCLI Browser', color: 'orange', collapsed: false });
    await chrome.storage.session.set({
      opencli_target_lease_registry_v2: {
        version: 2,
        contextId: 'user-default',
        ownedContainers: {
          interactive: { windowId: 1, groupIds: [100] },
          automation: { windowId: null },
        },
        leases: {},
      },
    });

    const onUpdatedListeners: Array<(id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void> = [];
    chrome.tabs.onUpdated.addListener = vi.fn((fn) => { onUpdatedListeners.push(fn); });
    chrome.tabs.onUpdated.removeListener = vi.fn((fn) => {
      const idx = onUpdatedListeners.indexOf(fn);
      if (idx >= 0) onUpdatedListeners.splice(idx, 1);
    });
    chrome.tabs.update = vi.fn(async (tabId: number, updates: { active?: boolean; url?: string }) => {
      update(tabId, updates);
      const tab = tabs.find((entry) => entry.id === tabId);
      if (!tab) throw new Error(`Unknown tab ${tabId}`);
      if (updates.active !== undefined) tab.active = updates.active;
      if (updates.url !== undefined) tab.url = updates.url;
      tab.status = 'complete';
      for (const listener of [...onUpdatedListeners]) {
        listener(tabId, { status: 'complete', url: tab.url }, tab as chrome.tabs.Tab);
      }
      return tab;
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    const key = browserKey('fresh-session');
    expect(mod.__test__.getSession(key)).toBeNull();

    const created = await mod.__test__.handleTabs(
      { id: 'fresh-new', action: 'tabs', op: 'new-fresh', session: 'fresh-session', surface: 'browser' },
      key,
    );

    expect(created).toMatchObject({ ok: true, page: 'target-10', data: { url: 'about:blank' } });
    expect(create).toHaveBeenCalledWith({ windowId: 1, url: 'about:blank', active: true });
    expect(tabs.find((tab) => tab.id === 1)?.url).toBe('https://example.com/');

    const navigated = await mod.__test__.handleNavigate(
      { id: 'fresh-nav', action: 'navigate', url: 'https://example.com/', page: 'target-10', session: 'fresh-session', surface: 'browser' },
      key,
    );

    expect(navigated).toMatchObject({ ok: true, page: 'target-10', data: { url: 'https://example.com/', timedOut: false } });
    expect(update).toHaveBeenCalledWith(10, { url: 'https://example.com/' });
    expect(tabs.find((tab) => tab.id === 1)?.url).toBe('https://example.com/');
  });

  it('keeps default idle placeholder reuse unchanged when op is new without fresh', async () => {
    const { chrome, tabs, create, update } = createChromeMock();
    const token = '12345678-1234-4123-8123-123456789abc';
    const idleUrl = `chrome-extension://opencli/idle.html#${token}`;
    tabs.push({ id: 70, windowId: 7, url: idleUrl, active: true, status: 'complete', groupId: -1 });
    await chrome.storage.local.set({ opencli_idle_interactive_v1: token });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    const key = browserKey('default-reuse-session');
    expect(mod.__test__.getSession(key)).toBeNull();

    const created = await mod.__test__.handleTabs(
      { id: 'default-new', action: 'tabs', op: 'new', url: 'https://example.com/', session: 'default-reuse-session', surface: 'browser' },
      key,
    );

    expect(created).toMatchObject({ ok: true, page: 'target-70' });
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(70, { url: 'https://example.com/' });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('uses the newly created window blank tab for new-fresh when no container window exists yet', async () => {
    const { chrome, create } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const result = await mod.__test__.handleTabs(
      { id: 'fresh-first-win', action: 'tabs', op: 'new-fresh', session: 'fresh-new-win', surface: 'browser' },
      browserKey('fresh-new-win'),
    );

    expect(result).toMatchObject({ ok: true, page: 'target-1', data: { url: 'about:blank' } });
    expect(chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ url: 'about:blank' }));
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['unchanged', 'navigating', 'moved', 'regrouped'])('retires only an unchanged placeholder after fresh creation (%s)', async scenario => {
    const { chrome, tabs, create } = createChromeMock();
    const token = '12345678-1234-4123-8123-123456789abc';
    const idleUrl = `chrome-extension://opencli/idle.html#${token}`;
    tabs.push({ id: 70, windowId: 7, url: idleUrl, active: true, status: 'complete', groupId: -1 });
    await chrome.storage.local.set({ opencli_idle_interactive_v1: token });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.reconcileTargetLeaseRegistry();
    const original = create.getMockImplementation()!;
    create.mockImplementationOnce(async args => {
      const created = await original(args);
      const old = tabs.find(tab => tab.id === 70)!;
      if (scenario === 'navigating') old.pendingUrl = 'https://user.example/';
      if (scenario === 'moved') old.windowId = 8;
      if (scenario === 'regrouped') old.groupId = 900;
      return created;
    });
    const result = await mod.__test__.handleTabs(
      { id: 'fresh-idle', action: 'tabs', op: 'new-fresh', session: 'fresh-idle-session', surface: 'browser' },
      browserKey('fresh-idle-session'),
    );

    expect(result).toMatchObject({ ok: true, page: 'target-10', data: { url: 'about:blank' } });
    expect(create).toHaveBeenCalledWith({ windowId: 7, url: 'about:blank', active: true });
    expect(chrome.windows.create).not.toHaveBeenCalled();
    if (scenario === 'unchanged') expect(chrome.tabs.remove).toHaveBeenCalledWith(70);
    else expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect((await chrome.storage.local.get('opencli_idle_interactive_v1')).opencli_idle_interactive_v1).toBeUndefined();
  });

  it('recovers cleanly via createOwnedTabLease when an existing owned session window is gone during new-fresh', async () => {
    const { chrome, create } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.handleCommand({ id: 'ready', action: 'sessions' });
    chrome.windows.get.mockRejectedValueOnce(new Error('No window with id: 999'));
    const key = browserKey('stale-owned');
    mod.__test__.setSession(key, { windowId: 999, owned: true, preferredTabId: 999 });

    const result = await mod.__test__.handleTabs(
      { id: 'fresh-stale', action: 'tabs', op: 'new-fresh', session: 'stale-owned', surface: 'browser' },
      key,
    );

    expect(result).toMatchObject({ ok: true, page: 'target-1', data: { url: 'about:blank' } });
    expect(chrome.windows.get).toHaveBeenCalledWith(999);
    expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('does not let a concurrent new-fresh caller steal the newly created window tab', async () => {
    const { chrome, create } = createChromeMock();
    let releaseWinCreate!: () => void;
    chrome.windows.create.mockImplementationOnce(({ url, focused, width, height, type }: any) => new Promise((resolve) => {
      releaseWinCreate = () => resolve({ id: 1, url, focused, width, height, type });
    }));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.handleCommand({ id: 'ready', action: 'sessions' });
    const keyA = browserKey('concurrent-a');
    const keyB = browserKey('concurrent-b');
    // Caller A enters resolveTab -> createOwnedTabLease -> ensureOwnedContainerWindow (starts windows.create)
    mod.__test__.setSession(keyA, { windowId: 999, owned: true, preferredTabId: null });
    const reqA = mod.__test__.resolveTabId(undefined, keyA, 'https://a.example');
    await vi.waitFor(() => {
      expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    });
    // Caller B runs new-fresh concurrently while Caller A holds the lease mutation queue
    const reqB = mod.__test__.handleTabs(
      { id: 'fresh-concurrent', action: 'tabs', op: 'new-fresh', session: 'concurrent-b', surface: 'browser' },
      keyB,
    );
    releaseWinCreate();

    const [tabA, resB] = await Promise.all([reqA, reqB]);
    expect(tabA).toBe(1);
    expect(resB).toMatchObject({ ok: true, page: 'target-10', data: { url: 'about:blank' } });
    expect(create).toHaveBeenCalledWith({ windowId: 1, url: 'about:blank', active: true });
  });

  it('rejects fresh tab creation on an already-bound user session without touching the bound tab', async () => {
    const { chrome, tabs, create, update } = createChromeMock();
    tabs.push({ id: 55, windowId: 9, url: 'https://user.example/app', title: 'User App', active: true, status: 'complete', groupId: -1 });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.handleCommand({ id: 'ready', action: 'sessions' });
    const key = browserKey('bound-user');
    mod.__test__.setSession(key, { windowId: 9, owned: false, preferredTabId: 55 });

    const result = await mod.__test__.handleTabs(
      { id: 'fresh-bound', action: 'tabs', op: 'new-fresh', session: 'bound-user', surface: 'browser' },
      key,
    );

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'bound_tab_mutation_blocked',
    });
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalledWith(55, expect.anything());
    expect(mod.__test__.getSession(key)).toMatchObject({ windowId: 9, owned: false, preferredTabId: 55 });
    expect(tabs.find((tab) => tab.id === 55)?.url).toBe('https://user.example/app');
  });

  it('fails a chrome.tabs.create that never settles as chrome_call_timeout', async () => {
    vi.useFakeTimers();
    const { chrome } = createChromeMock();
    chrome.tabs.create = vi.fn(() => new Promise<never>(() => {}));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    mod.__test__.setAutomationWindowId(adapterKey('stuck'), 1);

    const result = mod.__test__.handleCommand({
      id: 'stuck-new',
      action: 'tabs',
      op: 'new',
      url: 'https://stuck.example/',
      session: 'stuck',
      surface: 'adapter',
    });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await result).toMatchObject({ id: 'stuck-new', ok: false, errorCode: 'chrome_call_timeout' });
    expect((await result).error).toContain('chrome.tabs.create did not return within 30000ms');
  });

  it('does not dispatch an expired queued mutation or continue a late window creation', async () => {
    vi.useFakeTimers();
    const { chrome } = createChromeMock();
    let finish!: () => void;
    chrome.windows.create.mockImplementationOnce(async options => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { ...options, id: 8 };
    });
    vi.stubGlobal('chrome', chrome);
    const { __test__: bridge } = await import('./background');
    const request = { action: 'tabs', op: 'new', url: 'https://example.com/', surface: 'adapter' } as const;
    const first = bridge.handleCommand({ ...request, id: '1', session: 'first', deadlineAt: Date.now() + 2_000 });
    const queued = bridge.handleCommand({ ...request, id: '2', session: 'next', deadlineAt: Date.now() + 1_000 });
    await vi.advanceTimersByTimeAsync(1_700);
    expect(await first).toMatchObject({ ok: false, errorCode: 'chrome_call_timeout' });
    expect(await queued).toMatchObject({ ok: false, errorCode: 'command_expired' });
    finish();
    await vi.advanceTimersByTimeAsync(500);
    expect(chrome.windows.create).toHaveBeenCalledTimes(1);
    expect(chrome.tabs.create).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  it('releases the lease queue after a chrome.windows.create timeout', async () => {
    vi.useFakeTimers();
    const { chrome } = createChromeMock();
    chrome.windows.create = vi.fn(() => new Promise<never>(() => {}));
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    const stuck = mod.__test__.handleCommand({
      id: 'stuck-container',
      action: 'tabs',
      op: 'new',
      url: 'https://stuck.example/',
      session: 'recover',
      surface: 'adapter',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await stuck).toMatchObject({ ok: false, errorCode: 'chrome_call_timeout' });

    // The queue must be free again, or every later command hangs behind
    // it and the daemon reports command_result_unknown instead.
    chrome.windows.create = vi.fn(async ({ url, focused, width, height, type }: any) => ({ id: 7, url, focused, width, height, type }));
    const retry = mod.__test__.handleCommand({
      id: 'recover-container',
      action: 'tabs',
      op: 'new',
      url: 'https://recover.example/',
      session: 'recover',
      surface: 'adapter',
    });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await retry).toMatchObject({ id: 'recover-container', ok: true });
  });

  it('tracks multi-tab ownedTabIds across tabs new, openerTabId popups, tabs select/close, worker recovery, and releaseLease', async () => {
    const onCreatedListeners: Array<(tab: chrome.tabs.Tab) => void | Promise<void>> = [];
    const { chrome, tabs } = createChromeMock();
    (chrome.tabs as any).onCreated = {
      addListener: vi.fn((fn: (tab: chrome.tabs.Tab) => void) => { onCreatedListeners.push(fn); }),
    };
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const key = browserKey('multi-tab');

    // Create initial tab 1 in owned interactive container
    const first = await mod.__test__.handleTabs(
      { id: 't1', action: 'tabs', op: 'new-fresh', session: 'multi-tab', surface: 'browser' },
      key,
    );
    expect(first).toMatchObject({ ok: true, page: 'target-1' });
    tabs.find((t) => t.id === 1)!.url = 'https://one.example/';

    // Open second tab via tabs new
    const second = await mod.__test__.handleTabs(
      { id: 't2', action: 'tabs', op: 'new', url: 'https://two.example/', session: 'multi-tab', surface: 'browser' },
      key,
    );
    expect(second).toMatchObject({ ok: true, page: 'target-10' });

    // Simulate a target="_blank" popup opened by tab 10
    const popupTab = {
      id: 25,
      windowId: 1,
      openerTabId: 10,
      url: 'https://popup.example/',
      title: 'Popup',
      active: true,
      status: 'complete',
      groupId: -1,
    };
    tabs.push(popupTab);
    for (const listener of onCreatedListeners) {
      await listener(popupTab as chrome.tabs.Tab);
    }

    // tabs list returns ALL 3 tabs in the session instead of 1-tab blindness
    const listed = await mod.__test__.handleTabs(
      { id: 'list-all', action: 'tabs', op: 'list', session: 'multi-tab', surface: 'browser' },
      key,
    );
    expect(listed.ok).toBe(true);
    expect((listed.data as Array<{ page: string; url: string }>).map((t) => t.page)).toEqual([
      'target-1',
      'target-10',
      'target-25',
    ]);

    // Select index 0 (target-1) updates preferredTabId while preserving all 3 ownedTabIds
    const selected = await mod.__test__.handleTabs(
      { id: 'sel-0', action: 'tabs', op: 'select', index: 0, session: 'multi-tab', surface: 'browser' },
      key,
    );
    expect(selected).toMatchObject({ ok: true, page: 'target-1' });
    expect(mod.__test__.getSession(key)?.preferredTabId).toBe(1);
    expect([...(mod.__test__.getSession(key)?.ownedTabIds ?? [])]).toEqual([1, 10, 25]);

    // Reconcile from storage.session preserves all 3 ownedTabIds across worker restarts
    await mod.__test__.reconcileTargetLeaseRegistry();
    expect([...(mod.__test__.getSession(key)?.ownedTabIds ?? [])]).toEqual([1, 10, 25]);

    // Closing 1 tab in a multi-tab session keeps the remaining tabs alive
    const closedPopup = await mod.__test__.handleTabs(
      { id: 'close-2', action: 'tabs', op: 'close', index: 2, session: 'multi-tab', surface: 'browser' },
      key,
    );
    expect(closedPopup).toMatchObject({ ok: true, data: { closed: 'target-25' } });
    expect([...(mod.__test__.getSession(key)?.ownedTabIds ?? [])]).toEqual([1, 10]);

    // Releasing the lease cleans up extra owned tabs too (no leaked tab 1!)
    await mod.__test__.handleCommand({
      id: 'close-session',
      action: 'close-window',
      session: 'multi-tab',
      surface: 'browser',
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(1);
    expect(mod.__test__.getSession(key)).toBeNull();
  });

  it('finish handoff detaches debugger, ungroups from OpenCLI Browser, clears lease/timers, and leaves live pages untouched', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const key = browserKey('deliverable');
    await mod.__test__.handleTabs(
      { id: 'f-new', action: 'tabs', op: 'new-fresh', session: 'deliverable', surface: 'browser' },
      key,
    );
    tabs.find((t) => t.id === 1)!.url = 'https://report.example/ready';
    expect(groups).toHaveLength(1);
    expect(tabs.find((t) => t.id === 1)?.groupId).toBe(groups[0].id);

    chrome.tabs.update.mockClear();
    chrome.tabs.remove.mockClear();

    const finished = await mod.__test__.handleCommand({
      id: 'finish-handoff',
      action: 'finish',
      finishMode: 'handoff',
      session: 'deliverable',
      surface: 'browser',
    });

    expect(finished).toMatchObject({
      ok: true,
      data: {
        finished: true,
        mode: 'handoff',
        handedOffPages: ['target-1'],
        closedPages: [],
      },
    });
    // Tab ungrouped, live URL untouched (not navigated to idle.html or removed!), lease & alarm cleared
    expect(tabs.find((t) => t.id === 1)?.groupId).toBe(-1);
    expect(tabs.find((t) => t.id === 1)?.url).toBe('https://report.example/ready');
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(key)).toBeNull();
  });

  it('finish close keeps keepPages via handoff and closes remaining owned tabs while never closing borrowed bound tabs', async () => {
    const { chrome, tabs } = createChromeMock();
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const key = browserKey('partial-keep');
    await mod.__test__.handleTabs(
      { id: 'p1', action: 'tabs', op: 'new-fresh', session: 'partial-keep', surface: 'browser' },
      key,
    );
    tabs.find((t) => t.id === 1)!.url = 'https://scratch.example/';
    await mod.__test__.handleTabs(
      { id: 'p2', action: 'tabs', op: 'new', url: 'https://keep.example/', session: 'partial-keep', surface: 'browser' },
      key,
    );

    const res = await mod.__test__.handleCommand({
      id: 'finish-partial',
      action: 'finish',
      finishMode: 'close',
      keepPages: ['target-10'],
      session: 'partial-keep',
      surface: 'browser',
    });

    expect(res).toMatchObject({
      ok: true,
      data: {
        finished: true,
        mode: 'close',
        handedOffPages: ['target-10'],
        closedPages: ['target-1'],
      },
    });
    expect(chrome.tabs.remove).toHaveBeenCalledWith(1);
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(10);
    expect(tabs.find((t) => t.id === 10)?.groupId).toBe(-1);

    // Borrowed bound session never closes its user tab even under finishMode: 'close'
    chrome.tabs.remove.mockClear();
    const boundKey = browserKey('borrowed-finish');
    mod.__test__.setSession(boundKey, { windowId: 2, owned: false, preferredTabId: 2 });
    const boundFinish = await mod.__test__.handleCommand({
      id: 'finish-bound',
      action: 'finish',
      finishMode: 'close',
      session: 'borrowed-finish',
      surface: 'browser',
    });
    expect(boundFinish).toMatchObject({
      ok: true,
      data: { finished: true, ownership: 'borrowed', handedOffPages: ['target-2'], closedPages: [] },
    });
    expect(chrome.tabs.remove).not.toHaveBeenCalled();
    expect(mod.__test__.getSession(boundKey)).toBeNull();
  });

  it('supports explicit bindTabId and exact url without manual window focus while preserving fail-closed bind_identity_mismatch', async () => {
    const { chrome, tabs } = createChromeMock();
    tabs.push(
      { id: 41, windowId: 9, url: 'https://dashboard.example/billing', title: 'Billing', active: false, status: 'complete', groupId: -1 },
      { id: 42, windowId: 9, url: 'https://dup.example/same', title: 'Dup A', active: false, status: 'complete', groupId: -1 },
      { id: 43, windowId: 9, url: 'https://dup.example/same', title: 'Dup B', active: false, status: 'complete', groupId: -1 },
    );
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    // Ambiguous exact URL fails closed with bound_tab_not_found
    const ambig = await mod.__test__.handleBind(
      { id: 'b-ambig', action: 'bind', url: 'https://dup.example/same', session: 'b1' },
      browserKey('b1'),
    );
    expect(ambig).toMatchObject({
      ok: false,
      errorCode: 'bound_tab_not_found',
      error: expect.stringContaining('2 tabs match'),
    });

    // Unique exact URL binds background window 9 tab 41 directly
    const byUrl = await mod.__test__.handleBind(
      { id: 'b-url', action: 'bind', url: 'https://dashboard.example/billing', session: 'b1' },
      browserKey('b1'),
    );
    expect(byUrl).toMatchObject({ ok: true, page: 'target-41' });

    // Explicit bindTabId binds tab 42 directly without focus and snapshots origin
    const byId = await mod.__test__.handleBind(
      { id: 'b-id', action: 'bind', bindTabId: 42, session: 'b2' },
      browserKey('b2'),
    );
    expect(byId).toMatchObject({
      ok: true,
      page: 'target-42',
      data: expect.objectContaining({
        identity: expect.objectContaining({ tabId: 42, origin: 'https://dup.example' }),
      }),
    });

    // Cross-origin drift still fails closed with bind_identity_mismatch
    tabs.find((t) => t.id === 42)!.url = 'https://attacker.example/';
    const drifted = await mod.__test__.handleCommand({
      id: 'b-drift',
      action: 'exec',
      code: '1',
      session: 'b2',
      surface: 'browser',
    });
    expect(drifted).toMatchObject({ ok: false, errorCode: 'bind_identity_mismatch' });
  });

  it('executes atomic interact fill, press, check/uncheck, select-option, wait, frameIndex, pageMeta, and preserves mid-interact dialog errors', async () => {
    const { chrome } = createChromeMock();
    const events: Array<(source: any, method: string, params: any) => void> = [];
    chrome.debugger.onEvent.addListener = vi.fn((fn: any) => { events.push(fn); });

    let checkedState = false;
    let triggerDialogOnNextPress = false;
    const baseTargets = await chrome.debugger.getTargets();
    (chrome.debugger.getTargets as ReturnType<typeof vi.fn>).mockResolvedValue([
      ...baseTargets,
      { id: 'oopif-1', type: 'other', tabId: 2, url: 'https://embed.example/form', title: 'embed' },
    ]);
    vi.mocked(chrome.debugger.sendCommand).mockImplementation(async (_target: any, method: string, params?: any) => {
      if (triggerDialogOnNextPress && method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
        triggerDialogOnNextPress = false;
        for (const fn of events) {
          fn({ tabId: 2 }, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete item?', url: 'https://user.example/' });
        }
        return {};
      }
      const expr = typeof params?.expression === 'string' ? params.expression : '';
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'root', url: 'https://user.example/' },
            childFrames: [{ frame: { id: 'oopif-1', url: 'https://embed.example/form', name: 'embed' } }],
          },
        };
      }
      if (method === 'DOM.getFrameOwner') return { backendNodeId: 77 };
      if (method === 'DOM.getBoxModel') return { model: { content: [100, 200, 400, 200, 400, 500, 100, 500] } };
      if (method === 'Runtime.evaluate') {
        if (expr.includes('nativeRole')) {
          return {
            result: {
              value: {
                matches_n: 1,
                match_level: 'exact',
                state: 'visible',
                rect: { x: 15, y: 25, w: 50, h: 20 },
                tag: 'input',
                visibilityState: 'visible',
              },
            },
          };
        }
        if (expr.includes('filledInPage')) {
          return { result: { value: { ok: true, mode: 'input', inputType: 'text', hadContent: false, filledInPage: false } } };
        }
        if (expr.includes('normalizedActual')) {
          return { result: { value: { ok: true, actual: 'hello@opencli.dev', expected: 'hello@opencli.dev', length: 17, mode: 'input' } } };
        }
        if (expr.includes('not_checkable')) {
          return { result: { value: { ok: true, checked: checkedState, disabled: false, kind: 'checkbox' } } };
        }
        if (expr.includes('not_selectable')) {
          return { result: { value: { ok: true, values: ['pro'], labels: ['Pro Plan'] } } };
        }
        if (expr.startsWith('typeof document.visibilityState')) {
          return { result: { value: 'visible' } };
        }
        return { result: { value: true } };
      }
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
        checkedState = true;
      }
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.handleBind({ id: 'bind-i', action: 'bind', session: 'default' }, browserKey('default'));

    // 1. Atomic fill returns verified value + pageMeta
    const fillRes = await mod.__test__.handleCommand({
      id: 'i-fill',
      action: 'interact',
      op: 'fill',
      value: 'hello@opencli.dev',
      locator: { role: 'textbox', label: 'Email' },
      session: 'default',
      surface: 'browser',
    });
    expect(fillRes).toMatchObject({
      ok: true,
      pageMeta: { url: 'https://user.example', title: 'user', dialog: null },
      data: expect.objectContaining({
        filled: true,
        verified: true,
        actual: 'hello@opencli.dev',
        pageMeta: { url: 'https://user.example', title: 'user', dialog: null },
      }),
    });
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 2 },
      'Input.insertText',
      { text: 'hello@opencli.dev' },
    );

    // 2. Atomic check toggles unchecked -> checked (changed: true), then second check is idempotent (changed: false)
    const check1 = await mod.__test__.handleCommand({
      id: 'i-check-1',
      action: 'interact',
      op: 'check',
      locator: { role: 'checkbox', name: 'Agree' },
      session: 'default',
      surface: 'browser',
    });
    expect(check1).toMatchObject({ ok: true, data: expect.objectContaining({ checked: true, changed: true }) });

    const check2 = await mod.__test__.handleCommand({
      id: 'i-check-2',
      action: 'interact',
      op: 'check',
      locator: { role: 'checkbox', name: 'Agree' },
      session: 'default',
      surface: 'browser',
    });
    expect(check2).toMatchObject({ ok: true, data: expect.objectContaining({ checked: true, changed: false }) });

    // 3. Atomic select-option & press (without locator)
    const selOpt = await mod.__test__.handleCommand({
      id: 'i-sel',
      action: 'interact',
      op: 'select-option',
      value: 'pro',
      locator: { role: 'combobox', label: 'Plan' },
      session: 'default',
      surface: 'browser',
    });
    expect(selOpt).toMatchObject({ ok: true, data: expect.objectContaining({ value: 'pro', label: 'Pro Plan' }) });

    const pressRes = await mod.__test__.handleCommand({
      id: 'i-press',
      action: 'interact',
      op: 'press',
      key: 'Control+Enter',
      session: 'default',
      surface: 'browser',
    });
    expect(pressRes).toMatchObject({ ok: true, data: expect.objectContaining({ pressed: true, key: 'Control+Enter' }) });

    // 4. Cross-frame frameIndex click adds iframe content box offset (100+15=115, 200+25=225)
    const frameClick = await mod.__test__.handleCommand({
      id: 'i-frame-click',
      action: 'interact',
      op: 'click',
      frameIndex: 0,
      locator: { role: 'button', name: 'Pay' },
      session: 'default',
      surface: 'browser',
    });
    expect(frameClick).toMatchObject({ ok: true, data: expect.objectContaining({ clicked: true }) });
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 2 },
      'Input.dispatchMouseEvent',
      expect.objectContaining({ type: 'mousePressed', x: 115, y: 225 }),
    );

    // 5. Mid-interact JS dialog preserves exact javascript_dialog_open error code + dialog/console actions work
    triggerDialogOnNextPress = true;

    const dialogClick = await mod.__test__.handleCommand({
      id: 'i-dialog-click',
      action: 'interact',
      op: 'click',
      locator: { role: 'button', name: 'Delete' },
      session: 'default',
      surface: 'browser',
    });
    expect(dialogClick).toMatchObject({
      ok: false,
      errorCode: 'javascript_dialog_open',
    });

    // Resolve the dialog via action: 'dialog' and read console via action: 'console'
    for (const fn of events) {
      fn({ tabId: 2 }, 'Runtime.consoleAPICalled', {
        type: 'info',
        args: [{ type: 'string', value: 'deleted item' }],
        timestamp: 1_760_000_000_000,
      });
    }

    const dlgStatus = await mod.__test__.handleCommand({
      id: 'dlg-status',
      action: 'dialog',
      dialogAction: 'status',
      session: 'default',
      surface: 'browser',
    });
    expect(dlgStatus).toMatchObject({
      ok: true,
      data: { open: true, dialog: expect.objectContaining({ type: 'confirm', message: 'Delete item?' }) },
    });

    const dlgDismiss = await mod.__test__.handleCommand({
      id: 'dlg-dismiss',
      action: 'dialog',
      dialogAction: 'dismiss',
      session: 'default',
      surface: 'browser',
    });
    expect(dlgDismiss).toMatchObject({ ok: true, data: expect.objectContaining({ open: false, handled: 'dismiss' }) });

    const consoleRes = await mod.__test__.handleCommand({
      id: 'c-read',
      action: 'console',
      session: 'default',
      surface: 'browser',
    });
    expect(consoleRes).toMatchObject({
      ok: true,
      data: { messages: [expect.objectContaining({ type: 'info', text: 'deleted item' })] },
    });
  });

  it('preserves moved or user-grouped extra tabs during multi-tab releaseLease and finish close', async () => {
    const { chrome, tabs, groups } = createChromeMock();
    groups.push({ id: 555, windowId: 1, title: 'Personal Group', color: 'blue', collapsed: false });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');

    // Scenario A: releaseLease on multi-tab session where extra tab 1 was dragged to user window 2
    const keyA = browserKey('moved-extra-release');
    await mod.__test__.handleTabs(
      { id: 'ma-1', action: 'tabs', op: 'new-fresh', session: 'moved-extra-release', surface: 'browser' },
      keyA,
    );
    await mod.__test__.handleTabs(
      { id: 'ma-2', action: 'tabs', op: 'new', url: 'https://stay.example/', session: 'moved-extra-release', surface: 'browser' },
      keyA,
    );
    // User moves extra tab 1 into window 2
    tabs.find((t) => t.id === 1)!.windowId = 2;
    tabs.find((t) => t.id === 1)!.groupId = -1;

    await mod.__test__.handleCommand({
      id: 'close-ma',
      action: 'close-window',
      session: 'moved-extra-release',
      surface: 'browser',
    });
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(1);

    // Scenario B: finishMode: 'close' with keepPages where non-kept tab was dragged into a user group
    chrome.tabs.remove.mockClear();
    const keyB = browserKey('grouped-extra-finish');
    await mod.__test__.handleTabs(
      { id: 'mb-1', action: 'tabs', op: 'new-fresh', session: 'grouped-extra-finish', surface: 'browser' },
      keyB,
    );
    const secondB = await mod.__test__.handleTabs(
      { id: 'mb-2', action: 'tabs', op: 'new', url: 'https://keep-b.example/', session: 'grouped-extra-finish', surface: 'browser' },
      keyB,
    );
    const firstBTabId = [...(mod.__test__.getSession(keyB)?.ownedTabIds ?? [])][0];
    // User moves non-kept tab into personal group 555
    tabs.find((t) => t.id === firstBTabId)!.groupId = 555;

    const finishRes = await mod.__test__.handleCommand({
      id: 'finish-mb',
      action: 'finish',
      finishMode: 'close',
      keepPages: [secondB.page!],
      session: 'grouped-extra-finish',
      surface: 'browser',
    });
    expect(finishRes).toMatchObject({ ok: true, data: { closedPages: [] } });
    expect(chrome.tabs.remove).not.toHaveBeenCalledWith(firstBTabId);
    expect(tabs.find((t) => t.id === firstBTabId)?.groupId).toBe(555);
  });

  it('enforces positive focus receipts and fails closed with evaluation_failed on page exceptions in handleInteract', async () => {
    const { chrome } = createChromeMock();
    let focusReturn: unknown = { ok: false };
    let throwEvalException = false;
    vi.mocked(chrome.debugger.sendCommand).mockImplementation(async (_target: any, method: string, params?: any) => {
      const expr = typeof params?.expression === 'string' ? params.expression : '';
      if (method === 'Runtime.evaluate') {
        if (expr.includes('nativeRole')) {
          return {
            result: {
              value: { matches_n: 1, match_level: 'exact', rect: { x: 10, y: 10, w: 30, h: 15 }, tag: 'input', visibilityState: 'visible' },
            },
          };
        }
        if (throwEvalException && expr.includes('filledInPage')) {
          return {
            exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: getter exploded' } },
          };
        }
        if (expr.includes('isActive')) {
          return { result: { value: focusReturn } };
        }
        return { result: { value: 1 } };
      }
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    await mod.__test__.handleBind({ id: 'bind-f', action: 'bind', session: 'default' }, browserKey('default'));

    // Detached/unfocusable target fails closed instead of returning ok:true, focused:false
    const failedFocus = await mod.__test__.handleCommand({
      id: 'f-fail',
      action: 'interact',
      op: 'focus',
      locator: { css: '#gone' },
      session: 'default',
      surface: 'browser',
    });
    expect(failedFocus).toMatchObject({ ok: false, errorCode: 'not_focusable' });

    // Connected target returns ok:true with focused:true
    focusReturn = { ok: true, active: true };
    const okFocus = await mod.__test__.handleCommand({
      id: 'f-ok',
      action: 'interact',
      op: 'focus',
      locator: { css: '#input' },
      session: 'default',
      surface: 'browser',
    });
    expect(okFocus).toMatchObject({ ok: true, data: expect.objectContaining({ focused: true, active: true }) });

    // Page exception during fill surfaces evaluation_failed instead of not_editable
    throwEvalException = true;
    const evalFailFill = await mod.__test__.handleCommand({
      id: 'fill-exc',
      action: 'interact',
      op: 'fill',
      value: 'abc',
      locator: { css: '#input' },
      session: 'default',
      surface: 'browser',
    });
    expect(evalFailFill).toMatchObject({
      ok: false,
      errorCode: 'evaluation_failed',
      error: expect.stringContaining('getter exploded'),
    });
  });

  it('rejects adapter exec and interactions with target_navigated after the tab leaves its site (#3137)', async () => {
    const { chrome, tabs } = createChromeMock();
    chrome.debugger.sendCommand = vi.fn(async (_target: unknown, method: string) => {
      if (method === 'Runtime.enable') return {};
      if (method === 'Runtime.evaluate') return { result: { value: 'ran' } };
      return {};
    });
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    const nav = await mod.__test__.handleCommand({
      id: 'nav-bili',
      action: 'navigate',
      url: 'https://www.bilibili.com/',
      session: 'site:bilibili:run1',
      surface: 'adapter',
      expectedDomain: 'www.bilibili.com',
    });
    expect(nav.ok).toBe(true);
    const pageId = nav.page!;
    const tab = tabs.find(t => `target-${t.id}` === pageId)!;
    expect(tab).toBeDefined();

    // Same-site subdomain (space.bilibili.com for www.bilibili.com) stays allowed.
    tab.url = 'https://space.bilibili.com/12345';
    const sameSite = await mod.__test__.handleCommand({
      id: 'exec-same',
      action: 'exec',
      code: '1 + 1',
      page: pageId,
      session: 'site:bilibili:run1',
      surface: 'adapter',
      expectedDomain: 'www.bilibili.com',
    });
    expect(sameSite).toMatchObject({ ok: true, data: 'ran' });

    // User types an unrelated site into the adapter's tab — exec must stop before evaluating.
    (chrome.debugger.sendCommand as ReturnType<typeof vi.fn>).mockClear();
    tab.url = 'https://mail.example.com/inbox';
    const driftedExec = await mod.__test__.handleCommand({
      id: 'exec-drifted',
      action: 'exec',
      code: 'fetch("/api/private")',
      page: pageId,
      session: 'site:bilibili:run1',
      surface: 'adapter',
      expectedDomain: 'www.bilibili.com',
    });
    expect(driftedExec).toMatchObject({ ok: false, errorCode: 'target_navigated' });
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalledWith(
      expect.anything(),
      'Runtime.evaluate',
      expect.anything(),
    );

    // Also blocks without expectedDomain using the last navigated host recorded on the lease.
    const driftedByNavHost = await mod.__test__.handleCommand({
      id: 'exec-drifted-nav',
      action: 'exec',
      code: 'fetch("/api/private")',
      page: pageId,
      session: 'site:bilibili:run1',
      surface: 'adapter',
    });
    expect(driftedByNavHost).toMatchObject({ ok: false, errorCode: 'target_navigated' });

    // Also blocks interact and insert-text on the drifted tab.
    const driftedInteract = await mod.__test__.handleCommand({
      id: 'interact-drifted',
      action: 'interact',
      op: 'click',
      locator: { css: 'button' },
      page: pageId,
      session: 'site:bilibili:run1',
      surface: 'adapter',
      expectedDomain: 'www.bilibili.com',
    });
    expect(driftedInteract).toMatchObject({ ok: false, errorCode: 'target_navigated' });

    const driftedInsert = await mod.__test__.handleCommand({
      id: 'insert-drifted',
      action: 'insert-text',
      text: 'hello',
      page: pageId,
      session: 'site:bilibili:run1',
      surface: 'adapter',
      expectedDomain: 'www.bilibili.com',
    });
    expect(driftedInsert).toMatchObject({ ok: false, errorCode: 'target_navigated' });

    // Pending cross-site navigation while tab.url still shows the old host also fails closed.
    tab.url = 'https://www.bilibili.com/';
    (tab as chrome.tabs.Tab).pendingUrl = 'https://bank.example.com/';
    const pendingDrift = await mod.__test__.handleCommand({
      id: 'exec-pending',
      action: 'exec',
      code: '1 + 1',
      page: pageId,
      session: 'site:bilibili:run1',
      surface: 'adapter',
      expectedDomain: 'www.bilibili.com',
    });
    expect(pendingDrift).toMatchObject({ ok: false, errorCode: 'target_navigated' });

    // Navigating to a non-debuggable internal page (chrome://settings) fails closed instead of spawning a blank tab.
    delete (tab as chrome.tabs.Tab).pendingUrl;
    tab.url = 'chrome://settings';
    const createCountBefore = (chrome.tabs.create as ReturnType<typeof vi.fn>).mock.calls.length;
    const internalDrift = await mod.__test__.handleCommand({
      id: 'exec-internal',
      action: 'exec',
      code: '1 + 1',
      page: pageId,
      session: 'site:bilibili:run1',
      surface: 'adapter',
      expectedDomain: 'www.bilibili.com',
    });
    expect(internalDrift).toMatchObject({ ok: false, errorCode: 'target_navigated' });
    const implicitCdp = await mod.__test__.handleCommand({
      id: 'cdp-internal', action: 'cdp', session: 'site:bilibili:run1', surface: 'adapter',
      cdpMethod: 'Input.insertText', cdpParams: { text: 'hello' },
    });
    expect(implicitCdp).toMatchObject({ ok: false, errorCode: 'target_navigated' });
    expect((chrome.tabs.create as ReturnType<typeof vi.fn>).mock.calls.length).toBe(createCountBefore);
  });

  it.each([
    ['Input.insertText', { text: 'prompt' }],
    ['DOM.focus', { nodeId: 42 }],
    ['Page.handleJavaScriptDialog', { accept: true, promptText: 'answer' }],
    ['Page.getFrameTree', {}],
  ] as const)('checks the adapter host before attaching for CDP %s (#3137)', async (cdpMethod, cdpParams) => {
    const { chrome, tabs } = createChromeMock();
    chrome.debugger.sendCommand.mockResolvedValue({});
    vi.stubGlobal('chrome', chrome);
    const { __test__: bridge } = await import('./background');
    const adapter = { session: 'site:claude:run1', surface: 'adapter', expectedDomain: 'claude.ai' } as const;
    const nav = await bridge.handleCommand({ ...adapter, id: 'nav', action: 'navigate', url: 'https://claude.ai/' });
    expect(nav.ok).toBe(true);
    const tab = tabs.find(t => `target-${t.id}` === nav.page)!;
    const command = { ...adapter, action: 'cdp', page: nav.page, cdpMethod, cdpParams } as const;

    tab.url = 'https://mail.example.com/inbox';
    const blocked = await bridge.handleCommand({ ...command, id: 'away' });
    expect(blocked).toMatchObject({ ok: false, errorCode: 'target_navigated' });
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();

    tab.url = 'https://claude.ai/new';
    const allowed = await bridge.handleCommand({ ...command, id: 'back' });
    expect(allowed).toMatchObject({ ok: true, page: nav.page });
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId: tab.id }, cdpMethod, cdpParams);
  });

  it('allows native typing on a browser tab regardless of adapter domain (#3137)', async () => {
    const { chrome } = createChromeMock();
    chrome.debugger.sendCommand.mockResolvedValue({});
    vi.stubGlobal('chrome', chrome);
    const { __test__: bridge } = await import('./background');
    bridge.setSession(browserKey('work'), { windowId: 1, owned: true, preferredTabId: 1 });
    const result = await bridge.handleCommand({
      id: 'type', action: 'cdp', session: 'work', surface: 'browser', page: 'target-1',
      expectedDomain: 'claude.ai', cdpMethod: 'Input.insertText', cdpParams: { text: 'hello' },
    });
    expect(result.ok).toBe(true);
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 1 }, 'Input.insertText', { text: 'hello' });
  });

  it.each([
    { action: 'dialog', dialogAction: 'accept', promptText: 'answer' },
    { action: 'frames' },
    { action: 'screenshot' },
    { action: 'console' },
    { action: 'network-capture-start' },
    { action: 'network-capture-read' },
  ] as const)('blocks adapter $action on pending navigation away from the recorded host (#3137)', async command => {
    const { chrome, tabs } = createChromeMock();
    chrome.debugger.sendCommand.mockResolvedValue({ frameTree: { frame: { id: 'root' } } });
    vi.stubGlobal('chrome', chrome);
    const { __test__: bridge } = await import('./background');
    const adapter = { session: 'site:example', surface: 'adapter' } as const;
    bridge.setSession(adapterKey(adapter.session), { windowId: 1, owned: true, preferredTabId: 1 });
    const nav = await bridge.handleCommand({ ...adapter, id: 'nav', action: 'navigate', url: tabs[0].url });
    expect(nav.ok).toBe(true);
    tabs[0].pendingUrl = 'https://mail.example.com/';
    const result = await bridge.handleCommand({ ...adapter, id: 'pending', ...command });
    expect(result).toMatchObject({ ok: false, errorCode: 'target_navigated' });
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'cdp', cdpMethod: 'Input.insertText', cdpParams: { text: 'prompt' } },
    { action: 'interact', op: 'press', key: 'Enter' },
  ] as const)('stops adapter $action input if the host changes during attachment (#3137)', async command => {
    const { chrome, tabs } = createChromeMock();
    chrome.debugger.sendCommand.mockResolvedValue({});
    chrome.debugger.attach.mockImplementation(async () => { tabs[0].url = 'https://mail.example.com/'; });
    vi.stubGlobal('chrome', chrome);
    const { __test__: bridge } = await import('./background');
    bridge.setSession(adapterKey('site:example'), { windowId: 1, owned: true, preferredTabId: 1 });
    const result = await bridge.handleCommand({
      ...command, id: 'input', session: 'site:example', surface: 'adapter', expectedDomain: 'automation.example',
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'target_navigated' });
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^Input\./), expect.anything());
  });

  it('creates new background adapter tabs with active:false when the automation window is visible or focused (#3137)', async () => {
    const { chrome, setLastFocusedWindowId } = createChromeMock();
    let winState: chrome.windows.windowStateEnum | undefined = 'normal';
    chrome.windows.get = vi.fn(async (windowId: number) => ({
      id: windowId,
      type: 'normal',
      focused: windowId === 1,
      state: winState,
    })) as typeof chrome.windows.get;
    setLastFocusedWindowId(1);
    vi.stubGlobal('chrome', chrome);

    const mod = await import('./background');
    // Seed the owned automation window with an existing adapter session first.
    await mod.__test__.handleCommand({
      id: 'seed-win',
      action: 'navigate',
      url: 'https://automation.example/',
      session: 'site:seed:run0',
      surface: 'adapter',
      windowMode: 'background',
    });

    // Visible & focused automation window + background mode => active: false
    await mod.__test__.handleCommand({
      id: 'bg-focused',
      action: 'navigate',
      url: 'https://www.bilibili.com/',
      session: 'site:bilibili:bg1',
      surface: 'adapter',
      windowMode: 'background',
    });
    expect(chrome.tabs.create).toHaveBeenLastCalledWith(expect.objectContaining({
      windowId: 1,
      active: false,
    }));

    // Visible but unfocused automation window (state: 'normal') + background mode => active: false
    chrome.windows.get = vi.fn(async (windowId: number) => ({
      id: windowId,
      type: 'normal',
      focused: false,
      state: 'normal',
    })) as typeof chrome.windows.get;
    await mod.__test__.handleCommand({
      id: 'bg-visible',
      action: 'navigate',
      url: 'https://www.bilibili.com/',
      session: 'site:bilibili:bg2',
      surface: 'adapter',
      windowMode: 'background',
    });
    expect(chrome.tabs.create).toHaveBeenLastCalledWith(expect.objectContaining({
      windowId: 1,
      active: false,
    }));

    // Minimized automation window + background mode => active: true
    winState = 'minimized';
    chrome.windows.get = vi.fn(async (windowId: number) => ({
      id: windowId,
      type: 'normal',
      focused: false,
      state: winState,
    })) as typeof chrome.windows.get;
    await mod.__test__.handleCommand({
      id: 'bg-minimized',
      action: 'navigate',
      url: 'https://www.bilibili.com/',
      session: 'site:bilibili:bg3',
      surface: 'adapter',
      windowMode: 'background',
    });
    expect(chrome.tabs.create).toHaveBeenLastCalledWith(expect.objectContaining({
      windowId: 1,
      active: true,
    }));

    // Foreground mode still activates the new tab even when the window is visible & focused
    chrome.windows.get = vi.fn(async (windowId: number) => ({
      id: windowId,
      type: 'normal',
      focused: true,
      state: 'normal',
    })) as typeof chrome.windows.get;
    await mod.__test__.handleCommand({
      id: 'fg-visible',
      action: 'navigate',
      url: 'https://www.bilibili.com/',
      session: 'site:bilibili:fg1',
      surface: 'adapter',
      windowMode: 'foreground',
    });
    expect(chrome.tabs.create).toHaveBeenLastCalledWith(expect.objectContaining({
      windowId: 1,
      active: true,
    }));
  });
});
