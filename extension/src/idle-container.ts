// Only an idle, single-tab window is recoverable without claiming restored user
// content. The token is rotated whenever a new placeholder is issued and consumed
// before reuse. A saved group containing an older marker is not ownership evidence.
export type OwnedWindowRole = 'interactive' | 'automation';

function markerKey(role: OwnedWindowRole): string {
  return `opencli_idle_${role}_v1`;
}
const PAGE = 'idle.html';

export async function idlePlaceholderUrl(role: OwnedWindowRole): Promise<string | null> {
  const key = markerKey(role);
  const data = await chrome.storage.local.get(key);
  const token = data[key];
  return typeof token === 'string' && /^[a-f0-9-]{36}$/.test(token)
    ? `${chrome.runtime.getURL(PAGE)}#${token}` : null;
}

export async function parkIdleTab(role: OwnedWindowRole, tabId: number, windowId: number): Promise<string | null> {
  const tabs = await chrome.tabs.query({ windowId });
  if (tabs.length !== 1 || tabs[0].id !== tabId || tabs[0].incognito || tabs[0].pendingUrl) return null;
  const token = crypto.randomUUID();
  await chrome.storage.local.set({ [markerKey(role)]: token });
  return `${chrome.runtime.getURL(PAGE)}#${token}`;
}

export async function consumeIdlePlaceholder(
  role: OwnedWindowRole, tab: chrome.tabs.Tab, windowId: number, expectedGroupId: number | null = null,
): Promise<void> {
  const url = await idlePlaceholderUrl(role);
  if (!url || tab.url !== url || tab.pendingUrl || tab.windowId !== windowId || tab.incognito) {
    throw new Error('Idle OpenCLI tab changed or is being navigated; retry the command.');
  }
  // Recheck live membership, including duplicates outside this window. The tab
  // may have changed after discovery while the container was being focused.
  const idle = await inspectIdleWindow(url, role, new Set(), expectedGroupId !== null);
  if (!idle || idle.windowId !== windowId || idle.tabId !== tab.id || idle.groupId !== expectedGroupId) {
    throw new Error('Idle OpenCLI tab changed before reuse. Retry the command.');
  }
  await chrome.storage.local.remove(markerKey(role));
}

export interface IdleWindow {
  windowId: number;
  tabId: number;
  groupId: number | null;
}

export async function findIdleWindow(role: OwnedWindowRole, reservedTabs: Set<number>, allowGroups = true): Promise<IdleWindow | null> {
  const url = await idlePlaceholderUrl(role);
  return url ? inspectIdleWindow(url, role, reservedTabs, allowGroups) : null;
}

async function inspectIdleWindow(
  url: string, role: OwnedWindowRole, reservedTabs: Set<number>, allowGroups: boolean,
): Promise<IdleWindow | null> {
  const tabs = (await chrome.tabs.query({})).filter(tab => tab.url === url || tab.pendingUrl === url);
  // Duplicate restored markers are ambiguous. Never pick a window by numeric ID.
  if (tabs.length !== 1) return null;
  const tab = tabs[0];
  if (tab.id === undefined || tab.pendingUrl || reservedTabs.has(tab.id) || tab.incognito) return null;
  const window = await chrome.windows.get(tab.windowId);
  if (window.incognito || window.type !== 'normal') return null;
  const windowTabs = await chrome.tabs.query({ windowId: tab.windowId });
  if (windowTabs.length !== 1 || windowTabs[0].id !== tab.id || windowTabs[0].incognito || windowTabs[0].url !== url || windowTabs[0].pendingUrl) return null;
  let groupId: number | null = null;
  const current = windowTabs[0];
  if (current.groupId !== undefined && current.groupId !== -1) {
    if (role === 'automation' || !allowGroups) return null;
    const group = await chrome.tabGroups.get(current.groupId);
    if (group.windowId !== tab.windowId) return null;
    groupId = group.id;
  }
  return { windowId: tab.windowId, tabId: tab.id, groupId };
}
