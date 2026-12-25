/**
 * Persistent rotating JSONL log for the OpenCLI micro-daemon.
 *
 * The daemon is detached with stdio ignored, so process stderr is discarded.
 * Persisting lifecycle, disconnect, heartbeat, timeout, and shutdown events
 * under `<configDir>/logs/daemon.log` makes post-mortem diagnosis possible
 * across restarts without unbounded disk growth.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getDaemonLogPath } from './config-paths.js';

export type DaemonLogLevel = 'info' | 'warn' | 'error';

export interface DaemonLogRecord {
  ts: number;
  time: string;
  level: DaemonLogLevel;
  event: string;
  pid: number;
  msg: string;
  contextId?: string;
  extensionId?: string;
  code?: number;
  reason?: string;
  details?: Record<string, unknown>;
}

/** Rotate current daemon.log → daemon.log.1 once it reaches 5 MiB (max ~10 MiB on disk). */
export const DEFAULT_DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024;

export interface DaemonFileLoggerOptions {
  filePath?: string;
  maxBytes?: number;
  pid?: number;
}

export class DaemonFileLogger {
  readonly filePath: string;
  readonly rotatedPath: string;
  private readonly maxBytes: number;
  private readonly pid: number;
  private currentSize: number | null = null;
  private dirEnsured = false;

  constructor(opts: DaemonFileLoggerOptions = {}) {
    this.filePath = opts.filePath ?? getDaemonLogPath();
    this.rotatedPath = `${this.filePath}.1`;
    this.maxBytes = opts.maxBytes && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_DAEMON_LOG_MAX_BYTES;
    this.pid = opts.pid ?? process.pid;
  }

  write(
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
    },
  ): DaemonLogRecord {
    const ts = meta?.ts ?? Date.now();
    const record: DaemonLogRecord = {
      ts,
      time: new Date(ts).toISOString(),
      level,
      event,
      pid: this.pid,
      msg,
      ...(meta?.contextId !== undefined ? { contextId: meta.contextId } : {}),
      ...(meta?.extensionId !== undefined ? { extensionId: meta.extensionId } : {}),
      ...(meta?.code !== undefined ? { code: meta.code } : {}),
      ...(meta?.reason !== undefined ? { reason: meta.reason } : {}),
      ...(meta?.details !== undefined ? { details: meta.details } : {}),
    };
    const line = `${JSON.stringify(record)}\n`;
    const byteLen = Buffer.byteLength(line, 'utf-8');
    try {
      if (!this.dirEnsured) {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        this.dirEnsured = true;
      }
      if (this.currentSize === null) {
        try {
          this.currentSize = fs.statSync(this.filePath).size;
        } catch {
          this.currentSize = 0;
        }
      }
      if (this.currentSize > 0 && this.currentSize + byteLen > this.maxBytes) {
        try {
          fs.renameSync(this.filePath, this.rotatedPath);
          this.currentSize = 0;
        } catch {
          // If rotation fails (e.g. concurrent reader lock on Windows), force a
          // fresh stat on the next write instead of zeroing the tracked size.
          this.currentSize = null;
        }
      }
      fs.appendFileSync(this.filePath, line, { encoding: 'utf-8', mode: 0o600 });
      if (this.currentSize !== null) this.currentSize += byteLen;
    } catch {
      // Logging must never crash the daemon (e.g. read-only or full disk).
      this.currentSize = null;
      this.dirEnsured = false;
    }
    return record;
  }
}

function parseJsonlFile(filePath: string): DaemonLogRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return [];
  }
  const records: DaemonLogRecord[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<DaemonLogRecord>;
      if (parsed && typeof parsed === 'object' && typeof parsed.msg === 'string') {
        records.push({
          ts: typeof parsed.ts === 'number' ? parsed.ts : 0,
          time: typeof parsed.time === 'string' ? parsed.time : '',
          level: parsed.level === 'warn' || parsed.level === 'error' ? parsed.level : 'info',
          event: typeof parsed.event === 'string' ? parsed.event : 'log',
          pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
          msg: parsed.msg,
          ...(typeof parsed.contextId === 'string' ? { contextId: parsed.contextId } : {}),
          ...(typeof parsed.extensionId === 'string' ? { extensionId: parsed.extensionId } : {}),
          ...(typeof parsed.code === 'number' ? { code: parsed.code } : {}),
          ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
          ...(parsed.details && typeof parsed.details === 'object' ? { details: parsed.details as Record<string, unknown> } : {}),
        });
      }
    } catch {
      // Ignore partial/truncated lines safely.
    }
  }
  return records;
}

export function readPersistedDaemonLogs(opts: {
  filePath?: string;
  lines?: number;
  level?: string;
} = {}): { path: string; exists: boolean; entries: DaemonLogRecord[] } {
  const filePath = opts.filePath ?? getDaemonLogPath();
  const rotatedPath = `${filePath}.1`;
  const hasCurrent = fs.existsSync(filePath);
  const hasRotated = fs.existsSync(rotatedPath);
  if (!hasCurrent && !hasRotated) {
    return { path: filePath, exists: false, entries: [] };
  }
  const levelFilter = opts.level?.trim().toLowerCase() || undefined;
  const currentEntries = hasCurrent ? parseJsonlFile(filePath) : [];
  const filterEntries = (rows: DaemonLogRecord[]) =>
    levelFilter ? rows.filter((r) => r.level === levelFilter) : rows;
  const limit = opts.lines ?? 100;
  let combined = filterEntries(currentEntries);
  if (combined.length < limit && hasRotated) {
    combined = [...filterEntries(parseJsonlFile(rotatedPath)), ...combined];
  }
  return {
    path: filePath,
    exists: true,
    entries: limit > 0 ? combined.slice(-limit) : [],
  };
}
