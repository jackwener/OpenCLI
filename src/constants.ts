/**
 * Shared constants used across explore, synthesize, and pipeline modules.
 */

/** Default daemon port for HTTP/WebSocket communication with browser extension */
export const DEFAULT_DAEMON_PORT = 19825;

/**
 * Loopback address the daemon binds and every client dials: the CLI transport
 * here and the Browser Bridge extension (mirrored as DAEMON_HOST in
 * extension/src/protocol.ts). An IP literal on purpose: `localhost` resolves
 * to ::1 first on IPv6-preferring hosts (notably Windows), so a client dialing
 * `localhost` can miss a daemon listening on 127.0.0.1 (#2690, #2762).
 */
export const DAEMON_HOST = '127.0.0.1';

export function unsupportedDaemonPortEnvMessage(value?: string): string {
  const suffix = value ? ` (received ${value})` : '';
  return `OPENCLI_DAEMON_PORT is no longer supported${suffix}. ` +
    `The OpenCLI Chrome extension can only connect to ${DAEMON_HOST}:${DEFAULT_DAEMON_PORT}. ` +
    'Unset OPENCLI_DAEMON_PORT and rerun opencli.';
}

/**
 * True when OPENCLI_DAEMON_PORT carries no real configuration: unset, empty,
 * or equal to the default port. Launchers (notably OpenCLIApp) inject the
 * variable with the default value into every CLI they manage — rejecting that
 * harmless redundancy bricked all commands on fresh installs (#2068). Only a
 * NON-default value is a genuine misconfiguration worth failing on.
 */
export function isIgnorableDaemonPortEnv(value: string | undefined): boolean {
  if (value === undefined) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return Number(trimmed) === DEFAULT_DAEMON_PORT;
}

/** True when a hostname/IP refers to the local loopback interface. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

/** Resolve the address the daemon HTTP/WS server binds to (default: 127.0.0.1). */
export function resolveDaemonBindHost(raw: string | undefined = process.env.OPENCLI_DAEMON_HOST): string {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : DAEMON_HOST;
}

/** Resolve the optional shared bearer token for daemon HTTP/WS authentication. */
export function resolveDaemonToken(raw: string | undefined = process.env.OPENCLI_DAEMON_TOKEN): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

export class InvalidDaemonUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDaemonUrlError';
  }
}

/**
 * Resolve the base URL the CLI dials to reach the daemon.
 * Honors `OPENCLI_DAEMON_URL` when set (e.g. `http://host.docker.internal:19825`),
 * otherwise defaults to `http://127.0.0.1:19825`.
 */
export function resolveDaemonUrl(raw: string | undefined = process.env.OPENCLI_DAEMON_URL): string {
  const trimmed = raw?.trim();
  if (!trimmed) return `http://${DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidDaemonUrlError(`Invalid OPENCLI_DAEMON_URL "${trimmed}": must be a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InvalidDaemonUrlError(`Invalid OPENCLI_DAEMON_URL "${trimmed}": protocol must be http: or https:.`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/** True when the configured daemon URL points to a non-loopback host. */
export function isRemoteDaemonUrl(daemonUrl: string = resolveDaemonUrl()): boolean {
  const parsed = new URL(daemonUrl);
  return !isLoopbackHost(parsed.hostname);
}
