import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DaemonFileLogger, readPersistedDaemonLogs } from './daemon-log.js';

describe('DaemonFileLogger & readPersistedDaemonLogs', () => {
  it('persists structured JSONL events across restarts and filters by level', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-dlog-'));
    const filePath = path.join(tmp, 'logs', 'daemon.log');
    try {
      const firstDaemon = new DaemonFileLogger({ filePath, pid: 1001 });
      firstDaemon.write('info', 'daemon_started', 'daemon up');
      firstDaemon.write('warn', 'ext_heartbeat_timeout', 'heartbeat lost', {
        contextId: 'work',
        reason: 'heartbeat_timeout',
      });

      // Simulated restart: a brand-new logger instance with a different PID.
      const secondDaemon = new DaemonFileLogger({ filePath, pid: 2002 });
      secondDaemon.write('info', 'daemon_started', 'daemon restarted');

      const all = readPersistedDaemonLogs({ filePath, lines: 20 });
      expect(all.exists).toBe(true);
      expect(all.entries.map((e) => [e.pid, e.event])).toEqual([
        [1001, 'daemon_started'],
        [1001, 'ext_heartbeat_timeout'],
        [2002, 'daemon_started'],
      ]);
      expect(all.entries[1]).toMatchObject({ contextId: 'work', reason: 'heartbeat_timeout' });

      const warns = readPersistedDaemonLogs({ filePath, level: 'warn' });
      expect(warns.entries).toHaveLength(1);
      expect(warns.entries[0].event).toBe('ext_heartbeat_timeout');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rotates daemon.log to daemon.log.1 on size limit and reads across both files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-dlog-rot-'));
    const filePath = path.join(tmp, 'daemon.log');
    try {
      const logger = new DaemonFileLogger({ filePath, maxBytes: 300, pid: 55 });
      for (let i = 0; i < 6; i++) {
        logger.write('info', 'evt', `entry-${i}-${'x'.repeat(40)}`);
      }
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.existsSync(`${filePath}.1`)).toBe(true);

      const recent = readPersistedDaemonLogs({ filePath, lines: 4 });
      expect(recent.entries.map((e) => e.msg.slice(0, 7))).toEqual([
        'entry-2',
        'entry-3',
        'entry-4',
        'entry-5',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips malformed lines gracefully and reports exists=false when absent', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-dlog-bad-'));
    const filePath = path.join(tmp, 'daemon.log');
    try {
      expect(readPersistedDaemonLogs({ filePath })).toEqual({ path: filePath, exists: false, entries: [] });
      fs.writeFileSync(filePath, 'not-json\n{"ts":1,"time":"t","level":"error","event":"boom","pid":1,"msg":"ok"}\n{broken\n');
      const res = readPersistedDaemonLogs({ filePath });
      expect(res.exists).toBe(true);
      expect(res.entries).toHaveLength(1);
      expect(res.entries[0]).toMatchObject({ level: 'error', event: 'boom', msg: 'ok' });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
