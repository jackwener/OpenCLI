import {
  DEFAULT_DAEMON_PORT,
  InvalidDaemonUrlError,
  isIgnorableDaemonPortEnv,
  isRemoteDaemonUrl,
  resolveDaemonToken,
  resolveDaemonUrl,
  unsupportedDaemonPortEnvMessage,
} from '../constants.js';
import type { SessionLeaseHolder } from '../session-lease.js';

export interface DaemonSessionActivity {
  key: string;
  pid: number | null;
  command: string;
  lastActivityAt: number;
  inFlight: boolean;
}

const OPENCLI_HEADERS = { 'X-OpenCLI': '1' };

export function getDaemonUrl(): string {
  return resolveDaemonUrl();
}

export function isRemoteDaemon(): boolean {
  return isRemoteDaemonUrl(resolveDaemonUrl());
}

class UnsupportedDaemonPortEnvError extends Error {
  constructor(value: string) {
    super(unsupportedDaemonPortEnvMessage(value));
    this.name = 'UnsupportedDaemonPortEnvError';
  }
}

export class DaemonUnauthorizedError extends Error {
  constructor(daemonUrl: string) {
    super(
      `Daemon at ${daemonUrl} rejected authentication (HTTP 401). ` +
      'Set OPENCLI_DAEMON_TOKEN to match the daemon token.',
    );
    this.name = 'DaemonUnauthorizedError';
  }
}

function isFatalDaemonTransportError(err: unknown): boolean {
  return (
    err instanceof UnsupportedDaemonPortEnvError ||
    err instanceof InvalidDaemonUrlError ||
    err instanceof DaemonUnauthorizedError
  );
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
  extensionVersion?: string;
  extensionCompatRange?: string;
  contextId?: string;
  profileRequired?: boolean;
  profileDisconnected?: boolean;
  profiles?: BrowserProfileStatus[];
  pending: number;
  sessionLeases?: Array<{ key: string } & SessionLeaseHolder>;
  sessionActivity?: DaemonSessionActivity[];
  commandResultUnknown?: number;
  memoryMB: number;
  port: number;
}

export interface BrowserProfileStatus {
  contextId: string;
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

export async function requestDaemon(pathname: string, init?: RequestInit & { timeout?: number }): Promise<Response> {
  assertSupportedDaemonPortEnv();
  const daemonUrl = resolveDaemonUrl();
  const token = resolveDaemonToken();
  const { timeout = 2000, headers, ...rest } = init ?? {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(`${daemonUrl}${pathname}`, {
      ...rest,
      headers: {
        ...OPENCLI_HEADERS,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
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
    if (res.status === 401) throw new DaemonUnauthorizedError(getDaemonUrl());
    if (!res.ok) return null;
    return await res.json() as DaemonStatus;
  } catch (err) {
    if (isFatalDaemonTransportError(err)) throw err;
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

export async function requestDaemonShutdown(opts?: { timeout?: number }): Promise<boolean> {
  try {
    const res = await requestDaemon('/shutdown', { method: 'POST', timeout: opts?.timeout ?? 5000 });
    if (res.status === 401) throw new DaemonUnauthorizedError(getDaemonUrl());
    return res.ok;
  } catch (err) {
    if (isFatalDaemonTransportError(err)) throw err;
    return false;
  }
}
