import { DAEMON_HOST, DEFAULT_DAEMON_PORT, isIgnorableDaemonPortEnv, unsupportedDaemonPortEnvMessage } from '../constants.js';
import type { DaemonOccupant } from '../daemon-utils.js';
import type { SessionLeaseHolder } from '../session-lease.js';

export interface DaemonSessionActivity {
  key: string;
  pid: number | null;
  command: string;
  lastActivityAt: number;
  inFlight: boolean;
}

export interface DaemonSiteSlotStatus {
  key: string;
  slot: number;
  runId: string | null;
  waiting: number;
}

const DAEMON_PORT = DEFAULT_DAEMON_PORT;
const DAEMON_URL = `http://${DAEMON_HOST}:${DAEMON_PORT}`;
const OPENCLI_HEADERS = { 'X-OpenCLI': '1' };

class UnsupportedDaemonPortEnvError extends Error {
  constructor(value: string) {
    super(unsupportedDaemonPortEnvMessage(value));
    this.name = 'UnsupportedDaemonPortEnvError';
  }
}

function assertSupportedDaemonPortEnv(): void {
  const value = process.env.OPENCLI_DAEMON_PORT;
  if (!isIgnorableDaemonPortEnv(value)) throw new UnsupportedDaemonPortEnvError(value!);
}

export interface DaemonStatus {
  ok: boolean;
  pid: number;
  uptime: number;
  daemonVersion?: string;
  extensionConnected: boolean;
  extensionId?: string;
  extensionVersion?: string;
  extensionCompatRange?: string;
  allowedExtensionIds?: string[];
  contextId?: string;
  profileRequired?: boolean;
  profileDisconnected?: boolean;
  profiles?: BrowserProfileStatus[];
  pending: number;
  sessionLeases?: Array<{ key: string } & SessionLeaseHolder>;
  sessionActivity?: DaemonSessionActivity[];
  siteSlots?: DaemonSiteSlotStatus[];
  draining?: boolean;
  logPath?: string;
  commandResultUnknown?: number;
  memoryMB: number;
  port: number;
}

export interface BrowserProfileStatus {
  contextId: string;
  extensionId?: string;
  extensionConnected: boolean;
  extensionVersion?: string;
  extensionCompatRange?: string;
  pending: number;
  lastSeenAt?: number;
}

export type DaemonHealth =
  | { state: 'stopped'; status: null }
  | { state: 'no-extension'; status: DaemonStatus }
  | { state: 'profile-required'; status: DaemonStatus }
  | { state: 'profile-disconnected'; status: DaemonStatus }
  | { state: 'ready'; status: DaemonStatus };

export interface DaemonShutdownOptions {
  timeout?: number;
  force?: boolean;
  ifIdle?: boolean;
  waitMs?: number;
}

export interface DaemonShutdownResult {
  ok: boolean;
  busy?: boolean;
  drained?: boolean;
  waitedMs?: number;
  errorCode?: string;
  error?: string;
  errorHint?: string;
  occupants?: DaemonOccupant[];
}

export async function requestDaemon(pathname: string, init?: RequestInit & { timeout?: number }): Promise<Response> {
  assertSupportedDaemonPortEnv();
  const { timeout = 2000, headers, ...rest } = init ?? {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(`${DAEMON_URL}${pathname}`, {
      ...rest,
      headers: { ...OPENCLI_HEADERS, ...headers },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchDaemonStatus(opts?: { timeout?: number; contextId?: string; preferredContextId?: string }): Promise<DaemonStatus | null> {
  try {
    const query = new URLSearchParams({
      ...(opts?.contextId ? { contextId: opts.contextId } : {}),
      ...(opts?.preferredContextId ? { preferredContextId: opts.preferredContextId } : {}),
    }).toString();
    const res = await requestDaemon(`/status${query ? `?${query}` : ''}`, { timeout: opts?.timeout ?? 2000 });
    if (!res.ok) return null;
    return await res.json() as DaemonStatus;
  } catch (err) {
    if (err instanceof UnsupportedDaemonPortEnvError) throw err;
    return null;
  }
}

export async function getDaemonHealth(opts?: { timeout?: number; contextId?: string; preferredContextId?: string }): Promise<DaemonHealth> {
  const status = await fetchDaemonStatus(opts);
  if (!status) return { state: 'stopped', status: null };
  if (status.profileRequired) return { state: 'profile-required', status };
  if (status.profileDisconnected) return { state: 'profile-disconnected', status };
  if (!status.extensionConnected) return { state: 'no-extension', status };
  return { state: 'ready', status };
}

export async function requestDaemonShutdownDetailed(opts?: DaemonShutdownOptions): Promise<DaemonShutdownResult> {
  try {
    const params = new URLSearchParams();
    if (opts?.force) params.set('force', '1');
    if (opts?.ifIdle) params.set('ifIdle', '1');
    if (typeof opts?.waitMs === 'number' && opts.waitMs > 0) {
      params.set('waitMs', String(Math.ceil(opts.waitMs)));
    }
    const query = params.toString();
    const waitMs = typeof opts?.waitMs === 'number' && opts.waitMs > 0 ? opts.waitMs : 0;
    const timeout = Math.max(opts?.timeout ?? 5000, waitMs > 0 ? waitMs + 5000 : 5000);
    const res = await requestDaemon(`/shutdown${query ? `?${query}` : ''}`, { method: 'POST', timeout });
    const payload = typeof res.json === 'function'
      ? await res.json().catch(() => null) as Record<string, unknown> | null
      : null;
    if (res.ok) {
      return {
        ok: true,
        ...(typeof payload?.drained === 'boolean' ? { drained: payload.drained } : {}),
        ...(typeof payload?.waitedMs === 'number' ? { waitedMs: payload.waitedMs } : {}),
      };
    }
    const errorCode = typeof payload?.errorCode === 'string' ? payload.errorCode : undefined;
    const occupants = Array.isArray(payload?.occupants) ? payload.occupants as DaemonOccupant[] : undefined;
    return {
      ok: false,
      busy: res.status === 409 || errorCode === 'daemon_busy',
      errorCode,
      error: typeof payload?.error === 'string' ? payload.error : undefined,
      errorHint: typeof payload?.errorHint === 'string' ? payload.errorHint : undefined,
      occupants,
    };
  } catch (err) {
    if (err instanceof UnsupportedDaemonPortEnvError) throw err;
    return { ok: false };
  }
}

export async function requestDaemonShutdown(opts?: DaemonShutdownOptions): Promise<boolean> {
  const result = await requestDaemonShutdownDetailed(opts);
  return result.ok;
}
