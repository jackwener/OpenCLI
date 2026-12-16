import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { consumeIdlePlaceholder, findIdleWindow, idlePlaceholderUrl, parkIdleTab } from './idle-container';
const KEY = 'opencli_idle_interactive_v1';
const token = '00000000-0000-4000-8000-000000000001';
const marker = `chrome-extension://opencli/idle.html#${token}`;
let storage: Record<string, unknown>;
let tabs: any[];
let window: any;
let chromeMock: any;
beforeEach(() => {
  storage = { [KEY]: token };
  tabs = [{ id: 70, windowId: 7, groupId: -1, url: marker }];
  window = { id: 7, type: 'normal', incognito: false };
  chromeMock = {
    runtime: { getURL: (path: string) => `chrome-extension://opencli/${path}` },
    storage: { local: {
      get: vi.fn(async (key: string) => ({ [key]: storage[key] })),
      set: vi.fn(async (items: any) => Object.assign(storage, items)),
      remove: vi.fn(async (key: string) => { delete storage[key]; }),
    } },
    tabs: { query: vi.fn(async ({ windowId }: any) => tabs.filter(t => windowId === undefined || t.windowId === windowId)) },
    windows: { get: vi.fn(async () => window) },
    tabGroups: { TAB_GROUP_ID_NONE: -1, get: vi.fn(async () => ({ id: 400, windowId: 7, title: 'Renamed', color: 'blue' })) },
  };
  vi.stubGlobal('chrome', chromeMock);
});
afterEach(() => vi.unstubAllGlobals());
describe('idle container ownership', () => {
  it('recovers a sole ungrouped marked idle tab without relying on group metadata', async () => {
    await expect(findIdleWindow('interactive', new Set())).resolves.toEqual({ windowId: 7, tabId: 70, groupId: null });
    expect(chromeMock.tabGroups.get).not.toHaveBeenCalled();
  });
  it('also recovers a marked idle tab that still belongs to a group', async () => {
    tabs[0].groupId = 400;
    await expect(findIdleWindow('interactive', new Set())).resolves.toEqual({ windowId: 7, tabId: 70, groupId: 400 });
  });
  it.each(['https://user.example/form', 'about:blank', 'chrome-extension://other/idle.html#'+token, marker+'old'])('does not claim unmarked or stale tabs: %s', async url => {
    tabs[0].url = url;
    await expect(findIdleWindow('interactive', new Set())).resolves.toBeNull();
  });
  it('does not infer ownership when local evidence was cleared', async () => {
    storage = {};
    await expect(findIdleWindow('interactive', new Set())).resolves.toBeNull();
  });
  it('rejects duplicate markers instead of picking the lowest window id', async () => {
    tabs.push({ ...tabs[0], id: 80, windowId: 8 });
    await expect(findIdleWindow('interactive', new Set())).resolves.toBeNull();
  });
  it('leaves personal tabs in a mixed window untouched', async () => {
    tabs.push({ id: 71, windowId: 7, groupId: 400, url: 'https://user.example' });
    await expect(findIdleWindow('interactive', new Set())).resolves.toBeNull();
  });
  it('does not adopt a tab reserved by any lease, including bound leases', async () => {
    await expect(findIdleWindow('interactive', new Set([70]))).resolves.toBeNull();
  });
  it.each([{ incognito: true }, { type: 'popup' }])('rejects unsupported windows: %j', async patch => {
    Object.assign(window, patch);
    await expect(findIdleWindow('interactive', new Set())).resolves.toBeNull();
  });
  it('does not adopt a marker navigating to user content', async () => {
    tabs[0].pendingUrl = 'https://user.example';
    await expect(findIdleWindow('interactive', new Set())).resolves.toBeNull();
    await expect(consumeIdlePlaceholder('interactive', tabs[0], 7)).rejects.toThrow('being navigated');
    expect(storage[KEY]).toBe(token);
  });
  it('rechecks window membership before adopting', async () => {
    chromeMock.tabs.query.mockResolvedValueOnce([...tabs]).mockResolvedValueOnce([...tabs, { id: 71, windowId: 7 }]);
    await expect(findIdleWindow('interactive', new Set())).resolves.toBeNull();
  });
  it.each(['duplicate', 'mixed'])('preserves the marker if the window becomes %s before consumption', async kind => {
    const candidate = await findIdleWindow('interactive', new Set());
    expect(candidate?.tabId).toBe(70);
    tabs.push(kind === 'duplicate' ? { ...tabs[0], id: 80, windowId: 8 } : { id: 71, windowId: 7, url: 'about:blank' });
    await expect(consumeIdlePlaceholder('interactive', tabs[0], 7)).rejects.toThrow('changed');
    expect(storage[KEY]).toBe(token);
  });
  it('leaves a regrouped marker untouched when its placement changed since discovery', async () => {
    const candidate = await findIdleWindow('interactive', new Set());
    tabs[0].groupId = 400;
    await expect(consumeIdlePlaceholder('interactive', tabs[0], 7, candidate!.groupId)).rejects.toThrow('changed');
    expect(storage[KEY]).toBe(token);
  });
  it('does not mint a marker while the tab is navigating', async () => {
    tabs[0].pendingUrl = 'https://user.example';
    await expect(parkIdleTab('interactive', 70, 7)).resolves.toBeNull();
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
  });
  it('rotates the marker and consumes it before reuse', async () => {
    const url = await parkIdleTab('interactive', 70, 7);
    expect(url).toMatch(/^chrome-extension:\/\/opencli\/idle.html#[a-f0-9-]{36}$/);
    expect(url).not.toBe(marker);
    tabs[0].url = url;
    await consumeIdlePlaceholder('interactive', tabs[0], 7);
    await expect(idlePlaceholderUrl('interactive')).resolves.toBeNull();
  });
  it('does not mint a recovery marker for mixed windows', async () => {
    tabs.push({ id: 71, windowId: 7 });
    await expect(parkIdleTab('interactive', 70, 7)).resolves.toBeNull();
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
  });
  it('keeps separate markers and never adopts a grouped adapter tab', async () => {
    const url = await parkIdleTab('automation', 70, 7);
    tabs[0].url = url;
    expect(await idlePlaceholderUrl('interactive')).toBe(marker);
    expect(await findIdleWindow('interactive', new Set())).toBeNull();
    tabs[0].groupId = 400;
    expect(await findIdleWindow('automation', new Set())).toBeNull();
  });
  it('does not overwrite a tab moved or navigated after discovery', async () => {
    for (const change of [{ windowId: 9 }, { url: 'https://user.example' }, { pendingUrl: marker }]) {
      await expect(consumeIdlePlaceholder('interactive', { ...tabs[0], ...change }, 7)).rejects.toThrow('changed');
    }
    expect(storage[KEY]).toBe(token);
  });
  it('propagates storage failures instead of inventing ownership', async () => {
    chromeMock.storage.local.get.mockRejectedValue(new Error('storage unavailable'));
    await expect(findIdleWindow('interactive', new Set())).rejects.toThrow('storage unavailable');
  });
});
