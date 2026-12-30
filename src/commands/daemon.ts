/** Structured daemon lifecycle commands. */
import {
  fetchDaemonStatus,
  requestDaemonShutdownDetailed,
} from '../browser/daemon-transport.js';
import { occupantsFromDaemonStatus, restartDaemon, waitForLegacyDaemonIdle } from '../browser/daemon-lifecycle.js';
import { isDaemonStale } from '../browser/daemon-version.js';
import { emitFailure, emitResult } from '../command-output.js';
import { readPersistedDaemonLogs } from '../daemon-log.js';
import { buildDaemonBusyFailure, isDaemonStatusBusy } from '../daemon-utils.js';
import { EXIT_CODES } from '../errors.js';
import { PKG_VERSION } from '../version.js';

export interface DaemonControlOptions {
  force?: boolean;
  /** Seconds to wait for active commands to drain before shutting down. */
  wait?: number | boolean;
}

const DEFAULT_DRAIN_WAIT_SECONDS = 60;
const MAX_DRAIN_WAIT_SECONDS = 600;

function parseDrainWaitMs(raw: number | boolean | string | undefined): { ok: true; waitMs?: number } | { ok: false; message: string } {
  if (raw === undefined || raw === false) return { ok: true };
  if (raw === true) return { ok: true, waitMs: DEFAULT_DRAIN_WAIT_SECONDS * 1000 };
  const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_DRAIN_WAIT_SECONDS) {
    return { ok: false, message: `--wait must be a number of seconds between 1 and ${MAX_DRAIN_WAIT_SECONDS}.` };
  }
  return { ok: true, waitMs: Math.ceil(parsed * 1000) };
}

export async function daemonStatus(): Promise<void> {
  const status = await fetchDaemonStatus();
  emitResult(status ? {
    ...status,
    running: true,
    stale: isDaemonStale(status, PKG_VERSION),
    ...(status.profileRequired || status.profileDisconnected
      ? { hint: 'Select a connected profile with opencli profile use <name>.' } : {}),
  } : { running: false });
}

export async function daemonStop(opts: DaemonControlOptions = {}): Promise<void> {
  const wait = parseDrainWaitMs(opts.wait);
  if (!wait.ok) {
    emitFailure({ code: 'usage_error', message: wait.message }, EXIT_CODES.USAGE_ERROR);
    return;
  }
  const status = await fetchDaemonStatus();
  if (!status) { emitResult({ running: false, stopped: false }); return; }

  const force = Boolean(opts.force);
  let legacyDrained: boolean | undefined;
  let legacyWaitedMs: number | undefined;
  if (!force && status.draining === undefined && isDaemonStatusBusy(status)) {
    if (wait.waitMs && wait.waitMs > 0) {
      const waited = await waitForLegacyDaemonIdle(status, wait.waitMs);
      if (!waited.idle) {
        const busy = buildDaemonBusyFailure(occupantsFromDaemonStatus(waited.status));
        emitFailure({
          code: busy.errorCode,
          message: busy.error,
          hint: busy.errorHint,
          details: { occupants: busy.occupants },
        }, EXIT_CODES.TEMPFAIL);
        return;
      }
      legacyDrained = true;
      legacyWaitedMs = waited.waitedMs;
      if (waited.alreadyStopped) {
        emitResult({ running: false, stopped: true, drained: true, waitedMs: waited.waitedMs });
        return;
      }
    } else {
      const busy = buildDaemonBusyFailure(occupantsFromDaemonStatus(status));
      emitFailure({
        code: busy.errorCode,
        message: busy.error,
        hint: busy.errorHint,
        details: { occupants: busy.occupants },
      }, EXIT_CODES.TEMPFAIL);
      return;
    }
  }

  const shutdown = await requestDaemonShutdownDetailed({
    force,
    ifIdle: !force,
    ...(wait.waitMs ? { waitMs: wait.waitMs } : {}),
  });
  if (!shutdown.ok) {
    if (shutdown.busy) {
      emitFailure({
        code: shutdown.errorCode ?? 'daemon_busy',
        message: shutdown.error ?? 'Daemon has active commands in progress and refused shutdown.',
        hint: shutdown.errorHint ?? 'Wait for active commands to finish, rerun with --wait, or pass --force.',
        ...(shutdown.occupants ? { details: { occupants: shutdown.occupants } } : {}),
      }, EXIT_CODES.TEMPFAIL);
      return;
    }
    emitFailure({ code: 'daemon_stop_failed', message: 'Failed to stop daemon.' });
    return;
  }
  const drained = legacyDrained ?? shutdown.drained;
  const waitedMs = legacyWaitedMs ?? shutdown.waitedMs;
  emitResult({
    running: false,
    stopped: true,
    ...(drained !== undefined ? { drained } : {}),
    ...(waitedMs !== undefined ? { waitedMs } : {}),
  });
}

export async function daemonRestart(opts: DaemonControlOptions = {}): Promise<void> {
  const wait = parseDrainWaitMs(opts.wait);
  if (!wait.ok) {
    emitFailure({ code: 'usage_error', message: wait.message }, EXIT_CODES.USAGE_ERROR);
    return;
  }
  const hasControlOpts = Boolean(opts.force || wait.waitMs);
  const result = await restartDaemon(
    hasControlOpts
      ? { force: Boolean(opts.force), ...(wait.waitMs ? { waitMs: wait.waitMs } : {}) }
      : {},
  );
  if (!result.stopped) {
    if (result.busy) {
      emitFailure({
        code: result.errorCode ?? 'daemon_busy',
        message: result.error ?? 'Daemon has active commands in progress and refused restart.',
        hint: result.errorHint ?? 'Wait for active commands to finish, rerun with --wait, or pass --force.',
        ...(result.occupants ? { details: { occupants: result.occupants } } : {}),
      }, EXIT_CODES.TEMPFAIL);
      return;
    }
    emitFailure({ code: 'daemon_stop_failed', message: 'Failed to stop daemon before restart.' });
    return;
  }
  if (!result.status) {
    emitFailure({ code: 'outcome_unknown', message: 'Daemon restart timed out before the new daemon reported status.',
      hint: 'Read opencli daemon status before retrying.' });
    return;
  }
  emitResult({
    action: result.previousStatus ? 'restarted' : 'started',
    status: result.status,
    ...(result.drained !== undefined ? { drained: result.drained } : {}),
    ...(result.waitedMs !== undefined ? { waitedMs: result.waitedMs } : {}),
  });
}

export async function daemonLogs(opts: { lines?: number | string; level?: string } = {}): Promise<void> {
  let lines = 100;
  if (opts.lines !== undefined) {
    const parsed = typeof opts.lines === 'number' ? opts.lines : Number(String(opts.lines).trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000) {
      emitFailure({ code: 'usage_error', message: '--lines must be an integer between 1 and 10000.' }, EXIT_CODES.USAGE_ERROR);
      return;
    }
    lines = parsed;
  }
  const level = opts.level?.trim().toLowerCase();
  if (level !== undefined && level !== '' && level !== 'info' && level !== 'warn' && level !== 'error') {
    emitFailure({ code: 'usage_error', message: '--level must be one of: info, warn, error.' }, EXIT_CODES.USAGE_ERROR);
    return;
  }
  const data = readPersistedDaemonLogs({ lines, ...(level ? { level } : {}) });
  emitResult(data);
}
