/**
 * OpenCLI — Service Worker (background script).
 *
 * Connects to the opencli daemon via WebSocket, receives commands,
 * dispatches them to Chrome APIs (debugger/tabs/cookies), returns results.
 */

declare const __OPENCLI_COMPAT_RANGE__: string;

import { callChrome, describeChrome, ChromeApiError } from './chrome-api';
import type { Command, Result } from './protocol';
import { CommandFailure, DAEMON_HOST, DAEMON_PORT, DAEMON_WS_URL, DAEMON_PING_URL } from './protocol';
import { findIdleWindow, parkIdleTab, consumeIdlePlaceholder, type IdleWindow, type OwnedWindowRole } from './idle-container';
import * as executor from './cdp';
import { sendDebuggerCommand } from './cdp';
import * as identity from './identity';
import { executeWithJournal } from './journal';
import { cursorOverlayExpression, locatorWaitExpression, locatorConfirmExpression } from './locator';

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
const CONTEXT_ID_KEY = 'opencli_context_id_v1';
let currentContextId = 'default';
let contextIdPromise: Promise<string> | null = null;
let connectInFlight: Promise<void> | null = null;
// Startup readiness gate. A MV3 service worker can be woken by an event
// (alarm, window/tab removal) before initialize()'s recovery chain has
// rehydrated in-memory lease/container state from storage. Event handlers that
// persist state must `await workerReady` first, or an empty snapshot overwrites
// the persisted registry (wiping self-heal pointers and lease records).
// initialize() replaces this with the real recovery promise; it always
// resolves (never rejects) so gated handlers can never wedge permanently.
let workerReady: Promise<void> = Promise.resolve();
// Synchronous mirror of workerReady's settled state. Lets connect() skip the
// `await workerReady` microtask hop once recovery is done, so the steady-state
// (post-recovery) connect path is byte-for-byte the original — only the
// pre-recovery wake is gated.
let workerRecovered = true;

async function getCurrentContextId(): Promise<string> {
  if (contextIdPromise) return contextIdPromise;
  contextIdPromise = (async () => {
    try {
      const local = chrome.storage?.local;
      if (!local) return currentContextId;
      const raw = await local.get(CONTEXT_ID_KEY) as Record<string, unknown>;
      const existing = raw[CONTEXT_ID_KEY];
      if (typeof existing === 'string' && existing.trim()) {
        currentContextId = existing.trim();
        return currentContextId;
      }
      const generated = generateContextId();
      await local.set({ [CONTEXT_ID_KEY]: generated });
      currentContextId = generated;
      return currentContextId;
    } catch {
      return currentContextId;
    }
  })();
  return contextIdPromise;
}

function generateContextId(): string {
  const alphabet = '23456789abcdefghjkmnpqrstuvwxyz';
  const maxUnbiasedByte = Math.floor(256 / alphabet.length) * alphabet.length;
  let id = '';
  while (id.length < 8) {
    const bytes = new Uint8Array(8);
    try {
      crypto.getRandomValues(bytes);
    } catch {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    for (const byte of bytes) {
      if (byte >= maxUnbiasedByte) continue;
      id += alphabet[byte % alphabet.length];
      if (id.length === 8) break;
    }
  }
  return id;
}

// ─── Console log forwarding ──────────────────────────────────────────
// Hook console.log/warn/error to forward logs to daemon via WebSocket.

const _origLog = console.log.bind(console);
const _origWarn = console.warn.bind(console);
const _origError = console.error.bind(console);

function forwardLog(level: 'info' | 'warn' | 'error', args: unknown[]): void {
  try {
    const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    safeSend(ws, { type: 'log', level, msg, ts: Date.now() });
  } catch { /* don't recurse */ }
}

function safeSend(socket: WebSocket | null | undefined, payload: unknown): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

console.log = (...args: unknown[]) => { _origLog(...args); forwardLog('info', args); };
console.warn = (...args: unknown[]) => { _origWarn(...args); forwardLog('warn', args); };
console.error = (...args: unknown[]) => { _origError(...args); forwardLog('error', args); };

// ─── WebSocket connection ────────────────────────────────────────────

function isDaemonSocketActive(socket: WebSocket | null | undefined = ws): boolean {
  return socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING;
}

/**
 * Probe the daemon via its /ping HTTP endpoint before attempting a WebSocket
 * connection.  fetch() failures are silently catchable; new WebSocket() is not
 * — Chrome logs ERR_CONNECTION_REFUSED to the extension error page before any
 * JS handler can intercept it.  By keeping the probe inside connect() every
 * call site remains unchanged and the guard can never be accidentally skipped.
 */
function connect(): Promise<void> {
  if (isDaemonSocketActive()) return Promise.resolve();
  if (connectInFlight) return connectInFlight;
  // Gate on startup recovery so a keepalive/reconnect wake never opens the
  // socket into an un-rehydrated worker (daemon commands would then run against
  // empty lease state). Once recovered, skip straight to connectAttempt so the
  // steady-state path adds no extra tick. connectInFlight is set synchronously
  // either way, so concurrent callers still coalesce; workerReady excludes
  // connect itself, so no deadlock.
  const attempt = workerRecovered ? connectAttempt() : workerReady.then(() => connectAttempt());
  connectInFlight = attempt.finally(() => {
    connectInFlight = null;
  });
  return connectInFlight;
}

async function connectAttempt(): Promise<void> {
  if (isDaemonSocketActive()) return;

  try {
    // omit credentials so the browser doesn't attach the localhost cookie jar —
    // a large jar can push the request past Node's default header limit and make
    // the daemon answer 431, silently wedging the connect loop forever.
    const res = await fetch(DAEMON_PING_URL, {
      signal: AbortSignal.timeout(1000),
      credentials: 'omit',
    });
    if (!res.ok) {
      console.warn(`[opencli] daemon ping failed: HTTP ${res.status}`);
      scheduleReconnect();
      return; // unexpected response — not our daemon, but keep polling.
    }
    // Daemon is reachable — proceed straight to the WebSocket below.
    reconnectAttempts = 0;
  } catch {
    // Daemon not running is the expected idle state — keep the probe silent to
    // avoid per-poll service-worker noise (see connect() docstring). The 431
    // wedge this fixes is surfaced in the !res.ok branch above.
    scheduleReconnect();
    return; // daemon not running — keep polling until the next daemon spawn.
  }
  if (isDaemonSocketActive()) return;

  let thisWs: WebSocket;
  try {
    const contextId = await getCurrentContextId();
    if (isDaemonSocketActive()) return;
    thisWs = new WebSocket(DAEMON_WS_URL);
    ws = thisWs;
    currentContextId = contextId;
  } catch {
    scheduleReconnect();
    return;
  }

  thisWs.onopen = () => {
    if (ws !== thisWs) return;
    console.log('[opencli] Connected to daemon');
    reconnectAttempts = 0; // Reset on successful connection
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    // Send version + compatibility range so the daemon can report mismatches to the CLI
    safeSend(thisWs, {
      type: 'hello',
      contextId: currentContextId,
      version: chrome.runtime.getManifest().version,
      compatRange: __OPENCLI_COMPAT_RANGE__,
    });
    // Application-level keepalive. Chrome (116+) extends the service worker's
    // lifetime on WebSocket ACTIVITY — an idle OPEN socket does not count, so
    // without this the worker lives on a knife-edge between the 30s idle kill
    // and the 30s keepalive alarm. The daemon ignores `ping` messages.
    startWsKeepalive(thisWs);
  };

  thisWs.onmessage = async (event) => {
    if (ws !== thisWs) return;
    try {
      const command = JSON.parse(event.data as string) as Command;
      const result = await executeWithJournal(command, handleCommand);
      // The socket may have been replaced while a long command ran. Deliver
      // the result on the freshest open socket — the daemon correlates by id,
      // and the journal replays it if this delivery is lost too.
      const target = ws && ws.readyState === WebSocket.OPEN ? ws : thisWs;
      safeSend(target, result);
    } catch (err) {
      console.error('[opencli] Message handling error:', err);
    }
  };

  thisWs.onclose = () => {
    stopWsKeepalive(thisWs);
    if (ws !== thisWs) return;
    console.log('[opencli] Disconnected from daemon');
    ws = null;
    scheduleReconnect();
  };

  thisWs.onerror = () => {
    thisWs.close();
  };
}

// ─── WebSocket keepalive ─────────────────────────────────────────────

const WS_KEEPALIVE_INTERVAL_MS = 20_000;
let wsKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
let wsKeepaliveSocket: WebSocket | null = null;

function startWsKeepalive(socket: WebSocket): void {
  if (wsKeepaliveTimer) clearInterval(wsKeepaliveTimer);
  wsKeepaliveSocket = socket;
  wsKeepaliveTimer = setInterval(() => {
    if (socket !== ws || socket.readyState !== WebSocket.OPEN) {
      stopWsKeepalive(socket);
      return;
    }
    safeSend(socket, { type: 'ping', ts: Date.now() });
  }, WS_KEEPALIVE_INTERVAL_MS);
}

function stopWsKeepalive(socket: WebSocket): void {
  if (wsKeepaliveSocket !== socket) return;
  if (wsKeepaliveTimer) clearInterval(wsKeepaliveTimer);
  wsKeepaliveTimer = null;
  wsKeepaliveSocket = null;
}

/**
 * Reconnect cadence: plain exponential backoff with jitter, never giving up
 * while Chrome keeps the service worker alive. 1s → 2s → 4s → … capped at 15s
 * (+0-500ms jitter); attempts reset on a successful WS open. The durable wake
 * path is chrome.alarms: production Chrome enforces a ~30s minimum alarm
 * interval, so alarms wake the worker after idle eviction while setTimeout
 * provides the faster path only when the worker remains alive.
 */
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 15000;

function nextReconnectDelayMs(): number {
  const exp = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.min(reconnectAttempts, 6));
  return exp + Math.floor(Math.random() * 500);
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  const delay = nextReconnectDelayMs();
  reconnectAttempts++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

// ─── Browser target leases ───────────────────────────────────────────
// A browser session owns or borrows a tab lease. Owned leases live in either
// the interactive browser window or the background adapter window; bound leases
// point at user-owned tabs. Lease behavior is stored as metadata instead of
// encoded in session-name prefixes.

type BrowserContextId = string;
type LeaseOwnership = 'owned' | 'borrowed';
type LeaseLifecycle = 'ephemeral' | 'persistent' | 'pinned';
type OwnedWindow = { windowId: number; initialTabId?: number; idle?: IdleWindow };
type WindowRole = OwnedWindowRole | 'borrowed-user';
type WindowMode = 'foreground' | 'background';
type BrowserSurface = 'browser' | 'adapter';
type LeaseKind = 'owned' | 'bound';

type BoundTabIdentity = {
  tabId: number;
  url: string;
  title: string;
  origin: string;
};

type TargetLease = {
  session: string;
  surface: BrowserSurface;
  kind: LeaseKind;
  windowId: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  idleDeadlineAt: number;
  lastActivityAt?: number;
  owned: boolean;
  preferredTabId: number | null;
  /** Fail-closed snapshot for borrowed tabs (Codex claimTab: tabId+url+title). */
  bindIdentity?: BoundTabIdentity;
  contextId: BrowserContextId;
  ownership: LeaseOwnership;
  lifecycle: LeaseLifecycle;
  windowRole: WindowRole;
};

const automationSessions = new Map<string, TargetLease>();
const IDLE_TIMEOUT_DEFAULT = 30_000;      // 30s — adapter-driven automation
const IDLE_TIMEOUT_INTERACTIVE = 600_000; // 10min — human-paced browser:* / operate:*
const IDLE_TIMEOUT_NONE = -1;             // borrowed bound tabs stay bound until unbound/closed
const REGISTRY_KEY = 'opencli_target_lease_registry_v2';
const LEASE_IDLE_ALARM_PREFIX = 'opencli:lease-idle:';
const BROWSER_GROUP_TITLE = 'OpenCLI Browser';
const OWNED_TAB_GROUP_COLOR: chrome.tabGroups.ColorEnum = 'orange';
let leaseMutationQueue: Promise<void> = Promise.resolve();
// Opera can expose group IDs that tabGroups.update cannot use.
// A failure is scoped to this worker. A later restart can probe support again.
let tabGroupsAvailable = [chrome.tabs.group, chrome.tabs.ungroup, chrome.tabGroups?.get,
  chrome.tabGroups?.update].every(method => typeof method === 'function');
const ownedContainers: Record<OwnedWindowRole, {
  windowId: number | null;
  groupId: number | null;
}> = {
  interactive: { windowId: null, groupId: null },
  automation: { windowId: null, groupId: null },
};

// Ledger of every interactive group id we have created or adopted in the
// CURRENT browser session, kept so an orphan group (created by
// `chrome.tabs.group` but never titled because the worker died before the
// `tabGroups.update`) stays discoverable even when the cached `groupId` and
// idle marker can't see it. Interactive-only: adapter automation never
// creates a visible group. Persisted as part of the session registry (see
// StoredRegistry) and restored by reconcileTargetLeaseRegistry().
const interactiveGroupLedger = new Set<number>();

type StoredLease = Omit<TargetLease, 'idleTimer' | 'idleDeadlineAt'> & {
  idleDeadlineAt: number;
  lastActivityAt?: number;
  updatedAt: number;
};

// The registry lives in chrome.storage.session, never chrome.storage.local:
// every id it carries (window, tab, group) is a Chrome runtime number that is
// only valid within one browser session. Persisting them across a browser
// restart never enabled real recovery — a recycled id could instead collide
// with a user-created window/tab/group and let the restore path claim it.
// storage.session survives MV3 service-worker restarts (the case recovery
// exists for) and is cleared exactly when the ids die. initialize() also
// best-effort removes the legacy storage.local copy older versions wrote.
// Boundary: storage.session is also cleared on extension disable/reload/update
// and on browser restart — recovery is only promised across service-worker
// restarts within one browser session. Old leases are NOT recovered after an
// extension reload/update, and no durable-id logic should be added for that.
type StoredRegistry = {
  version: 2;
  contextId: BrowserContextId;
  ownedContainers: {
    interactive: { windowId: number | null; groupIds: number[] };
    automation: { windowId: number | null };
  };
  leases: Record<string, StoredLease>;
};

/**
 * Per-session overrides set via command fields (idleTimeout / windowMode /
 * siteSession). One record per lease key — a single map so create/clear
 * stay in lockstep.
 */
type SessionOverrides = {
  idleTimeoutMs?: number;
  windowMode?: WindowMode;
  lifecycle?: LeaseLifecycle;
};
const sessionOverrides = new Map<string, SessionOverrides>();

function setSessionOverride(key: string, patch: SessionOverrides): void {
  sessionOverrides.set(key, { ...sessionOverrides.get(key), ...patch });
}

/** Commands currently executing per lease — idle release is deferred while > 0. */
const activeCommandCounts = new Map<string, number>();
const closingLeases = new Set<string>();
const closingTabs = new Set<number>();
const LEASE_KEY_SEPARATOR = '\u0000';

function getLeaseKey(session: string, surface: BrowserSurface): string {
  return `${surface}${LEASE_KEY_SEPARATOR}${encodeURIComponent(session)}`;
}

function getSessionName(session?: string): string {
  const raw = session?.trim();
  if (!raw) throw new CommandFailure(
    'session_required',
    'Browser session is required.',
    'Pass a browser session name, e.g. opencli browser <session> <command>.',
  );
  return raw;
}

function getCommandSurface(cmd: Pick<Command, 'surface' | 'session'>): BrowserSurface {
  return cmd.surface === 'adapter' ? 'adapter' : 'browser';
}

function getSurfaceFromKey(key: string): BrowserSurface {
  return key.split(LEASE_KEY_SEPARATOR, 1)[0] === 'adapter' ? 'adapter' : 'browser';
}

function getSessionFromKey(key: string): string {
  const idx = key.indexOf(LEASE_KEY_SEPARATOR);
  if (idx === -1) return key;
  try {
    return decodeURIComponent(key.slice(idx + 1));
  } catch {
    return key.slice(idx + 1);
  }
}

function getIdleTimeout(key: string): number {
  const session = automationSessions.get(key);
  if (session?.kind === 'bound') return IDLE_TIMEOUT_NONE;
  const overrides = sessionOverrides.get(key);
  const adapterPersistent = getSurfaceFromKey(key) === 'adapter'
    && (session?.lifecycle === 'persistent' || overrides?.lifecycle === 'persistent');
  if (adapterPersistent) return IDLE_TIMEOUT_NONE;
  if (overrides?.idleTimeoutMs !== undefined) return overrides.idleTimeoutMs;
  return getSurfaceFromKey(key) === 'browser' ? IDLE_TIMEOUT_INTERACTIVE : IDLE_TIMEOUT_DEFAULT;
}

function getLeaseLifecycle(key: string, kind: LeaseKind): LeaseLifecycle {
  if (kind === 'bound') return 'pinned';
  const override = sessionOverrides.get(key)?.lifecycle;
  if (override) return override;
  return getSurfaceFromKey(key) === 'browser' ? 'persistent' : 'ephemeral';
}

function getOwnedWindowRole(key: string): OwnedWindowRole {
  return getSurfaceFromKey(key) === 'browser' ? 'interactive' : 'automation';
}

function getWindowRole(key: string, ownership: LeaseOwnership): WindowRole {
  return ownership === 'borrowed' ? 'borrowed-user' : getOwnedWindowRole(key);
}

function getWindowMode(key: string): WindowMode {
  return sessionOverrides.get(key)?.windowMode
    ?? (getOwnedWindowRole(key) === 'interactive' ? 'foreground' : 'background');
}

function makeAlarmName(leaseKey: string): string {
  return `${LEASE_IDLE_ALARM_PREFIX}${encodeURIComponent(leaseKey)}`;
}

function leaseKeyFromAlarmName(name: string): string | null {
  if (!name.startsWith(LEASE_IDLE_ALARM_PREFIX)) return null;
  try {
    return decodeURIComponent(name.slice(LEASE_IDLE_ALARM_PREFIX.length));
  } catch {
    return null;
  }
}

// Bound the actual call, not the queue. A timed-out continuation must never
// acquire a lease or dispatch the next mutation when Chrome eventually replies.
async function chromeMutation<T>(method: string, dispatch: () => Promise<T>, cmd?: Command): Promise<T> {
  const cap = 30_000;
  const timeout = Math.min(cap, (cmd && commandBudgetMs(cmd)) ?? cap);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CommandFailure(
      'chrome_call_timeout',
      `chrome.${method} did not return within ${timeout}ms. The outcome is unknown.`,
      'Check the window or tab in Chrome before retrying. Restart Chrome if calls remain unresponsive.',
    )), timeout);
  });
  try { return await Promise.race([dispatch(), expired]); }
  finally { clearTimeout(timer); }
}

function withLeaseMutation<T>(fn: () => Promise<T>): Promise<T> {
  const run = leaseMutationQueue.then(fn, fn);
  leaseMutationQueue = run.then(() => undefined, () => undefined);
  return run;
}

function makeSession(
  key: string,
  session: Omit<TargetLease, 'idleTimer' | 'idleDeadlineAt' | 'contextId' | 'ownership' | 'lifecycle' | 'windowRole'>,
): Omit<TargetLease, 'idleTimer' | 'idleDeadlineAt'> {
  const ownership = session.owned ? 'owned' : 'borrowed';
  return {
    ...session,
    contextId: currentContextId,
    ownership,
    lifecycle: getLeaseLifecycle(key, session.kind),
    windowRole: getWindowRole(key, ownership),
  };
}

function emptyRegistry(): StoredRegistry {
  return {
    version: 2,
    contextId: currentContextId,
    ownedContainers: {
      interactive: {
        windowId: ownedContainers.interactive.windowId,
        groupIds: [...interactiveGroupLedger],
      },
      automation: { windowId: ownedContainers.automation.windowId },
    },
    leases: {},
  };
}

async function readRegistry(): Promise<StoredRegistry> {
  try {
    const session = chrome.storage?.session;
    if (!session) return emptyRegistry(); // no session storage — degrade to memory-only
    const raw = await session.get(REGISTRY_KEY) as Record<string, unknown>;
    const stored = raw[REGISTRY_KEY] as Partial<StoredRegistry> | undefined;
    if (!stored || stored.version !== 2 || typeof stored.leases !== 'object') return emptyRegistry();
    const storedContainers = stored.ownedContainers && typeof stored.ownedContainers === 'object'
      ? stored.ownedContainers
      : emptyRegistry().ownedContainers;
    return {
      version: 2,
      contextId: currentContextId,
      ownedContainers: {
        interactive: {
          windowId: typeof storedContainers.interactive?.windowId === 'number' ? storedContainers.interactive.windowId : null,
          groupIds: Array.isArray(storedContainers.interactive?.groupIds)
            ? storedContainers.interactive.groupIds.filter((id): id is number => typeof id === 'number')
            : [],
        },
        automation: {
          windowId: typeof storedContainers.automation?.windowId === 'number' ? storedContainers.automation.windowId : null,
        },
      },
      leases: stored.leases as Record<string, StoredLease>,
    };
  } catch {
    return emptyRegistry();
  }
}

async function writeRegistry(registry: StoredRegistry): Promise<void> {
  try {
    await chrome.storage?.session?.set({ [REGISTRY_KEY]: registry });
  } catch {
    // Registry persistence is a recovery aid; command execution should not fail on storage errors.
  }
}

async function persistRuntimeState(): Promise<void> {
  const leases: Record<string, StoredLease> = {};
  for (const [leaseKey, session] of automationSessions.entries()) {
    leases[leaseKey] = {
      session: session.session,
      surface: session.surface,
      kind: session.kind,
      windowId: session.windowId,
      owned: session.owned,
      preferredTabId: session.preferredTabId,
      ...(session.bindIdentity ? { bindIdentity: session.bindIdentity } : {}),
      contextId: session.contextId,
      ownership: session.ownership,
      lifecycle: session.lifecycle,
      windowRole: session.windowRole,
      idleDeadlineAt: session.idleDeadlineAt,
      ...(session.lastActivityAt !== undefined ? { lastActivityAt: session.lastActivityAt } : {}),
      updatedAt: Date.now(),
    };
  }
  await writeRegistry({
    version: 2,
    contextId: currentContextId,
    ownedContainers: {
      interactive: {
        windowId: ownedContainers.interactive.windowId,
        groupIds: [...interactiveGroupLedger],
      },
      automation: { windowId: ownedContainers.automation.windowId },
    },
    leases,
  });
}

function scheduleIdleAlarm(leaseKey: string, timeout: number): void {
  const alarmName = makeAlarmName(leaseKey);
  try {
    if (timeout > 0) {
      chrome.alarms?.create?.(alarmName, { when: Date.now() + timeout });
    } else {
      chrome.alarms?.clear?.(alarmName);
    }
  } catch {
    // setTimeout remains the in-process fast path; alarms are the MV3 restart recovery path.
  }
}

async function safeDetach(tabId: number): Promise<void> {
  try {
    const detach = (executor as unknown as { detach?: (tabId: number) => Promise<void> }).detach;
    if (typeof detach === 'function') await detach(tabId);
  } catch {
    // Detach is best-effort during cleanup.
  }
}

async function removeLeaseSession(leaseKey: string): Promise<void> {
  const existing = automationSessions.get(leaseKey);
  if (existing?.idleTimer) clearTimeout(existing.idleTimer);
  automationSessions.delete(leaseKey);
  sessionOverrides.delete(leaseKey);
  scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
  await persistRuntimeState();
}

// `remainingMs` lets the caller honor an already-elapsed deadline (e.g. after a
// service-worker restart) instead of granting a fresh full timeout. When given,
// the timer/alarm fire after the clamped remaining lifetime; when omitted, a
// full idle timeout is started.
function resetWindowIdleTimer(leaseKey: string, remainingMs?: number): void {
  const session = automationSessions.get(leaseKey);
  if (!session) return;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (remainingMs === undefined) session.lastActivityAt = Date.now();
  const timeout = getIdleTimeout(leaseKey);
  if (timeout <= 0) {
    scheduleIdleAlarm(leaseKey, timeout);
    session.idleTimer = null;
    session.idleDeadlineAt = 0;
    void persistRuntimeState();
    return;
  }
  const interval = remainingMs === undefined
    ? timeout
    : Math.max(0, Math.min(remainingMs, timeout));
  scheduleIdleAlarm(leaseKey, interval);
  session.idleDeadlineAt = Date.now() + interval;
  // Recovery writes a single complete snapshot after all timers are restored.
  if (remainingMs === undefined) void persistRuntimeState();
  session.idleTimer = setTimeout(async () => {
    if ((activeCommandCounts.get(leaseKey) ?? 0) > 0) {
      // A command is still executing on this lease — never tear the tab down
      // from under it. Its completion re-arms the timer.
      return;
    }
    await releaseLease(leaseKey, { idle: true });
  }, interval);
}

type OwnedContainerGroup = {
  id: number;
  windowId: number;
  title?: string;
};

type OwnedContainerGroupCandidate = OwnedContainerGroup & {
  focused: boolean;
};

async function focusOwnedWindowIfRequested(windowId: number, mode: WindowMode): Promise<void> {
  if (mode !== 'foreground') return;
  const updateWindow = (chrome.windows as unknown as { update?: (windowId: number, updateInfo: { focused?: boolean }) => Promise<unknown> }).update;
  if (typeof updateWindow === 'function') await updateWindow(windowId, { focused: true }).catch(() => {});
}

async function toOwnedContainerGroupCandidate(group: chrome.tabGroups.TabGroup): Promise<OwnedContainerGroupCandidate | null> {
  let chromeWindow: chrome.windows.Window;
  try {
    chromeWindow = await chrome.windows.get(group.windowId);
  } catch (err) {
    if (err instanceof Error && classifyExtensionError(err.message) === 'tab_gone') return null;
    throw err;
  }

  return {
    id: group.id,
    windowId: group.windowId,
    title: group.title,
    focused: !!chromeWindow.focused,
  };
}

function selectOwnedContainerGroupCandidate(candidates: OwnedContainerGroupCandidate[]): OwnedContainerGroupCandidate | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    if (a.windowId !== b.windowId) return a.windowId - b.windowId;
    return a.id - b.id;
  })[0];
}

function getReservedIdleTabs(): Set<number> {
  return new Set([...automationSessions.values()]
    .flatMap(session => session.preferredTabId === null ? [] : [session.preferredTabId]));
}

function isMissingTabGroupError(err: unknown): boolean {
  return err instanceof Error && /No group with id|group no longer exists/i.test(err.message);
}

function hasOwnedPlacement(tab: chrome.tabs.Tab, windowId: number, role: OwnedWindowRole): boolean {
  if (tab.windowId !== windowId || tab.incognito) return false;
  const id = tab.groupId;
  return id === undefined || id === -1 ||
    (role === 'interactive' && (interactiveGroupLedger.has(id) || ownedContainers.interactive.groupId === id));
}

async function collectOwnedGroupCandidates(): Promise<OwnedContainerGroupCandidate[]> {
  // Only a previously verified marker or the session ledger can identify a
  // group. Never infer ownership from the current group of a leased tab.
  const container = ownedContainers.interactive;
  const ids = new Set(interactiveGroupLedger);
  if (container.groupId !== null) ids.add(container.groupId);
  const candidates: OwnedContainerGroupCandidate[] = [];
  let pruned = false;
  for (const id of ids) {
    try {
      const candidate = await toOwnedContainerGroupCandidate(await chrome.tabGroups.get(id));
      if (candidate) candidates.push(candidate);
    } catch (err) {
      if (!isMissingTabGroupError(err)) throw err;
      if (container.groupId === id) container.groupId = null;
      if (interactiveGroupLedger.delete(id)) pruned = true;
    }
  }
  if (pruned) await persistRuntimeState();
  return candidates;
}

function updateOwnedSessionWindowForTabs(role: OwnedWindowRole, tabIds: number[], windowId: number): void {
  const moved = new Set(tabIds);
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (!session.owned || getOwnedWindowRole(leaseKey) !== role) continue;
    if (session.preferredTabId !== null && moved.has(session.preferredTabId)) {
      session.windowId = windowId;
    }
  }
}

async function ensureTabsInWindow(tabIds: number[], windowId: number): Promise<number[]> {
  const movedIds: number[] = [];
  for (const tabId of tabIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.windowId !== windowId) {
        await chrome.tabs.move(tabId, { windowId, index: -1 });
        movedIds.push(tabId);
      }
    } catch (err) {
      if (!(err instanceof Error) || classifyExtensionError(err.message) !== 'tab_gone') throw err;
    }
  }
  return movedIds;
}

async function ensureCanonicalGroupTitle(group: OwnedContainerGroup): Promise<OwnedContainerGroup> {
  const canonicalTitle = BROWSER_GROUP_TITLE;
  if (group.title === canonicalTitle) return group;
  const updated = await chrome.tabGroups.update(group.id, {
    title: canonicalTitle,
    color: OWNED_TAB_GROUP_COLOR,
  });
  return { id: updated.id, windowId: updated.windowId, title: updated.title };
}

async function convergeOwnedGroupDuplicates(
  role: OwnedWindowRole,
  canonical: OwnedContainerGroup,
  candidates: OwnedContainerGroup[],
): Promise<OwnedContainerGroup> {
  for (const duplicate of candidates) {
    if (duplicate.id === canonical.id) continue;
    const tabs = await chrome.tabs.query({ groupId: duplicate.id });
    // Group membership is not a per-tab ownership signal. A user can drag
    // their own pages into an OpenCLI group at any time.
    const tabIds = tabs.flatMap(tab => {
      if (tab.id === undefined || tab.pendingUrl || tab.incognito) return [];
      const leases = [...automationSessions.entries()].filter(([, lease]) => lease.preferredTabId === tab.id);
      return leases.length === 1 && leases[0][1].owned && leases[0][1].windowId === tab.windowId
        && getOwnedWindowRole(leases[0][0]) === role ? [tab.id] : [];
    });
    if (tabIds.length === 0) continue;
    await ensureTabsInWindow(tabIds, canonical.windowId);
    await chrome.tabs.group({ groupId: canonical.id, tabIds });
    updateOwnedSessionWindowForTabs(role, tabIds, canonical.windowId);
  }
  return canonical;
}

async function attachTabsToOwnedGroup(
  role: OwnedWindowRole,
  group: OwnedContainerGroup,
  ids: number[],
): Promise<OwnedContainerGroup> {
  if (ids.length === 0) return group;
  await ensureTabsInWindow(ids, group.windowId);
  const tabs = await Promise.all(ids.map(async (id) => {
    try {
      return await chrome.tabs.get(id);
    } catch (err) {
      if (err instanceof Error && classifyExtensionError(err.message) === 'tab_gone') return null;
      throw err;
    }
  }));
  const missing = tabs
    .filter((tab): tab is chrome.tabs.Tab => tab !== null && tab.id !== undefined && tab.groupId !== group.id)
    .map((tab) => tab.id!);
  if (missing.length > 0) await chrome.tabs.group({ groupId: group.id, tabIds: missing });
  updateOwnedSessionWindowForTabs(role, ids, group.windowId);
  return group;
}

async function createOwnedGroup(
  role: OwnedWindowRole,
  windowId: number,
  ids: number[],
): Promise<OwnedContainerGroup | null> {
  if (ids.length === 0) throw new Error(`Cannot create ${role} tab group without tabs`);
  await ensureTabsInWindow(ids, windowId);
  const groupId = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
  ownedContainers[role].groupId = groupId;
  ownedContainers[role].windowId = windowId;
  // Record in the ledger and persist BEFORE the title/color update lands so a
  // worker crash between the two API calls can self-heal on resume:
  // `ensureCanonicalGroupTitle` repairs the title on the next ensure cycle
  // once the ledger surfaces the untitled orphan. We must not `tabs.ungroup`
  // on failure or the recorded id dangles.
  if (role === 'interactive') interactiveGroupLedger.add(groupId);
  await persistRuntimeState();
  let group: chrome.tabGroups.TabGroup;
  try {
    group = await chrome.tabGroups.update(groupId, {
      color: OWNED_TAB_GROUP_COLOR,
      title: BROWSER_GROUP_TITLE,
      collapsed: false,
    });
  } catch (err) {
    // Opera can reject the id tabs.group just returned. Missing older groups
    // elsewhere are ordinary races and must leave browser capabilities intact.
    if (!isMissingTabGroupError(err)) throw err;
    tabGroupsAvailable = false;
    ownedContainers[role].groupId = null;
    interactiveGroupLedger.delete(groupId);
    await persistRuntimeState();
    return null;
  }
  updateOwnedSessionWindowForTabs(role, ids, group.windowId);
  return { id: group.id, windowId: group.windowId, title: group.title };
}

async function ensureOwnedContainerGroup(
  role: OwnedWindowRole,
  fallbackWindowId: number | null,
  ids: number[],
  retryMissingGroup = true,
): Promise<OwnedContainerGroup | null> {
  // Called during startup recovery or inside the lease mutation queue.
  // Only interactive windows have a visible group.
  if (role === 'automation' || !tabGroupsAvailable) return null;
  // Read the profile setting at the point of use. Disabling grouping never
  // enumerates or dismantles existing groups, including identically named ones.
  const key = 'opencli_browser_tab_groups_enabled';
  if ((await chrome.storage.local.get(key))[key] === false) return null;

  try {
    const candidates = await collectOwnedGroupCandidates();
    const selected = selectOwnedContainerGroupCandidate(candidates);
    let canonical: OwnedContainerGroup | null = selected
      ? { id: selected.id, windowId: selected.windowId, title: selected.title }
      : null;

    if (canonical) {
      canonical = await convergeOwnedGroupDuplicates(role, canonical, candidates);
      canonical = await ensureCanonicalGroupTitle(canonical);
      canonical = await attachTabsToOwnedGroup(role, canonical, ids);
    } else if (fallbackWindowId !== null && ids.length > 0) {
      canonical = await createOwnedGroup(role, fallbackWindowId, ids);
    }

    if (canonical) {
      ownedContainers[role].windowId = canonical.windowId;
      ownedContainers[role].groupId = canonical.id;
      // Record groups recovered from a verified idle marker.
      if (!interactiveGroupLedger.has(canonical.id)) {
        interactiveGroupLedger.add(canonical.id);
        await persistRuntimeState();
      }
    } else if (tabGroupsAvailable) {
      ownedContainers[role].groupId = null;
    }
    return canonical;
  } catch (err) {
    console.warn(`[opencli] Failed to ensure ${role} tab group: ${err instanceof Error ? err.message : String(err)}`);
    if (isMissingTabGroupError(err)) {
      if (retryMissingGroup) return ensureOwnedContainerGroup(role, fallbackWindowId, ids, false);
      ownedContainers[role].groupId = null;
      return null;
    }
    throw err;
  }
}

/**
 * Ensure the owned window for the requested role exists.
 *
 * First-principles model:
 * - BrowserContext is the user's default Chrome profile.
 * - Session identity maps to a TargetLease (usually a tab), not a window.
 * - Browser commands and adapters use separate owned windows so foreground
 *   interactive work cannot drag background adapter automation into view.
 */
async function ensureOwnedContainerWindow(
  role: OwnedWindowRole,
  mode: WindowMode,
  cmd?: Command,
): Promise<OwnedWindow> {
  const container = ownedContainers[role];
  const idle = await findIdleWindow(role, getReservedIdleTabs(), tabGroupsAvailable);
  if (idle && (container.windowId === null || container.windowId === idle.windowId)) {
    container.windowId = idle.windowId;
    await focusOwnedWindowIfRequested(idle.windowId, mode);
    return { windowId: idle.windowId, initialTabId: idle.tabId, idle };
  }

  if (container.windowId !== null) {
    const windowId = container.windowId;
    try {
      await chrome.windows.get(windowId);
    } catch (err) {
      if (!(err instanceof Error) || classifyExtensionError(err.message) !== 'tab_gone') throw err;
      console.warn(`[opencli] Owned ${role} window ${windowId} is unavailable: ${err instanceof Error ? err.message : String(err)}`);
      container.windowId = null;
      container.groupId = null;
    }
  }

  // The group ledger may recover a window after a worker restart. Without a
  // group, only an active browser lease anchors an interactive window.
  const group = await ensureOwnedContainerGroup(role, container.windowId, []);
  const windowId = group?.windowId ?? container.windowId;
  if (windowId !== null && (group || role === 'automation' || hasBrowserAnchor(windowId))) {
    await focusOwnedWindowIfRequested(windowId, mode);
    return { windowId };
  }

  // macOS can promote a new window into the user's fullscreen space.
  // Chromium's focused:false path ignores an initial minimized state. Omit
  // both focused and bounds when minimizing. Other platforms keep their size.
  const minimize = mode === 'background'
    && (await chrome.runtime.getPlatformInfo?.().catch(() => undefined))?.os === 'mac';
  const win = await chromeMutation('windows.create', () => chrome.windows.create({
    url: BLANK_PAGE,
    type: 'normal',
    ...(minimize ? { state: 'minimized' as const } : { focused: mode === 'foreground', width: 1280, height: 900 }),
  }), cmd);
  container.windowId = win.id!;
  // Persist windowId before any further awaits so a worker crash between
  // `windows.create` returning and the subsequent `tabs.group` call still
  // lets the next ensure cycle reuse this window instead of spawning a
  // second owned window in `chrome.windows.create`.
  await persistRuntimeState();
  console.log(`[opencli] Created owned ${role} window ${container.windowId}`);

  // Prefer the tab returned by windows.create, independent of tab ordering.
  const initial = win.tabs?.[0] ?? (await chrome.tabs.query({ windowId: win.id! }))[0];
  const initialTabId = initial?.id;
  if (initialTabId && initial.status !== 'complete') {
    await new Promise<void>((resolve) => {
      const finish = () => {
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timer);
        resolve();
      };
      const listener = (tabId: number, info: chrome.tabs.TabChangeInfo) => {
        if (tabId === initialTabId && info.status === 'complete') finish();
      };
      const timer = setTimeout(finish, 500);
      chrome.tabs.onUpdated.addListener(listener);
    });
  }
  return { windowId: container.windowId, initialTabId };
}

function hasBrowserAnchor(windowId: number | null): boolean {
  return [...automationSessions.values()].some(session =>
    session.owned && session.surface === 'browser' && session.windowId === windowId && session.preferredTabId !== null,
  );
}

function initialTabIsAvailable(tabId: number | undefined): tabId is number {
  if (tabId === undefined) return false;
  for (const session of automationSessions.values()) {
    if (session.preferredTabId === tabId) return false;
  }
  return true;
}

async function createOwnedTabLease(leaseKey: string, initialUrl?: string, placement?: TargetLease, cmd?: Command): Promise<ResolvedTab> {
  return withLeaseMutation(() => createOwnedTabLeaseUnlocked(leaseKey, initialUrl, placement, cmd));
}

async function createOwnedTabLeaseUnlocked(leaseKey: string, initialUrl?: string, placement?: TargetLease, cmd?: Command): Promise<ResolvedTab> {
  if (cmd) commandBudgetMs(cmd); // Recheck expiry after waiting in the lease queue.
  const current = automationSessions.get(leaseKey);
  if (current && !current.owned) {
    throw new CommandFailure('bound_tab_mutation_blocked', 'This session is now bound to a user tab.', 'Unbind the session before creating a tab.');
  }
  const targetUrl = (initialUrl && isSafeNavigationUrl(initialUrl)) ? initialUrl : BLANK_PAGE;
  const role = getOwnedWindowRole(leaseKey);
  // A lease may supply a placement hint, never a reusable page.
  if (placement && current === placement) ownedContainers[role].windowId ??= placement.windowId;
  // Container creation must not start the lease's navigation as well. A slow
  // initial load can still expose about:blank, causing a duplicate tabs.update.
  const { windowId, initialTabId, idle } = await ensureOwnedContainerWindow(role, getWindowMode(leaseKey), cmd);
  let tab: chrome.tabs.Tab;
  const fresh = cmd?.op === 'new-fresh';
  const initial = initialTabIsAvailable(initialTabId) ? await chrome.tabs.get(initialTabId) : undefined;
  const markerUrl = idle && initial?.url;
  if (initial && idle) {
    await consumeIdlePlaceholder(role, initial, windowId, idle.groupId);
    ownedContainers[role].groupId = idle.groupId;
  }
  // A new window's initial tab is already fresh. An idle placeholder isn't.
  if (initial && initialTabId !== undefined && !(fresh && idle)) {
    tab = initial;
    if (!isTargetUrl(tab.url, targetUrl)) {
      tab = await chromeMutation('tabs.update', () => chrome.tabs.update(initialTabId, { url: targetUrl }), cmd);
      await new Promise(resolve => setTimeout(resolve, 300));
      tab = await chrome.tabs.get(initialTabId);
    }
  } else {
    tab = await chromeMutation('tabs.create', () => chrome.tabs.create({ windowId, url: targetUrl, active: true }), cmd);
  }
  const tabId = tab.id;
  if (!tabId) throw new Error('Failed to create tab lease in automation container');
  const group = await ensureOwnedContainerGroup(role, windowId, [tabId]);
  const sessionWindowId = group?.windowId ?? tab.windowId;
  if (tab.windowId !== sessionWindowId) tab = await chrome.tabs.get(tabId);
  if (fresh && idle && initial && idle.tabId !== tabId && windowId === sessionWindowId) {
    // Creation and grouping yielded to Chrome. Never close a marker the user
    // has since navigated, moved or regrouped, or the last tab in a window.
    const live = await chrome.tabs.query({ windowId }).catch(() => []);
    const old = live.find(t => t.id === idle.tabId);
    if (old && !old.pendingUrl && !old.incognito && old.url === markerUrl
      && (old.groupId ?? -1) === (idle.groupId ?? -1) && live.some(t => t.id === tabId)) {
      await chromeMutation('tabs.remove', () => chrome.tabs.remove(idle.tabId), cmd).catch(() => {
        // Tab creation succeeded. An unused marker must not turn it into a retry.
      });
    }
  }

  setLeaseSession(leaseKey, {
    session: getSessionFromKey(leaseKey),
    surface: getSurfaceFromKey(leaseKey),
    kind: 'owned',
    windowId: sessionWindowId,
    owned: true,
    preferredTabId: tabId,
  });
  resetWindowIdleTimer(leaseKey);
  return { tabId, tab };
}

// Clean up when an owned container window is closed
chrome.windows.onRemoved.addListener(async (windowId) => {
  // A window-close event can wake the worker before recovery; persisting the
  // empty pre-recovery snapshot here would wipe the registry.
  await workerReady;
  for (const container of Object.values(ownedContainers)) {
    if (container.windowId === windowId) {
      container.windowId = null;
      container.groupId = null;
    }
  }
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (session.windowId === windowId) {
      console.log(`[opencli] ${session.surface} container closed (session=${session.session})`);
      if (session.idleTimer) clearTimeout(session.idleTimer);
      automationSessions.delete(leaseKey);
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
    }
  }
  await persistRuntimeState();
});

// Evict identity mappings when tabs are closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  // Same wake-before-recovery hazard as windows.onRemoved.
  await workerReady;
  identity.evictTab(tabId);
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (session.preferredTabId === tabId) {
      if (session.idleTimer) clearTimeout(session.idleTimer);
      automationSessions.delete(leaseKey);
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
      console.log(`[opencli] Session ${session.session} detached from tab ${tabId} (tab closed)`);
    }
  }
  await persistRuntimeState();
});

// ─── Lifecycle events ────────────────────────────────────────────────

let initialized = false;

function initialize(): void {
  if (initialized) return;
  initialized = true;
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 }); // Chrome production minimum: 30 seconds
  executor.registerListeners();
  try {
    const registerFrameTracking = (executor as { registerFrameTracking?: () => void }).registerFrameTracking;
    registerFrameTracking?.();
  } catch {
    // Some focused tests mock only the cdp functions they exercise.
  }
  // Migration cleanup: older versions persisted the registry in
  // chrome.storage.local, where its browser-session-scoped ids go stale after
  // a browser restart (see StoredRegistry). Remove that one legacy key —
  // nothing else in local — so it can never be trusted again. Fire-and-forget:
  // nothing reads the local copy anymore, so ordering does not matter.
  try {
    void chrome.storage?.local?.remove?.(REGISTRY_KEY)?.catch?.(() => {});
  } catch {
    // Best-effort cleanup.
  }
  // Rehydrate context + lease/container state before any event handler that
  // persists is allowed to run (see workerReady). connect() is deliberately
  // outside this promise — it awaits workerReady on its own, so keeping it out
  // avoids a self-wait while still ordering the socket after recovery.
  workerRecovered = false;
  workerReady = (async () => {
    await getCurrentContextId();
    await reconcileTargetLeaseRegistry();
  })().catch((err) => {
    // Never leave workerReady rejected/pending: a wedged gate would freeze
    // every gated handler for the life of the worker.
    console.warn(`[opencli] Startup recovery failed: ${err instanceof Error ? err.message : String(err)}`);
  }).finally(() => {
    workerRecovered = true;
  });
  void workerReady.then(() => connect());
  console.log('[opencli] OpenCLI extension initialized');
}

chrome.runtime.onInstalled.addListener(() => {
  initialize();
});

chrome.runtime.onStartup.addListener(() => {
  initialize();
});

// MV3 service workers can be started by events other than install/startup
// (including unpacked-extension e2e launches). Initialize on every worker load;
// initialize() is idempotent, so lifecycle events remain harmless.
initialize();

chrome.alarms.onAlarm.addListener(async (alarm) => {
  // Idle-lease alarms and keepalive can both fire in a freshly woken worker;
  // gate on recovery so releaseLease never persists an empty snapshot.
  await workerReady;
  if (alarm.name === 'keepalive') void connect();
  const leaseKey = leaseKeyFromAlarmName(alarm.name);
  if (!leaseKey) return;
  if ((activeCommandCounts.get(leaseKey) ?? 0) > 0) {
    // A command is mid-flight (the alarm can fire while a long command runs
    // in a woken worker) — defer; command completion re-arms the idle timer.
    resetWindowIdleTimer(leaseKey);
    return;
  }
  await releaseLease(leaseKey, { idle: true });
});

// ─── Popup status API ───────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'getStatus') {
    void (async () => {
      const contextId = await getCurrentContextId();
      const connected = ws?.readyState === WebSocket.OPEN;
      const extensionVersion = chrome.runtime.getManifest().version;
      const daemonVersion = connected ? await fetchDaemonVersion() : null;
      sendResponse({
        connected,
        reconnecting: reconnectTimer !== null,
        contextId,
        extensionVersion,
        daemonVersion,
      });
    })();
    return true;
  }
  return false;
});

/**
 * Best-effort fetch of the daemon's reported version for the popup status panel.
 * Resolves to null on any failure — the popup degrades to showing connection
 * state without the version label.
 */
async function fetchDaemonVersion(): Promise<string | null> {
  try {
    const res = await fetch(`http://${DAEMON_HOST}:${DAEMON_PORT}/status`, {
      method: 'GET',
      headers: { 'X-OpenCLI': '1' },
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    const body = await res.json() as { daemonVersion?: unknown };
    return typeof body.daemonVersion === 'string' ? body.daemonVersion : null;
  } catch {
    return null;
  }
}

// ─── Command dispatcher ─────────────────────────────────────────────

async function handleCommand(cmd: Command): Promise<Result> {
  if (cmd.deadlineAt != null && cmd.deadlineAt > 0 && cmd.deadlineAt <= Date.now()) {
    return errorResult(cmd.id, new CommandFailure('command_expired', 'Command expired before dispatch.'));
  }
  // Native browser resources do not belong to a page session or idle timer.
  if (cmd.action === 'chrome-describe' || cmd.action === 'chrome-call') {
    try {
      if (cmd.action === 'chrome-describe') return { id: cmd.id, ok: true, data: await describeChrome(cmd.chromeMethod) };
      return await withLeaseMutation(async () => ({ id: cmd.id, ok: true, data: await callChrome(
        cmd.chromeMethod ?? '', cmd.chromeArgs ?? [],
        new Set([...automationSessions.values()].map(s => s.preferredTabId).filter((id): id is number => id !== null)),
        new Set([...interactiveGroupLedger, ...Object.values(ownedContainers).map(c => c.groupId).filter((id): id is number => id !== null)]),
      ) }));
    } catch (error) { return errorResult(cmd.id, error); }
  }
  if (cmd.action === 'sessions') {
    try {
      return await handleListSessions(cmd);
    } catch (error) {
      return errorResult(cmd.id, error);
    }
  }
  const session = getSessionName(cmd.session);
  const surface = getCommandSurface(cmd);
  const leaseKey = getLeaseKey(session, surface);
  if (closingLeases.has(leaseKey)) {
    return errorResult(cmd.id, new CommandFailure('session_busy', 'This session is closing; retry after cleanup finishes.'));
  }
  if (cmd.windowMode === 'foreground' || cmd.windowMode === 'background') {
    setSessionOverride(leaseKey, { windowMode: cmd.windowMode });
  }
  if (surface === 'adapter' && (cmd.siteSession === 'persistent' || cmd.siteSession === 'ephemeral')) {
    setSessionOverride(leaseKey, { lifecycle: cmd.siteSession });
  }
  // Apply custom idle timeout if specified in the command
  if (cmd.idleTimeout != null && cmd.idleTimeout > 0) {
    setSessionOverride(leaseKey, { idleTimeoutMs: cmd.idleTimeout * 1000 });
  }
  // Reset idle timer on every command (window stays alive while active).
  // The in-flight refcount below additionally blocks idle release while a
  // long command is still executing — otherwise a 30s idle timer could tear
  // the tab down mid-command.
  resetWindowIdleTimer(leaseKey);
  activeCommandCounts.set(leaseKey, (activeCommandCounts.get(leaseKey) ?? 0) + 1);
  try {
    switch (cmd.action) {
      case 'exec':
        return await handleExec(cmd, leaseKey);
      case 'navigate':
        return await handleNavigate(cmd, leaseKey);
      case 'tabs':
        return await handleTabs(cmd, leaseKey);
      case 'cookies':
        return await handleCookies(cmd);
      case 'screenshot':
        return await handleScreenshot(cmd, leaseKey);
      case 'close-owned-tab':
      case 'close-window':
        return await handleCloseWindow(cmd, leaseKey);
      case 'cdp':
        return await handleCdp(cmd, leaseKey);
      case 'set-file-input':
        return await handleSetFileInput(cmd, leaseKey);
      case 'insert-text':
        return await handleInsertText(cmd, leaseKey);
      case 'bind':
        return await handleBind(cmd, leaseKey);
      case 'network-capture-start':
        return await handleNetworkCaptureStart(cmd, leaseKey);
      case 'network-capture-read':
        return await handleNetworkCaptureRead(cmd, leaseKey);
      case 'wait-download':
        return await handleWaitDownload(cmd);
      case 'frames':
        return await handleFrames(cmd, leaseKey);
      case 'interact':
        return await handleInteract(cmd, leaseKey);
      default:
        return { id: cmd.id, ok: false, error: `Unknown action: ${cmd.action}` };
    }
  } catch (err) {
    return errorResult(cmd.id, err);
  } finally {
    const remaining = (activeCommandCounts.get(leaseKey) ?? 1) - 1;
    if (remaining <= 0) activeCommandCounts.delete(leaseKey);
    else activeCommandCounts.set(leaseKey, remaining);
    // Grant a fresh idle window measured from command COMPLETION, not start.
    resetWindowIdleTimer(leaseKey);
  }
}

// ─── Action handlers ─────────────────────────────────────────────────

/** Internal blank page used when no user URL is provided. */
const BLANK_PAGE = 'about:blank';

/** Check if a URL can be attached via CDP — only allow http(s) and blank pages. */
function isDebuggableUrl(url?: string): boolean {
  if (!url) return true;  // empty/undefined = tab still loading, allow it
  return url.startsWith('http://') || url.startsWith('https://') || url === 'about:blank' || url.startsWith('data:');
}

/** Check if a URL is safe for user-facing navigation (http/https only). */
function isSafeNavigationUrl(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://');
}

/** Minimal URL normalization for same-page comparison: root slash + default port only. */
function normalizeUrlForComparison(url?: string): string {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === 'https:' && parsed.port === '443') || (parsed.protocol === 'http:' && parsed.port === '80')) {
      parsed.port = '';
    }
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

function isTargetUrl(currentUrl: string | undefined, targetUrl: string): boolean {
  return normalizeUrlForComparison(currentUrl) === normalizeUrlForComparison(targetUrl);
}

function getUrlOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Codex claimTab is fail-closed: tabId + title + url snapshot. After bind we
 * allow same-origin navigation (the agent may click around) but refuse a
 * recycled tab id that now points at a different origin.
 */
function boundIdentityMatches(tab: chrome.tabs.Tab, snap: BoundTabIdentity): boolean {
  if (typeof tab.id === 'number' && tab.id !== snap.tabId) return false;
  const liveOrigin = getUrlOrigin(tab.url) ?? '';
  if (!snap.origin) return true;
  if (!liveOrigin) return true;
  return liveOrigin === snap.origin;
}

function assertBoundTabIdentity(leaseKey: string, session: TargetLease, tab: chrome.tabs.Tab): void {
  if (!session.owned && session.bindIdentity && !boundIdentityMatches(tab, session.bindIdentity)) {
    automationSessions.delete(leaseKey);
    void persistRuntimeState();
    throw new CommandFailure(
      'bind_identity_mismatch',
      `Bound tab for session "${session.session}" no longer matches the snapshot taken at bind (${session.bindIdentity.origin}).`,
      'Focus the original tab and run "opencli browser bind" again.',
    );
  }
}

function enumerateCrossOriginFrames(tree: any): Array<{ index: number; frameId: string; url: string; name: string }> {
  const frames: Array<{ index: number; frameId: string; url: string; name: string }> = [];

  function collect(node: any, accessibleOrigin: string | null) {
    for (const child of (node.childFrames || [])) {
      const frame = child.frame;
      const frameUrl = frame.url || frame.unreachableUrl || '';
      const frameOrigin = getUrlOrigin(frameUrl);

      // Mirror dom-snapshot's [F#] rules:
      // - same-origin frames expand inline and do not get an [F#] slot
      // - cross-origin / blocked frames get one slot and stop recursion there
      if (accessibleOrigin && frameOrigin && frameOrigin === accessibleOrigin) {
        collect(child, frameOrigin);
        continue;
      }

      frames.push({
        index: frames.length,
        frameId: frame.id,
        url: frameUrl,
        name: frame.name || '',
      });
    }
  }

  const rootFrame = tree?.frameTree?.frame;
  const rootUrl = rootFrame?.url || rootFrame?.unreachableUrl || '';
  collect(tree.frameTree, getUrlOrigin(rootUrl));
  return frames;
}

function setLeaseSession(
  leaseKey: string,
  session: Omit<TargetLease, 'idleTimer' | 'idleDeadlineAt' | 'contextId' | 'ownership' | 'lifecycle' | 'windowRole'>,
): void {
  if (session.preferredTabId !== null && closingTabs.has(session.preferredTabId)) {
    throw new CommandFailure('session_busy', 'This tab is closing; wait for cleanup to finish.');
  }
  const existing = automationSessions.get(leaseKey);
  if (existing?.idleTimer) clearTimeout(existing.idleTimer);
  const timeout = getIdleTimeout(leaseKey);
  automationSessions.set(leaseKey, {
    ...makeSession(leaseKey, session),
    idleTimer: null,
    idleDeadlineAt: timeout <= 0 ? 0 : Date.now() + timeout,
    lastActivityAt: Date.now(),
  });
  void persistRuntimeState();
}

/**
 * Resolve tabId from command's page (targetId).
 * Returns undefined if no page identity is provided.
 */
async function resolveCommandTabId(cmd: Command): Promise<number | undefined> {
  if (cmd.page) return identity.resolveTabId(cmd.page);
  return undefined;
}

type ResolvedTab = { tabId: number; tab: chrome.tabs.Tab | null };

/**
 * Resolve target tab for the session lease, returning both the tabId and
 * the Tab object (when available) so callers can skip a redundant chrome.tabs.get().
 */
async function resolveTab(tabId: number | undefined, leaseKey: string, initialUrl?: string, cmd?: Command): Promise<ResolvedTab> {
  const existingSession = automationSessions.get(leaseKey);
  // Even when an explicit tabId is provided, validate it is still debuggable.
  if (tabId !== undefined) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const session = existingSession;
      const matchesSession = session
        ? (session.preferredTabId !== null ? session.preferredTabId === tabId : tab.windowId === session.windowId)
        : false;
      if (isDebuggableUrl(tab.url) && matchesSession) {
        if (session) assertBoundTabIdentity(leaseKey, session, tab);
        return { tabId, tab };
      }
      if (session && !session.owned) {
        throw new CommandFailure(
          matchesSession ? 'bound_tab_not_debuggable' : 'bound_tab_mismatch',
          matchesSession
            ? `Bound tab for session "${session.session}" is not debuggable (${tab.url ?? 'unknown URL'}).`
            : `Target tab is not the tab bound to session "${session.session}".`,
          'Run "opencli browser bind" again on a debuggable http(s) tab.',
        );
      }
      if (session && !matchesSession && session.preferredTabId === null && isDebuggableUrl(tab.url)) {
        // Tab drifted to another window but content is still valid.
        // Try to move it back instead of abandoning it.
        console.warn(`[opencli] Tab ${tabId} drifted to window ${tab.windowId}, moving back to ${session.windowId}`);
        try {
          await chrome.tabs.move(tabId, { windowId: session.windowId, index: -1 });
          const moved = await chrome.tabs.get(tabId);
          if (moved.windowId === session.windowId && isDebuggableUrl(moved.url)) {
            return { tabId, tab: moved };
          }
        } catch (moveErr) {
          console.warn(`[opencli] Failed to move tab back: ${moveErr}`);
        }
      } else if (!isDebuggableUrl(tab.url)) {
        console.warn(`[opencli] Tab ${tabId} URL is not debuggable (${tab.url}), re-resolving`);
      }
    } catch (err) {
      if (err instanceof CommandFailure) throw err;
      if (existingSession && !existingSession.owned) {
        automationSessions.delete(leaseKey);
        throw new CommandFailure(
          'bound_tab_gone',
          `Bound tab for session "${existingSession.session}" no longer exists.`,
          'Run "opencli browser bind" again, then retry the command.',
        );
      }
      console.warn(`[opencli] Tab ${tabId} no longer exists, re-resolving`);
    }
  }

  const existingPreferredTabId = existingSession?.preferredTabId ?? null;
  if (existingSession && existingPreferredTabId !== null) {
    const session = existingSession;
    try {
      const preferredTab = await chrome.tabs.get(existingPreferredTabId);
      if (isDebuggableUrl(preferredTab.url)) {
        assertBoundTabIdentity(leaseKey, session, preferredTab);
        return { tabId: preferredTab.id!, tab: preferredTab };
      }
      if (!session.owned) {
        throw new CommandFailure(
          'bound_tab_not_debuggable',
          `Bound tab for session "${session.session}" is not debuggable (${preferredTab.url ?? 'unknown URL'}).`,
          'Switch the tab to an http(s) page or run "opencli browser bind" on another tab.',
        );
      }
    } catch (err) {
      if (err instanceof CommandFailure) throw err;
      await removeLeaseSession(leaseKey);
      if (!session.owned) {
        throw new CommandFailure(
          'bound_tab_gone',
          `Bound tab for session "${session.session}" no longer exists.`,
          'Run "opencli browser bind" again, then retry the command.',
        );
      }
      return createOwnedTabLease(leaseKey, initialUrl, undefined, cmd);
    }
  }

  if (!existingSession || (existingSession.owned && existingSession.preferredTabId === null)) {
    return createOwnedTabLease(leaseKey, initialUrl, undefined, cmd);
  }

  // A non-debuggable preferred tab cannot authorize a neighboring page.
  // The replacement must itself become the preferred target of this lease.
  if (!existingSession.owned) throw new CommandFailure('bound_tab_gone', 'The bound tab is unavailable. Bind the session again.');
  return createOwnedTabLease(leaseKey, initialUrl, existingSession, cmd);
}

/** Build a page-scoped success result with targetId resolved from tabId */
async function pageScopedResult(id: string, tabId: number, data?: unknown): Promise<Result> {
  try {
    return { id, ok: true, data, page: await identity.resolveTargetId(tabId) };
  } catch {
    // The handler already ran. A missing target here cannot authorize replay.
    throw new CommandFailure('command_result_unknown', 'The page identity was lost after dispatch.',
      'Verify the action in Chrome before retrying.');
  }
}

/** Convenience wrapper returning just the tabId (used by most handlers) */
async function resolveTabId(tabId: number | undefined, leaseKey: string, initialUrl?: string, cmd?: Command): Promise<number> {
  const resolved = await resolveTab(tabId, leaseKey, initialUrl, cmd);
  return resolved.tabId;
}

async function resolvePageTabId(cmd: Command, leaseKey: string): Promise<number> {
  return resolveTabId(await resolveCommandTabId(cmd), leaseKey, undefined, cmd);
}

async function listAutomationTabs(leaseKey: string): Promise<chrome.tabs.Tab[]> {
  const session = automationSessions.get(leaseKey);
  if (!session) return [];
  if (session.preferredTabId !== null) {
    try {
      return [await chrome.tabs.get(session.preferredTabId)];
    } catch {
      automationSessions.delete(leaseKey);
      return [];
    }
  }
  try {
    return await chrome.tabs.query({ windowId: session.windowId });
  } catch {
    automationSessions.delete(leaseKey);
    return [];
  }
}

async function listAutomationWebTabs(leaseKey: string): Promise<chrome.tabs.Tab[]> {
  const tabs = await listAutomationTabs(leaseKey);
  return tabs.filter((tab) => isDebuggableUrl(tab.url));
}

/**
 * Derive the per-command CDP deadline from the command's absolute deadline
 * (preferred — remaining budget absorbs service-worker wake and queueing
 * latency) or the legacy duration field. Undercut by 5s so this (more
 * specific) error reaches the CLI before the daemon's generic timer fires.
 * Returns undefined when the command carries neither — callers fall back to
 * the executor's default deadline.
 */
function commandBudgetMs(cmd: Command): number | undefined {
  if (typeof cmd.deadlineAt === 'number' && cmd.deadlineAt > 0) {
    const remaining = cmd.deadlineAt - Date.now();
    if (remaining <= 0) throw new CommandFailure('command_expired', 'Command expired before dispatch.');
    // Reserve reply time without extending a short absolute deadline.
    return Math.max(1, remaining - Math.min(5_000, Math.floor(remaining / 5)));
  }
  if (typeof cmd.timeout === 'number' && cmd.timeout > 0) {
    return Math.max(10_000, cmd.timeout * 1000 - 5_000);
  }
  return undefined;
}

/**
 * Map an executor error to a machine-readable code so the CLI can decide
 * retry safety without regex-matching message text:
 * - `attach_failed` / `tab_gone`: failed BEFORE any page code ran — a new
 *   logical attempt is safe;
 * - `target_navigated`: the document changed under the command — the page
 *   layer decides whether to settle-retry;
 * - `detached_mid_command` / `cdp_timeout`: died MID-execution — the outcome
 *   is unknown, a blind re-run could double-apply a write.
 */
function classifyExtensionError(message: string): string | undefined {
  if (/Inspected target navigated|Target closed/.test(message)) return 'target_navigated';
  if (/Detached while handling command/.test(message)) return 'detached_mid_command';
  if (/CDP command .* timed out/.test(message)) return 'cdp_timeout';
  if (/attach failed|Debugger is not attached/.test(message)) return 'attach_failed';
  if (/No tab with id|no longer exists|No window with id/.test(message)) return 'tab_gone';
  return undefined;
}

function errorResult(id: string, err: unknown): Result {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof CommandFailure || err instanceof ChromeApiError) {
    return { id, ok: false, error: message, errorCode: err.code, ...(err.hint ? { errorHint: err.hint } : {}) };
  }
  const errorCode = classifyExtensionError(message);
  return { id, ok: false, error: message, ...(errorCode ? { errorCode } : {}) };
}

// Recheck the live debugger target instead of the identity cache. Never fall
// back to another tab or create a lease while recovering a detached setup.
async function settleAfterNavigation(cmd: Command, leaseKey: string, tabId: number, code: string): Promise<Result> {
  const session = automationSessions.get(leaseKey);
  const matchesLease = (tab: chrome.tabs.Tab) => {
    if (!session || automationSessions.get(leaseKey) !== session || tab.windowId !== session.windowId
      || !isDebuggableUrl(tab.url) || (session.preferredTabId !== null && session.preferredTabId !== tabId)) return false;
    assertBoundTabIdentity(leaseKey, session, tab);
    return true;
  };
  const initial = await chrome.tabs.get(tabId);
  if (!matchesLease(initial) || initial.pendingUrl) throw new CommandFailure('stale_page', 'Navigation target is no longer available.');
  const url = initial.url;
  const run = () => executor.evaluateAsync(tabId, code, getSurfaceFromKey(leaseKey) === 'browser', commandBudgetMs(cmd));
  let cancellation: Result | undefined;
  const onDetach = (source: chrome.debugger.Debuggee, reason: string) => {
    if (reason === 'canceled_by_user' && (source.tabId === tabId || source.targetId === cmd.page)) {
      cancellation = { id: cmd.id, ok: false, errorCode: 'detached_mid_command', error: 'Debugger cancelled by the user.' };
    }
  };
  const stillCurrent = async () => {
    const [tab, targets] = await Promise.all([chrome.tabs.get(tabId), chrome.debugger.getTargets()]);
    if (cancellation || !url || tab.url !== url || tab.pendingUrl || !matchesLease(tab)
      || (cmd.deadlineAt != null && Date.now() >= cmd.deadlineAt)) return false;
    return targets.some(t => t.type === 'page' && t.tabId === tabId && t.id === cmd.page);
  };
  chrome.debugger.onDetach.addListener(onDetach);
  try {
    const data = await run();
    return cancellation ?? pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    // Cancellation takes precedence even if Chrome also reports a redirect.
    if (cancellation) return cancellation;
    const failure = errorResult(cmd.id, err);
    if (failure.errorCode !== 'detached_mid_command') return failure;
    try {
      if (!await stillCurrent()) return cancellation ?? failure;
      const data = await run();
      if (await stillCurrent()) return { id: cmd.id, ok: true, data, page: cmd.page };
    } catch {
      // Keep the original non-retryable outcome. A fresh transport or page
      // retry here could mask a lost target or turn this into an unbounded loop.
    }
    return cancellation ?? failure;
  } finally {
    chrome.debugger.onDetach.removeListener(onDetach);
  }
}

async function handleExec(cmd: Command, leaseKey: string): Promise<Result> {
  if (!cmd.code) return { id: cmd.id, ok: false, error: 'Missing code' };
  try {
    const cmdTabId = await resolveCommandTabId(cmd);
    if (cmd.navigationSettle === true) {
      if (cmdTabId === undefined || cmd.frameIndex != null) throw new CommandFailure('stale_page', 'Expected the navigation target.');
      return await settleAfterNavigation(cmd, leaseKey, cmdTabId, cmd.code);
    }
    const tabId = await resolveTabId(cmdTabId, leaseKey, undefined, cmd);
    const aggressive = getSurfaceFromKey(leaseKey) === 'browser';
    if (cmd.frameIndex != null) {
      const tree = await executor.getFrameTree(tabId);
      const frames = await withFrameTargets(tabId, tree, enumerateCrossOriginFrames(tree));
      if (cmd.frameIndex < 0 || cmd.frameIndex >= frames.length) {
        return { id: cmd.id, ok: false, error: `Frame index ${cmd.frameIndex} out of range (${frames.length} cross-origin frames available)` };
      }
      const data = await executor.evaluateInFrame(tabId, cmd.code, frames[cmd.frameIndex].frameId, aggressive, commandBudgetMs(cmd));
      return pageScopedResult(cmd.id, tabId, data);
    }
    const data = await executor.evaluateAsync(tabId, cmd.code, aggressive, commandBudgetMs(cmd));
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

async function handleFrames(cmd: Command, leaseKey: string): Promise<Result> {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const tree = await executor.getFrameTree(tabId);
    const frames = await withFrameTargets(tabId, tree, enumerateCrossOriginFrames(tree));
    return { id: cmd.id, ok: true, data: frames };
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

const INTERNAL_NON_FRAME_URL_RE = /^(?:devtools|chrome|chrome-extension|chrome-untrusted|edge):/i;

function collectFrameTreeIds(node: any, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (typeof node.frame?.id === 'string' && node.frame.id) {
    out.add(node.frame.id);
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      collectFrameTreeIds(child, out);
    }
  }
}

/**
 * Append out-of-process frame targets (OOPIF) that the page target's
 * Page.getFrameTree cannot see: that tree is built from LocalFrames only, and
 * a cross-process child frame is a RemoteFrame in the parent renderer, so it
 * never appears as childFrames. Appending keeps every existing index stable;
 * appended entries are sorted by target id so ordering is deterministic
 * across calls. See issue #2223.
 */
async function withFrameTargets(
  tabId: number,
  tree: any,
  frames: Array<{ index: number; frameId: string; url: string; name: string }>,
): Promise<Array<{ index: number; frameId: string; url: string; name: string }>> {
  const oopif = typeof executor.getIframeTargets === 'function'
    ? await executor.getIframeTargets(tabId).catch(() => [])
    : [];
  const known = new Set(frames.map((frame) => frame.frameId));
  collectFrameTreeIds(tree?.frameTree, known);
  const rootUrl = typeof tree?.frameTree?.frame?.url === 'string' ? tree.frameTree.frame.url : '';
  const merged = [...frames];
  for (const target of [...oopif].sort((a, b) => a.targetId.localeCompare(b.targetId))) {
    if (known.has(target.targetId)) continue;
    if (INTERNAL_NON_FRAME_URL_RE.test(target.url)) continue;
    if (rootUrl && target.url === rootUrl) continue;
    merged.push({ index: merged.length, frameId: target.targetId, url: target.url, name: target.name });
  }
  return merged;
}

function preferOwnedTab(leaseKey: string, tabId: number): void {
  const session = automationSessions.get(leaseKey);
  if (!session?.owned) return;
  setLeaseSession(leaseKey, {
    session: session.session,
    surface: session.surface,
    kind: session.kind,
    windowId: session.windowId,
    owned: true,
    preferredTabId: tabId,
  });
}

async function handleNavigate(cmd: Command, leaseKey: string): Promise<Result> {
  if (!cmd.url) return { id: cmd.id, ok: false, error: 'Missing url' };
  if (!isSafeNavigationUrl(cmd.url)) {
    return { id: cmd.id, ok: false, error: 'Blocked URL scheme -- only http:// and https:// are allowed' };
  }
  // Acquire a blank lease first: this handler alone starts the navigation.
  // Passing cmd.url into lease creation issues the same request twice while
  // the first load is pending, which Chromium can reject (#2487).
  const cmdTabId = await resolveCommandTabId(cmd);
  const resolved = await resolveTab(cmdTabId, leaseKey, undefined, cmd);
  const tabId = resolved.tabId;

  const beforeTab = resolved.tab ?? await chrome.tabs.get(tabId);
  const beforeNormalized = normalizeUrlForComparison(beforeTab.url);
  const targetUrl = cmd.url;

  // Fast-path: tab is already at the target URL and fully loaded.
  if (beforeTab.status === 'complete' && isTargetUrl(beforeTab.url, targetUrl)) {
    return pageScopedResult(cmd.id, tabId, { title: beforeTab.title, url: beforeTab.url, timedOut: false });
  }

  // Detach any existing debugger before top-level navigation unless network
  // capture is already armed on this tab. Otherwise we would clear the capture
  // state right before the page load we are trying to observe.
  // Some sites (observed on creator.xiaohongshu.com flows) can invalidate the
  // current inspected target during navigation, which leaves a stale CDP attach
  // state and causes the next Runtime.evaluate to fail with
  // "Inspected target navigated or closed". Resetting here forces a clean
  // re-attach after navigation when capture is not active.
  if (!executor.hasActiveNetworkCapture(tabId)) {
    await executor.detach(tabId);
  }

  await chromeMutation('tabs.update', () => chrome.tabs.update(tabId, { url: targetUrl }), cmd);

  // Wait until navigation completes. Resolve when status is 'complete' AND either:
  // - the URL matches the target (handles same-URL / canonicalized navigations), OR
  // - the URL differs from the pre-navigation URL (handles redirects).
  let timedOut = false;
  await new Promise<void>((resolve) => {
    let settled = false;
    let checkTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      if (checkTimer) clearTimeout(checkTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      resolve();
    };

    const isNavigationDone = (url: string | undefined): boolean => {
      return isTargetUrl(url, targetUrl) || normalizeUrlForComparison(url) !== beforeNormalized;
    };

    const listener = (id: number, info: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => {
      if (id !== tabId) return;
      if (info.status === 'complete' && isNavigationDone(tab.url ?? info.url)) {
        finish();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);

    // Also check if the tab already navigated (e.g. instant cache hit)
    checkTimer = setTimeout(async () => {
      try {
        const currentTab = await chrome.tabs.get(tabId);
        if (currentTab.status === 'complete' && isNavigationDone(currentTab.url)) {
          finish();
        }
      } catch { /* tab gone */ }
    }, 100);

    // Timeout fallback with warning
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      console.warn(`[opencli] Navigate to ${targetUrl} timed out after 15s`);
      finish();
    }, 15000);
  });

  let tab = await chrome.tabs.get(tabId);

  // Post-navigation drift detection: if the tab moved to another window
  // during navigation (e.g. a tab-management extension regrouped it),
  // try to move it back to maintain session isolation.
  const postNavigationSession = automationSessions.get(leaseKey);
  if (postNavigationSession && tab.windowId !== postNavigationSession.windowId) {
    console.warn(`[opencli] Tab ${tabId} drifted to window ${tab.windowId} during navigation, moving back to ${postNavigationSession.windowId}`);
    try {
      await chrome.tabs.move(tabId, { windowId: postNavigationSession.windowId, index: -1 });
      tab = await chrome.tabs.get(tabId);
    } catch (moveErr) {
      console.warn(`[opencli] Failed to recover drifted tab: ${moveErr}`);
    }
  }

  if (postNavigationSession && !postNavigationSession.owned && postNavigationSession.bindIdentity && tab.id !== undefined) {
    postNavigationSession.bindIdentity = {
      tabId: tab.id,
      url: tab.url ?? '',
      title: tab.title ?? '',
      origin: getUrlOrigin(tab.url) ?? '',
    };
    void persistRuntimeState();
  }

  return pageScopedResult(cmd.id, tabId, { title: tab.title, url: tab.url, timedOut });
}

async function handleTabs(cmd: Command, leaseKey: string): Promise<Result> {
  const session = automationSessions.get(leaseKey);
  if (session && !session.owned && cmd.op !== 'list') {
    return {
      id: cmd.id,
      ok: false,
      errorCode: 'bound_tab_mutation_blocked',
      error: `Session "${session.session}" is bound to a user tab; tab new/select/close requires an owned OpenCLI session.`,
      errorHint: 'Unbind the session first, or use a different session for owned OpenCLI tabs.',
    };
  }
  switch (cmd.op) {
    case 'list': {
      const tabs = await listAutomationWebTabs(leaseKey);
      const data = await Promise.all(tabs.map(async (t, i) => {
        let page: string | undefined;
        try { page = t.id ? await identity.resolveTargetId(t.id) : undefined; } catch { /* skip */ }
        return { index: i, page, url: t.url, title: t.title, active: t.active };
      }));
      return { id: cmd.id, ok: true, data };
    }
    case 'new':
    case 'new-fresh': {
      if (cmd.url && !isSafeNavigationUrl(cmd.url)) {
        return { id: cmd.id, ok: false, error: 'Blocked URL scheme -- only http:// and https:// are allowed' };
      }
      const created = await createOwnedTabLease(leaseKey, cmd.url, session, cmd);
      return pageScopedResult(cmd.id, created.tabId, { url: created.tab?.url });
    }
    case 'close': {
      if (cmd.index !== undefined) {
        const tabs = await listAutomationWebTabs(leaseKey);
        const target = tabs[cmd.index];
        if (!target?.id) return { id: cmd.id, ok: false, error: `Tab index ${cmd.index} not found` };
        const closedPage = await identity.resolveTargetId(target.id).catch(() => undefined);
        const currentSession = automationSessions.get(leaseKey);
        if (currentSession?.preferredTabId === target.id) {
          await releaseLease(leaseKey);
        } else {
          await safeDetach(target.id);
          await chrome.tabs.remove(target.id);
        }
        return { id: cmd.id, ok: true, data: { closed: closedPage } };
      }
      if (cmd.page !== undefined && session?.owned) {
        let tabId: number | undefined;
        try {
          tabId = await resolveCommandTabId(cmd);
        } catch {
          return { id: cmd.id, ok: false, error: `Page no longer exists` };
        }
        if (tabId === undefined) {
          return { id: cmd.id, ok: false, error: `Page no longer exists` };
        }
        let tab: chrome.tabs.Tab;
        try {
          tab = await chrome.tabs.get(tabId);
        } catch {
          return { id: cmd.id, ok: false, error: `Page no longer exists` };
        }
        if (tab.windowId !== session.windowId) {
          return { id: cmd.id, ok: false, error: `Page is not in the automation container` };
        }
        const closedPage = await identity.resolveTargetId(tabId).catch(() => undefined);
        if (session.preferredTabId === tabId) {
          await releaseLease(leaseKey);
        } else {
          await safeDetach(tabId);
          await chrome.tabs.remove(tabId);
        }
        return { id: cmd.id, ok: true, data: { closed: closedPage } };
      }
      const tabId = await resolvePageTabId(cmd, leaseKey);
      const closedPage = await identity.resolveTargetId(tabId).catch(() => undefined);
      const currentSession = automationSessions.get(leaseKey);
      if (currentSession?.preferredTabId === tabId) {
        await releaseLease(leaseKey);
      } else {
        await safeDetach(tabId);
        await chrome.tabs.remove(tabId);
      }
      return { id: cmd.id, ok: true, data: { closed: closedPage } };
    }
    case 'select': {
      if (cmd.index === undefined && cmd.page === undefined)
        return { id: cmd.id, ok: false, error: 'Missing index or page' };
      const cmdTabId = await resolveCommandTabId(cmd);
      if (cmdTabId !== undefined) {
        const session = automationSessions.get(leaseKey);
        let tab: chrome.tabs.Tab;
        try {
          tab = await chrome.tabs.get(cmdTabId);
        } catch {
          return { id: cmd.id, ok: false, error: `Page no longer exists` };
        }
        if (!session || tab.windowId !== session.windowId) {
          return { id: cmd.id, ok: false, error: `Page is not in the automation container` };
        }
        await chrome.tabs.update(cmdTabId, { active: true });
        preferOwnedTab(leaseKey, cmdTabId);
        return pageScopedResult(cmd.id, cmdTabId, { selected: true });
      }
      const tabs = await listAutomationWebTabs(leaseKey);
      const target = tabs[cmd.index!];
      if (!target?.id) return { id: cmd.id, ok: false, error: `Tab index ${cmd.index} not found` };
      await chrome.tabs.update(target.id, { active: true });
      preferOwnedTab(leaseKey, target.id);
      return pageScopedResult(cmd.id, target.id, { selected: true });
    }
    default:
      return { id: cmd.id, ok: false, error: `Unknown tabs op: ${cmd.op}` };
  }
}

async function handleCookies(cmd: Command): Promise<Result> {
  if (!cmd.domain && !cmd.url) {
    return { id: cmd.id, ok: false, error: 'Cookie scope required: provide domain or url to avoid dumping all cookies' };
  }
  const details: chrome.cookies.GetAllDetails = {};
  if (cmd.domain) details.domain = cmd.domain;
  if (cmd.url) details.url = cmd.url;
  const cookies = await chrome.cookies.getAll(details);
  const data = cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    expirationDate: c.expirationDate,
  }));
  return { id: cmd.id, ok: true, data };
}

async function handleScreenshot(cmd: Command, leaseKey: string): Promise<Result> {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const data = await executor.screenshot(tabId, {
      format: cmd.format,
      quality: cmd.quality,
      fullPage: cmd.fullPage,
      width: cmd.width,
      height: cmd.height,
    });
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

/** CDP methods permitted via the 'cdp' passthrough action. */
const CDP_ALLOWLIST = new Set([
  // Agent DOM context
  'Accessibility.enable',
  'Accessibility.getFullAXTree',
  'DOM.enable',
  'DOM.getDocument',
  'DOM.getBoxModel',
  'DOM.getContentQuads',
  'DOM.focus',
  'DOM.querySelector',
  'DOM.querySelectorAll',
  'DOM.scrollIntoViewIfNeeded',
  'DOMSnapshot.captureSnapshot',
  // Native input events
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  // Page metrics & screenshots
  'Page.getLayoutMetrics',
  'Page.captureScreenshot',
  'Page.getFrameTree',
  'Page.handleJavaScriptDialog',
  // Runtime.enable needed for CDP attach setup (Runtime.evaluate goes through 'exec' action)
  'Runtime.enable',
  // Emulation (used by screenshot full-page)
  'Emulation.setDeviceMetricsOverride',
  'Emulation.clearDeviceMetricsOverride',
]);

async function handleCdp(cmd: Command, leaseKey: string): Promise<Result> {
  if (!cmd.cdpMethod) return { id: cmd.id, ok: false, error: 'Missing cdpMethod' };
  if (!CDP_ALLOWLIST.has(cmd.cdpMethod)) {
    return { id: cmd.id, ok: false, error: `CDP method not permitted: ${cmd.cdpMethod}` };
  }
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const aggressive = getSurfaceFromKey(leaseKey) === 'browser';
    await executor.ensureAttached(tabId, aggressive);
    const params = cmd.cdpParams ?? {};
    const routeFrameId = typeof params.frameId === 'string' && params.sessionId === 'target'
      ? params.frameId
      : undefined;
    const routeTargetUrl = typeof params.targetUrl === 'string' ? params.targetUrl : undefined;
    const data = routeFrameId
      ? await executor.sendCommandInFrameTarget(tabId, routeFrameId, cmd.cdpMethod, stripOpenCliFrameRoutingParams(params, true), aggressive, commandBudgetMs(cmd) ?? 30_000, routeTargetUrl)
      : await executor.sendDebuggerCommand(
        { tabId },
        cmd.cdpMethod,
        stripOpenCliFrameRoutingParams(params, false),
        commandBudgetMs(cmd),
      );
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

function stripOpenCliFrameRoutingParams(params: Record<string, unknown>, stripFrameId: boolean): Record<string, unknown> {
  const { sessionId, frameId, targetUrl, ...rest } = params;
  if (!stripFrameId && frameId !== undefined) return { ...rest, frameId };
  return rest;
}

async function handleListSessions(cmd: Command): Promise<Result> {
  await workerReady;
  const entries = await Promise.all([...automationSessions.values()].map(async (lease) => {
    const rawTabs: chrome.tabs.Tab[] = [];
    if (lease.preferredTabId !== null) {
      try {
        rawTabs.push(await chrome.tabs.get(lease.preferredTabId));
      } catch {
        // Tab no longer exists; surface empty tab list cleanly.
      }
    } else {
      try {
        const winTabs = await chrome.tabs.query({ windowId: lease.windowId });
        rawTabs.push(...winTabs.filter((t) => isDebuggableUrl(t.url)));
      } catch {
        // Window gone.
      }
    }
    const tabs = await Promise.all(rawTabs.map(async (tab) => {
      let page: string | undefined;
      if (tab.id !== undefined) {
        try { page = await identity.resolveTargetId(tab.id); } catch { /* skip */ }
      }
      return {
        ...(page ? { page } : {}),
        ...(tab.url !== undefined ? { url: tab.url } : {}),
        ...(tab.title !== undefined ? { title: tab.title } : {}),
        active: !!tab.active,
      };
    }));
    return {
      session: lease.session,
      surface: lease.surface,
      kind: lease.kind,
      ownership: lease.ownership,
      lifecycle: lease.lifecycle,
      windowRole: lease.windowRole,
      contextId: lease.contextId,
      windowId: lease.windowId,
      tabs,
      lastActivityAt: lease.lastActivityAt ?? null,
      idleDeadlineAt: lease.idleDeadlineAt > 0 ? lease.idleDeadlineAt : null,
    };
  }));
  entries.sort((a, b) => a.surface.localeCompare(b.surface) || a.session.localeCompare(b.session));
  return { id: cmd.id, ok: true, data: { sessions: entries } };
}

async function handleCloseWindow(cmd: Command, leaseKey: string): Promise<Result> {
  if (cmd.action === 'close-owned-tab') {
    return withLeaseMutation(async () => {
      if ((activeCommandCounts.get(leaseKey) ?? 0) > 1) {
        throw new CommandFailure('session_busy', 'Cannot close a tab while another command is using this session.');
      }
      closingLeases.add(leaseKey);
      let closingTabId: number | undefined;
      try {
        const session = automationSessions.get(leaseKey);
        if (!session?.owned) {
          await releaseLeaseUnlocked(leaseKey);
          return { id: cmd.id, ok: true, data: { closed: true, session: getSessionFromKey(leaseKey), tabCleanup: 'no-owned-tab' } };
        }
        const tabId = session.preferredTabId;
        if (tabId === null) {
          throw new CommandFailure('owned_tab_identity_missing', 'Cannot close an owned lease without a tab identity.');
        }
        if ([...automationSessions.entries()].some(([key, lease]) => key !== leaseKey && lease.preferredTabId === tabId)) {
          throw new CommandFailure('session_busy', 'Another session also uses this tab; release that session before closing it.');
        }
        closingTabId = tabId;
        closingTabs.add(tabId);
        // Only touch the lease's tab, even if the user added pages to its window.
        // Ungroup first so Chrome does not save the closing automation group.
        const tab = await chrome.tabs.get(tabId);
        if (tab.pendingUrl || !hasOwnedPlacement(tab, session.windowId, getOwnedWindowRole(leaseKey))) {
          throw new CommandFailure('owned_tab_identity_missing', 'The leased tab moved or is navigating. It was left open.',
            'Check the tab in Chrome before retrying cleanup.');
        }
        if (tabGroupsAvailable && tab.groupId !== undefined && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
          await chrome.tabs.ungroup(tabId);
        }
        await safeDetach(tabId);
        // Do not evict identity or forget ownership if Chrome rejects removal:
        // the caller must be able to retry cleanup without repeating the site action.
        await chrome.tabs.remove(tabId);
        identity.evictTab(tabId);
        await removeLeaseSession(leaseKey);
        return { id: cmd.id, ok: true, data: { closed: true, session: session.session, tabCleanup: 'closed-owned-tab' } };
      } finally {
        closingLeases.delete(leaseKey);
        if (closingTabId !== undefined) closingTabs.delete(closingTabId);
      }
    });
  }
  const sessionName = automationSessions.get(leaseKey)?.session ?? getSessionFromKey(leaseKey);
  await releaseLease(leaseKey);
  return { id: cmd.id, ok: true, data: { closed: true, session: sessionName } };
}

async function handleSetFileInput(cmd: Command, leaseKey: string): Promise<Result> {
  if (!cmd.files || !Array.isArray(cmd.files) || cmd.files.length === 0) {
    return { id: cmd.id, ok: false, error: 'Missing or empty files array' };
  }
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    await executor.setFileInputFiles(tabId, cmd.files, cmd.selector, commandBudgetMs(cmd));
    return pageScopedResult(cmd.id, tabId, { count: cmd.files.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Some Chromium versions accept intercepted chooser uploads without file URL
    // access. Diagnose a denial only after the actual upload failed, without replay.
    if (message === 'Not allowed' || /"message"\s*:\s*"Not allowed"/.test(message)) {
      const allowed = await chrome.extension?.isAllowedFileSchemeAccess?.().catch(() => undefined);
      if (allowed === false) {
        return errorResult(cmd.id, new CommandFailure(
          'file_access_denied',
          'Not allowed: Chrome denied file selection and file URL access is disabled.',
          'If you trust this extension with local files, open chrome://extensions, choose OpenCLI → Details and enable "Allow access to file URLs".',
        ));
      }
    }
    return errorResult(cmd.id, err);
  }
}

async function handleInsertText(cmd: Command, leaseKey: string): Promise<Result> {
  if (typeof cmd.text !== 'string') {
    return { id: cmd.id, ok: false, error: 'Missing text payload' };
  }
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    await executor.insertText(tabId, cmd.text, commandBudgetMs(cmd));
    return pageScopedResult(cmd.id, tabId, { inserted: true });
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

async function handleNetworkCaptureStart(cmd: Command, leaseKey: string): Promise<Result> {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    await executor.startNetworkCapture(tabId, cmd.pattern);
    return pageScopedResult(cmd.id, tabId, { started: true });
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

async function handleNetworkCaptureRead(cmd: Command, leaseKey: string): Promise<Result> {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const data = await executor.readNetworkCapture(tabId, cmd.retainIncomplete === true);
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

async function handleWaitDownload(cmd: Command): Promise<Result> {
  try {
    const data = await executor.waitForDownload(cmd.pattern ?? '', cmd.timeoutMs ?? 30000);
    return { id: cmd.id, ok: true, data };
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

async function releaseLease(leaseKey: string, { idle = false } = {}): Promise<void> {
  const original = automationSessions.get(leaseKey);
  const deadline = original?.idleDeadlineAt;
  await withLeaseMutation(async () => {
    // Do not let a queued idle cleanup tear down a replacement lease.
    if (automationSessions.get(leaseKey) !== original) return;
    const active = activeCommandCounts.get(leaseKey) ?? 0;
    if (idle && (active > 0 || original?.idleDeadlineAt !== deadline)) return;
    if (active > 1) throw new CommandFailure('session_busy', 'Another command is using this session.');
    closingLeases.add(leaseKey);
    try { await releaseLeaseUnlocked(leaseKey); }
    finally { closingLeases.delete(leaseKey); }
  });
}

async function releaseLeaseUnlocked(leaseKey: string): Promise<void> {
  const session = automationSessions.get(leaseKey);
  const tabId = session?.preferredTabId;
  if (!session || tabId == null || [...automationSessions.entries()].some(([key, lease]) =>
    key !== leaseKey && lease.preferredTabId === tabId)) {
    // Another lease may still be controlling this very page. Leave its
    // debugger, identity and navigation untouched.
    return removeLeaseSession(leaseKey);
  }

  closingTabs.add(tabId);
  try {
    await safeDetach(tabId);
    if (!session.owned) return;
    identity.evictTab(tabId);
    const tab = await chrome.tabs.get(tabId);
    const role = getOwnedWindowRole(leaseKey);
    if (tab.pendingUrl || !hasOwnedPlacement(tab, session.windowId, role)) return;
    const otherOwned = [...automationSessions.entries()].some(([key, lease]) =>
      key !== leaseKey && lease.owned && lease.windowId === session.windowId && lease.preferredTabId !== null);
    if (otherOwned) {
      await chrome.tabs.remove(tabId);
      return;
    }

    const idleUrl = await parkIdleTab(role, tabId, session.windowId);
    const current = await chrome.tabs.get(tabId);
    if (current.pendingUrl || !hasOwnedPlacement(current, session.windowId, role) || current.url !== tab.url) return;
    await chrome.tabs.update(tabId, { url: idleUrl ?? BLANK_PAGE });
    if (role === 'interactive' && idleUrl) {
      if (tabGroupsAvailable && current.groupId !== undefined && current.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
        const groupId = current.groupId;
        await chrome.tabs.ungroup(tabId);
        interactiveGroupLedger.delete(groupId);
      }
      ownedContainers.interactive.groupId = null;
      ownedContainers.interactive.windowId = session.windowId;
    }
  } catch (error) {
    // Losing the marker, group API or navigation does not authorize deletion.
    console.warn('[opencli] Could not park released tab', tabId, error);
  } finally {
    closingTabs.delete(tabId);
    await removeLeaseSession(leaseKey);
  }
}

async function reconcileTargetLeaseRegistry(): Promise<void> {
  const registry = await readRegistry();
  // Restore the orphan-group ledger (readRegistry already coerced it to a
  // clean number[]).
  interactiveGroupLedger.clear();
  for (const id of registry.ownedContainers.interactive.groupIds) interactiveGroupLedger.add(id);
  // Restore container window ids; group ownership is re-established from the
  // browser-session ledger and verified idle markers during convergence.
  for (const role of Object.keys(ownedContainers) as OwnedWindowRole[]) {
    ownedContainers[role].windowId = registry.ownedContainers[role]?.windowId ?? null;
    const windowId = ownedContainers[role].windowId;
    if (windowId !== null) {
      try {
        await chrome.windows.get(windowId);
      } catch {
        ownedContainers[role].windowId = null;
      }
    }
  }

  automationSessions.clear();
  for (const [leaseKey, stored] of Object.entries(registry.leases)) {
    const tabId = stored.preferredTabId;
    if (tabId === null) continue;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!isDebuggableUrl(tab.url)) continue;
      const role = getOwnedWindowRole(leaseKey);
      if (stored.owned && !hasOwnedPlacement(tab, stored.windowId, role)) continue;
      if (stored.lifecycle === 'ephemeral' || stored.lifecycle === 'persistent' || stored.lifecycle === 'pinned') {
        setSessionOverride(leaseKey, { lifecycle: stored.lifecycle });
      }
      if (stored.kind === 'bound' || stored.owned === false) {
        const snap = stored.bindIdentity;
        if (snap && !boundIdentityMatches(tab, snap)) continue;
      }
      const session = makeSession(leaseKey, {
        session: typeof stored.session === 'string' ? stored.session : getSessionFromKey(leaseKey),
        surface: stored.surface === 'adapter' ? 'adapter' : getSurfaceFromKey(leaseKey),
        kind: stored.kind === 'bound' || stored.owned === false ? 'bound' : 'owned',
        windowId: tab.windowId,
        owned: stored.owned,
        preferredTabId: tabId,
        ...(stored.bindIdentity ? { bindIdentity: stored.bindIdentity } : {}),
      });
      automationSessions.set(leaseKey, {
        ...session,
        idleTimer: null,
        idleDeadlineAt: stored.idleDeadlineAt,
        lastActivityAt: typeof stored.lastActivityAt === 'number'
          ? stored.lastActivityAt
          : (typeof stored.updatedAt === 'number' ? stored.updatedAt : undefined),
      });
      // Restore identity only. A tab can be shared with a borrower that
      // appears later in the registry. Recovery must not regroup it.
      if (session.owned && ownedContainers[role].windowId === null) ownedContainers[role].windowId = tab.windowId;
    } catch {
      // Registry is semantic state, not truth. If Chrome no longer has the tab,
      // drop the lease record and never close unrelated user resources.
    }
  }

  // Arm alarms only after every borrower has been restored. In particular, a
  // short remaining deadline must not release a still-shared tab mid-recovery.
  const expired: string[] = [];
  for (const [key, session] of automationSessions) {
    const timeout = getIdleTimeout(key);
    if (timeout <= 0) continue;
    const remaining = session.idleDeadlineAt > 0 ? session.idleDeadlineAt - Date.now() : timeout;
    if (remaining <= 0) expired.push(key);
    else resetWindowIdleTimer(key, remaining);
  }
  for (const key of expired) await releaseLease(key, { idle: true });

  // Converge the interactive owned group on startup: adopt/title an orphan the
  // ledger surfaces, or clear a dangling groupId when none survives. Runs even
  // with no leases so orphans left by a mid-create crash get repaired instead
  // of accumulating as untitled "OpenCLI Browser" duplicates (#2097). Best
  // effort — reconcile must still persist restored leases if this fails.
  try {
    const group = await ensureOwnedContainerGroup('interactive', null, []);
    const container = ownedContainers.interactive;
    if (!group && !hasBrowserAnchor(container.windowId)) {
      const idle = await findIdleWindow('interactive', getReservedIdleTabs(), tabGroupsAvailable);
      container.windowId = idle?.windowId ?? null;
    }
  } catch (err) {
    console.warn(`[opencli] Startup interactive group convergence failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  await persistRuntimeState();
}

async function handleBind(cmd: Command, leaseKey: string): Promise<Result> {
  let boundTab: chrome.tabs.Tab | undefined;
  if (cmd.page || cmd.url) {
    // A named tab (page targetId, or the one tab at this exact URL) is bound where it is: nothing is
    // activated or focused, so an agent can drive a background tab while the user keeps theirs.
    // Validate the requested tab BEFORE releasing any existing owned lease so a failed bind is non-destructive.
    let named: chrome.tabs.Tab[] = [];
    if (cmd.page) {
      try {
        const resolvedTabId = await identity.resolveTabId(cmd.page);
        const tab = await chrome.tabs.get(resolvedTabId);
        if (tab && (!cmd.url || isTargetUrl(tab.url, cmd.url))) {
          named = [tab];
        }
      } catch {
        named = [];
      }
    } else {
      named = (await chrome.tabs.query({})).filter((tab) => isTargetUrl(tab.url, cmd.url!));
    }
    if (named.length !== 1 || !isDebuggableUrl(named[0].url)) {
      const error = named.length > 1
        ? `${named.length} tabs match ${cmd.url}`
        : (cmd.page && cmd.url
          ? `The named tab ${cmd.page} is missing, not debuggable, or does not match ${cmd.url}`
          : 'The named tab is missing or not debuggable');
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'bound_tab_not_found',
        error,
        errorHint: 'Name exactly one debuggable tab by page (targetId) or exact URL.',
      };
    }
    boundTab = named[0];
  } else {
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const fallbackTabs = await chrome.tabs.query({ lastFocusedWindow: true });
    boundTab = activeTabs.find((tab) => isDebuggableUrl(tab.url))
      ?? fallbackTabs.find((tab) => isDebuggableUrl(tab.url));
  }
  if (!boundTab?.id) {
    return {
      id: cmd.id,
      ok: false,
      errorCode: 'bound_tab_not_found',
      error: 'No debuggable tab found in the current window',
      errorHint: 'Focus the target Chrome tab/window, then retry bind.',
    };
  }

  const existing = automationSessions.get(leaseKey);
  if (existing?.owned) {
    await releaseLease(leaseKey);
  }

  const current = automationSessions.get(leaseKey);
  if (current && !current.owned && current.preferredTabId !== null && current.preferredTabId !== boundTab.id) {
    await executor.detach(current.preferredTabId).catch(() => {});
  }

  const bindIdentity: BoundTabIdentity = {
    tabId: boundTab.id,
    url: boundTab.url ?? '',
    title: boundTab.title ?? '',
    origin: getUrlOrigin(boundTab.url) ?? '',
  };
  setLeaseSession(leaseKey, {
    session: getSessionFromKey(leaseKey),
    surface: getSurfaceFromKey(leaseKey),
    kind: 'bound',
    windowId: boundTab.windowId,
    owned: false,
    preferredTabId: boundTab.id,
    bindIdentity,
  });
  resetWindowIdleTimer(leaseKey);
  console.log(`[opencli] Session ${getSessionFromKey(leaseKey)} explicitly bound to tab ${boundTab.id} (${boundTab.url})`);
  return pageScopedResult(cmd.id, boundTab.id, {
    url: boundTab.url,
    title: boundTab.title,
    session: getSessionFromKey(leaseKey),
    identity: bindIdentity,
  });
}

async function handleInteract(cmd: Command, leaseKey: string): Promise<Result> {
  const locator = cmd.locator;
  if (!locator || (!locator.css && !locator.role && !locator.name && !locator.label && !locator.text && !locator.testid)) {
    return { id: cmd.id, ok: false, error: 'interact requires locator.css or a semantic locator field' };
  }
  const op = cmd.op ?? 'click';
  if (op !== 'click' && op !== 'dblclick' && op !== 'hover' && op !== 'resolve') {
    throw new CommandFailure('invalid_interaction', 'Expected click, dblclick, hover or resolve.');
  }
  const tabId = await resolvePageTabId(cmd, leaseKey);
  const lease = automationSessions.get(leaseKey);
  const cdpBudgetMs = commandBudgetMs(cmd);
  const requestedTimeoutMs = typeof cmd.timeoutMs === 'number' && cmd.timeoutMs > 0 ? cmd.timeoutMs : 8_000;
  const timeoutMs = cdpBudgetMs !== undefined ? Math.min(requestedTimeoutMs, cdpBudgetMs) : requestedTimeoutMs;
  const waitExpr = locatorWaitExpression(locator, timeoutMs, op === 'click' || op === 'dblclick');
  const aggressive = getSurfaceFromKey(leaseKey) === 'browser';
  const waitBudget = Math.min(cdpBudgetMs ?? Infinity, timeoutMs + 2_000);
  const waited = await executor.evaluateAsync(tabId, waitExpr, aggressive, waitBudget) as {
    error?: { code?: string; message?: string; hint?: string };
    matches_n?: number;
    match_level?: string;
    rect?: { x: number; y: number; w: number; h: number };
    tag?: string;
    visibilityState?: string;
  };
  if (waited?.error) {
    return {
      id: cmd.id,
      ok: false,
      error: waited.error.message ?? 'Locator failed',
      errorCode: waited.error.code,
      ...(waited.error.hint ? { errorHint: waited.error.hint } : {}),
    };
  }
  const rect = waited?.rect;
  if (waited?.matches_n !== 1 || waited.match_level !== 'exact' || !rect
    || !Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !(rect.w > 0) || !(rect.h > 0)) {
    return { id: cmd.id, ok: false, error: 'Locator resolved without a clickable rect', errorCode: 'locator_timeout' };
  }
  if (op === 'resolve') {
    return pageScopedResult(cmd.id, tabId, {
      matches_n: 1,
      match_level: waited.match_level,
      rect,
      tag: waited.tag,
    });
  }
  // Waiting and hover can both change the page. Never reattach or select a
  // replacement tab between locator resolution and the actual gesture.
  const tab = await chrome.tabs.get(tabId);
  if (!lease || automationSessions.get(leaseKey) !== lease || tab.pendingUrl) {
    throw new CommandFailure('target_navigated', 'The locator page changed while waiting.');
  }
  assertBoundTabIdentity(leaseKey, lease, tab);
  const target = { tabId };
  const interrupted = () => new CommandFailure('command_result_unknown',
    'The browser did not confirm the complete gesture.', 'Inspect the page before retrying.');
  const checkPoint = async (click: boolean) => {
    const result = await sendDebuggerCommand<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      target, 'Runtime.evaluate', {
        expression: locatorConfirmExpression(rect.x, rect.y, click),
        returnByValue: true,
      }, commandBudgetMs(cmd));
    if (click && (result.exceptionDetails || typeof result.result?.value !== 'boolean')) throw interrupted();
    return result.result?.value === true;
  };
  commandBudgetMs(cmd);
  if (waited.visibilityState !== 'visible') {
    if (!aggressive && op === 'click' && await checkPoint(true)) {
      return pageScopedResult(cmd.id, tabId, {
        clicked: true, matches_n: 1, match_level: waited.match_level, click_method: 'js', rect,
      });
    }
    return {
      id: cmd.id,
      ok: false,
      errorCode: 'native_input_hidden',
      error: 'Native input requires a visible browser page; input was not dispatched.',
      errorHint: 'Select the target tab and restore/uncover its browser window, then retry.',
    };
  }
  if (cmd.windowMode === 'foreground') {
    await sendDebuggerCommand(target, 'Runtime.evaluate', { expression: cursorOverlayExpression(rect.x, rect.y) },
      Math.min(commandBudgetMs(cmd) ?? Infinity, 2_000));
  }
  const mouse = (type: string, clickCount?: number) => sendDebuggerCommand(target, 'Input.dispatchMouseEvent', {
    type, x: rect.x, y: rect.y, ...(clickCount && { button: 'left', clickCount }),
  }, commandBudgetMs(cmd));
  await mouse('mouseMoved');
  const clicks = op === 'hover' ? 0 : op === 'dblclick' ? 2 : 1;
  let pressed = false;
  try {
    for (let n = 1; n <= clicks; n++) {
      if (!await checkPoint(false)) throw new CommandFailure('target_navigated', 'The click target changed after hover.');
      const press = mouse('mousePressed', n);
      pressed = true;
      await press;
      await mouse('mouseReleased', n);
    }
  } catch (err) {
    // After the first press even an attachment error may follow a real click.
    if (pressed) throw interrupted();
    throw err;
  }
  return pageScopedResult(cmd.id, tabId, {
    ...(op === 'hover' ? { hovered: true } : { clicked: true }),
    matches_n: 1, match_level: waited.match_level, click_method: 'cdp', rect,
  });
}

export const __test__ = {
  handleExec,
  handleNavigate,
  isTargetUrl,
  handleTabs,
  handleBind,
  handleInteract,
  boundIdentityMatches,
  handleListSessions,
  resolveTabId,
  resetWindowIdleTimer,
  handleCommand,
  getSessionName,
  getCommandSurface,
  getIdleTimeout,
  getLeaseKey,
  sessionOverrides,
  reconcileTargetLeaseRegistry,
  ensureOwnedContainerGroup,
  getInteractiveContainer: () => ({
    windowId: ownedContainers.interactive.windowId,
    groupId: ownedContainers.interactive.groupId,
    groupIds: [...interactiveGroupLedger],
  }),
  connectForTest: connect,
  scheduleReconnectForTest: () => scheduleReconnect(),
  getReconnectAttempts: () => reconnectAttempts,
  setReconnectAttempts: (value: number) => { reconnectAttempts = value; },
  nextReconnectDelayMs,
  resetReconnectState: () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    reconnectAttempts = 0;
    if (wsKeepaliveTimer) clearInterval(wsKeepaliveTimer);
    wsKeepaliveTimer = null;
    wsKeepaliveSocket = null;
    connectInFlight = null;
    ws = null;
  },
  getSession: (leaseKey: string = 'default') => automationSessions.get(leaseKey) ?? null,
  getAutomationWindowId: (leaseKey: string = 'default') => automationSessions.get(leaseKey)?.windowId ?? null,
  setAutomationWindowId: (leaseKey: string, windowId: number | null) => {
    if (windowId === null) {
      const session = automationSessions.get(leaseKey);
      if (session?.idleTimer) clearTimeout(session.idleTimer);
      automationSessions.delete(leaseKey);
      return;
    }
    setLeaseSession(leaseKey, {
      session: getSessionFromKey(leaseKey),
      surface: getSurfaceFromKey(leaseKey),
      kind: 'owned',
      windowId,
      owned: true,
      preferredTabId: null,
    });
  },
  setSession: (leaseKey: string, session: { windowId: number; owned: boolean; preferredTabId: number | null }) => {
    setLeaseSession(leaseKey, {
      session: getSessionFromKey(leaseKey),
      surface: getSurfaceFromKey(leaseKey),
      kind: session.owned ? 'owned' : 'bound',
      ...session,
    });
  },
};
