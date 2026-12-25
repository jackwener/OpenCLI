import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_DAEMON_PORT } from '../constants.js';
import { buildDaemonBusyFailure, isDaemonStatusBusy, type DaemonOccupant } from '../daemon-utils.js';
import { BrowserConnectError } from '../errors.js';
import { parsePidFromCommandId } from '../session-lease.js';
import { PKG_VERSION } from '../version.js';
import { waitForBridgeReady } from './bridge-readiness.js';
import { isDaemonStale } from './daemon-version.js';
import {
  fetchDaemonStatus,
  getDaemonHealth,
  requestDaemonShutdown,
  requestDaemonShutdownDetailed,
  type DaemonHealth,
  type DaemonStatus,
} from './daemon-transport.js';

export interface DaemonLaunchSpec {
  binary: string;
  args: string[];
  scriptPath: string;
}

export interface DaemonRestartResult {
  previousStatus: DaemonStatus | null;
  status: DaemonStatus | null;
  stopped: boolean;
  spawned: boolean;
  busy?: boolean;
  drained?: boolean;
  waitedMs?: number;
  errorCode?: string;
  error?: string;
  errorHint?: string;
  occupants?: DaemonOccupant[];
}

export function occupantsFromDaemonStatus(status: DaemonStatus): DaemonOccupant[] {
  const now = Date.now();
  const out: DaemonOccupant[] = [];
  for (const lease of status.sessionLeases ?? []) {
    const contextId = lease.key.split('\u241f')[0] || 'unknown';
    out.push({
      kind: 'lease',
      key: lease.key,
      contextId,
      command: lease.command,
      runId: lease.runId,
      pid: lease.pid,
      ageMs: Math.max(0, now - lease.startedAt),
    });
  }
  for (const slot of status.siteSlots ?? []) {
    if (slot.runId === null && slot.waiting === 0) continue;
    const contextId = slot.key.split('\u241f')[0] || 'unknown';
    out.push({
      kind: 'slot',
      key: slot.key,
      contextId,
      slot: slot.slot,
      runId: slot.runId,
      pid: slot.runId ? parsePidFromCommandId(slot.runId) : null,
      waiting: slot.waiting,
    });
  }
  if (out.length === 0 && status.pending > 0) {
    out.push({
      kind: 'pending',
      id: 'in-flight',
      contextId: status.contextId ?? 'unknown',
      action: `${status.pending} pending command(s)`,
      pid: null,
      ageMs: 0,
    });
  }
  return out;
}

export function resolveDaemonLaunchSpec(): DaemonLaunchSpec {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const parentDir = path.resolve(__dirname, '..');
  const daemonTs = path.join(parentDir, 'daemon.ts');
  const daemonJs = path.join(parentDir, 'daemon.js');
  const isTs = fs.existsSync(daemonTs);
  const scriptPath = isTs ? daemonTs : daemonJs;
  return {
    binary: process.execPath,
    args: isTs ? ['--import', 'tsx/esm', scriptPath] : [scriptPath],
    scriptPath,
  };
}

export function spawnDaemonProcess(): ChildProcess {
  const launch = resolveDaemonLaunchSpec();
  const proc = spawn(launch.binary, launch.args, {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env },
  });
  proc.unref();
  return proc;
}

export async function waitForDaemonStop(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(200);
    const h = await getDaemonHealth();
    if (h.state === 'stopped') return true;
  }
  return false;
}

export async function waitForDaemonStatus(timeoutMs: number): Promise<DaemonStatus | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await fetchDaemonStatus({ timeout: Math.min(1000, Math.max(100, deadline - Date.now())) });
    if (status) return status;
    await sleep(200);
  }
  return null;
}

export const daemonLifecycleHooks = {
  requestDaemonShutdown,
  requestDaemonShutdownDetailed,
  spawnDaemonProcess,
  waitForDaemonStop,
};

/**
 * Client-side idle wait for legacy daemons (<=2.2.0) that lack server-side
 * ?ifIdle=1&waitMs=... draining. Never sends bare POST /shutdown while busy.
 */
export async function waitForLegacyDaemonIdle(
  initialStatus: DaemonStatus,
  waitMs: number,
): Promise<{ idle: true; waitedMs: number; alreadyStopped: boolean } | { idle: false; status: DaemonStatus }> {
  const startedAt = Date.now();
  const deadline = startedAt + waitMs;
  let latest: DaemonStatus = initialStatus;
  while (isDaemonStatusBusy(latest) && Date.now() < deadline) {
    await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
    const next = await fetchDaemonStatus({ timeout: 2000 });
    if (!next) return { idle: true, waitedMs: Date.now() - startedAt, alreadyStopped: true };
    latest = next;
  }
  if (!isDaemonStatusBusy(latest)) {
    return { idle: true, waitedMs: Date.now() - startedAt, alreadyStopped: false };
  }
  return { idle: false, status: latest };
}

export async function restartDaemon(
  opts: { stopTimeoutMs?: number; startTimeoutMs?: number; force?: boolean; waitMs?: number } = {},
): Promise<DaemonRestartResult> {
  const previousStatus = await fetchDaemonStatus();
  let stopped = previousStatus === null;
  let drained: boolean | undefined;
  let waitedMs: number | undefined;
  if (previousStatus) {
    let alreadyStopped = false;
    // Legacy daemons (<=2.2.0) lack `draining` in /status and ignore ?ifIdle=1
    // and ?waitMs=... — enforce the busy/wait guard client-side before POST /shutdown.
    if (!opts.force && previousStatus.draining === undefined && isDaemonStatusBusy(previousStatus)) {
      if (opts.waitMs && opts.waitMs > 0) {
        const waited = await waitForLegacyDaemonIdle(previousStatus, opts.waitMs);
        if (!waited.idle) {
          const busy = buildDaemonBusyFailure(occupantsFromDaemonStatus(waited.status));
          return {
            previousStatus,
            status: waited.status,
            stopped: false,
            spawned: false,
            busy: true,
            errorCode: busy.errorCode,
            error: busy.error,
            errorHint: busy.errorHint,
            occupants: busy.occupants,
          };
        }
        drained = true;
        waitedMs = waited.waitedMs;
        alreadyStopped = waited.alreadyStopped;
      } else {
        const busy = buildDaemonBusyFailure(occupantsFromDaemonStatus(previousStatus));
        return {
          previousStatus,
          status: previousStatus,
          stopped: false,
          spawned: false,
          busy: true,
          errorCode: busy.errorCode,
          error: busy.error,
          errorHint: busy.errorHint,
          occupants: busy.occupants,
        };
      }
    }
    if (alreadyStopped) {
      stopped = true;
    } else {
      const shutdownResult = await daemonLifecycleHooks.requestDaemonShutdownDetailed({
        force: opts.force,
        ifIdle: !opts.force,
        waitMs: opts.waitMs,
      });
      if (!shutdownResult.ok) {
        return {
          previousStatus,
          status: previousStatus,
          stopped: false,
          spawned: false,
          ...(shutdownResult.busy ? { busy: true } : {}),
          ...(shutdownResult.errorCode ? { errorCode: shutdownResult.errorCode } : {}),
          ...(shutdownResult.error ? { error: shutdownResult.error } : {}),
          ...(shutdownResult.errorHint ? { errorHint: shutdownResult.errorHint } : {}),
          ...(shutdownResult.occupants ? { occupants: shutdownResult.occupants } : {}),
        };
      }
      drained = drained ?? shutdownResult.drained;
      waitedMs = waitedMs ?? shutdownResult.waitedMs;
      stopped = await daemonLifecycleHooks.waitForDaemonStop(opts.stopTimeoutMs ?? 3000);
      if (!stopped) {
        return { previousStatus, status: previousStatus, stopped: false, spawned: false };
      }
    }
  }

  daemonLifecycleHooks.spawnDaemonProcess();
  const status = await waitForDaemonStatus(opts.startTimeoutMs ?? 5000);
  return {
    previousStatus,
    status,
    stopped,
    spawned: true,
    ...(drained !== undefined ? { drained } : {}),
    ...(waitedMs !== undefined ? { waitedMs } : {}),
  };
}

export async function ensureBrowserBridgeReady(
  opts: { timeoutSeconds?: number; contextId?: string; preferredContextId?: string; verbose?: boolean } = {},
): Promise<DaemonHealth> {
  const timeoutSeconds = opts.timeoutSeconds && opts.timeoutSeconds > 0 ? opts.timeoutSeconds : 10;
  const timeoutMs = timeoutSeconds * 1000;
  const verbose = opts.verbose ?? true;
  const contextId = opts.contextId;
  const preferredContextId = opts.preferredContextId;

  const health = await getDaemonHealth({ contextId, preferredContextId });
  const daemonVersion = health.status?.daemonVersion;
  const isStale = isDaemonStale(health.status, PKG_VERSION);
  let staleDaemonReplaced = false;

  if (isStale) {
    const reason = daemonVersion
      ? `v${daemonVersion} ≠ v${PKG_VERSION}`
      : `pre-version daemon, CLI is v${PKG_VERSION}`;
    // Never interrupt another project's active commands during an automatic
    // stale-daemon replacement; daemon HTTP APIs are additive so continuing on
    // the active daemon is safe until an idle window arrives.
    if (isDaemonStatusBusy(health.status)) {
      if (verbose && (process.env.OPENCLI_VERBOSE || process.stderr.isTTY)) {
        process.stderr.write(`⚠️  Stale daemon detected (${reason}), but active commands are running; deferring restart.\n`);
      }
    } else {
      if (verbose && (process.env.OPENCLI_VERBOSE || process.stderr.isTTY)) {
        process.stderr.write(`⚠️  Stale daemon detected (${reason}). Restarting...\n`);
      }
      // If a caller/test explicitly mocked daemonLifecycleHooks.requestDaemonShutdown,
      // invoke it directly without making an extra /status network call. Otherwise use
      // requestDaemonShutdownDetailed so HTTP 409 daemon_busy is distinguished atomically.
      const usingDetailed = daemonLifecycleHooks.requestDaemonShutdown === requestDaemonShutdown;
      const shutdownResult = usingDetailed
        ? await daemonLifecycleHooks.requestDaemonShutdownDetailed({ ifIdle: true })
        : { ok: await daemonLifecycleHooks.requestDaemonShutdown({ ifIdle: true }), busy: false };
      let portReleased = shutdownResult.ok && await daemonLifecycleHooks.waitForDaemonStop(3000);
      const deferredDueToBusy = Boolean(shutdownResult.busy);

      if (deferredDueToBusy && verbose && (process.env.OPENCLI_VERBOSE || process.stderr.isTTY)) {
        process.stderr.write('⚠️  Daemon became busy before restart; deferring stale-daemon replacement.\n');
      }

      if (!portReleased && !deferredDueToBusy) {
        const stalePid = health.status?.pid;
        if (typeof stalePid === 'number' && Number.isInteger(stalePid) && stalePid > 0) {
          try {
            process.kill(stalePid, 'SIGKILL');
          } catch {
            // EPERM / ESRCH are both resolved by polling the fixed daemon port.
          }
          portReleased = await daemonLifecycleHooks.waitForDaemonStop(2000);
        }
      }

      if (!deferredDueToBusy) {
        if (!portReleased) {
          throw new BrowserConnectError(
            'Stale daemon could not be replaced',
            `A stale daemon (${reason}) is running but did not shut down (graceful + SIGKILL both failed).\n` +
            '  Run manually: opencli daemon stop',
            'daemon-not-running',
          );
        }
        staleDaemonReplaced = true;
      }
    }
  }

  if (!staleDaemonReplaced && health.state === 'ready' && !health.status.draining) {
    return health;
  }

  if (!staleDaemonReplaced && health.state === 'profile-required' && !health.status.draining) {
    throw browserConnectErrorFromHealth(health, contextId);
  }

  const wasDraining = Boolean(health.status?.draining);
  if (staleDaemonReplaced || health.state === 'stopped') {
    if (verbose && (process.env.OPENCLI_VERBOSE || process.stderr.isTTY)) {
      process.stderr.write('⏳ Starting daemon...\n');
    }
    daemonLifecycleHooks.spawnDaemonProcess();
  } else if (wasDraining) {
    if (verbose && (process.env.OPENCLI_VERBOSE || process.stderr.isTTY)) {
      process.stderr.write('⏳ Daemon is draining before shutdown; waiting for restart...\n');
    }
  } else if (verbose && (process.env.OPENCLI_VERBOSE || process.stderr.isTTY)) {
    process.stderr.write('⏳ Waiting for Chrome/Chromium extension to connect...\n');
    process.stderr.write('   Make sure Chrome or Chromium is open and the OpenCLI extension is enabled.\n');
  }

  const finalHealth = await waitForBridgeReady(getDaemonHealth, { timeoutMs, contextId, preferredContextId });
  if (finalHealth.state === 'ready' && !finalHealth.status.draining) return finalHealth;
  throw browserConnectErrorFromHealth(finalHealth, contextId);
}

function browserConnectErrorFromHealth(health: DaemonHealth, contextId?: string): BrowserConnectError {
  if (health.status?.draining) {
    return new BrowserConnectError(
      'OpenCLI daemon is draining before shutdown',
      'Wait for the active restart/stop to finish and retry your command, or check opencli daemon status.',
      'daemon-not-running',
    );
  }
  if (health.state === 'profile-required') {
    return new BrowserConnectError(
      'Multiple Browser Bridge profiles are connected',
      'Select one with --profile <name>, OPENCLI_PROFILE=<name>, or opencli profile use <name>.\n' +
      'Run opencli profile list to see connected profiles.',
      'profile-required',
    );
  }
  if (health.state === 'profile-disconnected') {
    const label = contextId ?? health.status.contextId ?? 'unknown';
    return new BrowserConnectError(
      `Browser profile "${label}" is not connected`,
      'Open the matching Chrome profile and make sure the OpenCLI extension is enabled, or choose another profile with opencli profile use <name>.',
      'profile-disconnected',
    );
  }
  if (health.state === 'no-extension') {
    return new BrowserConnectError(
      'Browser Bridge extension not connected',
      'Make sure Chrome/Chromium is open and the OpenCLI extension is enabled.\n' +
      'If not installed:\n' +
      '  1. Download: https://github.com/jackwener/opencli/releases\n' +
      '  2. Open chrome://extensions → Developer Mode → Load unpacked',
      'extension-not-connected',
    );
  }
  return new BrowserConnectError(
    'Failed to start opencli daemon',
    `Try running manually:\n  node ${resolveDaemonLaunchSpec().scriptPath}\nMake sure port ${DEFAULT_DAEMON_PORT} is available.`,
    'daemon-not-running',
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { DEFAULT_DAEMON_PORT };
