import { describe, expect, it } from 'vitest';
import { CallerActivityRegistry, normalizeCallerSession, parseReportedPid } from './caller-activity.js';

const T0 = 1_700_000_000_000;
const WORK = { contextId: 'ctx-a', surface: 'browser', session: 'work' };

describe('CallerActivityRegistry', () => {
  it('attributes short-lived CLI processes to the parent that keeps spawning them', () => {
    const registry = new CallerActivityRegistry();
    for (let i = 0; i < 4; i++) {
      // Each process sends several commands; only the first one starts an invocation.
      registry.record({ ...WORK, pid: 100 + i, parentPid: 42, command: 'navigate', now: T0 + i * 46_000 });
      registry.record({ ...WORK, pid: 100 + i, parentPid: 42, command: 'exec', now: T0 + i * 46_000 + 500 });
    }
    expect(registry.list(T0 + 200_000)).toEqual([expect.objectContaining({
      ...WORK,
      lastPid: 103,
      lastParentPid: 42,
      lastCommand: 'exec',
      invocationCount: 4,
      sameParentCount: 4,
      firstInvocationAt: T0,
      lastInvocationAt: T0 + 138_000,
      lastIntervalMs: 46_000,
    })]);
  });

  it('does not count interleaved commands from overlapping processes as new invocations', () => {
    const registry = new CallerActivityRegistry();
    for (let i = 0; i < 6; i++) registry.record({ ...WORK, pid: 100 + (i % 2), parentPid: 42, command: 'exec', now: T0 + i });
    expect(registry.list(T0 + 10)[0]).toMatchObject({ invocationCount: 2, sameParentCount: 2, lastIntervalMs: 1 });
  });

  it('keeps the count but restarts the parent streak when the reported parent changes', () => {
    const registry = new CallerActivityRegistry();
    registry.record({ ...WORK, pid: 1, parentPid: 42, command: 'exec', now: T0 });
    registry.record({ ...WORK, pid: 2, parentPid: 42, command: 'exec', now: T0 + 1 });
    registry.record({ ...WORK, pid: 3, parentPid: 77, command: 'exec', now: T0 + 2 });
    expect(registry.list(T0 + 3)[0]).toMatchObject({ lastParentPid: 77, invocationCount: 3, sameParentCount: 1 });
  });

  it('never carries a parent over to an older client that did not report one', () => {
    const registry = new CallerActivityRegistry();
    registry.record({ ...WORK, pid: 1, parentPid: 42, command: 'exec', now: T0 });
    registry.record({ ...WORK, pid: 2, parentPid: null, command: 'exec', now: T0 + 1 });
    registry.record({ ...WORK, pid: 3, parentPid: null, command: 'exec', now: T0 + 2 });
    expect(registry.list(T0 + 3)[0]).toMatchObject({ lastPid: 3, lastParentPid: null, invocationCount: 3, sameParentCount: null });
  });

  it('isolates profiles, surfaces and sessions', () => {
    const registry = new CallerActivityRegistry();
    const places = [WORK, { ...WORK, contextId: 'ctx-b' }, { ...WORK, surface: 'adapter' }, { ...WORK, session: 'other' }];
    places.forEach((place, i) => registry.record({ ...place, pid: i + 1, parentPid: 42, command: 'exec', now: T0 + i }));
    const listed = registry.list(T0 + 10);
    expect(listed).toHaveLength(4);
    expect(listed.every((entry) => entry.invocationCount === 1 && entry.lastIntervalMs === null)).toBe(true);
  });

  it('expires by idle time, so an entry that stays active keeps totals older than the ttl', () => {
    const registry = new CallerActivityRegistry(1_000);
    for (let i = 0; i < 5; i++) registry.record({ ...WORK, pid: i + 1, parentPid: 42, command: 'exec', now: T0 + i * 900 });
    expect(registry.list(T0 + 3_600)[0]).toMatchObject({ invocationCount: 5, firstInvocationAt: T0 });
  });

  it('expires idle entries and evicts the least recently active one at the cap', () => {
    const registry = new CallerActivityRegistry(1_000, 2);
    registry.record({ ...WORK, session: 'a', pid: 1, parentPid: 42, command: 'exec', now: T0 });
    registry.record({ ...WORK, session: 'b', pid: 2, parentPid: 42, command: 'exec', now: T0 + 1 });
    registry.record({ ...WORK, session: 'a', pid: 1, parentPid: 42, command: 'exec', now: T0 + 2 });
    registry.record({ ...WORK, session: 'c', pid: 3, parentPid: 42, command: 'exec', now: T0 + 3 });
    expect(registry.list(T0 + 4).map((entry) => entry.session)).toEqual(['c', 'a']);
    expect(registry.list(T0 + 2_000)).toEqual([]);
    // An expired entry must not seed a new count or interval.
    registry.record({ ...WORK, session: 'a', pid: 9, parentPid: 42, command: 'exec', now: T0 + 3_000 });
    expect(registry.list(T0 + 3_000)[0]).toMatchObject({ invocationCount: 1, lastIntervalMs: null });
  });
});

describe('caller identity parsing', () => {
  it('groups per-run and pooled adapter sessions by site, leaving user-named sessions alone', () => {
    expect(normalizeCallerSession('adapter', 'site:demo:3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe('site:demo');
    expect(normalizeCallerSession('adapter', 'site:demo#2')).toBe('site:demo');
    expect(normalizeCallerSession('adapter', 'site:demo')).toBe('site:demo');
    expect(normalizeCallerSession('browser', 'work#2')).toBe('work#2');
  });

  it.each([undefined, null, 0, -1, 1.5, '42', Number.NaN])('treats %s as an unreported pid', (value) => {
    expect(parseReportedPid(value)).toBeNull();
  });
});
