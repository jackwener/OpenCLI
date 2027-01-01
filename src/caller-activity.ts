/**
 * Recent CLI invocations per logical browser session.
 *
 * A watcher that spawns a short-lived CLI process every few seconds leaves no
 * useful trace in live state: each CLI pid is already gone, and one-shot
 * adapter sessions are named per run and evicted on close. This registry
 * outlives both and keeps the last client-reported parent pid with an
 * approximate count and interval. It is history: it says nothing about whether
 * a process is still alive or a debugger is attached. Commands are recorded
 * just before dispatch, so an entry does not prove that one was delivered or
 * succeeded. No arguments, URLs or paths are kept.
 */

import { getSessionLeaseKey } from './session-lease.js';

/** Idle expiry, not a rolling window: an entry that stays active keeps its totals. */
export const CALLER_ACTIVITY_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_CALLER_ACTIVITY_ENTRIES = 500;
/**
 * Overlapping processes interleave commands, so remember the last few pids per
 * entry. The bound makes counts an estimate: a reused pid can be missed, and a
 * process that returns after this many others is counted again.
 */
const RECENT_PIDS = 8;

export interface CallerActivity {
  contextId: string;
  surface: string;
  /** Session name; per-run and pooled adapter sessions collapse to `site:<site>`. */
  session: string;
  lastPid: number;
  /** Parent pid reported by the last client; null when it did not report one. */
  lastParentPid: number | null;
  lastCommand: string;
  /** Estimated CLI processes since `firstInvocationAt` (see RECENT_PIDS). */
  invocationCount: number;
  /** Estimated latest consecutive invocations sharing `lastParentPid`; null when unreported. */
  sameParentCount: number | null;
  firstInvocationAt: number;
  lastInvocationAt: number;
  /** Time between the last two counted invocations; null until there are two. */
  lastIntervalMs: number | null;
  lastActivityAt: number;
}

interface CallerInput {
  contextId: string;
  surface: string;
  session: string;
  pid: number;
  parentPid: number | null;
  command: string;
  now: number;
}

/** Wire value from the client; older clients omit it. */
export function parseReportedPid(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Adapter runs use `site:<site>:<uuid>` or `site:<site>#<slot>`; group them by site. */
export function normalizeCallerSession(surface: string, session: string): string {
  return surface === 'adapter'
    ? session.replace(/^(site:[^:#]+)(?::[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|#\d+)$/i, '$1')
    : session;
}

export class CallerActivityRegistry {
  private readonly entries = new Map<string, { activity: CallerActivity; recentPids: number[] }>();

  constructor(
    private readonly ttlMs: number = CALLER_ACTIVITY_TTL_MS,
    private readonly maxEntries: number = MAX_CALLER_ACTIVITY_ENTRIES,
  ) {}

  /** Record one command about to be dispatched and return the key of the entry it belongs to. */
  record(input: CallerInput): string {
    const { contextId, surface, pid, parentPid, command, now } = input;
    const session = normalizeCallerSession(surface, input.session);
    const key = getSessionLeaseKey(contextId, surface, session);
    this.prune(now);
    const previous = this.entries.get(key);
    // Re-insert so iteration order stays least-recently-active first.
    this.entries.delete(key);
    if (previous?.recentPids.includes(pid)) {
      previous.activity.lastActivityAt = now;
      if (pid === previous.activity.lastPid) previous.activity.lastCommand = command;
      this.entries.set(key, previous);
      return key;
    }
    const last = previous?.activity;
    this.entries.set(key, {
      activity: {
        contextId,
        surface,
        session,
        lastPid: pid,
        lastParentPid: parentPid,
        lastCommand: command,
        invocationCount: (last?.invocationCount ?? 0) + 1,
        sameParentCount: parentPid === null
          ? null
          : (last?.lastParentPid === parentPid ? (last.sameParentCount ?? 0) + 1 : 1),
        firstInvocationAt: last?.firstInvocationAt ?? now,
        lastInvocationAt: now,
        lastIntervalMs: last ? now - last.lastInvocationAt : null,
        lastActivityAt: now,
      },
      recentPids: [...(previous?.recentPids ?? []), pid].slice(-RECENT_PIDS),
    });
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    return key;
  }

  /** Most recently active first. */
  list(now: number): Array<{ key: string } & CallerActivity> {
    this.prune(now);
    return [...this.entries].map(([key, { activity }]) => ({ key, ...activity })).reverse();
  }

  private prune(now: number): void {
    for (const [key, { activity }] of this.entries) {
      if (now - activity.lastActivityAt <= this.ttlMs) break;
      this.entries.delete(key);
    }
  }
}
