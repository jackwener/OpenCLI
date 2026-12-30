import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
const mocks = vi.hoisted(() => ({ status: vi.fn(), stop: vi.fn(), restart: vi.fn() }));
vi.mock('../browser/daemon-transport.js', () => ({
  fetchDaemonStatus: mocks.status,
  requestDaemonShutdown: async (...args: unknown[]) => Boolean((await mocks.stop(...args))?.ok),
  requestDaemonShutdownDetailed: mocks.stop,
}));
vi.mock('../browser/daemon-lifecycle.js', () => ({
  restartDaemon: mocks.restart,
  occupantsFromDaemonStatus: () => [{ kind: 'pending', id: 'in-flight', contextId: 'work', action: '1 pending command(s)', pid: null, ageMs: 0 }],
  waitForLegacyDaemonIdle: async () => ({ idle: true, waitedMs: 50, alreadyStopped: false }),
}));
import { daemonLogs, daemonStatus, daemonStop, daemonRestart } from './daemon.js';
import { DaemonFileLogger } from '../daemon-log.js';
import { PKG_VERSION } from '../version.js';
let stdout: ReturnType<typeof vi.spyOn>;
const status = { daemonVersion: PKG_VERSION, pid: 42, uptime: 60, extensionConnected: true, pending: 0, memoryMB: 32, port: 19825 };
function result() {
  expect(stdout).toHaveBeenCalledTimes(1);
  return JSON.parse(stdout.mock.calls[0][0]);
}
beforeEach(() => { vi.resetAllMocks(); stdout = vi.spyOn(console, 'log').mockImplementation(() => {}); process.exitCode = undefined; });
afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });
describe('daemon structured output', () => {
  it('reports an unreachable daemon', async () => {
    mocks.status.mockResolvedValue(null); await daemonStatus();
    expect(result()).toEqual({ ok: true, data: { running: false } });
  });
  it('preserves running daemon facts', async () => {
    mocks.status.mockResolvedValue(status); await daemonStatus();
    expect(result()).toEqual({ ok: true, data: { ...status, running: true, stale: false } });
  });
  it.each(['profileRequired', 'profileDisconnected'])('preserves %s and supplies a recovery hint', async flag => {
    mocks.status.mockResolvedValue({ ...status, extensionConnected: false, [flag]: true }); await daemonStatus();
    expect(result().data).toMatchObject({ [flag]: true, hint: expect.stringContaining('opencli profile use') });
  });
  it('distinguishes zero connected profiles from missing selection', async () => {
    mocks.status.mockResolvedValue({ ...status, extensionConnected: false, profiles: [] }); await daemonStatus();
    expect(result().data).toMatchObject({ extensionConnected: false, profiles: [] });
  });
  it('reports stale daemon versions', async () => {
    mocks.status.mockResolvedValue({ ...status, daemonVersion: '0.0.1' }); await daemonStatus();
    expect(result().data.stale).toBe(true);
  });
  it('does not report a daemon from a newer CLI as stale', async () => {
    mocks.status.mockResolvedValue({ ...status, daemonVersion: '999.0.0' }); await daemonStatus();
    expect(result().data.stale).toBe(false);
  });
  it('stops idempotently when absent', async () => {
    mocks.status.mockResolvedValue(null); await daemonStop();
    expect(result().data).toEqual({ running: false, stopped: false }); expect(mocks.stop).not.toHaveBeenCalled();
  });
  it('stops a running daemon', async () => {
    mocks.status.mockResolvedValue(status); mocks.stop.mockResolvedValue({ ok: true }); await daemonStop();
    expect(result().data).toEqual({ running: false, stopped: true });
    expect(mocks.stop).toHaveBeenCalledWith({ force: false, ifIdle: true });
  });
  it('refuses stop when daemon has active occupants unless --wait or --force is set', async () => {
    mocks.status.mockResolvedValue({ ...status, pending: 1 });
    await daemonStop();
    const out = result();
    expect(out.ok).toBe(false);
    expect(out.error.code).toBe('daemon_busy');
    expect(out.error.details.occupants).toHaveLength(1);
    expect(process.exitCode).toBe(75);
    expect(mocks.stop).not.toHaveBeenCalled();
  });
  it('forwards --wait and --force to stop and restart on a modern daemon', async () => {
    mocks.status.mockResolvedValue({ ...status, pending: 1, draining: false });
    mocks.stop.mockResolvedValue({ ok: true, drained: true, waitedMs: 1200 });
    await daemonStop({ wait: 30 });
    expect(mocks.stop).toHaveBeenCalledWith({ force: false, ifIdle: true, waitMs: 30_000 });
    expect(result().data).toEqual({ running: false, stopped: true, drained: true, waitedMs: 1200 });
  });
  it('polls legacy daemon client-side when --wait is passed so it is never killed mid-command', async () => {
    mocks.status.mockResolvedValue({ ...status, pending: 1 }); // legacy: draining === undefined
    mocks.stop.mockResolvedValue({ ok: true });
    await daemonStop({ wait: 5 });
    expect(result().data).toEqual({ running: false, stopped: true, drained: true, waitedMs: 50 });
  });
  it('reports a shutdown failure', async () => {
    mocks.status.mockResolvedValue(status); mocks.stop.mockResolvedValue({ ok: false }); await daemonStop();
    expect(result().error.code).toBe('daemon_stop_failed'); expect(process.exitCode).toBe(1);
  });
  it.each([true, false])('reports restart action when previous daemon exists: %s', async previous => {
    mocks.restart.mockResolvedValue({ stopped: true, status, previousStatus: previous ? status : null }); await daemonRestart();
    expect(result().data).toEqual({ action: previous ? 'restarted' : 'started', status });
  });
  it('reports daemon_busy with occupants on restart refusal', async () => {
    const occupants = [{ kind: 'lease', key: 'work\u241fadapter\u241fsite%3Amidjourney', contextId: 'work', command: 'midjourney/generate', runId: 'run_99_1', pid: 99, ageMs: 5000 }];
    mocks.restart.mockResolvedValue({ stopped: false, busy: true, errorCode: 'daemon_busy', error: 'busy', errorHint: 'use --wait', occupants });
    await daemonRestart();
    const out = result();
    expect(out.error.code).toBe('daemon_busy');
    expect(out.error.details.occupants).toEqual(occupants);
    expect(process.exitCode).toBe(75);
  });
  it('reports restart stop failure', async () => {
    mocks.restart.mockResolvedValue({ stopped: false }); await daemonRestart();
    expect(result().error.code).toBe('daemon_stop_failed'); expect(process.exitCode).toBe(1);
  });
  it('reports unknown outcome after a restart timeout', async () => {
    mocks.restart.mockResolvedValue({ stopped: true, status: null }); await daemonRestart();
    expect(result().error).toMatchObject({ code: 'outcome_unknown', outcome: 'unknown' });
  });
  it('reads persisted daemon logs from OPENCLI_CONFIG_DIR even when daemon is stopped', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-dlog-cmd-'));
    const prev = process.env.OPENCLI_CONFIG_DIR;
    process.env.OPENCLI_CONFIG_DIR = tmp;
    try {
      const logger = new DaemonFileLogger({ pid: 777 });
      logger.write('info', 'daemon_started', 'started');
      logger.write('warn', 'ext_heartbeat_timeout', 'heartbeat lost', { contextId: 'work', reason: 'heartbeat_timeout' });
      await daemonLogs({ lines: 10, level: 'warn' });
      const out = result();
      expect(out.ok).toBe(true);
      expect(out.data.exists).toBe(true);
      expect(out.data.entries).toHaveLength(1);
      expect(out.data.entries[0]).toMatchObject({ event: 'ext_heartbeat_timeout', contextId: 'work', reason: 'heartbeat_timeout' });
    } finally {
      if (prev === undefined) delete process.env.OPENCLI_CONFIG_DIR;
      else process.env.OPENCLI_CONFIG_DIR = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
