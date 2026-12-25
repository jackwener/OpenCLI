/**
 * OpenCLI — Service Worker (background script).
 *
 * Connects to the opencli daemon via WebSocket, receives commands,
 * dispatches them to Chrome APIs (debugger/tabs/cookies), returns results.
 */

declare const __OPENCLI_COMPAT_RANGE__: string;

import { callChrome, describeChrome, ChromeApiError } from './chrome-api';
import type { Command, PageMeta, Result } from './protocol';
import { CommandFailure, DAEMON_HOST, DAEMON_PORT, DAEMON_WS_URL, DAEMON_PING_URL } from './protocol';
import { findIdleWindow, parkIdleTab, consumeIdlePlaceholder, type IdleWindow, type OwnedWindowRole } from './idle-container';
import * as executor from './cdp';
import { sendDebuggerCommand } from './cdp';
import * as identity from './identity';
import { executeWithJournal } from './journal';
import {
  cdpKeyPressEvents,
  cursorOverlayExpression,
  hasLocatorCriteria,
  keyModifierFlags,
  locatorConfirmExpression,
  locatorDomFillFallbackExpression,
  locatorFocusExpression,
  locatorPrepareFillExpression,
  locatorReadCheckableExpression,
  locatorSelectOptionExpression,
  locatorVerifyFillExpression,
  locatorWaitExpression,
  parseKeyChord,
} from './locator';

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
const WS_HANDSHAKE_TIMEOUT_MS = 8_000;
const WS_KEEPALIVE_INTERVAL_MS = 8_000;
const WS_PONG_MAX_MISSED = 2;
const WS_PONG_STALE_MS = 20_000;
const WORKER_RECOVERY_TIMEOUT_MS = 5_000;
let wsConnectStartedAt = 0;
let wsHandshakeTimer: ReturnType<typeof setTimeout> | null = null;
let wsDaemonSupportsPong = false;
let wsHelloAcked = false;
let wsLastPongAt = 0;
let wsMissedPongs = 0;
let wsUnregisteredRehelloSent = false;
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

function getCurrentContextId(): Promise<string> {
  if (contextIdPromise) return contextIdPromise;
  const local = chrome.storage?.local;
  if (!local) return Promise.resolve(currentContextId);
  let pendingPromise: Promise<string> | null = null;
  pendingPromise = new Promise<string>((resolve) => {
    let settled = false;
    const finish = (id: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(id);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      console.warn(`[opencli] Reading contextId timed out after ${WORKER_RECOVERY_TIMEOUT_MS}ms; using fallback`);
      if (contextIdPromise === pendingPromise) contextIdPromise = null;
      finish(currentContextId);
    }, WORKER_RECOVERY_TIMEOUT_MS);
    void Promise.resolve(local.get(CONTEXT_ID_KEY))
      .then(async (raw) => {
        const existing = (raw as Record<string, unknown> | undefined)?.[CONTEXT_ID_KEY];
        if (typeof existing === 'string' && existing.trim()) {
          currentContextId = existing.trim();
          finish(currentContextId);
          return;
        }
        const generated = generateContextId();
        await local.set({ [CONTEXT_ID_KEY]: generated });
        currentContextId = generated;
        finish(currentContextId);
      })
      .catch(() => finish(currentContextId));
  });
  contextIdPromise = pendingPromise;
  return pendingPromise;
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

function clearWsHandshakeTimer(): void {
  if (wsHandshakeTimer) {
    clearTimeout(wsHandshakeTimer);
    wsHandshakeTimer = null;
  }
}

function armWsHandshakeTimer(socket: WebSocket): void {
  clearWsHandshakeTimer();
  wsHandshakeTimer = setTimeout(() => {
    if (ws !== socket) return;
    if (socket.readyState === WebSocket.CONNECTING) {
      teardownSocket(socket, `WebSocket handshake timed out after ${WS_HANDSHAKE_TIMEOUT_MS}ms`);
    } else if (wsDaemonSupportsPong && !wsHelloAcked) {
      teardownSocket(socket, `Daemon hello-ack timed out after ${WS_HANDSHAKE_TIMEOUT_MS}ms`);
    }
  }, WS_HANDSHAKE_TIMEOUT_MS);
}

function resetActiveSocketState(socket: WebSocket): void {
  stopWsKeepalive(socket);
  if (ws !== socket) return;
  clearWsHandshakeTimer();
  ws = null;
  wsConnectStartedAt = 0;
  wsDaemonSupportsPong = false;
  wsHelloAcked = false;
  wsLastPongAt = 0;
  wsMissedPongs = 0;
  wsUnregisteredRehelloSent = false;
}

function teardownSocket(socket: WebSocket, reason: string, { schedule = true } = {}): void {
  console.warn(`[opencli] ${reason}; closing socket${schedule ? ' and reconnecting' : ''}`);
  resetActiveSocketState(socket);
  try {
    socket.close();
  } catch {
    // Socket may already be closing/closed.
  }
  if (schedule) scheduleReconnect();
}

function sendHello(socket: WebSocket): void {
  const compatRange = typeof __OPENCLI_COMPAT_RANGE__ === 'string' ? __OPENCLI_COMPAT_RANGE__ : '>=1.7.0';
  safeSend(socket, {
    type: 'hello',
    contextId: currentContextId,
    version: chrome.runtime.getManifest().version,
    compatRange,
    supportsPong: true,
  });
}

function isDaemonSocketActive(socket: WebSocket | null | undefined = ws): boolean {
  if (!socket) return false;
  if (socket.readyState === WebSocket.CONNECTING) {
    // A CONNECTING socket that outlives WS_HANDSHAKE_TIMEOUT_MS is wedged —
    // never let it block the 30s keepalive alarm from reconnecting.
    if (socket === ws && wsConnectStartedAt > 0 && Date.now() - wsConnectStartedAt >= WS_HANDSHAKE_TIMEOUT_MS) {
      return false;
    }
    return true;
  }
  if (socket.readyState === WebSocket.OPEN) {
    if (socket === ws && wsDaemonSupportsPong) {
      if (!wsHelloAcked && wsConnectStartedAt > 0 && Date.now() - wsConnectStartedAt >= WS_HANDSHAKE_TIMEOUT_MS) {
        return false;
      }
      if (wsHelloAcked && wsLastPongAt > 0 && Date.now() - wsLastPongAt >= WS_PONG_STALE_MS) {
        return false;
      }
    }
    return true;
  }
  return false;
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
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
    teardownSocket(ws, 'Stalled or unresponsive daemon socket detected', { schedule: false });
  }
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

  let daemonSupportsPong = false;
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
    if (typeof res.json === 'function') {
      const body = await res.json().catch(() => null) as { pong?: boolean } | null;
      daemonSupportsPong = body?.pong === true;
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
    wsConnectStartedAt = Date.now();
    wsDaemonSupportsPong = daemonSupportsPong;
    wsHelloAcked = false;
    wsLastPongAt = 0;
    wsMissedPongs = 0;
    wsUnregisteredRehelloSent = false;
    armWsHandshakeTimer(thisWs);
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
    if (wsDaemonSupportsPong) {
      // Give hello-ack a full handshake budget starting from OPEN.
      wsConnectStartedAt = Date.now();
      armWsHandshakeTimer(thisWs);
    } else {
      // Legacy daemon (<=2.2.0) does not reply with hello-ack; handshake ends at OPEN.
      clearWsHandshakeTimer();
    }
    wsLastPongAt = Date.now();
    wsMissedPongs = 0;
    // Send version + compatibility range so the daemon can report mismatches to the CLI
    sendHello(thisWs);
    // Application-level keepalive. Chrome (116+) extends the service worker's
    // lifetime on WebSocket ACTIVITY — an idle OPEN socket does not count.
    // Pong-capable daemons reply with { type: 'pong', registered } so half-open
    // or unregistered sockets are detected and torn down within 25s.
    startWsKeepalive(thisWs);
  };

  thisWs.onmessage = async (event) => {
    if (ws !== thisWs) return;
    try {
      const parsed = JSON.parse(event.data as string) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        if (parsed.type === 'hello-ack') {
          wsDaemonSupportsPong = true;
          wsHelloAcked = true;
          wsLastPongAt = Date.now();
          wsMissedPongs = 0;
          wsUnregisteredRehelloSent = false;
          clearWsHandshakeTimer();
          return;
        }
        if (parsed.type === 'pong') {
          wsDaemonSupportsPong = true;
          wsLastPongAt = Date.now();
          wsMissedPongs = 0;
          if (parsed.registered === false) {
            if (!wsUnregisteredRehelloSent) {
              wsUnregisteredRehelloSent = true;
              console.warn('[opencli] Daemon reported socket unregistered on pong; re-sending hello');
              sendHello(thisWs);
            } else {
              teardownSocket(thisWs, 'Daemon still reported socket unregistered after re-hello');
            }
          } else {
            wsHelloAcked = true;
            wsUnregisteredRehelloSent = false;
            clearWsHandshakeTimer();
          }
          return;
        }
      }
      const command = parsed as unknown as Command;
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
    resetActiveSocketState(thisWs);
    scheduleReconnect();
  };

  thisWs.onerror = () => {
    thisWs.close();
  };
}

// ─── WebSocket keepalive ─────────────────────────────────────────────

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
    if (wsDaemonSupportsPong) {
      if (wsMissedPongs >= WS_PONG_MAX_MISSED) {
        teardownSocket(socket, `Daemon missed ${wsMissedPongs} keepalive pongs`);
        return;
      }
      wsMissedPongs++;
    }
    safeSend(socket, { type: 'ping', ts: Date.now(), expectPong: true });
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
  /** All tabs owned by this lease (multi-tab session set + popups). */
  ownedTabIds: Set<number>;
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

type StoredLease = Omit<TargetLease, 'idleTimer' | 'idleDeadlineAt' | 'ownedTabIds'> & {
  ownedTabIds?: number[];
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

function getSessionTabIds(session: TargetLease): number[] {
  if (!session.owned) return session.preferredTabId !== null ? [session.preferredTabId] : [];
  const ids: number[] = [];
  for (const id of session.ownedTabIds) {
    if (!ids.includes(id)) ids.push(id);
  }
  if (session.preferredTabId !== null && !ids.includes(session.preferredTabId)) {
    ids.push(session.preferredTabId);
  }
  return ids;
}

function isTabSharedWithOtherLease(leaseKey: string, tabId: number): boolean {
  return [...automationSessions.entries()].some(([key, lease]) =>
    key !== leaseKey && (lease.preferredTabId === tabId || lease.ownedTabIds.has(tabId)));
}

function makeSession(
  key: string,
  session: Omit<TargetLease, 'idleTimer' | 'idleDeadlineAt' | 'contextId' | 'ownership' | 'lifecycle' | 'windowRole' | 'ownedTabIds'> & {
    ownedTabIds?: Iterable<number>;
  },
): Omit<TargetLease, 'idleTimer' | 'idleDeadlineAt'> {
  const ownership = session.owned ? 'owned' : 'borrowed';
  const ownedTabIds = new Set<number>(session.owned ? (session.ownedTabIds ?? []) : []);
  if (session.owned && session.preferredTabId !== null) {
    ownedTabIds.add(session.preferredTabId);
  }
  return {
    ...session,
    ownedTabIds,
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
    const ownedTabIds = session.owned ? getSessionTabIds(session) : undefined;
    leases[leaseKey] = {
      session: session.session,
      surface: session.surface,
      kind: session.kind,
      windowId: session.windowId,
      owned: session.owned,
      preferredTabId: session.preferredTabId,
      ...(ownedTabIds && ownedTabIds.length > 0 ? { ownedTabIds } : {}),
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
  const reserved = new Set<number>();
  for (const session of automationSessions.values()) {
    for (const id of getSessionTabIds(session)) reserved.add(id);
  }
  return reserved;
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
    if ((session.preferredTabId !== null && moved.has(session.preferredTabId))
      || [...session.ownedTabIds].some((id) => moved.has(id))) {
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
      const id = tab.id;
      if (id === undefined || tab.pendingUrl || tab.incognito) return [];
      const leases = [...automationSessions.entries()].filter(([, lease]) =>
        lease.preferredTabId === id || lease.ownedTabIds.has(id));
      return leases.length === 1 && leases[0][1].owned && leases[0][1].windowId === tab.windowId
        && getOwnedWindowRole(leases[0][0]) === role ? [id] : [];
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
    session.owned && session.surface === 'browser' && session.windowId === windowId
      && (session.preferredTabId !== null || session.ownedTabIds.size > 0),
  );
}

function initialTabIsAvailable(tabId: number | undefined): tabId is number {
  if (tabId === undefined) return false;
  for (const session of automationSessions.values()) {
    if (session.preferredTabId === tabId || session.ownedTabIds.has(tabId)) return false;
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
      const settleMs = (globalThis as { __opencliTestInitialTabSettleMs?: number }).__opencliTestInitialTabSettleMs ?? 300;
      if (settleMs > 0) {
        await new Promise(resolve => setTimeout(resolve, settleMs));
      }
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

  const mergedOwnedTabIds = current?.owned
    ? new Set<number>([...getSessionTabIds(current), tabId])
    : new Set<number>([tabId]);

  setLeaseSession(leaseKey, {
    session: getSessionFromKey(leaseKey),
    surface: getSurfaceFromKey(leaseKey),
    kind: 'owned',
    windowId: sessionWindowId,
    owned: true,
    preferredTabId: tabId,
    ownedTabIds: mergedOwnedTabIds,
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

// Adopt popups/new tabs opened from an owned session tab (`target="_blank"` / `window.open`)
chrome.tabs?.onCreated?.addListener?.(async (tab) => {
  await workerReady;
  const tabId = tab.id;
  const openerTabId = tab.openerTabId;
  if (tabId === undefined || openerTabId === undefined || tab.incognito) return;
  for (const existing of automationSessions.values()) {
    if (existing.ownedTabIds.has(tabId) || existing.preferredTabId === tabId) return;
  }
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (!session.owned) continue;
    if (session.ownedTabIds.has(openerTabId) || session.preferredTabId === openerTabId) {
      session.ownedTabIds.add(tabId);
      const role = getOwnedWindowRole(leaseKey);
      if (role === 'interactive' && tab.windowId === session.windowId && isDebuggableUrl(tab.url)) {
        void ensureOwnedContainerGroup(role, session.windowId, [tabId]).catch(() => {});
      }
      await persistRuntimeState();
      break;
    }
  }
});

// Evict identity mappings when tabs are closed
chrome.tabs.onRemoved.addListener(async (tabId) => {
  // Same wake-before-recovery hazard as windows.onRemoved.
  await workerReady;
  identity.evictTab(tabId);
  let mutated = false;
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (session.owned) {
      const hadOwned = session.ownedTabIds.delete(tabId);
      const wasPreferred = session.preferredTabId === tabId;
      if (!hadOwned && !wasPreferred) continue;
      mutated = true;
      if (session.ownedTabIds.size > 0) {
        if (wasPreferred) {
          session.preferredTabId = [...session.ownedTabIds].at(-1) ?? null;
        }
        continue;
      }
      if (session.idleTimer) clearTimeout(session.idleTimer);
      automationSessions.delete(leaseKey);
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
      console.log(`[opencli] Session ${session.session} detached from tab ${tabId} (tab closed)`);
    } else if (session.preferredTabId === tabId) {
      mutated = true;
      if (session.idleTimer) clearTimeout(session.idleTimer);
      automationSessions.delete(leaseKey);
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
      console.log(`[opencli] Session ${session.session} detached from tab ${tabId} (tab closed)`);
    }
  }
  if (mutated || automationSessions.size >= 0) {
    await persistRuntimeState();
  }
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
  let recoveryTimedOut = false;
  workerReady = new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(recoveryTimer);
      workerRecovered = true;
      resolve();
    };
    const recoveryTimer = setTimeout(() => {
      recoveryTimedOut = true;
      console.warn(`[opencli] Startup recovery timed out after ${WORKER_RECOVERY_TIMEOUT_MS}ms; continuing`);
      finish();
    }, WORKER_RECOVERY_TIMEOUT_MS);
    void (async () => {
      await getCurrentContextId();
      if (recoveryTimedOut) return;
      await reconcileTargetLeaseRegistry(() => recoveryTimedOut);
    })().catch((err) => {
      // Never leave workerReady rejected/pending: a wedged gate would freeze
      // every gated handler for the life of the worker.
      console.warn(`[opencli] Startup recovery failed: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(finish);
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
        getReservedIdleTabs(),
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
      case 'console':
        return await handleConsole(cmd, leaseKey);
      case 'dialog':
        return await handleDialogCommand(cmd, leaseKey);
      case 'finish':
        return await handleFinish(cmd, leaseKey);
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
  session: Omit<TargetLease, 'idleTimer' | 'idleDeadlineAt' | 'contextId' | 'ownership' | 'lifecycle' | 'windowRole' | 'ownedTabIds'> & {
    ownedTabIds?: Iterable<number>;
  },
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
      const trackedIds = session ? getSessionTabIds(session) : [];
      const matchesSession = session
        ? (session.owned
          ? (trackedIds.length > 0 ? trackedIds.includes(tabId) : tab.windowId === session.windowId)
          : session.preferredTabId === tabId)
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
      if (session.owned) {
        session.ownedTabIds.delete(existingPreferredTabId);
        // If another live debuggable tab remains in ownedTabIds, promote it before re-creating
        for (const fallbackId of [...session.ownedTabIds].reverse()) {
          try {
            const fallbackTab = await chrome.tabs.get(fallbackId);
            if (isDebuggableUrl(fallbackTab.url)) {
              session.preferredTabId = fallbackId;
              void persistRuntimeState();
              return { tabId: fallbackId, tab: fallbackTab };
            }
          } catch {
            session.ownedTabIds.delete(fallbackId);
          }
        }
      }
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
  if (!session.owned) {
    if (session.preferredTabId === null) return [];
    try {
      return [await chrome.tabs.get(session.preferredTabId)];
    } catch {
      automationSessions.delete(leaseKey);
      return [];
    }
  }

  const trackedIds = getSessionTabIds(session);
  if (trackedIds.length > 0) {
    const liveTabs: chrome.tabs.Tab[] = [];
    let pruned = false;
    for (const id of trackedIds) {
      try {
        liveTabs.push(await chrome.tabs.get(id));
      } catch {
        session.ownedTabIds.delete(id);
        pruned = true;
      }
    }
    if (liveTabs.length === 0) {
      automationSessions.delete(leaseKey);
      void persistRuntimeState();
      return [];
    }
    if (session.preferredTabId !== null && !liveTabs.some((t) => t.id === session.preferredTabId)) {
      session.preferredTabId = liveTabs[liveTabs.length - 1].id ?? null;
      pruned = true;
    }
    if (pruned) void persistRuntimeState();
    return liveTabs;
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
    if (!session || automationSessions.get(leaseKey) !== session || !isDebuggableUrl(tab.url)) return false;
    if (!session.owned) {
      if (session.preferredTabId !== tabId) return false;
      assertBoundTabIdentity(leaseKey, session, tab);
      return true;
    }
    const tracked = getSessionTabIds(session);
    if (tracked.length > 0) return tracked.includes(tabId);
    return tab.windowId === session.windowId;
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
  const merged = new Set<number>([...getSessionTabIds(session), tabId]);
  setLeaseSession(leaseKey, {
    session: session.session,
    surface: session.surface,
    kind: session.kind,
    windowId: session.windowId,
    owned: true,
    preferredTabId: tabId,
    ownedTabIds: merged,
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
      const closeTargetInLease = async (targetTabId: number): Promise<Result> => {
        const closedPage = await identity.resolveTargetId(targetTabId).catch(() => undefined);
        const currentSession = automationSessions.get(leaseKey);
        if (currentSession?.owned) {
          const tracked = getSessionTabIds(currentSession);
          const remaining = tracked.filter((id) => id !== targetTabId);
          if (tracked.length > 0 && remaining.length === 0) {
            await releaseLease(leaseKey);
          } else {
            currentSession.ownedTabIds.delete(targetTabId);
            if (currentSession.preferredTabId === targetTabId) {
              currentSession.preferredTabId = remaining[remaining.length - 1] ?? null;
            }
            if (!isTabSharedWithOtherLease(leaseKey, targetTabId)) {
              await safeDetach(targetTabId);
              await chrome.tabs.remove(targetTabId);
              identity.evictTab(targetTabId);
            }
            await persistRuntimeState();
          }
          return { id: cmd.id, ok: true, data: { closed: closedPage } };
        }
        if (currentSession?.preferredTabId === targetTabId) {
          await releaseLease(leaseKey);
        } else {
          await safeDetach(targetTabId);
          await chrome.tabs.remove(targetTabId);
        }
        return { id: cmd.id, ok: true, data: { closed: closedPage } };
      };

      if (cmd.index !== undefined) {
        const tabs = await listAutomationWebTabs(leaseKey);
        const target = tabs[cmd.index];
        if (!target?.id) return { id: cmd.id, ok: false, error: `Tab index ${cmd.index} not found` };
        return closeTargetInLease(target.id);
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
        if (!session.ownedTabIds.has(tabId) && session.preferredTabId !== tabId && tab.windowId !== session.windowId) {
          return { id: cmd.id, ok: false, error: `Page is not in the automation container` };
        }
        return closeTargetInLease(tabId);
      }
      const tabId = await resolvePageTabId(cmd, leaseKey);
      return closeTargetInLease(tabId);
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
        if (!session || (!session.ownedTabIds.has(cmdTabId) && session.preferredTabId !== cmdTabId && tab.windowId !== session.windowId)) {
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
    const trackedIds = getSessionTabIds(lease);
    if (trackedIds.length > 0) {
      for (const id of trackedIds) {
        try {
          const tab = await chrome.tabs.get(id);
          if (isDebuggableUrl(tab.url)) rawTabs.push(tab);
        } catch {
          // Tab no longer exists; skip cleanly.
        }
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
      const closingTabIds: number[] = [];
      try {
        const session = automationSessions.get(leaseKey);
        if (!session?.owned) {
          await releaseLeaseUnlocked(leaseKey);
          return { id: cmd.id, ok: true, data: { closed: true, session: getSessionFromKey(leaseKey), tabCleanup: 'no-owned-tab' } };
        }
        const tabIds = getSessionTabIds(session);
        if (tabIds.length === 0) {
          throw new CommandFailure('owned_tab_identity_missing', 'Cannot close an owned lease without a tab identity.');
        }
        if (tabIds.some((id) => isTabSharedWithOtherLease(leaseKey, id))) {
          throw new CommandFailure('session_busy', 'Another session also uses this tab; release that session before closing it.');
        }
        const role = getOwnedWindowRole(leaseKey);
        const liveToClose: chrome.tabs.Tab[] = [];
        for (const id of tabIds) {
          closingTabIds.push(id);
          closingTabs.add(id);
          try {
            const tab = await chrome.tabs.get(id);
            if (tab.pendingUrl || !hasOwnedPlacement(tab, session.windowId, role)) {
              if (tabIds.length === 1) {
                throw new CommandFailure('owned_tab_identity_missing', 'The leased tab moved or is navigating. It was left open.',
                  'Check the tab in Chrome before retrying cleanup.');
              }
              continue;
            }
            liveToClose.push(tab);
          } catch (err) {
            if (err instanceof CommandFailure || tabIds.length === 1) throw err;
          }
        }
        // Guard against closing the last remaining window of this Chrome profile:
        // Chrome's DestroyProfileOnBrowserClose tears down the profile and unloads
        // this extension's service worker when its final window closes.
        let tabToPark: chrome.tabs.Tab | null = null;
        if (liveToClose.length > 0 && typeof chrome.windows?.getAll === 'function') {
          const allWindows = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => null);
          const normalWindows = Array.isArray(allWindows) ? allWindows.filter((w) => !w.incognito) : null;
          if (normalWindows && normalWindows.length === 1 && normalWindows[0].id === session.windowId) {
            const winTabs = await chrome.tabs.query({ windowId: session.windowId }).catch(() => null);
            const closingSet = new Set(liveToClose.map((t) => t.id));
            if (Array.isArray(winTabs) && winTabs.length > 0 && winTabs.every((t) => closingSet.has(t.id))) {
              tabToPark = liveToClose.pop() ?? null;
            }
          }
        }
        for (const tab of liveToClose) {
          const tabId = tab.id!;
          if (tabGroupsAvailable && tab.groupId !== undefined && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
            await chrome.tabs.ungroup(tabId);
          }
          await safeDetach(tabId);
          // Do not evict identity or forget ownership if Chrome rejects removal:
          // the caller must be able to retry cleanup without repeating the site action.
          await chrome.tabs.remove(tabId);
          identity.evictTab(tabId);
        }
        if (tabToPark && tabToPark.id !== undefined) {
          const parkTabId = tabToPark.id;
          await safeDetach(parkTabId);
          const idleUrl = await parkIdleTab(role, parkTabId, session.windowId);
          await chrome.tabs.update(parkTabId, { url: idleUrl ?? BLANK_PAGE });
          identity.evictTab(parkTabId);
          if (tabGroupsAvailable && tabToPark.groupId !== undefined && tabToPark.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
            const groupId = tabToPark.groupId;
            await chrome.tabs.ungroup(parkTabId).catch(() => {});
            interactiveGroupLedger.delete(groupId);
          }
          if (role === 'interactive') ownedContainers.interactive.groupId = null;
          if (idleUrl) ownedContainers[role].windowId = session.windowId;
          await removeLeaseSession(leaseKey);
          // Keep tabCleanup === 'closed-owned-tab' for full compatibility with
          // Page.closeWindow() across both current and legacy (<=2.2.0) CLIs.
          return {
            id: cmd.id,
            ok: true,
            data: { closed: true, session: session.session, tabCleanup: 'closed-owned-tab', parkedLastProfileWindow: true },
          };
        }
        await removeLeaseSession(leaseKey);
        return { id: cmd.id, ok: true, data: { closed: true, session: session.session, tabCleanup: 'closed-owned-tab' } };
      } finally {
        closingLeases.delete(leaseKey);
        for (const id of closingTabIds) closingTabs.delete(id);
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
  if (!session) return removeLeaseSession(leaseKey);

  if (!session.owned) {
    const boundTabId = session.preferredTabId;
    if (boundTabId !== null && !isTabSharedWithOtherLease(leaseKey, boundTabId)) {
      await safeDetach(boundTabId);
    }
    return removeLeaseSession(leaseKey);
  }

  const allTabIds = getSessionTabIds(session);
  const unsharedIds = allTabIds.filter((id) => !isTabSharedWithOtherLease(leaseKey, id));
  if (unsharedIds.length === 0) {
    // Another lease may still be controlling every page. Leave its
    // debugger, identity and navigation untouched.
    return removeLeaseSession(leaseKey);
  }

  // Close extra tabs in multi-tab owned leases first, leaving the final anchor
  // tab for the canonical single-tab release / idle-container parking flow.
  const role = getOwnedWindowRole(leaseKey);
  const extraIds = unsharedIds.slice(0, -1);
  for (const extraId of extraIds) {
    closingTabs.add(extraId);
    try {
      await safeDetach(extraId);
      identity.evictTab(extraId);
      const extraTab = await chrome.tabs.get(extraId).catch(() => null);
      if (extraTab && !extraTab.pendingUrl && hasOwnedPlacement(extraTab, session.windowId, role)) {
        if (tabGroupsAvailable && extraTab.groupId !== undefined && extraTab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE
          && (interactiveGroupLedger.has(extraTab.groupId) || ownedContainers.interactive.groupId === extraTab.groupId)) {
          await chrome.tabs.ungroup(extraId).catch(() => {});
        }
        await chrome.tabs.remove(extraId).catch(() => {});
      }
    } finally {
      closingTabs.delete(extraId);
    }
  }

  const tabId = unsharedIds[unsharedIds.length - 1];
  closingTabs.add(tabId);
  try {
    await safeDetach(tabId);
    identity.evictTab(tabId);
    const tab = await chrome.tabs.get(tabId);
    if (tab.pendingUrl || !hasOwnedPlacement(tab, session.windowId, role)) return;
    const otherOwned = [...automationSessions.entries()].some(([key, lease]) =>
      key !== leaseKey && lease.owned && lease.windowId === session.windowId
      && (lease.preferredTabId !== null || lease.ownedTabIds.size > 0));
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

async function reconcileTargetLeaseRegistry(shouldAbort: () => boolean = () => false): Promise<void> {
  const registry = await readRegistry();
  if (shouldAbort()) return;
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
      if (shouldAbort()) return;
    }
  }

  if (shouldAbort()) return;
  automationSessions.clear();
  for (const [leaseKey, stored] of Object.entries(registry.leases)) {
    const isBound = stored.kind === 'bound' || stored.owned === false;
    const candidateIds: number[] = [];
    if (!isBound && Array.isArray(stored.ownedTabIds)) {
      for (const id of stored.ownedTabIds) {
        if (typeof id === 'number' && !candidateIds.includes(id)) candidateIds.push(id);
      }
    }
    if (typeof stored.preferredTabId === 'number' && !candidateIds.includes(stored.preferredTabId)) {
      candidateIds.push(stored.preferredTabId);
    }
    if (candidateIds.length === 0) continue;

    try {
      const role = getOwnedWindowRole(leaseKey);
      const validTabs: chrome.tabs.Tab[] = [];
      for (const candidateId of candidateIds) {
        try {
          const tab = await chrome.tabs.get(candidateId);
          if (!isDebuggableUrl(tab.url)) continue;
          if (!isBound && !hasOwnedPlacement(tab, stored.windowId, role)) continue;
          if (isBound) {
            const snap = stored.bindIdentity;
            if (snap && !boundIdentityMatches(tab, snap)) continue;
          }
          validTabs.push(tab);
        } catch {
          // Skip vanished tab; drop lease only if none survive.
        }
      }
      if (shouldAbort()) return;
      if (validTabs.length === 0) continue;

      if (stored.lifecycle === 'ephemeral' || stored.lifecycle === 'persistent' || stored.lifecycle === 'pinned') {
        setSessionOverride(leaseKey, { lifecycle: stored.lifecycle });
      }
      const preferredTab = validTabs.find((t) => t.id === stored.preferredTabId) ?? validTabs[validTabs.length - 1];
      const preferredTabId = preferredTab.id!;
      const session = makeSession(leaseKey, {
        session: typeof stored.session === 'string' ? stored.session : getSessionFromKey(leaseKey),
        surface: stored.surface === 'adapter' ? 'adapter' : getSurfaceFromKey(leaseKey),
        kind: isBound ? 'bound' : 'owned',
        windowId: preferredTab.windowId,
        owned: !isBound,
        preferredTabId,
        ownedTabIds: isBound ? [] : validTabs.map((t) => t.id!).filter((id): id is number => typeof id === 'number'),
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
      if (session.owned && ownedContainers[role].windowId === null) ownedContainers[role].windowId = preferredTab.windowId;
    } catch {
      // Registry is semantic state, not truth. If Chrome no longer has the tab,
      // drop the lease record and never close unrelated user resources.
    }
  }

  if (shouldAbort()) return;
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

  if (shouldAbort()) return;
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

  if (shouldAbort()) return;
  await persistRuntimeState();
}

async function handleBind(cmd: Command, leaseKey: string): Promise<Result> {
  let boundTab: chrome.tabs.Tab | undefined;
  const requestedUrl = typeof cmd.url === 'string' && cmd.url.trim()
    ? cmd.url.trim()
    : (typeof cmd.bindUrl === 'string' && cmd.bindUrl.trim() ? cmd.bindUrl.trim() : undefined);
  const hasExplicitTabId = typeof cmd.bindTabId === 'number';

  if (cmd.page || hasExplicitTabId || requestedUrl) {
    // A named tab (page targetId, explicit numeric tabId, or the one tab at this exact URL)
    // is bound where it is: nothing is activated or focused, so an agent can drive a background
    // tab while the user keeps theirs. Validate the requested tab BEFORE releasing any existing
    // owned lease so a failed bind is non-destructive.
    let named: chrome.tabs.Tab[] = [];
    if (cmd.page || hasExplicitTabId) {
      try {
        const resolvedTabId = cmd.page
          ? await identity.resolveTabId(cmd.page)
          : cmd.bindTabId!;
        const tab = await chrome.tabs.get(resolvedTabId);
        if (tab && (!requestedUrl || isTargetUrl(tab.url, requestedUrl))) {
          named = [tab];
        }
      } catch {
        named = [];
      }
    } else if (requestedUrl) {
      named = (await chrome.tabs.query({})).filter((tab) => isTargetUrl(tab.url, requestedUrl));
    }
    if (named.length !== 1 || !isDebuggableUrl(named[0].url)) {
      const namedLabel = cmd.page ?? (hasExplicitTabId ? `tab ${cmd.bindTabId}` : undefined);
      const error = named.length > 1
        ? `${named.length} tabs match ${requestedUrl}`
        : (namedLabel && requestedUrl
          ? `The named tab ${namedLabel} is missing, not debuggable, or does not match ${requestedUrl}`
          : 'The named tab is missing or not debuggable');
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'bound_tab_not_found',
        error,
        errorHint: 'Name exactly one debuggable tab by page (targetId), tabId, or exact URL.',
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

async function handleConsole(cmd: Command, leaseKey: string): Promise<Result> {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const aggressive = getSurfaceFromKey(leaseKey) === 'browser';
    await executor.ensureAttached(tabId, aggressive);
    const readFn = (executor as {
      readConsoleMessages?: (id: number, opts?: { level?: string; clear?: boolean }) => executor.ConsoleMessageEntry[];
    }).readConsoleMessages;
    const messages = typeof readFn === 'function'
      ? readFn(tabId, { level: cmd.level })
      : [];
    return pageScopedResult(cmd.id, tabId, { messages });
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

async function handleDialogCommand(cmd: Command, leaseKey: string): Promise<Result> {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const aggressive = getSurfaceFromKey(leaseKey) === 'browser';
    const dialogAction = cmd.dialogAction ?? 'status';
    const dialogFn = (executor as {
      handleJavaScriptDialog?: (
        id: number,
        action: 'status' | 'accept' | 'dismiss',
        promptText?: string,
        aggressiveRetry?: boolean,
        timeoutMs?: number,
      ) => Promise<unknown>;
    }).handleJavaScriptDialog;
    if (typeof dialogFn !== 'function') {
      throw new Error('Dialog handler unavailable');
    }
    const data = await dialogFn(tabId, dialogAction, cmd.promptText, aggressive, commandBudgetMs(cmd));
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}

async function handoffOwnedTab(leaseKey: string, session: TargetLease, tabId: number): Promise<string | undefined> {
  const pageId = await identity.resolveTargetId(tabId).catch(() => undefined);
  if (!isTabSharedWithOtherLease(leaseKey, tabId)) {
    await safeDetach(tabId);
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (
      tabGroupsAvailable
      && tab.groupId !== undefined
      && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE
      && (interactiveGroupLedger.has(tab.groupId) || ownedContainers.interactive.groupId === tab.groupId)
    ) {
      const groupId = tab.groupId;
      await chrome.tabs.ungroup(tabId).catch(() => {});
      const remainingInGroup = await chrome.tabs.query({ groupId }).catch(() => []);
      if (remainingInGroup.length === 0) {
        interactiveGroupLedger.delete(groupId);
        if (ownedContainers.interactive.groupId === groupId) {
          ownedContainers.interactive.groupId = null;
        }
      }
    }
  } catch {
    // Tab may have been closed concurrently by the user.
  }
  const role = getOwnedWindowRole(leaseKey);
  const otherOwnedInWindow = [...automationSessions.entries()].some(([key, lease]) =>
    key !== leaseKey && lease.owned && lease.windowId === session.windowId
    && (lease.preferredTabId !== null || lease.ownedTabIds.size > 0));
  if (!otherOwnedInWindow && ownedContainers[role].windowId === session.windowId) {
    ownedContainers[role].windowId = null;
  }
  return pageId;
}

async function handleFinish(cmd: Command, leaseKey: string): Promise<Result> {
  const mode = cmd.finishMode ?? 'handoff';
  if (mode !== 'handoff' && mode !== 'close') {
    throw new CommandFailure('invalid_finish_mode', 'Expected finishMode "handoff" or "close".');
  }
  return withLeaseMutation(async () => {
    if ((activeCommandCounts.get(leaseKey) ?? 0) > 1) {
      throw new CommandFailure('session_busy', 'Cannot finish a session while another command is running on it.');
    }
    const session = automationSessions.get(leaseKey);
    const sessionName = session?.session ?? getSessionFromKey(leaseKey);
    if (!session) {
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
      return {
        id: cmd.id,
        ok: true,
        data: { finished: true, session: sessionName, mode, handedOffPages: [], closedPages: [] },
      };
    }

    closingLeases.add(leaseKey);
    try {
      // Borrowed user tabs always detach cleanly without ever closing or navigating.
      if (!session.owned) {
        const handedOffPages: string[] = [];
        if (session.preferredTabId !== null) {
          const pageId = await identity.resolveTargetId(session.preferredTabId).catch(() => undefined);
          if (pageId) handedOffPages.push(pageId);
          if (!isTabSharedWithOtherLease(leaseKey, session.preferredTabId)) {
            await safeDetach(session.preferredTabId);
          }
        }
        await removeLeaseSession(leaseKey);
        return {
          id: cmd.id,
          ok: true,
          data: { finished: true, session: sessionName, mode, ownership: 'borrowed', handedOffPages, closedPages: [] },
        };
      }

      const tabIds = getSessionTabIds(session);
      const keepTabIds = new Set<number>();
      if (mode === 'handoff') {
        for (const id of tabIds) keepTabIds.add(id);
      } else if (Array.isArray(cmd.keepPages) && cmd.keepPages.length > 0) {
        for (const pageTargetId of cmd.keepPages) {
          const resolvedId = await identity.resolveTabId(pageTargetId).catch(() => undefined);
          if (resolvedId !== undefined && tabIds.includes(resolvedId)) {
            keepTabIds.add(resolvedId);
          }
        }
      }

      const handedOffPages: string[] = [];
      const closedPages: string[] = [];

      if (keepTabIds.size === 0 && mode === 'close') {
        for (const id of tabIds) {
          const pageId = await identity.resolveTargetId(id).catch(() => undefined);
          if (pageId) closedPages.push(pageId);
        }
        await releaseLeaseUnlocked(leaseKey);
        return {
          id: cmd.id,
          ok: true,
          data: { finished: true, session: sessionName, mode, ownership: 'owned', handedOffPages, closedPages },
        };
      }

      const role = getOwnedWindowRole(leaseKey);
      for (const id of tabIds) {
        if (keepTabIds.has(id)) {
          const pageId = await handoffOwnedTab(leaseKey, session, id);
          if (pageId) handedOffPages.push(pageId);
        } else {
          const pageId = await identity.resolveTargetId(id).catch(() => undefined);
          if (!isTabSharedWithOtherLease(leaseKey, id)) {
            closingTabs.add(id);
            try {
              const tab = await chrome.tabs.get(id).catch(() => null);
              await safeDetach(id);
              if (tab && !tab.pendingUrl && hasOwnedPlacement(tab, session.windowId, role)) {
                if (
                  tabGroupsAvailable
                  && tab.groupId !== undefined
                  && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE
                  && (interactiveGroupLedger.has(tab.groupId) || ownedContainers.interactive.groupId === tab.groupId)
                ) {
                  await chrome.tabs.ungroup(id).catch(() => {});
                }
                await chrome.tabs.remove(id).catch(() => {});
                identity.evictTab(id);
                if (pageId) closedPages.push(pageId);
              }
            } finally {
              closingTabs.delete(id);
            }
          }
        }
      }

      await removeLeaseSession(leaseKey);
      return {
        id: cmd.id,
        ok: true,
        data: { finished: true, session: sessionName, mode, ownership: 'owned', handedOffPages, closedPages },
      };
    } finally {
      closingLeases.delete(leaseKey);
    }
  });
}

async function collectPageMeta(tabId: number): Promise<PageMeta> {
  const getDialog = (executor as {
    getDialogState?: (id: number) => executor.DialogInfo | null;
  }).getDialogState;
  const dialogInfo = typeof getDialog === 'function' ? getDialog(tabId) : null;
  const dialog = dialogInfo
    ? {
      type: dialogInfo.type,
      open: true as const,
      ...(dialogInfo.message ? { message: dialogInfo.message } : {}),
    }
    : null;
  try {
    const tab = await chrome.tabs.get(tabId);
    return {
      ...(tab.url !== undefined ? { url: tab.url } : {}),
      ...(tab.title !== undefined ? { title: tab.title } : {}),
      dialog,
    };
  } catch {
    return { dialog };
  }
}

async function resolveFrameViewportOffset(
  tabId: number,
  targetFrame: { frameId: string; url: string; name: string },
  budgetMs?: number,
): Promise<{ x: number; y: number }> {
  try {
    const owner = await sendDebuggerCommand<{ backendNodeId?: number }>(
      { tabId },
      'DOM.getFrameOwner',
      { frameId: targetFrame.frameId },
      Math.min(budgetMs ?? 5_000, 5_000),
    );
    if (typeof owner?.backendNodeId === 'number') {
      const box = await sendDebuggerCommand<{ model?: { content?: number[] } }>(
        { tabId },
        'DOM.getBoxModel',
        { backendNodeId: owner.backendNodeId },
        Math.min(budgetMs ?? 5_000, 5_000),
      );
      const content = box?.model?.content;
      if (Array.isArray(content) && content.length >= 2 && Number.isFinite(content[0]) && Number.isFinite(content[1])) {
        return { x: content[0], y: content[1] };
      }
    }
  } catch {
    // Fall back to zero offset when DOM.getFrameOwner is unsupported or unmocked.
  }
  return { x: 0, y: 0 };
}

const VALID_INTERACT_OPS = new Set([
  'click',
  'dblclick',
  'hover',
  'resolve',
  'focus',
  'fill',
  'type',
  'press',
  'check',
  'uncheck',
  'select-option',
  'wait',
]);

async function handleInteract(cmd: Command, leaseKey: string): Promise<Result> {
  const op = cmd.op ?? 'click';
  if (!VALID_INTERACT_OPS.has(op)) {
    throw new CommandFailure(
      'invalid_interaction',
      'Expected click, dblclick, hover, resolve, focus, fill, type, press, check, uncheck, select-option or wait.',
    );
  }
  const locator = cmd.locator;
  const hasLocator = hasLocatorCriteria(locator);
  if (op !== 'press' && !hasLocator) {
    return { id: cmd.id, ok: false, error: 'interact requires locator.css or a semantic locator field' };
  }

  const fillValue = typeof cmd.value === 'string' ? cmd.value : (typeof cmd.text === 'string' ? cmd.text : undefined);
  if ((op === 'fill' || op === 'type') && fillValue === undefined) {
    throw new CommandFailure('invalid_interaction', `interact ${op} requires a string value.`);
  }
  const pressKeyName = typeof cmd.key === 'string' && cmd.key
    ? cmd.key
    : (typeof cmd.value === 'string' && cmd.value ? cmd.value : undefined);
  if (op === 'press' && !pressKeyName) {
    throw new CommandFailure('invalid_interaction', 'interact press requires a non-empty key.');
  }
  const waitState = cmd.state ?? 'visible';
  if (op === 'wait' && waitState !== 'visible' && waitState !== 'hidden' && waitState !== 'attached' && waitState !== 'detached') {
    throw new CommandFailure('invalid_interaction', `Unsupported wait state: ${String(waitState)}`);
  }

  const tabId = await resolvePageTabId(cmd, leaseKey);
  const lease = automationSessions.get(leaseKey);
  const aggressive = getSurfaceFromKey(leaseKey) === 'browser';

  let targetFrame: { index: number; frameId: string; url: string; name: string } | undefined;
  if (cmd.frameIndex != null) {
    const tree = await executor.getFrameTree(tabId);
    const frames = await withFrameTargets(tabId, tree, enumerateCrossOriginFrames(tree));
    if (cmd.frameIndex < 0 || cmd.frameIndex >= frames.length) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'frame_out_of_range',
        error: `Frame index ${cmd.frameIndex} out of range (${frames.length} cross-origin frames available)`,
      };
    }
    targetFrame = frames[cmd.frameIndex];
  }

  const evalInTarget = async (expression: string, budgetMs?: number): Promise<unknown> => {
    if (targetFrame) {
      return executor.evaluateInFrame(tabId, expression, targetFrame.frameId, aggressive, budgetMs);
    }
    return executor.evaluateAsync(tabId, expression, aggressive, budgetMs);
  };

  const evalQuickInTarget = async (expression: string): Promise<{ value: unknown }> => {
    if (targetFrame) {
      const value = await executor.evaluateInFrame(tabId, expression, targetFrame.frameId, aggressive, commandBudgetMs(cmd));
      return { value };
    }
    const res = await sendDebuggerCommand<{
      result?: { value?: unknown };
      exceptionDetails?: { exception?: { description?: string }; text?: string };
    }>(
      { tabId },
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      commandBudgetMs(cmd),
    );
    if (res.exceptionDetails) {
      const errMsg = res.exceptionDetails.exception?.description
        || res.exceptionDetails.text
        || 'Eval error';
      throw new CommandFailure('evaluation_failed', errMsg);
    }
    return { value: res.result?.value };
  };

  const interactResult = async (payload: Record<string, unknown>): Promise<Result> => {
    const pageMeta = await collectPageMeta(tabId);
    const res = await pageScopedResult(cmd.id, tabId, { ...payload, pageMeta });
    return { ...res, pageMeta };
  };

  const interrupted = () => new CommandFailure(
    'command_result_unknown',
    'The browser did not confirm the complete gesture.',
    'Inspect the page before retrying.',
  );

  const rethrowPreservingDialog = (err: unknown, gestureStarted: boolean): never => {
    if (err instanceof CommandFailure && err.code === 'javascript_dialog_open') {
      throw err;
    }
    const getDialog = (executor as { getDialogState?: (id: number) => executor.DialogInfo | null }).getDialogState;
    if (typeof getDialog === 'function' && getDialog(tabId) !== null) {
      throw new CommandFailure(
        'javascript_dialog_open',
        `JavaScript dialog is open on tab ${tabId}.`,
        'Handle the dialog in the browser or use browser dialog accept or dismiss for this session.',
      );
    }
    if (err instanceof CommandFailure && err.code === 'command_result_unknown') {
      throw err;
    }
    if (gestureStarted) throw interrupted();
    throw err;
  };

  const assertStillSameTarget = async (): Promise<void> => {
    const tab = await chrome.tabs.get(tabId);
    if (!lease || automationSessions.get(leaseKey) !== lease || tab.pendingUrl) {
      throw new CommandFailure('target_navigated', 'The locator page changed while waiting.');
    }
    assertBoundTabIdentity(leaseKey, lease, tab);
  };

  const nativeHiddenResult = (): Result => ({
    id: cmd.id,
    ok: false,
    errorCode: 'native_input_hidden',
    error: 'Native input requires a visible browser page; input was not dispatched.',
    errorHint: 'Select the target tab and restore/uncover its browser window, then retry.',
  });

  // Page-level `press` when no locator is provided
  if (op === 'press' && !hasLocator) {
    await executor.ensureAttached(tabId, aggressive);
    await assertStillSameTarget();
    commandBudgetMs(cmd);
    if (aggressive) {
      const vis = await evalQuickInTarget('typeof document.visibilityState === "string" ? document.visibilityState : "unknown"');
      if (vis.value !== 'visible') return nativeHiddenResult();
    }
    const parsed = parseKeyChord(pressKeyName!);
    const { keyDown, keyUp } = cdpKeyPressEvents(parsed.key, keyModifierFlags(parsed.modifiers));
    let keySent = false;
    try {
      const down = sendDebuggerCommand({ tabId }, 'Input.dispatchKeyEvent', keyDown, commandBudgetMs(cmd));
      keySent = true;
      await down;
      await sendDebuggerCommand({ tabId }, 'Input.dispatchKeyEvent', keyUp, commandBudgetMs(cmd));
    } catch (err) {
      rethrowPreservingDialog(err, keySent);
    }
    return interactResult({ pressed: true, key: pressKeyName });
  }

  const cdpBudgetMs = commandBudgetMs(cmd);
  const requestedTimeoutMs = typeof cmd.timeoutMs === 'number' && cmd.timeoutMs > 0 ? cmd.timeoutMs : 8_000;
  const timeoutMs = cdpBudgetMs !== undefined ? Math.min(requestedTimeoutMs, cdpBudgetMs) : requestedTimeoutMs;
  const isPointerClick = op === 'click' || op === 'dblclick' || op === 'check' || op === 'uncheck';
  const needsEnabled = isPointerClick || op === 'fill' || op === 'type' || op === 'select-option';
  const waitExpr = op === 'click' || op === 'dblclick' || op === 'hover' || op === 'resolve'
    ? locatorWaitExpression(locator!, timeoutMs, op === 'click' || op === 'dblclick')
    : locatorWaitExpression(locator!, timeoutMs, {
      forClick: op === 'wait' ? false : needsEnabled,
      state: op === 'wait' ? waitState : 'visible',
      checkStability: isPointerClick,
      hitTest: isPointerClick,
    });
  const waitBudget = Math.min(cdpBudgetMs ?? Infinity, timeoutMs + 2_000);
  const waited = await evalInTarget(waitExpr, waitBudget) as {
    error?: { code?: string; message?: string; hint?: string };
    matches_n?: number;
    match_level?: string;
    state?: string;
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

  if (op === 'wait') {
    return interactResult({
      waited: true,
      state: waitState,
      matches_n: waited?.matches_n ?? (waitState === 'detached' ? 0 : 1),
      match_level: waited?.match_level ?? 'exact',
      ...(waited?.rect ? { rect: waited.rect } : {}),
      ...(waited?.tag ? { tag: waited.tag } : {}),
    });
  }

  const rect = waited?.rect;
  if (waited?.matches_n !== 1 || !waited.match_level || !rect
    || !Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !(rect.w > 0) || !(rect.h > 0)) {
    return { id: cmd.id, ok: false, error: 'Locator resolved without a clickable rect', errorCode: 'locator_timeout' };
  }
  if (op === 'resolve') {
    return interactResult({
      matches_n: 1,
      match_level: waited.match_level,
      rect,
      tag: waited.tag,
    });
  }

  // Waiting and hover can both change the page. Never reattach or select a
  // replacement tab between locator resolution and the actual gesture.
  await assertStillSameTarget();
  commandBudgetMs(cmd);

  if (op === 'focus') {
    const focused = await evalQuickInTarget(locatorFocusExpression());
    const focusOutcome = focused.value as { ok?: boolean; active?: boolean } | null;
    if (!focusOutcome || focusOutcome.ok !== true) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'not_focusable',
        error: 'Target element is detached or does not support focus.',
      };
    }
    return interactResult({
      focused: true,
      active: focusOutcome.active === true,
      matches_n: 1,
      match_level: waited.match_level,
      rect,
      ...(waited.tag ? { tag: waited.tag } : {}),
    });
  }

  if (op === 'select-option') {
    const requestedValues = Array.isArray(cmd.values)
      ? cmd.values
      : (typeof cmd.value === 'string' ? [cmd.value] : (typeof cmd.text === 'string' ? [cmd.text] : []));
    const res = await evalQuickInTarget(locatorSelectOptionExpression(requestedValues));
    const outcome = res.value as {
      ok?: boolean;
      code?: string;
      message?: string;
      hint?: string;
      values?: string[];
      labels?: string[];
    } | null;
    if (!outcome?.ok) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: outcome?.code ?? 'not_selectable',
        error: outcome?.message ?? 'Failed to select option',
        ...(outcome?.hint ? { errorHint: outcome.hint } : {}),
      };
    }
    return interactResult({
      selected: outcome.values ?? [],
      values: outcome.values ?? [],
      labels: outcome.labels ?? [],
      value: outcome.values?.[0] ?? '',
      label: outcome.labels?.[0] ?? '',
      matches_n: 1,
      match_level: waited.match_level,
    });
  }

  if (op === 'fill') {
    const text = fillValue!;
    const prepRes = await evalQuickInTarget(locatorPrepareFillExpression(text));
    const prep = prepRes.value as {
      ok?: boolean;
      reason?: string;
      tag?: string;
      type?: string;
      mode?: 'input' | 'textarea' | 'contenteditable';
      hadContent?: boolean;
      filledInPage?: boolean;
    } | null;
    if (!prep?.ok) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'not_editable',
        error: `Target <${prep?.tag || waited.tag || 'element'}> is not a fillable input, textarea, or contenteditable element.`,
        errorHint: 'Use browser state to pick an editable target, or use interact op="press" for keyboard shortcuts.',
      };
    }

    if (!prep.filledInPage) {
      let inputStarted = false;
      try {
        if (prep.mode === 'contenteditable' && prep.hadContent) {
          if (waited.visibilityState === 'visible') {
            const { keyDown, keyUp } = cdpKeyPressEvents('Backspace', 0);
            const del = sendDebuggerCommand({ tabId }, 'Input.dispatchKeyEvent', keyDown, commandBudgetMs(cmd));
            inputStarted = true;
            await del;
            await sendDebuggerCommand({ tabId }, 'Input.dispatchKeyEvent', keyUp, commandBudgetMs(cmd));
          } else {
            await evalQuickInTarget(locatorDomFillFallbackExpression(''));
          }
        }
        if (text !== '') {
          const ins = sendDebuggerCommand({ tabId }, 'Input.insertText', { text }, commandBudgetMs(cmd));
          inputStarted = true;
          await ins;
        }
      } catch (err) {
        rethrowPreservingDialog(err, inputStarted);
      }
    }

    let verifyRes = await evalQuickInTarget(locatorVerifyFillExpression(text));
    let verified = verifyRes.value as {
      ok?: boolean;
      actual?: string;
      expected?: string;
      length?: number;
      mode?: 'input' | 'textarea' | 'contenteditable';
    } | null;

    // Fallback to native prototype setter only when native insertText left an empty
    // control untouched (e.g. input[type=number] or hidden tab) or when clearing to ""
    // left residual content — never overwrite an intentional onInput formatting transform!
    if (!prep.filledInPage && verified?.ok === false && ((text !== '' && verified.actual === '') || text === '')) {
      await evalQuickInTarget(locatorDomFillFallbackExpression(text));
      verifyRes = await evalQuickInTarget(locatorVerifyFillExpression(text));
      verified = verifyRes.value as typeof verified;
    }

    const actual = typeof verified?.actual === 'string' ? verified.actual : '';
    const mode = verified?.mode ?? prep.mode;
    return interactResult({
      filled: true,
      verified: verified?.ok === true,
      expected: text,
      actual,
      length: actual.length,
      ...(mode ? { mode } : {}),
      matches_n: 1,
      match_level: waited.match_level,
    });
  }

  if (op === 'type') {
    const text = fillValue!;
    if (aggressive && waited.visibilityState !== 'visible') {
      return nativeHiddenResult();
    }
    await evalQuickInTarget(locatorFocusExpression());
    const delayMs = typeof cmd.delayMs === 'number' && cmd.delayMs > 0 ? Math.min(cmd.delayMs, 5_000) : 0;
    let started = false;
    try {
      if (waited.visibilityState !== 'visible' && !aggressive) {
        await evalQuickInTarget(locatorDomFillFallbackExpression(text));
      } else if (delayMs > 0) {
        for (const ch of [...text]) {
          commandBudgetMs(cmd);
          const { keyDown, keyUp } = cdpKeyPressEvents(ch, 0);
          if (keyDown.type === 'keyDown') {
            const p = sendDebuggerCommand({ tabId }, 'Input.dispatchKeyEvent', keyDown, commandBudgetMs(cmd));
            started = true;
            await p;
            await sendDebuggerCommand({ tabId }, 'Input.dispatchKeyEvent', keyUp, commandBudgetMs(cmd));
          } else {
            const p = sendDebuggerCommand({ tabId }, 'Input.insertText', { text: ch }, commandBudgetMs(cmd));
            started = true;
            await p;
          }
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      } else if (text !== '') {
        const p = sendDebuggerCommand({ tabId }, 'Input.insertText', { text }, commandBudgetMs(cmd));
        started = true;
        await p;
      }
    } catch (err) {
      rethrowPreservingDialog(err, started);
    }
    return interactResult({
      typed: true,
      length: text.length,
      matches_n: 1,
      match_level: waited.match_level,
    });
  }

  if (op === 'press') {
    if (aggressive && waited.visibilityState !== 'visible') {
      return nativeHiddenResult();
    }
    await evalQuickInTarget(locatorFocusExpression());
    const parsed = parseKeyChord(pressKeyName!);
    const { keyDown, keyUp } = cdpKeyPressEvents(parsed.key, keyModifierFlags(parsed.modifiers));
    let keySent = false;
    try {
      const down = sendDebuggerCommand({ tabId }, 'Input.dispatchKeyEvent', keyDown, commandBudgetMs(cmd));
      keySent = true;
      await down;
      await sendDebuggerCommand({ tabId }, 'Input.dispatchKeyEvent', keyUp, commandBudgetMs(cmd));
    } catch (err) {
      rethrowPreservingDialog(err, keySent);
    }
    return interactResult({
      pressed: true,
      key: pressKeyName,
      matches_n: 1,
      match_level: waited.match_level,
    });
  }

  const target = { tabId };
  const frameOffset = targetFrame
    ? await resolveFrameViewportOffset(tabId, targetFrame, commandBudgetMs(cmd))
    : { x: 0, y: 0 };
  const dispatchX = rect.x + frameOffset.x;
  const dispatchY = rect.y + frameOffset.y;

  const checkPoint = async (click: boolean) => {
    if (targetFrame) {
      const value = await executor.evaluateInFrame(
        tabId,
        locatorConfirmExpression(rect.x, rect.y, click),
        targetFrame.frameId,
        aggressive,
        commandBudgetMs(cmd),
      );
      if (click && typeof value !== 'boolean') throw interrupted();
      return value === true;
    }
    const result = await sendDebuggerCommand<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
      target,
      'Runtime.evaluate',
      {
        expression: locatorConfirmExpression(rect.x, rect.y, click),
        returnByValue: true,
      },
      commandBudgetMs(cmd),
    );
    if (click && (result.exceptionDetails || typeof result.result?.value !== 'boolean')) throw interrupted();
    return result.result?.value === true;
  };

  const executePointerClick = async (clicks: number): Promise<'cdp' | 'js' | null> => {
    commandBudgetMs(cmd);
    if (waited.visibilityState !== 'visible') {
      if (!aggressive && clicks === 1 && await checkPoint(true)) {
        return 'js';
      }
      return null;
    }
    if (cmd.windowMode === 'foreground' && !targetFrame) {
      await sendDebuggerCommand(
        target,
        'Runtime.evaluate',
        { expression: cursorOverlayExpression(dispatchX, dispatchY) },
        Math.min(commandBudgetMs(cmd) ?? Infinity, 2_000),
      );
    }
    const mouse = (type: string, clickCount?: number) => sendDebuggerCommand(target, 'Input.dispatchMouseEvent', {
      type,
      x: dispatchX,
      y: dispatchY,
      ...(clickCount && { button: 'left', clickCount }),
    }, commandBudgetMs(cmd));
    await mouse('mouseMoved');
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
      rethrowPreservingDialog(err, pressed);
    }
    return 'cdp';
  };

  if (op === 'check' || op === 'uncheck') {
    const desired = op === 'check';
    const beforeRes = await evalQuickInTarget(locatorReadCheckableExpression());
    const before = beforeRes.value as {
      ok?: boolean;
      checked?: boolean;
      disabled?: boolean;
      kind?: string;
    } | null;
    if (!before?.ok) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'not_checkable',
        error: 'Target is not a checkbox, radio, switch, or aria-checked control.',
        errorHint: 'Pick an input[type=checkbox], input[type=radio], or role=checkbox/switch target.',
      };
    }
    if (before.disabled) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'not_checkable',
        error: `Target is disabled and cannot be ${desired ? 'checked' : 'unchecked'}.`,
      };
    }
    if ((before.kind === 'radio' || before.kind === 'menuitemradio') && !desired) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'not_checkable',
        error: 'Radio buttons cannot be unchecked directly.',
        errorHint: 'Check another radio option in the same group instead.',
      };
    }
    if (before.checked === desired) {
      return interactResult({
        checked: desired,
        changed: false,
        ...(before.kind ? { kind: before.kind } : {}),
        matches_n: 1,
        match_level: waited.match_level,
      });
    }

    const clickMethod = await executePointerClick(1);
    if (!clickMethod) return nativeHiddenResult();

    type CheckableState = {
      ok?: boolean;
      checked?: boolean;
      disabled?: boolean;
      kind?: string;
    };
    let after: CheckableState | null = null;
    try {
      const afterRes = await evalQuickInTarget(locatorReadCheckableExpression());
      after = (afterRes.value as CheckableState | null) ?? null;
    } catch (err) {
      rethrowPreservingDialog(err, true);
    }
    if (!after?.ok || after.checked !== desired) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: 'not_checkable',
        error: `Target did not become ${desired ? 'checked' : 'unchecked'} after click.`,
        errorHint: 'The control may be prevented by app logic or require clicking its visible label.',
      };
    }
    return interactResult({
      checked: desired,
      changed: true,
      click_method: clickMethod,
      ...(after.kind ? { kind: after.kind } : {}),
      matches_n: 1,
      match_level: waited.match_level,
      rect,
    });
  }

  const clicks = op === 'hover' ? 0 : op === 'dblclick' ? 2 : 1;
  const clickMethod = await executePointerClick(clicks);
  if (!clickMethod) return nativeHiddenResult();

  return interactResult({
    ...(op === 'hover' ? { hovered: true } : { clicked: true }),
    matches_n: 1,
    match_level: waited.match_level,
    click_method: clickMethod,
    rect,
  });
}

export const __test__ = {
  handleExec,
  handleNavigate,
  isTargetUrl,
  handleTabs,
  handleBind,
  handleInteract,
  handleConsole,
  handleDialogCommand,
  handleFinish,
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
    clearWsHandshakeTimer();
    if (wsKeepaliveTimer) clearInterval(wsKeepaliveTimer);
    wsKeepaliveTimer = null;
    wsKeepaliveSocket = null;
    connectInFlight = null;
    ws = null;
    wsConnectStartedAt = 0;
    wsDaemonSupportsPong = false;
    wsHelloAcked = false;
    wsLastPongAt = 0;
    wsMissedPongs = 0;
    wsUnregisteredRehelloSent = false;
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
  setSession: (
    leaseKey: string,
    session: { windowId: number; owned: boolean; preferredTabId: number | null; ownedTabIds?: number[] },
  ) => {
    setLeaseSession(leaseKey, {
      session: getSessionFromKey(leaseKey),
      surface: getSurfaceFromKey(leaseKey),
      kind: session.owned ? 'owned' : 'bound',
      ...session,
    });
  },
};
