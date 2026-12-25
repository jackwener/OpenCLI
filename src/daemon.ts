/**
 * opencli micro-daemon — HTTP + WebSocket bridge between CLI and Chrome Extension.
 *
 * Architecture:
 *   CLI → HTTP POST /command → daemon → WebSocket → Extension
 *   Extension → WebSocket result → daemon → HTTP response → CLI
 *
 * Security (defense-in-depth against browser-based CSRF & extension hijacking):
 *   1. Origin check — reject HTTP/WS from invalid or non-extension origins
 *      (strict 32-char `chrome-extension://[a-p]{32}`, optional ID allowlist)
 *   2. Custom header — require X-OpenCLI header (browsers can't send it
 *      without CORS preflight, which we deny)
 *   3. No CORS headers on command endpoints — only /ping is readable from an
 *      allowed Browser Bridge extension origin so the extension can probe
 *      daemon reachability
 *   4. Body size limit — 1 MB max to prevent OOM
 *   5. WebSocket verifyClient — require a valid extension Origin (rejects
 *      missing Origin and non-extension upgrades before connection opens)
 *   6. Profile binding isolation — active contextIds are bound to the owning
 *      extension origin so another extension cannot evict or answer for it
 *
 * Lifecycle:
 *   - Auto-spawned by opencli on first browser command
 *   - Persistent — stays alive until explicit shutdown, SIGTERM, or uninstall
 *   - Listens on 127.0.0.1:19825 (plus [::1]:19825 for legacy `localhost` clients)
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { DAEMON_HOST, DEFAULT_DAEMON_PORT, isIgnorableDaemonPortEnv, unsupportedDaemonPortEnvMessage } from './constants.js';
import { ConfigError, EXIT_CODES } from './errors.js';
import { log } from './logger.js';
import { PKG_VERSION } from './version.js';
import { DEFAULT_CONTEXT_ID } from './browser/profile.js';
import { recordExtensionVersion } from './update-check.js';
import {
  DAEMON_DRAINING_CODE,
  PROFILE_DISCONNECTED_HINT,
  buildCommandDispatchFailure,
  buildCommandTimeoutFailure,
  buildDaemonBusyFailure,
  buildExtensionDisconnectFailure,
  getResponseCorsHeaders,
  isAllowedExtensionOrigin,
  parseChromeExtensionOrigin,
  resolveProfileRoute,
  type DaemonOccupant,
  type ParsedExtensionOrigin,
} from './daemon-utils.js';
import { DaemonFileLogger, type DaemonLogLevel } from './daemon-log.js';
import { loadUserConfig } from './user-config.js';
import {
  SESSION_LEASE_TTL_MS,
  SessionLeaseRegistry,
  buildSessionBusyFailure,
  getSessionLeaseKey,
  isSessionLeaseCommand,
  parsePidFromCommandId,
} from './session-lease.js';
import { SLOT_WAIT_DEFAULT_MS, SiteSlotScheduler, SlotAdmission, parseSlotPolicy, validSlotWaitMs } from './site-slots.js';

const PORT = DEFAULT_DAEMON_PORT;
if (!isIgnorableDaemonPortEnv(process.env.OPENCLI_DAEMON_PORT)) {
  log.error(unsupportedDaemonPortEnvMessage(process.env.OPENCLI_DAEMON_PORT));
  process.exit(EXIT_CODES.USAGE_ERROR);
}

let allowedExtensionIds: ReadonlySet<string>;
try {
  allowedExtensionIds = loadUserConfig().allowedExtensionIds;
} catch (err) {
  log.error(`[daemon] ${err instanceof Error ? err.message : String(err)}`);
  if (err instanceof ConfigError && err.hint) log.error(`[daemon] ${err.hint}`);
  process.exit(EXIT_CODES.CONFIG_ERROR);
}
const allowedExtensionIdList = allowedExtensionIds.size > 0 ? [...allowedExtensionIds].sort() : undefined;
if (allowedExtensionIdList) {
  log.info(`[daemon] Extension ID allowlist active: ${allowedExtensionIdList.join(', ')}`);
}

// ─── State ───────────────────────────────────────────────────────────

type ExtensionProfileConnection = {
  contextId: string;
  origin: string;
  extensionId: string;
  ws: WebSocket;
  extensionVersion: string | null;
  extensionCompatRange: string | null;
  supportsPong: boolean;
  lastSeenAt: number;
};

const extensionProfiles = new Map<string, ExtensionProfileConnection>();
type PendingSettler = {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
};
type PendingEntry = {
  contextId: string;
  origin: string;
  action: string;
  command?: string;
  startedAt: number;
  pid: number | null;
  dispatched: boolean;
  /**
   * All HTTP requests waiting on this command id. The first settler is the
   * original request; transport retries with the same id attach here instead
   * of re-dispatching, so a retry never re-executes a command that is still
   * running.
   */
  settlers: PendingSettler[];
  timer: ReturnType<typeof setTimeout>;
  /**
   * Set for lease-eligible commands: while this entry is pending, the holder
   * is alive even past the lease TTL (a single exec can outlast it), and
   * settling refreshes the lease so the TTL clock restarts cleanly.
   */
  leaseKey?: string;
  runId?: string;
  activityKey?: string;
};
const pending = new Map<string, PendingEntry>();
const daemonLogger = new DaemonFileLogger();
let activeDrainRequests = 0;
let shuttingDown = false;
let shutdownDrained = false;
let shutdownStarted = false;
const drainListeners = new Set<() => void>();
const MAX_EXT_LOG_MSG_CHARS = 4096;

function wakeAllDrainListeners(): void {
  for (const listener of [...drainListeners]) listener();
}

// One logical write lease per (contextId, surface, persistent site session).
// Serializes concurrent adapter write commands so a retry can't drive the same
// Chrome tab as a still-running command. Stale leases self-expire (see
// session-lease.ts).
const sessionLeases = new SessionLeaseRegistry();
type TrackedSessionClient = {
  pid: number | null;
  command: string;
  lastActivityAt: number;
};
const SESSION_ACTIVITY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSION_ACTIVITY_ENTRIES = 500;
const sessionActivity = new Map<string, TrackedSessionClient>();

function recordSessionActivity(key: string, entry: TrackedSessionClient): void {
  // Refresh insertion order so eviction always drops the oldest idle entries.
  sessionActivity.delete(key);
  sessionActivity.set(key, entry);
  if (sessionActivity.size <= MAX_SESSION_ACTIVITY_ENTRIES) return;
  for (const [k, tracked] of sessionActivity) {
    if (entry.lastActivityAt - tracked.lastActivityAt > SESSION_ACTIVITY_TTL_MS || sessionActivity.size > MAX_SESSION_ACTIVITY_ENTRIES) {
      sessionActivity.delete(k);
    }
    if (sessionActivity.size <= MAX_SESSION_ACTIVITY_ENTRIES) break;
  }
}

function listSessionActivity(now: number) {
  const out: Array<{ key: string; pid: number | null; command: string; lastActivityAt: number; inFlight: boolean }> = [];
  for (const [key, tracked] of sessionActivity) {
    if (now - tracked.lastActivityAt > SESSION_ACTIVITY_TTL_MS) {
      sessionActivity.delete(key);
      continue;
    }
    const inFlight = [...pending.values()].some((entry) => entry.activityKey === key);
    out.push({ key, ...tracked, inFlight });
  }
  return out;
}

// Per-(contextId, site) slot pools with a cancellable admission queue
// (site-slots.ts). A queued slot-acquire is an open HTTP request.
const slotAdmission = new SlotAdmission({
  scheduler: new SiteSlotScheduler({ ttlMs: SESSION_LEASE_TTL_MS }),
  routeFailure: (contextId) => {
    const route = resolveExtensionConnection(contextId, undefined);
    return route.connection ? null : { errorCode: route.errorCode, error: route.error };
  },
  hasPendingWork: (runId) => runHasPendingWork(runId),
  log: (msg) => recordDaemonEvent('info', 'slot_event', msg, { emitStderr: false }),
});

/** A TTL-stale lease holder with a command still in flight is alive, not dead. */
function runHasPendingWork(runId: string): boolean {
  for (const entry of pending.values()) {
    if (entry.runId === runId) return true;
  }
  return false;
}

function listActiveOccupants(now: number = Date.now()): DaemonOccupant[] {
  const occupants: DaemonOccupant[] = [];
  for (const [id, entry] of pending) {
    occupants.push({
      kind: 'pending',
      id,
      contextId: entry.contextId,
      action: entry.action,
      ...(entry.command ? { command: entry.command } : {}),
      ...(entry.runId ? { runId: entry.runId } : {}),
      pid: entry.pid,
      ageMs: Math.max(0, now - entry.startedAt),
    });
  }
  for (const lease of sessionLeases.list(now, runHasPendingWork)) {
    const contextId = lease.key.split('\u241f')[0] || 'unknown';
    occupants.push({
      kind: 'lease',
      key: lease.key,
      contextId,
      command: lease.command,
      runId: lease.runId,
      pid: lease.pid,
      ageMs: Math.max(0, now - lease.startedAt),
    });
  }
  for (const slot of slotAdmission.list()) {
    if (slot.runId === null && slot.waiting === 0) continue;
    const contextId = slot.key.split('\u241f')[0] || 'unknown';
    occupants.push({
      kind: 'slot',
      key: slot.key,
      contextId,
      slot: slot.slot,
      runId: slot.runId,
      pid: slot.runId ? parsePidFromCommandId(slot.runId) : null,
      waiting: slot.waiting,
    });
  }
  return occupants;
}

function isRunAlreadyActive(runId: string | undefined, now: number = Date.now()): boolean {
  if (!runId) return false;
  if (runHasPendingWork(runId)) return true;
  if (sessionLeases.list(now, runHasPendingWork).some((l) => l.runId === runId)) return true;
  if (slotAdmission.list().some((s) => s.runId === runId)) return true;
  return false;
}

function notifyDrainWaiters(): void {
  if (activeDrainRequests <= 0) return;
  if (!shuttingDown && listActiveOccupants().length > 0) return;
  wakeAllDrainListeners();
}

function settlePending(id: string, entry: PendingEntry, outcome: { data?: unknown; error?: Error }): void {
  clearTimeout(entry.timer);
  pending.delete(id);
  // A settling command is proof of holder liveness — restart the TTL clock so
  // an exec that outlived the TTL hands over to normal heartbeats seamlessly.
  if (entry.leaseKey && entry.runId) sessionLeases.heartbeat(entry.leaseKey, entry.runId, Date.now());
  if (entry.runId) slotAdmission.onWorkSettled(entry.runId);
  for (const settler of entry.settlers) {
    if (outcome.error) settler.reject(outcome.error);
    else settler.resolve(outcome.data);
  }
  notifyDrainWaiters();
}
let commandResultUnknownCount = 0;
// Extension & daemon log ring buffer
interface LogEntry {
  level: string;
  msg: string;
  ts: number;
  event?: string;
  contextId?: string;
  reason?: string;
}
const LOG_BUFFER_SIZE = 200;
const logBuffer: LogEntry[] = [];

class DaemonCommandFailure extends Error {
  constructor(
    message: string,
    readonly errorCode?: string,
    readonly errorHint?: string,
    readonly status: number = 400,
  ) {
    super(message);
    this.name = 'DaemonCommandFailure';
  }
}

function pushLog(entry: LogEntry): void {
  logBuffer.push(entry);
  if (logBuffer.length > LOG_BUFFER_SIZE) logBuffer.shift();
}

function recordDaemonEvent(
  level: DaemonLogLevel,
  event: string,
  msg: string,
  meta?: {
    ts?: number;
    contextId?: string;
    extensionId?: string;
    code?: number;
    reason?: string;
    details?: Record<string, unknown>;
    emitStderr?: boolean;
  },
): void {
  const ts = meta?.ts ?? Date.now();
  if (meta?.emitStderr !== false) {
    if (level === 'error') log.error(msg);
    else if (level === 'warn') log.warn(msg);
    else log.info(msg);
  }
  pushLog({
    level,
    msg,
    ts,
    event,
    ...(meta?.contextId !== undefined ? { contextId: meta.contextId } : {}),
    ...(meta?.reason !== undefined ? { reason: meta.reason } : {}),
  });
  daemonLogger.write(level, event, msg, {
    ts,
    contextId: meta?.contextId,
    extensionId: meta?.extensionId,
    code: meta?.code,
    reason: meta?.reason,
    details: meta?.details,
  });
}

function findProfileByWs(ws: WebSocket): ExtensionProfileConnection | undefined {
  for (const connection of extensionProfiles.values()) {
    if (connection.ws === ws) return connection;
  }
  return undefined;
}

function activeProfiles(): ExtensionProfileConnection[] {
  return [...extensionProfiles.values()].filter((entry) => entry.ws.readyState === WebSocket.OPEN);
}

/** Stale defaults we already warned about — one log line per daemon lifetime. */
const staleDefaultWarned = new Set<string>();

function resolveExtensionConnection(contextId?: string, preferredContextId?: string): {
  connection?: ExtensionProfileConnection;
  errorCode?: 'extension_not_connected' | 'profile_required' | 'profile_disconnected';
  error?: string;
  errorHint?: string;
} {
  const route = resolveProfileRoute({
    requestedContextId: typeof contextId === 'string' ? contextId : undefined,
    preferredContextId: typeof preferredContextId === 'string' ? preferredContextId : undefined,
    connectedContextIds: activeProfiles().map((entry) => entry.contextId),
  });
  if (!route.ok) {
    return { errorCode: route.errorCode, error: route.error, ...(route.errorHint ? { errorHint: route.errorHint } : {}) };
  }
  if (route.fallbackFrom && !staleDefaultWarned.has(route.fallbackFrom)) {
    staleDefaultWarned.add(route.fallbackFrom);
    log.warn(
      `[daemon] Default profile "${route.fallbackFrom}" is not connected; ` +
      `using the only connected profile "${route.contextId}". Update the default with: opencli profile use <name>`,
    );
  }
  const connection = extensionProfiles.get(route.contextId);
  if (connection?.ws.readyState === WebSocket.OPEN) return { connection };
  // Connection raced away between arbitration and lookup.
  return {
    errorCode: 'profile_disconnected',
    error: `Browser profile "${route.contextId}" is not connected.`,
    errorHint: PROFILE_DISCONNECTED_HINT,
  };
}

type ExtensionRegistrationResult =
  | { ok: true; connection: ExtensionProfileConnection; replacedPrevious: boolean }
  | { ok: false; contextId: string; ownerExtensionId: string };

function registerExtensionConnection(
  ws: WebSocket,
  rawContextId: unknown,
  parsedOrigin: ParsedExtensionOrigin,
): ExtensionRegistrationResult {
  const contextId = typeof rawContextId === 'string' && rawContextId.trim()
    ? rawContextId.trim()
    : DEFAULT_CONTEXT_ID;
  const previous = extensionProfiles.get(contextId);
  let replacedPrevious = false;
  if (previous && previous.ws !== ws) {
    if (previous.ws.readyState !== WebSocket.CLOSED && previous.origin !== parsedOrigin.origin) {
      return { ok: false, contextId, ownerExtensionId: previous.extensionId };
    }
    if (previous.ws.readyState !== WebSocket.CLOSED) {
      replacedPrevious = true;
      previous.ws.close(1000, 'replaced_by_reconnect');
    }
  }
  const existing = [...extensionProfiles.entries()].find(([, entry]) => entry.ws === ws);
  if (existing && existing[0] !== contextId) extensionProfiles.delete(existing[0]);

  const current = extensionProfiles.get(contextId);
  const connection: ExtensionProfileConnection = {
    contextId,
    origin: parsedOrigin.origin,
    extensionId: parsedOrigin.extensionId,
    ws,
    extensionVersion: current?.ws === ws ? current.extensionVersion : null,
    extensionCompatRange: current?.ws === ws ? current.extensionCompatRange : null,
    supportsPong: current?.ws === ws ? current.supportsPong : false,
    lastSeenAt: Date.now(),
  };
  extensionProfiles.set(contextId, connection);
  return { ok: true, connection, replacedPrevious };
}

function unregisterExtensionConnection(ws: WebSocket): { contextId?: string; pendingAborted: number } {
  let removedContextId: string | undefined;
  let pendingAborted = 0;
  for (const [contextId, connection] of extensionProfiles.entries()) {
    if (connection.ws !== ws) continue;
    removedContextId = contextId;
    extensionProfiles.delete(contextId);
    for (const [id, p] of pending) {
      if (p.contextId !== contextId) continue;
      pendingAborted++;
      const failure = buildExtensionDisconnectFailure({
        contextId,
        action: p.action,
        dispatched: p.dispatched,
      });
      if (failure.countAsCommandResultUnknown) {
        commandResultUnknownCount++;
        recordDaemonEvent(
          'warn',
          'command_result_unknown',
          `[daemon] Command result unknown after extension disconnect (id=${id}, action=${p.action}, context=${contextId})`,
          { contextId, details: { id, action: p.action } },
        );
      }
      settlePending(id, p, { error: new DaemonCommandFailure(failure.message, failure.errorCode, failure.errorHint, failure.status) });
    }
  }
  return { contextId: removedContextId, pendingAborted };
}

// ─── HTTP Server ─────────────────────────────────────────────────────

const MAX_BODY = 1024 * 1024; // 1 MB — commands are tiny; this prevents OOM

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { aborted = true; req.destroy(); reject(new Error('Body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks).toString('utf-8')); });
    req.on('error', (err) => { if (!aborted) reject(err); });
  });
}

function jsonResponse(
  res: ServerResponse,
  status: number,
  data: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(data));
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // ─── Security: Origin & custom-header check ──────────────────────
  // Block browser-based CSRF: browsers always send an Origin header on
  // cross-origin requests.  Node.js CLI fetch does NOT send Origin, so
  // legitimate CLI requests pass through.  Chrome Extension connects via
  // WebSocket (which bypasses this HTTP handler entirely).
  const origin = req.headers['origin'] as string | undefined;
  if (origin !== undefined && !isAllowedExtensionOrigin(origin, allowedExtensionIds)) {
    jsonResponse(res, 403, { ok: false, error: 'Forbidden: cross-origin request blocked' });
    return;
  }

  // CORS: do NOT send Access-Control-Allow-Origin for normal requests.
  // Only handle preflight so browsers get a definitive "no" answer.
  if (req.method === 'OPTIONS') {
    // No ACAO header → browser will block the actual request.
    res.writeHead(204);
    res.end();
    return;
  }

  const url = req.url ?? '/';
  const pathname = url.split('?')[0];

  // Health-check endpoint — no X-OpenCLI header required.
  // Used by the extension to silently probe daemon reachability before
  // attempting a WebSocket connection (avoids uncatchable ERR_CONNECTION_REFUSED).
  // Security note: this endpoint is reachable by any client that passes the
  // origin check above (allowed chrome-extension:// or no Origin header).
  // Timing side-channels can reveal daemon presence to local processes, which
  // is an accepted risk given the daemon is loopback-only and short-lived.
  if (req.method === 'GET' && pathname === '/ping') {
    jsonResponse(
      res,
      200,
      { ok: true, pong: true, daemonVersion: PKG_VERSION },
      getResponseCorsHeaders(pathname, origin, allowedExtensionIds),
    );
    return;
  }

  // Require custom header on all other HTTP requests.  Browsers cannot attach
  // custom headers in "simple" requests, and our preflight returns no
  // Access-Control-Allow-Headers, so scripted fetch() from web pages is
  // blocked even if Origin check is somehow bypassed.
  if (!req.headers['x-opencli']) {
    jsonResponse(res, 403, { ok: false, error: 'Forbidden: missing X-OpenCLI header' });
    return;
  }

  if (req.method === 'GET' && pathname === '/status') {
    const uptime = process.uptime();
    const mem = process.memoryUsage();
    const params = new URL(url, `http://localhost:${PORT}`).searchParams;
    const requestedContextId = params.get('contextId')?.trim() || undefined;
    const preferredContextId = params.get('preferredContextId')?.trim() || undefined;
    const route = resolveExtensionConnection(requestedContextId, preferredContextId);
    const profiles = activeProfiles().map((profile) => ({
      contextId: profile.contextId,
      extensionId: profile.extensionId,
      extensionConnected: true,
      extensionVersion: profile.extensionVersion ?? undefined,
      extensionCompatRange: profile.extensionCompatRange ?? undefined,
      pending: [...pending.values()].filter((entry) => entry.contextId === profile.contextId).length,
      lastSeenAt: profile.lastSeenAt,
    }));
    jsonResponse(res, 200, {
      ok: true,
      pid: process.pid,
      uptime,
      daemonVersion: PKG_VERSION,
      extensionConnected: !!route.connection,
      extensionId: route.connection?.extensionId ?? undefined,
      extensionVersion: route.connection?.extensionVersion ?? undefined,
      extensionCompatRange: route.connection?.extensionCompatRange ?? undefined,
      allowedExtensionIds: allowedExtensionIdList,
      contextId: route.connection?.contextId ?? requestedContextId,
      profileRequired: route.errorCode === 'profile_required',
      profileDisconnected: route.errorCode === 'profile_disconnected',
      profiles,
      pending: pending.size,
      sessionLeases: sessionLeases.list(Date.now(), runHasPendingWork),
      sessionActivity: listSessionActivity(Date.now()),
      siteSlots: slotAdmission.list(),
      draining: activeDrainRequests > 0 || shuttingDown,
      logPath: daemonLogger.filePath,
      commandResultUnknown: commandResultUnknownCount,
      memoryMB: Math.round(mem.rss / 1024 / 1024 * 10) / 10,
      port: PORT,
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/logs') {
    const params = new URL(url, `http://localhost:${PORT}`).searchParams;
    const level = params.get('level');
    const filtered = level
      ? logBuffer.filter(e => e.level === level)
      : logBuffer;
    jsonResponse(res, 200, { ok: true, logs: filtered });
    return;
  }

  if (req.method === 'DELETE' && pathname === '/logs') {
    logBuffer.length = 0;
    jsonResponse(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && pathname === '/shutdown') {
    const params = new URL(url, `http://localhost:${PORT}`).searchParams;
    let bodyObj: Record<string, unknown> = {};
    try {
      const rawBody = (await readBody(req)).trim();
      if (rawBody) {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === 'object') bodyObj = parsed as Record<string, unknown>;
      }
    } catch {
      jsonResponse(res, 400, { ok: false, error: 'Invalid JSON body for /shutdown' });
      return;
    }

    const parseBool = (v: string | null): boolean => v === '1' || v === 'true';
    const force = parseBool(params.get('force')) || bodyObj.force === true;
    const ifIdle = parseBool(params.get('ifIdle')) || bodyObj.ifIdle === true;
    const rawWait = params.get('waitMs') ?? bodyObj.waitMs;
    let waitMs = 0;
    if (rawWait !== null && rawWait !== undefined && rawWait !== '') {
      const parsedWait = typeof rawWait === 'number' ? rawWait : Number(String(rawWait).trim());
      if (!Number.isFinite(parsedWait) || parsedWait < 0 || parsedWait > 600_000) {
        jsonResponse(res, 400, { ok: false, error: 'waitMs must be between 0 and 600000' });
        return;
      }
      waitMs = Math.ceil(parsedWait);
    }

    if (shuttingDown) {
      jsonResponse(res, 200, { ok: true, message: 'Shutting down', drained: shutdownDrained });
      return;
    }

    // Bare legacy POST /shutdown (no ifIdle, no waitMs) or explicit force=1
    // shuts down immediately to preserve backwards compatibility with callers
    // such as npm preuninstall and existing transport tests.
    if (force || (!ifIdle && waitMs === 0)) {
      const occupants = listActiveOccupants();
      shuttingDown = true;
      shutdownDrained = false;
      wakeAllDrainListeners();
      recordDaemonEvent(
        'info',
        'daemon_shutdown',
        `[daemon] Shutdown requested (force=${force}, interrupted=${occupants.length})`,
        { details: { force, interrupted: occupants.length } },
      );
      jsonResponse(res, 200, { ok: true, message: 'Shutting down', forced: force, interrupted: occupants.length });
      setTimeout(() => shutdown(force ? 'http_shutdown_force' : 'http_shutdown'), 100);
      return;
    }

    const initialOccupants = listActiveOccupants();
    if (initialOccupants.length === 0) {
      shuttingDown = true;
      shutdownDrained = false;
      wakeAllDrainListeners();
      recordDaemonEvent('info', 'daemon_shutdown', '[daemon] Idle shutdown requested');
      jsonResponse(res, 200, { ok: true, message: 'Shutting down', drained: false });
      setTimeout(() => shutdown('http_shutdown_idle'), 100);
      return;
    }

    if (waitMs <= 0) {
      const failure = buildDaemonBusyFailure(initialOccupants);
      recordDaemonEvent('warn', 'shutdown_rejected_busy', `[daemon] ${failure.error}`, {
        details: { occupants: initialOccupants },
      });
      jsonResponse(res, failure.status, {
        ok: false,
        errorCode: failure.errorCode,
        error: failure.error,
        errorHint: failure.errorHint,
        occupants: failure.occupants,
      });
      return;
    }

    const startedAt = Date.now();
    activeDrainRequests++;
    recordDaemonEvent(
      'info',
      'shutdown_draining',
      `[daemon] Draining up to ${waitMs}ms for ${initialOccupants.length} active occupant(s) before shutdown`,
      { details: { waitMs, occupants: initialOccupants } },
    );
    let clientClosed = false;
    try {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          drainListeners.delete(done);
          clearTimeout(timeoutTimer);
          clearInterval(pollTimer);
          res.off('close', onClientClose);
          resolve();
        };
        const onClientClose = () => {
          if (!res.writableEnded) clientClosed = true;
          done();
        };
        drainListeners.add(done);
        const timeoutTimer = setTimeout(done, waitMs);
        const pollTimer = setInterval(() => {
          if (shuttingDown || listActiveOccupants().length === 0) done();
        }, 250);
        // Watch `res` (not `req`): readBody(req) already consumed req to 'end',
        // so req is closed/destroyed on Node 18+ and would never fire 'close'.
        res.on('close', onClientClose);
        if (res.closed && !res.writableEnded) {
          clientClosed = true;
          done();
          return;
        }
        if (shuttingDown || listActiveOccupants().length === 0) done();
      });
    } finally {
      activeDrainRequests = Math.max(0, activeDrainRequests - 1);
    }

    if (clientClosed || res.writableEnded) {
      recordDaemonEvent('info', 'shutdown_drain_aborted', '[daemon] Drain cancelled because client disconnected', {
        details: { waitedMs: Date.now() - startedAt },
      });
      return;
    }
    const waitedMs = Date.now() - startedAt;
    if (shuttingDown) {
      jsonResponse(res, 200, { ok: true, message: 'Shutting down', drained: shutdownDrained, waitedMs });
      return;
    }

    const remaining = listActiveOccupants();
    if (remaining.length === 0) {
      shuttingDown = true;
      shutdownDrained = true;
      wakeAllDrainListeners();
      recordDaemonEvent(
        'info',
        'daemon_shutdown',
        `[daemon] Active work drained in ${waitedMs}ms; shutting down`,
        { details: { drained: true, waitedMs } },
      );
      jsonResponse(res, 200, { ok: true, message: 'Shutting down', drained: true, waitedMs });
      setTimeout(() => shutdown('http_shutdown_drained'), 100);
      return;
    }

    const failure = buildDaemonBusyFailure(remaining);
    recordDaemonEvent(
      'warn',
      'shutdown_drain_timeout',
      `[daemon] Drain timed out after ${waitedMs}ms; ${remaining.length} occupant(s) still active`,
      { details: { waitedMs, occupants: remaining } },
    );
    jsonResponse(res, failure.status, {
      ok: false,
      errorCode: failure.errorCode,
      error: failure.error,
      errorHint: failure.errorHint,
      occupants: failure.occupants,
    });
    return;
  }

  if (req.method === 'POST' && url === '/command') {
    try {
      const body = JSON.parse(await readBody(req));
      if (!body.id) {
        jsonResponse(res, 400, { ok: false, error: 'Missing command id' });
        return;
      }

      // ─── Session write lease: explicit release ───────────────────────
      // Daemon-local, never dispatched to the extension. Keyed by runId alone:
      // runIds are globally unique, and re-resolving the profile route here
      // could fail (the profile may have disconnected since acquire).
      if (body.action === 'lease-release') {
        if (typeof body.runId === 'string') {
          sessionLeases.releaseByRunId(body.runId);
          slotAdmission.release(body.runId);
          notifyDrainWaiters();
        }
        jsonResponse(res, 200, { id: body.id, ok: true });
        return;
      }

      // While draining for a graceful shutdown, allow already-active runs (and
      // duplicate retries of in-flight command ids) to finish, but fail fast
      // before dispatch for brand-new runs so the client waits and retries on
      // the restarted daemon.
      const runIdForDrain = typeof body.runId === 'string' && body.runId ? body.runId : undefined;
      if ((activeDrainRequests > 0 || shuttingDown) && !pending.has(body.id) && !isRunAlreadyActive(runIdForDrain)) {
        jsonResponse(res, 503, {
          id: body.id,
          ok: false,
          errorCode: DAEMON_DRAINING_CODE,
          error: 'Daemon is draining before shutdown; retry once restarted.',
          errorHint: 'Retry the command in a moment.',
        });
        return;
      }

      const route = resolveExtensionConnection(
        typeof body.contextId === 'string' ? body.contextId : undefined,
        typeof body.preferredContextId === 'string' ? body.preferredContextId : undefined,
      );
      if (!route.connection) {
        jsonResponse(res, route.errorCode === 'profile_required' ? 409 : 503, {
          id: body.id,
          ok: false,
          errorCode: route.errorCode,
          error: route.error,
          ...(route.errorHint ? { errorHint: route.errorHint } : {}),
        });
        return;
      }

      // ─── Site slot pool: admission ───────────────────────────────────
      // Daemon-local. Runs after profile routing (pools are per profile) and
      // before anything is dispatched. The request stays open while the run
      // is queued; a client that goes away is dequeued (site-slots.ts).
      if (body.action === 'slot-acquire') {
        const policy = parseSlotPolicy(body);
        if (typeof body.site !== 'string' || !body.site || typeof body.runId !== 'string' || !body.runId || !policy || (body.waitMs !== undefined && !validSlotWaitMs(body.waitMs))) {
          jsonResponse(res, 400, { id: body.id, ok: false, error: 'slot-acquire needs site, runId, poolSize' });
          return;
        }
        let replied = false;
        const cancel = slotAdmission.acquire({
          contextId: route.connection.contextId,
          site: body.site,
          runId: body.runId,
          policy,
          waitMs: body.waitMs === undefined ? SLOT_WAIT_DEFAULT_MS : body.waitMs as number,
          reply: ({ status, body: payload }) => {
            replied = true;
            jsonResponse(res, status, { id: body.id, ...payload });
          },
        });
        res.on('close', () => { if (!replied) cancel(); });
        return;
      }

      // Slot ownership: a holder's command refreshes its slot; a run that lost
      // its slot can no longer drive that tab.
      const slotRejection = slotAdmission.admitCommand({ contextId: route.connection.contextId, session: body.session, runId: body.runId });
      if (slotRejection) {
        jsonResponse(res, slotRejection.status, { id: body.id, ...slotRejection.body });
        return;
      }

      // ─── Session write lease: arbitration ────────────────────────────
      // Runs AFTER profile routing (the resolved contextId is part of the
      // lease key — the same site session in two Chrome profiles drives two
      // different browsers) but BEFORE any dispatch to the extension. The
      // first write acquires, same-runId execs refresh (heartbeat), and a
      // concurrent different-runId write fails fast. Read and ephemeral
      // commands are never arbitrated.
      let leaseKey: string | undefined;
      let leaseRunId: string | undefined;
      if (isSessionLeaseCommand(body)) {
        const now = Date.now();
        const key = getSessionLeaseKey(route.connection.contextId, body.surface, body.session);
        const outcome = sessionLeases.touch(key, {
          runId: body.runId,
          command: typeof body.command === 'string' && body.command ? body.command : body.action,
          now,
          // A holder past the TTL whose exec is still in flight is alive — a
          // single slow command produces no heartbeat until it settles.
          hasPendingWork: runHasPendingWork,
        });
        if (!outcome.granted) {
          const failure = buildSessionBusyFailure(body.session, outcome.holder, now);
          recordDaemonEvent(
            'warn',
            'session_busy',
            `[daemon] Session ${key} busy — rejected ${body.command ?? body.action} ` +
            `(runId=${body.runId}); held by ${outcome.holder.command} (runId=${outcome.holder.runId})`,
            { contextId: route.connection.contextId },
          );
          jsonResponse(res, failure.status, {
            id: body.id,
            ok: false,
            errorCode: failure.errorCode,
            error: failure.message,
            errorHint: failure.errorHint,
          });
          return;
        }
        leaseKey = key;
        leaseRunId = body.runId;
      }

      // Absolute deadline wins over the legacy duration field: all hops share
      // one wall clock, so remaining budget absorbs queueing/transit time.
      const timeoutMs = typeof body.deadlineAt === 'number' && body.deadlineAt > 0
        ? Math.max(1000, body.deadlineAt - Date.now())
        : (typeof body.timeout === 'number' && body.timeout > 0 ? body.timeout * 1000 : 120000);

      // A transport retry of an in-flight command attaches to it instead of
      // re-dispatching — the extension is already executing this id.
      const existing = pending.get(body.id);
      if (existing) {
        const result = await new Promise<unknown>((resolve, reject) => {
          existing.settlers.push({ resolve, reject });
        });
        jsonResponse(res, 200, result);
        return;
      }

      let activityKey: string | undefined;
      if (
        body.action !== 'sessions' &&
        typeof body.session === 'string' &&
        body.session.trim().length > 0
      ) {
        const surface = body.surface === 'adapter' ? 'adapter' : 'browser';
        activityKey = getSessionLeaseKey(route.connection!.contextId, surface, body.session.trim());
        if (body.action === 'close-window' || body.action === 'close-owned-tab' || body.action === 'finish') {
          sessionActivity.delete(activityKey);
          activityKey = undefined;
        } else {
          const clientId = typeof body.runId === 'string' && body.runId
            ? body.runId
            : (typeof body.id === 'string' ? body.id : '');
          const commandLabel = typeof body.command === 'string' && body.command
            ? body.command
            : (typeof body.action === 'string' ? body.action : 'unknown');
          recordSessionActivity(activityKey, {
            pid: clientId ? parsePidFromCommandId(clientId) : null,
            command: commandLabel,
            lastActivityAt: Date.now(),
          });
        }
      }

      const result = await new Promise<unknown>((resolve, reject) => {
        const commandStartedAt = Date.now();
        const clientIdForPid = typeof body.runId === 'string' && body.runId
          ? body.runId
          : (typeof body.id === 'string' ? body.id : '');
        const commandLabel = typeof body.command === 'string' && body.command ? body.command : undefined;
        const timer = setTimeout(() => {
          const entry = pending.get(body.id);
          if (!entry) return;
          const failure = buildCommandTimeoutFailure(entry.action, timeoutMs);
          if (failure.countAsCommandResultUnknown && entry.dispatched) {
            commandResultUnknownCount++;
            recordDaemonEvent(
              'warn',
              'command_timeout',
              `[daemon] Command timed out after dispatch (id=${body.id}, action=${entry.action}, timeout=${timeoutMs}ms)`,
              { contextId: entry.contextId, details: { id: body.id, action: entry.action, timeoutMs } },
            );
          }
          settlePending(body.id, entry, { error: new DaemonCommandFailure(failure.message, failure.errorCode, failure.errorHint, failure.status) });
        }, timeoutMs);
        const entry: PendingEntry = {
          contextId: route.connection!.contextId,
          origin: route.connection!.origin,
          action: typeof body.action === 'string' ? body.action : 'unknown',
          ...(commandLabel ? { command: commandLabel } : {}),
          startedAt: commandStartedAt,
          pid: clientIdForPid ? parsePidFromCommandId(clientIdForPid) : null,
          dispatched: false,
          settlers: [{ resolve, reject }],
          timer,
          ...(leaseKey && leaseRunId ? { leaseKey, runId: leaseRunId } : {}),
          // Slot holders (reads included) stay alive while an exec is in flight.
          ...(!leaseKey && typeof body.runId === 'string' && body.runId ? { runId: body.runId } : {}),
          ...(activityKey ? { activityKey } : {}),
        };
        pending.set(body.id, entry);
        const failBeforeDispatch = (err: unknown) => {
          if (pending.get(body.id) !== entry) return;
          const failure = buildCommandDispatchFailure(entry.contextId);
          settlePending(body.id, entry, { error: new DaemonCommandFailure(failure.message, failure.errorCode, failure.errorHint, failure.status) });
          recordDaemonEvent(
            'warn',
            'command_dispatch_failed',
            `[daemon] Failed to dispatch command ${body.id}: ${err instanceof Error ? err.message : String(err)}`,
            { contextId: entry.contextId, details: { id: body.id, action: entry.action } },
          );
        };
        try {
          route.connection!.ws.send(JSON.stringify(body), (err?: Error) => {
            if (err && !entry.dispatched) failBeforeDispatch(err);
          });
          // Once ws accepts the frame, the command may execute even if the
          // result is later lost; do not downgrade later disconnects to a
          // pre-dispatch failure just because no result/ack has arrived yet.
          entry.dispatched = true;
        } catch (err) {
          failBeforeDispatch(err);
        }
      });

      jsonResponse(res, 200, result);
    } catch (err) {
      const commandFailure = err instanceof DaemonCommandFailure ? err : null;
      jsonResponse(res, commandFailure?.status ?? (err instanceof Error && err.message.includes('timeout') ? 408 : 400), {
        ok: false,
        error: err instanceof Error ? err.message : 'Invalid request',
        ...(commandFailure?.errorCode ? { errorCode: commandFailure.errorCode } : {}),
        ...(commandFailure?.errorHint ? { errorHint: commandFailure.errorHint } : {}),
      });
    }
    return;
  }

  jsonResponse(res, 404, { error: 'Not found' });
}

// ─── WebSocket for Extension ─────────────────────────────────────────

const httpServer = createServer((req, res) => { handleRequest(req, res).catch(() => { res.writeHead(500); res.end(); }); });
const wss = new WebSocketServer({
  server: httpServer,
  path: '/ext',
  verifyClient: ({ req }: { req: IncomingMessage }) => {
    // Require a valid Chromium extension Origin (`chrome-extension://<32 a-p chars>`).
    // Rejects browser web pages (which lack CORS enforcement on WebSocket),
    // local non-extension scripts omitting Origin (#395), and any extension
    // not listed when an opt-in allowlist is configured.
    const origin = req.headers['origin'] as string | undefined;
    if (!isAllowedExtensionOrigin(origin, allowedExtensionIds)) {
      const parsed = parseChromeExtensionOrigin(origin);
      if (parsed && allowedExtensionIds.size > 0) {
        recordDaemonEvent(
          'warn',
          'ext_origin_rejected',
          `[daemon] Rejected /ext WebSocket from unlisted extension ID "${parsed.extensionId}". ` +
          'Add it to allowedExtensionIds in config.json or OPENCLI_ALLOWED_EXTENSION_IDS if this is a local unpacked build.',
          { extensionId: parsed.extensionId, reason: 'unlisted_extension_id' },
        );
      } else {
        recordDaemonEvent(
          'warn',
          'ext_origin_rejected',
          `[daemon] Rejected /ext WebSocket with missing or invalid Origin: ${origin ?? '<missing>'}`,
          { reason: 'invalid_origin' },
        );
      }
      return false;
    }
    return true;
  },
});

wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
  const parsedOrigin = parseChromeExtensionOrigin(req.headers['origin'] as string | undefined);
  if (!parsedOrigin || !isAllowedExtensionOrigin(parsedOrigin.origin, allowedExtensionIds)) {
    ws.close(1008, 'Invalid extension origin');
    return;
  }
  let boundContextId: string | undefined;
  let disconnectReason: string | undefined;
  recordDaemonEvent('info', 'ext_ws_connected', `[daemon] Extension connected (${parsedOrigin.extensionId})`, {
    extensionId: parsedOrigin.extensionId,
  });

  // ── Heartbeat: ping every 15s, close if 2 pongs missed ──
  let missedPongs = 0;
  const heartbeatInterval = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) {
      clearInterval(heartbeatInterval);
      return;
    }
    if (missedPongs >= 2) {
      disconnectReason = 'heartbeat_timeout';
      recordDaemonEvent(
        'warn',
        'ext_heartbeat_timeout',
        `[daemon] Extension heartbeat lost (${boundContextId ?? 'unregistered'}), closing connection`,
        { contextId: boundContextId, extensionId: parsedOrigin.extensionId, reason: 'heartbeat_timeout', details: { missedPongs } },
      );
      clearInterval(heartbeatInterval);
      ws.terminate();
      return;
    }
    missedPongs++;
    ws.ping();
  }, 15000);

  ws.on('pong', () => {
    missedPongs = 0;
    const profile = findProfileByWs(ws);
    if (profile) profile.lastSeenAt = Date.now();
  });

  ws.on('message', (data: RawData) => {
    try {
      const msg = JSON.parse(data.toString());

      // Handle hello message from extension (version handshake)
      if (msg.type === 'hello') {
        const registration = registerExtensionConnection(ws, msg.contextId, parsedOrigin);
        if (!registration.ok) {
          recordDaemonEvent(
            'warn',
            'ext_hello_rejected',
            `[daemon] Rejected hello for contextId "${registration.contextId}" from extension ` +
            `"${parsedOrigin.extensionId}": already bound to extension "${registration.ownerExtensionId}"`,
            { contextId: registration.contextId, extensionId: parsedOrigin.extensionId },
          );
          ws.close(1008, 'Profile contextId already bound to another extension');
          return;
        }
        const { connection, replacedPrevious } = registration;
        boundContextId = connection.contextId;
        connection.extensionVersion = typeof msg.version === 'string' ? msg.version : null;
        connection.extensionCompatRange = typeof msg.compatRange === 'string' ? msg.compatRange : null;
        connection.supportsPong = msg.supportsPong === true;
        connection.lastSeenAt = Date.now();
        if (connection.extensionVersion) recordExtensionVersion(connection.extensionVersion);
        // Only reply with hello-ack when the extension opted in (older extensions
        // treat every incoming WS message as a Command).
        if (connection.supportsPong && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'hello-ack',
            contextId: connection.contextId,
            daemonVersion: PKG_VERSION,
            ts: Date.now(),
          }));
        }
        recordDaemonEvent(
          'info',
          'ext_hello_registered',
          `[daemon] Extension profile connected: ${connection.contextId} (${connection.extensionId})`,
          {
            contextId: connection.contextId,
            extensionId: connection.extensionId,
            details: { version: connection.extensionVersion, replacedPrevious },
          },
        );
        return;
      }

      // Handle log messages from extension (bounded so verbose extension dumps
      // cannot churn the rotating daemon log).
      if (msg.type === 'log') {
        const lvl: DaemonLogLevel = msg.level === 'error' ? 'error' : msg.level === 'warn' ? 'warn' : 'info';
        const rawText = typeof msg.msg === 'string' ? msg.msg : String(msg.msg ?? '');
        const text = rawText.length > MAX_EXT_LOG_MSG_CHARS
          ? `${rawText.slice(0, MAX_EXT_LOG_MSG_CHARS)}…[truncated]`
          : rawText;
        recordDaemonEvent(lvl, 'ext_log', `[ext] ${text}`, {
          ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
          contextId: boundContextId,
          extensionId: parsedOrigin.extensionId,
        });
        return;
      }

      // Application-level keepalive from the extension — always refresh
      // lastSeenAt, and reply with pong when the extension opted in so it can
      // detect half-open or unregistered sockets and self-recover.
      if (msg.type === 'ping') {
        const profile = findProfileByWs(ws);
        if (profile) profile.lastSeenAt = Date.now();
        if ((msg.expectPong === true || profile?.supportsPong) && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'pong',
            ts: msg.ts,
            serverTs: Date.now(),
            registered: Boolean(profile),
          }));
        }
        return;
      }

      // Handle command results — only the owning (origin, contextId) socket may settle a command.
      const p = pending.get(msg.id);
      if (p) {
        const owner = extensionProfiles.get(p.contextId);
        if (owner?.ws === ws && owner.origin === p.origin) {
          owner.lastSeenAt = Date.now();
          settlePending(msg.id, p, { data: msg });
        } else {
          recordDaemonEvent(
            'warn',
            'ext_spoof_ignored',
            `[daemon] Ignored command result for ${String(msg.id)} from non-owning extension ` +
            `"${parsedOrigin.extensionId}" (expected context=${p.contextId})`,
            { contextId: p.contextId, extensionId: parsedOrigin.extensionId },
          );
        }
      }
    } catch (err) {
      // Malformed message from the extension. Surface so protocol drift /
      // version skew between daemon and extension shows up in the log
      // instead of presenting as a generic command timeout downstream.
      const sample = data.toString().slice(0, 200);
      recordDaemonEvent(
        'warn',
        'ext_malformed_message',
        `[daemon] Ignoring malformed WS message from extension: ` +
        `${err instanceof Error ? err.message : String(err)} (first 200 chars: ${JSON.stringify(sample)})`,
        { contextId: boundContextId, extensionId: parsedOrigin.extensionId },
      );
    }
  });

  ws.on('close', (code: number, reasonBuf: Buffer) => {
    clearInterval(heartbeatInterval);
    const unregistered = unregisterExtensionConnection(ws);
    const reasonText = reasonBuf?.length ? reasonBuf.toString('utf-8') : (disconnectReason ?? 'socket_closed');
    const ctx = unregistered.contextId ?? boundContextId;
    recordDaemonEvent(
      'info',
      'ext_disconnected',
      `[daemon] Extension disconnected (${ctx ?? 'unregistered'}, code=${code}, reason=${reasonText})`,
      {
        contextId: ctx,
        extensionId: parsedOrigin.extensionId,
        code,
        reason: reasonText,
        details: { pendingAborted: unregistered.pendingAborted },
      },
    );
  });

  ws.on('error', (err: Error) => {
    const errMsg = err instanceof Error ? err.message : String(err);
    disconnectReason ??= `ws_error:${errMsg}`;
    clearInterval(heartbeatInterval);
    const unregistered = unregisterExtensionConnection(ws);
    const ctx = unregistered.contextId ?? boundContextId;
    recordDaemonEvent(
      'warn',
      'ext_ws_error',
      `[daemon] Extension WebSocket error (${ctx ?? 'unregistered'}): ${errMsg}`,
      {
        contextId: ctx,
        extensionId: parsedOrigin.extensionId,
        reason: errMsg,
        details: { pendingAborted: unregistered.pendingAborted },
      },
    );
    ws.terminate();
  });
});

// ─── Start ───────────────────────────────────────────────────────────

// Browser Bridge extensions up to 1.0.26 dial `ws://localhost`, which
// IPv6-preferring hosts resolve to ::1 first (#2690). Accept the IPv6 loopback
// too and hand its sockets to the same HTTP server, so routing, the WebSocket
// upgrade and the security checks stay single-sourced. Strictly `::1`, never
// `::` (that would listen on every interface). Best effort: a host without
// IPv6, or a foreign listener on [::1]:PORT, must not take the daemon down.
const ipv6LoopbackServer = createNetServer((socket) => httpServer.emit('connection', socket));
ipv6LoopbackServer.on('error', (err: NodeJS.ErrnoException) => {
  log.warn(`[daemon] Not listening on [::1]:${PORT} (${err.code ?? err.message}); IPv4 loopback only.`);
});

httpServer.listen(PORT, DAEMON_HOST, () => {
  recordDaemonEvent(
    'info',
    'daemon_started',
    `[daemon] Listening on http://${DAEMON_HOST}:${PORT} (v${PKG_VERSION}, pid=${process.pid})`,
    { details: { host: DAEMON_HOST, port: PORT, version: PKG_VERSION } },
  );
  // Only after the authoritative IPv4 bind succeeded: if another daemon owns
  // the port, the EADDRINUSE handler below exits before touching ::1.
  ipv6LoopbackServer.listen(PORT, '::1', () => {
    recordDaemonEvent('info', 'daemon_ipv6_listening', `[daemon] Also listening on http://[::1]:${PORT}`);
  });
});

httpServer.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    recordDaemonEvent('error', 'daemon_bind_error', `[daemon] Port ${PORT} already in use — another daemon is likely running. Exiting.`, { reason: 'EADDRINUSE' });
    process.exit(EXIT_CODES.SERVICE_UNAVAIL);
  }
  recordDaemonEvent('error', 'daemon_server_error', `[daemon] Server error: ${err.message}`, { reason: err.code ?? err.message });
  process.exit(EXIT_CODES.GENERIC_ERROR);
});

// Graceful shutdown
function shutdown(reason: string = 'signal'): void {
  if (shutdownStarted) return;
  shutdownStarted = true;
  shuttingDown = true;
  if (reason !== 'http_shutdown_drained') shutdownDrained = false;
  wakeAllDrainListeners();
  const abortedCount = pending.size;
  if (reason === 'SIGTERM' || reason === 'SIGINT' || reason === 'signal') {
    recordDaemonEvent(
      'info',
      'daemon_shutdown',
      `[daemon] Shutting down (reason=${reason}, pendingAborted=${abortedCount})`,
      { reason, details: { pendingAborted: abortedCount } },
    );
  }
  // Reject all pending requests so the CLI gets a structured response it can
  // act on instead of a socket hang-up it must treat as result-unknown.
  // Not-yet-dispatched commands get the pre-dispatch contract (safe to resend
  // anywhere); dispatched ones get `daemon_shutting_down`, which the client
  // only resends when the extension journals ids.
  for (const [id, p] of pending) {
    const failure = p.dispatched
      ? new DaemonCommandFailure(
        'Daemon shutting down before the command completed.',
        'daemon_shutting_down',
        'The daemon is being replaced; a journaling extension replays the command result on retry.',
        503,
      )
      : (() => {
        const contract = buildCommandDispatchFailure(p.contextId);
        return new DaemonCommandFailure(contract.message, contract.errorCode, contract.errorHint, contract.status);
      })();
    settlePending(id, p, { error: failure });
  }
  pending.clear();
  for (const profile of extensionProfiles.values()) profile.ws.close();
  if (ipv6LoopbackServer.listening) ipv6LoopbackServer.close();
  // Let the rejection responses flush before exiting — a synchronous
  // process.exit() would kill the queued microtasks that write them.
  httpServer.close(() => process.exit(EXIT_CODES.SUCCESS));
  setTimeout(() => {
    httpServer.closeIdleConnections?.();
    setTimeout(() => process.exit(EXIT_CODES.SUCCESS), 500).unref();
  }, 100).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
