/**
 * Daemon transport contract E2E — the REAL daemon binary driven end to end.
 *
 * Complements browser-tabs.test.ts (fake daemon + real CLI) and
 * browser-ax-chrome.test.ts (fake daemon + real extension) with the missing
 * axis: a real `dist/src/daemon.js` process, a scripted fake extension on the
 * WebSocket side, and raw HTTP on the client side. Each test pins a
 * cross-layer contract that unit tests can only cover in isolation — the
 * exact classes of bugs that historically shipped:
 *
 * - duplicate command ids attach to the pending command (no re-dispatch)
 * - the per-command deadline produces a structured 408, not a hang
 * - extension disconnect after dispatch yields command_result_unknown
 * - a stale preferred profile falls back to the only connected profile
 * - /status resolves multi-profile ambiguity through preferredContextId
 * - a legacy `localhost` extension dialing [::1] reaches the same daemon
 * - graceful shutdown flushes structured 503s instead of dropping sockets
 *
 * Runs a disposable copy on its own port, even if a developer daemon is live.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { installTestBridge, type TestBridge } from './bridge-install.js';
import WebSocket from 'ws';

let install: TestBridge;
let base: string;
const HEADERS = { 'X-OpenCLI': '1', 'Content-Type': 'application/json' };

type WireResult = {
  id?: string;
  ok: boolean;
  data?: unknown;
  pageMeta?: Record<string, unknown>;
  error?: string;
  errorCode?: string;
  errorHint?: string;
};

const FAKE_EXT_ID_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FAKE_EXT_ID_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

/** Scripted stand-in for the Browser Bridge extension. */
class FakeExtension {
  private ws: WebSocket | null = null;
  readonly received: Array<Record<string, unknown>> = [];
  /** Per-action handler; return null to stay silent (simulate a hang). */
  onCommand: (cmd: Record<string, unknown>) => WireResult | null = (cmd) => ({
    id: String(cmd.id),
    ok: true,
    data: { echo: cmd.action },
  });

  async connect(contextId: string, version = '1.0.22', host = '127.0.0.1', extensionId = FAKE_EXT_ID_A): Promise<void> {
    const ws = new WebSocket(`ws://${host}:${install.port}/ext`, {
      headers: { origin: `chrome-extension://${extensionId}` },
    });
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'hello', contextId, version, compatRange: '>=1.0.0' }));
        resolve();
      });
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const cmd = JSON.parse(raw.toString()) as Record<string, unknown>;
      this.received.push(cmd);
      const result = this.onCommand(cmd);
      if (result) ws.send(JSON.stringify(result));
    });
    // Give the daemon a beat to register the hello before commands route.
    await waitFor(async () => {
      const status = await getStatus();
      return status?.extensionConnected === true || (status?.profiles ?? []).some((p: any) => p.contextId === contextId);
    }, 5_000, 'daemon did not register the fake extension');
  }

  dispatchCountFor(id: string): number {
    return this.received.filter((cmd) => cmd.id === id).length;
  }

  send(result: WireResult): void {
    this.ws?.send(JSON.stringify(result));
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
  }

  terminate(): void {
    this.ws?.terminate();
    this.ws = null;
  }
}

async function getStatus(query = ''): Promise<any | null> {
  try {
    const res = await fetch(`${base}/status${query}`, { headers: HEADERS, signal: AbortSignal.timeout(2_000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function postCommand(body: Record<string, unknown>, timeoutMs = 15_000): Promise<{ status: number; result: WireResult }> {
  const res = await fetch(`${base}/command`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: res.status, result: (await res.json()) as WireResult };
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

/** Whether this host can bind the IPv6 loopback at all (CI containers may not). */
function hasIpv6Loopback(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => probe.close(() => resolve(true)));
  });
}

let nextId = 0;
function cmdId(): string {
  return `e2e-transport-${process.pid}-${++nextId}`;
}

describe('daemon transport contracts (real daemon)', () => {
  let daemon: ChildProcess | null = null;

  beforeAll(async () => {
    install = await installTestBridge();
    base = `http://127.0.0.1:${install.port}`;
    daemon = spawn(process.execPath, [path.join(install.app, 'dist/src/daemon.js')], {
      env: { ...process.env, ...install.env }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    daemon.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    try {
      await waitFor(async () => !!daemon?.pid && (await getStatus())?.pid === daemon.pid, 10_000, 'daemon did not start');
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\ndaemon stderr:\n${stderr.slice(-2_000)}`);
    }
  }, 30_000);

  afterAll(async () => {
    const child = daemon;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.kill();
      });
    }
    install?.cleanup();
  });

  it('dispatches a command to the connected extension and correlates the result', async () => {
    const ext = new FakeExtension();
    await ext.connect('ctx-happy');
    try {
      const id = cmdId();
      const { status, result } = await postCommand({ id, action: 'exec', code: '1 + 1', session: 's', surface: 'browser' });
      expect(status).toBe(200);
      expect(result.ok).toBe(true);
      expect(result.data).toEqual({ echo: 'exec' });
      expect(ext.dispatchCountFor(id)).toBe(1);
    } finally {
      ext.close();
    }
  });

  it('attaches a duplicate command id to the pending command instead of re-dispatching', async () => {
    const ext = new FakeExtension();
    let release: (() => void) | null = null;
    const held = new Promise<void>((resolve) => { release = resolve; });
    ext.onCommand = (cmd) => {
      // Answer asynchronously so the duplicate arrives while pending.
      void held.then(() => ext.send({ id: String(cmd.id), ok: true, data: 'once' }));
      return null;
    };
    await ext.connect('ctx-dup');
    try {
      const id = cmdId();
      const first = postCommand({ id, action: 'navigate', url: 'https://example.com', session: 's', surface: 'browser' });
      await waitFor(() => ext.dispatchCountFor(id) === 1, 5_000, 'command was not dispatched');
      const second = postCommand({ id, action: 'navigate', url: 'https://example.com', session: 's', surface: 'browser' });
      // The duplicate must NOT reach the extension a second time.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ext.dispatchCountFor(id)).toBe(1);
      release!();
      const [a, b] = await Promise.all([first, second]);
      expect(a.result.ok).toBe(true);
      expect(b.result.ok).toBe(true);
      expect(a.result.data).toBe('once');
      expect(b.result.data).toBe('once');
      expect(ext.dispatchCountFor(id)).toBe(1);
    } finally {
      ext.close();
    }
  });

  it('returns a structured 408 command_result_unknown when the deadline passes with no result', async () => {
    const ext = new FakeExtension();
    ext.onCommand = () => null; // simulate a wedged extension
    await ext.connect('ctx-deadline');
    try {
      const { status, result } = await postCommand({
        id: cmdId(),
        action: 'exec',
        code: 'while(true){}',
        session: 's',
        surface: 'browser',
        deadlineAt: Date.now() + 1_500,
      });
      expect(status).toBe(408);
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('command_result_unknown');
    } finally {
      ext.close();
    }
  });

  it('reports command_result_unknown when the extension dies after dispatch', async () => {
    const ext = new FakeExtension();
    ext.onCommand = () => null;
    await ext.connect('ctx-dropout');
    const id = cmdId();
    const inflight = postCommand({ id, action: 'navigate', url: 'https://example.com', session: 's', surface: 'browser' });
    await waitFor(() => ext.dispatchCountFor(id) === 1, 5_000, 'command was not dispatched');
    ext.terminate(); // hard drop, as if the service worker was killed
    const { status, result } = await inflight;
    expect(status).toBe(503);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('command_result_unknown');
  });

  it('serves a stale preferredContextId from the only connected profile, but fails loud for a required one', async () => {
    const ext = new FakeExtension();
    await ext.connect('ctx-live');
    try {
      // Preference: stale default must not veto the only live profile.
      const preferred = await postCommand({
        id: cmdId(),
        action: 'exec',
        code: '1',
        session: 's',
        surface: 'browser',
        preferredContextId: 'ctx-ghost',
      });
      expect(preferred.result.ok).toBe(true);

      // Requirement: an explicit profile fails loud when offline.
      const required = await postCommand({
        id: cmdId(),
        action: 'exec',
        code: '1',
        session: 's',
        surface: 'browser',
        contextId: 'ctx-ghost',
      });
      expect(required.result.ok).toBe(false);
      expect(required.result.errorCode).toBe('profile_disconnected');
    } finally {
      ext.close();
    }
  });

  it('resolves /status multi-profile ambiguity through preferredContextId', async () => {
    const first = new FakeExtension();
    const second = new FakeExtension();
    await first.connect('ctx-status-a');
    await second.connect('ctx-status-b');
    try {
      // Two live profiles and no hint → ambiguous, the caller must pick.
      const ambiguous = await getStatus();
      expect(ambiguous?.profileRequired).toBe(true);
      expect(ambiguous?.extensionConnected).toBe(false);

      // The forwarded preference resolves the ambiguity (#2259).
      const preferred = await getStatus('?preferredContextId=ctx-status-b');
      expect(preferred?.profileRequired).toBe(false);
      expect(preferred?.contextId).toBe('ctx-status-b');
      expect(preferred?.extensionConnected).toBe(true);
    } finally {
      first.close();
      second.close();
    }
  });

  it('accepts a legacy localhost extension on [::1] into the same daemon (#2690)', async () => {
    if (!await hasIpv6Loopback()) {
      console.warn('skipped — host has no IPv6 loopback');
      return;
    }
    const ping = await fetch(`http://[::1]:${install.port}/ping`, { signal: AbortSignal.timeout(2_000) });
    expect(ping.status).toBe(200);
    const ext = new FakeExtension();
    // Extensions <= 1.0.26 dial ws://localhost, which IPv6-preferring hosts resolve to ::1.
    await ext.connect('ctx-ipv6', '1.0.26', '[::1]');
    try {
      const { status, result } = await postCommand({ id: cmdId(), action: 'exec', code: '1', session: 's', surface: 'browser', contextId: 'ctx-ipv6' });
      expect(status).toBe(200);
      expect(result.ok).toBe(true);
    } finally {
      ext.close();
    }
  });

  it('forwards interact/dialog/console/bind/finish wire fields and evicts sessionActivity on finish', async () => {
    const ext = new FakeExtension();
    ext.onCommand = (cmd) => ({
      id: String(cmd.id),
      ok: true,
      data: { action: cmd.action },
      ...(cmd.action === 'interact'
        ? { pageMeta: { url: 'https://example.com/done', title: 'Done', dialog: null } }
        : {}),
    });
    await ext.connect('ctx-protocol');
    const session = 'sess-finish';
    const expectedActivityKey = `ctx-protocol\u241fbrowser\u241f${session}`;
    try {
      const interactId = cmdId();
      const interactLocator = { role: 'button', name: 'Save', exact: true };
      const interactRes = await postCommand({
        id: interactId,
        action: 'interact',
        op: 'fill',
        locator: interactLocator,
        value: 'hello',
        session,
        surface: 'browser',
        contextId: 'ctx-protocol',
      });
      expect(interactRes.status).toBe(200);
      expect(interactRes.result.ok).toBe(true);
      expect(interactRes.result.pageMeta).toEqual({
        url: 'https://example.com/done',
        title: 'Done',
        dialog: null,
      });

      const statusAfterInteract = await getStatus('?contextId=ctx-protocol');
      expect(statusAfterInteract?.sessionActivity).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: expectedActivityKey, command: 'interact' }),
        ]),
      );

      const dialogId = cmdId();
      const dialogRes = await postCommand({
        id: dialogId,
        action: 'dialog',
        dialogAction: 'accept',
        promptText: 'confirmed',
        session,
        surface: 'browser',
        contextId: 'ctx-protocol',
      });
      expect(dialogRes.result.ok).toBe(true);

      const consoleId = cmdId();
      const consoleRes = await postCommand({
        id: consoleId,
        action: 'console',
        level: 'error',
        session,
        surface: 'browser',
        contextId: 'ctx-protocol',
      });
      expect(consoleRes.result.ok).toBe(true);

      const bindId = cmdId();
      const bindRes = await postCommand({
        id: bindId,
        action: 'bind',
        bindTabId: 42,
        bindUrl: 'https://example.com/app',
        session,
        surface: 'browser',
        contextId: 'ctx-protocol',
      });
      expect(bindRes.result.ok).toBe(true);

      const finishId = cmdId();
      const finishRes = await postCommand({
        id: finishId,
        action: 'finish',
        finishMode: 'close',
        keepPages: ['target-keep-1'],
        session,
        surface: 'browser',
        contextId: 'ctx-protocol',
      });
      expect(finishRes.result.ok).toBe(true);

      const byId = new Map(ext.received.map((cmd) => [String(cmd.id), cmd]));
      expect(byId.get(interactId)).toMatchObject({
        action: 'interact',
        op: 'fill',
        locator: interactLocator,
        value: 'hello',
      });
      expect(byId.get(dialogId)).toMatchObject({
        action: 'dialog',
        dialogAction: 'accept',
        promptText: 'confirmed',
      });
      expect(byId.get(consoleId)).toMatchObject({
        action: 'console',
        level: 'error',
      });
      expect(byId.get(bindId)).toMatchObject({
        action: 'bind',
        bindTabId: 42,
        bindUrl: 'https://example.com/app',
      });
      expect(byId.get(finishId)).toMatchObject({
        action: 'finish',
        finishMode: 'close',
        keepPages: ['target-keep-1'],
      });

      const statusAfterFinish = await getStatus('?contextId=ctx-protocol');
      expect(
        (statusAfterFinish?.sessionActivity ?? []).some((entry: any) => entry.key === expectedActivityKey),
      ).toBe(false);
    } finally {
      ext.close();
    }
  });

  it('rejects /ext upgrades without Origin or with malformed/web Origin (#395)', async () => {
    const expectUpgradeRejected = async (headers?: Record<string, string>): Promise<void> => {
      const rejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${install.port}/ext`, headers ? { headers } : undefined);
        ws.once('open', () => { ws.close(); resolve(false); });
        ws.once('unexpected-response', () => resolve(true));
        ws.once('error', () => resolve(true));
      });
      expect(rejected).toBe(true);
    };

    await expectUpgradeRejected(undefined);
    await expectUpgradeRejected({ origin: '' });
    await expectUpgradeRejected({ origin: 'https://evil.example' });
    await expectUpgradeRejected({ origin: 'chrome-extension://short-invalid-id' });
  });

  it('prevents a different extension origin from evicting an active contextId or spoofing its results', async () => {
    const owner = new FakeExtension();
    let release: (() => void) | null = null;
    const held = new Promise<void>((resolve) => { release = resolve; });
    owner.onCommand = (cmd) => {
      void held.then(() => owner.send({ id: String(cmd.id), ok: true, data: 'from-owner' }));
      return null;
    };
    await owner.connect('ctx-owned', '1.0.28', '127.0.0.1', FAKE_EXT_ID_A);

    // 1. Different extension claiming the same contextId must be rejected with 1008.
    const hijackClose = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${install.port}/ext`, {
        headers: { origin: `chrome-extension://${FAKE_EXT_ID_B}` },
      });
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'hello', contextId: 'ctx-owned', version: '1.0.28', compatRange: '>=1.0.0' }));
      });
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
      ws.once('error', reject);
    });
    expect(hijackClose.code).toBe(1008);

    // 2. Owner remains connected and another extension under its own contextId cannot spoof owner's command result.
    const bystander = new FakeExtension();
    await bystander.connect('ctx-bystander', '1.0.28', '127.0.0.1', FAKE_EXT_ID_B);
    try {
      const id = cmdId();
      const inflight = postCommand({ id, action: 'exec', code: '1', session: 's', surface: 'browser', contextId: 'ctx-owned' });
      await waitFor(() => owner.dispatchCountFor(id) === 1, 5_000, 'command not dispatched to owner');

      // Bystander attempts to settle owner's pending command id — must be ignored.
      bystander.send({ id, ok: true, data: 'spoofed' });
      await new Promise((resolve) => setTimeout(resolve, 150));

      release!();
      const { status, result } = await inflight;
      expect(status).toBe(200);
      expect(result.ok).toBe(true);
      expect(result.data).toBe('from-owner');

      const statusPayload = await getStatus('?contextId=ctx-owned');
      expect(statusPayload?.extensionId).toBe(FAKE_EXT_ID_A);
    } finally {
      bystander.close();
      owner.close();
    }
  });

  it('allows the same extension origin to reconnect and replace its own contextId socket', async () => {
    const first = new FakeExtension();
    await first.connect('ctx-reconnect', '1.0.28', '127.0.0.1', FAKE_EXT_ID_A);
    const second = new FakeExtension();
    second.onCommand = (cmd) => ({ id: String(cmd.id), ok: true, data: 'from-reconnected' });
    await second.connect('ctx-reconnect', '1.0.28', '127.0.0.1', FAKE_EXT_ID_A);
    try {
      const { status, result } = await postCommand({
        id: cmdId(),
        action: 'exec',
        code: '1',
        session: 's',
        surface: 'browser',
        contextId: 'ctx-reconnect',
      });
      expect(status).toBe(200);
      expect(result.ok).toBe(true);
      expect(result.data).toBe('from-reconnected');
    } finally {
      first.close();
      second.close();
    }
  });

  it('isolates profile disconnects so two other active profiles keep executing without error', async () => {
    const a = new FakeExtension();
    const b = new FakeExtension();
    const c = new FakeExtension();
    let releaseA: (() => void) | null = null;
    const holdA = new Promise<void>((resolve) => { releaseA = resolve; });
    a.onCommand = (cmd) => {
      void holdA.then(() => a.send({ id: String(cmd.id), ok: true, data: 'a-done' }));
      return null;
    };
    b.onCommand = (cmd) => ({ id: String(cmd.id), ok: true, data: { profile: 'b', id: cmd.id } });
    c.onCommand = (cmd) => ({ id: String(cmd.id), ok: true, data: { profile: 'c', id: cmd.id } });
    await a.connect('ctx-iso-a');
    await b.connect('ctx-iso-b');
    await c.connect('ctx-iso-c');
    try {
      const idA = cmdId();
      const pendingA = postCommand({ id: idA, action: 'exec', code: '1', session: 'sa', surface: 'browser', contextId: 'ctx-iso-a' });
      await waitFor(() => a.dispatchCountFor(idA) === 1, 5_000, 'cmd A not dispatched');

      // Drop profile A mid-flight while B and C run commands concurrently.
      a.terminate();
      const [resA, resB, resC] = await Promise.all([
        pendingA,
        postCommand({ id: cmdId(), action: 'exec', code: '2', session: 'sb', surface: 'browser', contextId: 'ctx-iso-b' }),
        postCommand({ id: cmdId(), action: 'exec', code: '3', session: 'sc', surface: 'browser', contextId: 'ctx-iso-c' }),
      ]);
      expect(resA.status).toBe(503);
      expect(resA.result.errorCode).toBe('command_result_unknown');
      expect(resB.status).toBe(200);
      expect(resB.result.ok).toBe(true);
      expect(resC.status).toBe(200);
      expect(resC.result.ok).toBe(true);
      releaseA?.();
    } finally {
      a.close();
      b.close();
      c.close();
    }
  });

  it('negotiates hello-ack and ping/pong only for pong-capable extensions and refreshes lastSeenAt', async () => {
    const pingRes = await fetch(`${base}/ping`, { signal: AbortSignal.timeout(2_000) });
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toMatchObject({ ok: true, pong: true });

    const ws = new WebSocket(`ws://127.0.0.1:${install.port}/ext`, {
      headers: { origin: `chrome-extension://${FAKE_EXT_ID_A}` },
    });
    const frames: Array<Record<string, unknown>> = [];
    ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'hello', contextId: 'ctx-pong', version: '1.0.30', compatRange: '>=1.7.0', supportsPong: true }));
          resolve();
        });
        ws.once('error', reject);
      });
      await waitFor(() => frames.some((f) => f.type === 'hello-ack'), 5_000, 'missing hello-ack');
      const statusBefore = await getStatus('?contextId=ctx-pong');
      const seenBefore = statusBefore?.profiles?.find((p: any) => p.contextId === 'ctx-pong')?.lastSeenAt;
      expect(typeof seenBefore).toBe('number');

      await new Promise((resolve) => setTimeout(resolve, 25));
      ws.send(JSON.stringify({ type: 'ping', ts: 12345, expectPong: true }));
      await waitFor(() => frames.some((f) => f.type === 'pong' && f.ts === 12345), 5_000, 'missing pong');
      const pongFrame = frames.find((f) => f.type === 'pong' && f.ts === 12345);
      expect(pongFrame).toMatchObject({ type: 'pong', ts: 12345, registered: true });

      const statusAfter = await getStatus('?contextId=ctx-pong');
      const seenAfter = statusAfter?.profiles?.find((p: any) => p.contextId === 'ctx-pong')?.lastSeenAt;
      expect(seenAfter).toBeGreaterThan(seenBefore);

      // Legacy extension (no supportsPong / expectPong): receives ZERO unsolicited
      // hello-ack or pong frames, while still refreshing lastSeenAt on ping.
      const legacyFrames: Array<Record<string, unknown>> = [];
      const legacyWs = new WebSocket(`ws://127.0.0.1:${install.port}/ext`, {
        headers: { origin: `chrome-extension://${FAKE_EXT_ID_B}` },
      });
      legacyWs.on('message', (raw) => legacyFrames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
      try {
        await new Promise<void>((resolve, reject) => {
          legacyWs.once('open', () => {
            legacyWs.send(JSON.stringify({ type: 'hello', contextId: 'ctx-legacy-ext', version: '1.0.29', compatRange: '>=1.7.0' }));
            resolve();
          });
          legacyWs.once('error', reject);
        });
        await waitFor(async () => Boolean((await getStatus('?contextId=ctx-legacy-ext'))?.profiles?.some((p: any) => p.contextId === 'ctx-legacy-ext')), 5_000, 'legacy ext not registered');
        const legacyBefore = (await getStatus('?contextId=ctx-legacy-ext'))?.profiles?.find((p: any) => p.contextId === 'ctx-legacy-ext')?.lastSeenAt;
        await new Promise((resolve) => setTimeout(resolve, 25));
        legacyWs.send(JSON.stringify({ type: 'ping', ts: 99999 }));
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(legacyFrames).toEqual([]);
        const legacyAfter = (await getStatus('?contextId=ctx-legacy-ext'))?.profiles?.find((p: any) => p.contextId === 'ctx-legacy-ext')?.lastSeenAt;
        expect(legacyAfter).toBeGreaterThan(legacyBefore);
      } finally {
        legacyWs.close();
      }
    } finally {
      ws.close();
    }
  });

  it('refuses /shutdown?ifIdle=1 with 409 daemon_busy + occupants, and drains cleanly with ?waitMs', async () => {
    const ext = new FakeExtension();
    let release: (() => void) | null = null;
    const held = new Promise<void>((resolve) => { release = resolve; });
    ext.onCommand = (cmd) => {
      void held.then(() => ext.send({ id: String(cmd.id), ok: true, data: 'finished' }));
      return null;
    };
    await ext.connect('ctx-busy-guard');
    try {
      const id = cmdId();
      const runId = `run_${process.pid}_${Date.now()}_1`;
      const inflight = postCommand({
        id,
        action: 'exec',
        command: 'midjourney/generate',
        runId,
        code: '1',
        session: 's',
        surface: 'browser',
        contextId: 'ctx-busy-guard',
      });
      await waitFor(() => ext.dispatchCountFor(id) === 1, 5_000, 'command not dispatched');

      // 1. Safe shutdown without wait refuses with 409 and lists active occupant.
      const refusedRes = await fetch(`${base}/shutdown?ifIdle=1`, { method: 'POST', headers: HEADERS, signal: AbortSignal.timeout(2_000) });
      expect(refusedRes.status).toBe(409);
      const refusedBody = await refusedRes.json() as any;
      expect(refusedBody.ok).toBe(false);
      expect(refusedBody.errorCode).toBe('daemon_busy');
      expect(refusedBody.occupants).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'pending', contextId: 'ctx-busy-guard', command: 'midjourney/generate', pid: process.pid }),
        ]),
      );

      // 2. Drain timeout cancels draining cleanly and lets the active command still complete.
      const timedOutDrain = await fetch(`${base}/shutdown?ifIdle=1&waitMs=250`, { method: 'POST', headers: HEADERS, signal: AbortSignal.timeout(3_000) });
      expect(timedOutDrain.status).toBe(409);
      expect((await timedOutDrain.json() as any).errorCode).toBe('daemon_busy');
      expect((await getStatus())?.draining).toBe(false);

      // Active command completes undisturbed.
      release!();
      const done = await inflight;
      expect(done.status).toBe(200);
      expect(done.result.data).toBe('finished');
    } finally {
      ext.close();
    }
  });

  it('persists disconnect and shutdown events to daemon.log across daemon shutdown', async () => {
    const ext = new FakeExtension();
    await ext.connect('ctx-log-persist');
    ext.close();
    const logPath = path.join(install.env.OPENCLI_CONFIG_DIR, 'logs', 'daemon.log');
    await waitFor(() => {
      if (!fs.existsSync(logPath)) return false;
      const lines = fs.readFileSync(logPath, 'utf-8').trim().split('\n').filter(Boolean);
      return lines.some((l) => {
        const r = JSON.parse(l);
        return r.event === 'ext_disconnected' && r.contextId === 'ctx-log-persist' && typeof r.code === 'number';
      });
    }, 5_000, 'ext_disconnected not persisted to daemon.log');

    const records = fs.readFileSync(logPath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    expect(records.some((r: any) => r.event === 'daemon_started')).toBe(true);
    expect(records.some((r: any) => r.event === 'ext_hello_registered' && r.contextId === 'ctx-log-persist')).toBe(true);
    expect(records.some((r: any) => r.event === 'ext_disconnected' && r.contextId === 'ctx-log-persist' && typeof r.code === 'number')).toBe(true);
  });

  it('drains in-flight work on /shutdown?ifIdle=1&waitMs and rejects new unrelated commands with daemon_draining', async () => {
    const drainInstall = await installTestBridge();
    const drainBase = `http://127.0.0.1:${drainInstall.port}`;
    const child = spawn(process.execPath, [path.join(drainInstall.app, 'dist/src/daemon.js')], {
      env: { ...process.env, ...drainInstall.env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let ws: WebSocket | null = null;
    try {
      await waitFor(async () => {
        try {
          const r = await fetch(`${drainBase}/status`, { headers: HEADERS, signal: AbortSignal.timeout(1_000) });
          return r.ok && ((await r.json()) as any).pid === child.pid;
        } catch { return false; }
      }, 10_000, 'drain daemon did not start');

      ws = new WebSocket(`ws://127.0.0.1:${drainInstall.port}/ext`, {
        headers: { origin: `chrome-extension://${FAKE_EXT_ID_A}` },
      });
      let receivedId: string | null = null;
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => {
          ws!.send(JSON.stringify({ type: 'hello', contextId: 'ctx-drain', version: '1.0.30', compatRange: '>=1.7.0', supportsPong: true }));
          resolve();
        });
        ws!.once('error', reject);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (typeof msg.id === 'string') receivedId = msg.id;
      });
      await waitFor(async () => {
        const r = await fetch(`${drainBase}/status`, { headers: HEADERS });
        return ((await r.json()) as any).extensionConnected === true;
      }, 5_000, 'drain ext not connected');

      const activeId = cmdId();
      const activeReq = fetch(`${drainBase}/command`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ id: activeId, action: 'exec', code: '1', session: 's', surface: 'browser', contextId: 'ctx-drain' }),
        signal: AbortSignal.timeout(10_000),
      }).then((r) => r.json());
      await waitFor(() => receivedId === activeId, 5_000, 'active cmd not dispatched');

      // Kick off draining shutdown.
      const drainReq = fetch(`${drainBase}/shutdown?ifIdle=1&waitMs=5000`, {
        method: 'POST',
        headers: HEADERS,
        signal: AbortSignal.timeout(8_000),
      });
      await waitFor(async () => {
        const r = await fetch(`${drainBase}/status`, { headers: HEADERS });
        return ((await r.json()) as any).draining === true;
      }, 3_000, 'daemon did not enter draining state');

      // New unrelated command fails fast pre-dispatch with daemon_draining.
      const rejectedNew = await fetch(`${drainBase}/command`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({ id: cmdId(), action: 'exec', code: '2', session: 'other', surface: 'browser', contextId: 'ctx-drain' }),
        signal: AbortSignal.timeout(3_000),
      });
      expect(rejectedNew.status).toBe(503);
      expect((await rejectedNew.json() as any).errorCode).toBe('daemon_draining');

      // Complete the in-flight command — drain should finish and shut down daemon cleanly.
      ws.send(JSON.stringify({ id: activeId, ok: true, data: 'drained-ok' }));
      expect(await activeReq).toMatchObject({ ok: true, data: 'drained-ok' });
      const drainRes = await drainReq;
      expect(drainRes.status).toBe(200);
      expect(await drainRes.json()).toMatchObject({ ok: true, drained: true });
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        setTimeout(resolve, 3_000);
      });
      expect(child.exitCode).toBe(0);

      // Verify daemon_shutdown persisted to disk across shutdown.
      const drainLogPath = path.join(drainInstall.env.OPENCLI_CONFIG_DIR, 'logs', 'daemon.log');
      const drainRecords = fs.readFileSync(drainLogPath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
      expect(drainRecords.some((r: any) => r.event === 'shutdown_draining')).toBe(true);
      expect(drainRecords.some((r: any) => r.event === 'daemon_shutdown' && r.details?.drained === true)).toBe(true);
    } finally {
      ws?.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      drainInstall.cleanup();
    }
  }, 30_000);

  it('cancels draining immediately when the /shutdown?waitMs client aborts, and reports drained=false on concurrent --force', async () => {
    const abortInstall = await installTestBridge();
    const abortBase = `http://127.0.0.1:${abortInstall.port}`;
    const child = spawn(process.execPath, [path.join(abortInstall.app, 'dist/src/daemon.js')], {
      env: { ...process.env, ...abortInstall.env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let ws: WebSocket | null = null;
    try {
      await waitFor(async () => {
        try {
          const r = await fetch(`${abortBase}/status`, { headers: HEADERS, signal: AbortSignal.timeout(1_000) });
          return r.ok && ((await r.json()) as any).pid === child.pid;
        } catch { return false; }
      }, 10_000, 'abort-test daemon did not start');

      ws = new WebSocket(`ws://127.0.0.1:${abortInstall.port}/ext`, {
        headers: { origin: `chrome-extension://${FAKE_EXT_ID_A}` },
      });
      const seenIds: string[] = [];
      await new Promise<void>((resolve, reject) => {
        ws!.once('open', () => {
          ws!.send(JSON.stringify({ type: 'hello', contextId: 'ctx-abort', version: '1.0.30', compatRange: '>=1.7.0', supportsPong: true }));
          resolve();
        });
        ws!.once('error', reject);
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (typeof msg.id === 'string') seenIds.push(msg.id);
      });
      await waitFor(async () => ((await (await fetch(`${abortBase}/status`, { headers: HEADERS })).json()) as any).extensionConnected === true, 5_000, 'ext not connected');

      // Acquire a persistent write lease so the run stays active across steps.
      const runId = `run_${process.pid}_${Date.now()}_abort`;
      const id1 = cmdId();
      const cmd1 = fetch(`${abortBase}/command`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          id: id1, action: 'exec', command: 'midjourney/generate', runId,
          surface: 'adapter', siteSession: 'persistent', access: 'write',
          session: 'site:mj', code: '1', contextId: 'ctx-abort',
        }),
        signal: AbortSignal.timeout(10_000),
      }).then((r) => r.json());
      await waitFor(() => seenIds.includes(id1), 5_000, 'cmd1 not dispatched');

      // 1. Start drain, then abort the HTTP client mid-drain.
      const ac = new AbortController();
      const abortedDrain = fetch(`${abortBase}/shutdown?ifIdle=1&waitMs=30000`, {
        method: 'POST', headers: HEADERS, signal: ac.signal,
      }).catch(() => 'aborted');
      await waitFor(async () => ((await (await fetch(`${abortBase}/status`, { headers: HEADERS })).json()) as any).draining === true, 3_000, 'did not enter draining');

      // While draining, the already-active runId MAY send follow-up commands.
      ws.send(JSON.stringify({ id: id1, ok: true, data: 'step1' }));
      expect(await cmd1).toMatchObject({ ok: true, data: 'step1' });

      const id2 = cmdId();
      const cmd2 = fetch(`${abortBase}/command`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify({
          id: id2, action: 'exec', command: 'midjourney/generate', runId,
          surface: 'adapter', siteSession: 'persistent', access: 'write',
          session: 'site:mj', code: '2', contextId: 'ctx-abort',
        }),
        signal: AbortSignal.timeout(5_000),
      }).then((r) => r.json());
      await waitFor(() => seenIds.includes(id2), 5_000, 'active runId follow-up cmd2 not dispatched during drain');
      ws.send(JSON.stringify({ id: id2, ok: true, data: 'step2' }));
      expect(await cmd2).toMatchObject({ ok: true, data: 'step2' });

      ac.abort();
      expect(await abortedDrain).toBe('aborted');
      // Daemon MUST cancel draining immediately (not stay draining or shut down when lease ends).
      await waitFor(async () => ((await (await fetch(`${abortBase}/status`, { headers: HEADERS })).json()) as any).draining === false, 3_000, 'draining did not clear after client abort');

      // 2. Start a second drain, then send concurrent ?force=1 -> waiter must get drained=false!
      const drainWaiter = fetch(`${abortBase}/shutdown?ifIdle=1&waitMs=30000`, {
        method: 'POST', headers: HEADERS, signal: AbortSignal.timeout(5_000),
      });
      await waitFor(async () => ((await (await fetch(`${abortBase}/status`, { headers: HEADERS })).json()) as any).draining === true, 3_000, 'second drain did not start');
      const forceRes = await fetch(`${abortBase}/shutdown?force=1`, {
        method: 'POST', headers: HEADERS, signal: AbortSignal.timeout(5_000),
      });
      expect(forceRes.status).toBe(200);
      const waiterRes = await drainWaiter;
      expect(waiterRes.status).toBe(200);
      expect(await waiterRes.json()).toMatchObject({ ok: true, drained: false });
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        setTimeout(resolve, 3_000);
      });
      expect(child.exitCode).toBe(0);
    } finally {
      ws?.close();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      abortInstall.cleanup();
    }
  }, 30_000);

  it('flushes a structured daemon_shutting_down 503 to in-flight dispatched commands on shutdown', async () => {
    const ext = new FakeExtension();
    ext.onCommand = () => null;
    await ext.connect('ctx-shutdown');
    const id = cmdId();
    const inflight = postCommand({ id, action: 'navigate', url: 'https://example.com', session: 's', surface: 'browser' });
    await waitFor(() => ext.dispatchCountFor(id) === 1, 5_000, 'command was not dispatched');

    expect((await getStatus())?.pid).toBe(daemon?.pid);
    await fetch(`${base}/shutdown`, { method: 'POST', headers: HEADERS, signal: AbortSignal.timeout(2_000) });

    // The contract under test: a structured JSON response, not a socket hang-up.
    const { status, result } = await inflight;
    expect(status).toBe(503);
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe('daemon_shutting_down');

    await new Promise<void>((resolve) => {
      if (!daemon || daemon.exitCode !== null) return resolve();
      daemon.once('exit', () => resolve());
      setTimeout(resolve, 3_000);
    });
    expect(daemon?.exitCode).toBe(0);
    daemon = null; // afterAll: nothing left to stop
    ext.close();
  });
});

describe('daemon opt-in extension ID allowlist (real daemon)', () => {
  it('fails closed with exit code 78 on invalid OPENCLI_ALLOWED_EXTENSION_IDS', async () => {
    const badInstall = await installTestBridge();
    const child = spawn(process.execPath, [path.join(badInstall.app, 'dist/src/daemon.js')], {
      env: {
        ...process.env,
        ...badInstall.env,
        OPENCLI_ALLOWED_EXTENSION_IDS: 'not-a-valid-id',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    try {
      const code = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 5_000);
        child.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
      });
      expect(code).toBe(78);
      expect(stderr).toContain('Invalid extension ID');
    } finally {
      badInstall.cleanup();
    }
  });

  it('accepts listed extension IDs from config.json and rejects unlisted valid IDs on /ext, /ping, and HTTP', async () => {
    const pinnedInstall = await installTestBridge();
    const pinnedBase = `http://127.0.0.1:${pinnedInstall.port}`;
    fs.mkdirSync(pinnedInstall.env.OPENCLI_CONFIG_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(pinnedInstall.env.OPENCLI_CONFIG_DIR, 'config.json'),
      JSON.stringify({ allowedExtensionIds: [FAKE_EXT_ID_A] }),
      'utf-8',
    );
    const child = spawn(process.execPath, [path.join(pinnedInstall.app, 'dist/src/daemon.js')], {
      env: {
        ...process.env,
        ...pinnedInstall.env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    try {
      await waitFor(async () => {
        try {
          const res = await fetch(`${pinnedBase}/status`, { headers: HEADERS, signal: AbortSignal.timeout(1_000) });
          if (!res.ok) return false;
          const body = await res.json() as { pid?: number };
          return body.pid === child.pid;
        } catch {
          return false;
        }
      }, 10_000, `pinned daemon did not start\n${stderr}`);

      // Listed extension: /ping returns ACAO and /ext connects cleanly.
      const pingAllowed = await fetch(`${pinnedBase}/ping`, {
        headers: { Origin: `chrome-extension://${FAKE_EXT_ID_A}` },
        signal: AbortSignal.timeout(2_000),
      });
      expect(pingAllowed.status).toBe(200);
      expect(pingAllowed.headers.get('access-control-allow-origin')).toBe(`chrome-extension://${FAKE_EXT_ID_A}`);

      // Unlisted valid 32-char extension: HTTP /ping returns 403 and /ext upgrade is rejected.
      const pingBlocked = await fetch(`${pinnedBase}/ping`, {
        headers: { Origin: `chrome-extension://${FAKE_EXT_ID_B}` },
        signal: AbortSignal.timeout(2_000),
      });
      expect(pingBlocked.status).toBe(403);
      expect(pingBlocked.headers.get('access-control-allow-origin')).toBeNull();

      const blockedUpgrade = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${pinnedInstall.port}/ext`, {
          headers: { origin: `chrome-extension://${FAKE_EXT_ID_B}` },
        });
        ws.once('open', () => { ws.close(); resolve(false); });
        ws.once('unexpected-response', () => resolve(true));
        ws.once('error', () => resolve(true));
      });
      expect(blockedUpgrade).toBe(true);

      // Listed extension connects and surfaces extensionId + allowedExtensionIds in /status.
      const allowedWs = new WebSocket(`ws://127.0.0.1:${pinnedInstall.port}/ext`, {
        headers: { origin: `chrome-extension://${FAKE_EXT_ID_A}` },
      });
      await new Promise<void>((resolve, reject) => {
        allowedWs.once('open', () => {
          allowedWs.send(JSON.stringify({ type: 'hello', contextId: 'ctx-pinned', version: '1.0.28', compatRange: '>=1.0.0' }));
          resolve();
        });
        allowedWs.once('error', reject);
      });
      try {
        await waitFor(async () => {
          const res = await fetch(`${pinnedBase}/status`, { headers: HEADERS, signal: AbortSignal.timeout(2_000) });
          if (!res.ok) return false;
          const body = await res.json() as { extensionConnected?: boolean };
          return body.extensionConnected === true;
        }, 5_000, 'listed extension did not register');

        const statusRes = await fetch(`${pinnedBase}/status`, { headers: HEADERS, signal: AbortSignal.timeout(2_000) });
        const statusBody = await statusRes.json() as {
          extensionId?: string;
          allowedExtensionIds?: string[];
          profiles?: Array<{ contextId: string; extensionId?: string }>;
        };
        expect(statusBody.extensionId).toBe(FAKE_EXT_ID_A);
        expect(statusBody.allowedExtensionIds).toEqual([FAKE_EXT_ID_A]);
        expect(statusBody.profiles?.[0]?.extensionId).toBe(FAKE_EXT_ID_A);
      } finally {
        allowedWs.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          child.kill();
        });
      }
      pinnedInstall.cleanup();
    }
  }, 30_000);
});
