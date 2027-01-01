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
 * - repeated short-lived CLI processes stay attributable after they exit
 * - graceful shutdown flushes structured 503s instead of dropping sockets
 *
 * Runs a disposable copy on its own port, even if a developer daemon is live.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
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

  it('attributes repeated short-lived clients to their parent after they exit and close their sessions', async () => {
    const extA = new FakeExtension();
    const extB = new FakeExtension();
    await extA.connect('ctx-callers-a');
    await extB.connect('ctx-callers-b', '1.0.22', '127.0.0.1', FAKE_EXT_ID_B);
    const callers = async (contextId: string) =>
      ((await getStatus())?.recentCallers ?? []).filter((entry: any) => entry.contextId === contextId);
    // The real client in a real, already-exited child: this test process is the parent.
    const client = pathToFileURL(path.join(install.app, 'dist/src/browser/daemon-client.js')).href;
    const runOnce = async (contextId: string): Promise<number> => {
      const script = `
        const { sendCommand } = await import(${JSON.stringify(client)});
        const target = { surface: 'adapter', session: 'site:demo:' + crypto.randomUUID(), contextId: ${JSON.stringify(contextId)} };
        await sendCommand('exec', { ...target, code: '1' });
        await sendCommand('close-window', target);`;
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, ...install.env }, stdio: 'ignore',
      });
      expect((await once(child, 'exit'))[0]).toBe(0);
      return child.pid!;
    };
    try {
      const pids = [await runOnce('ctx-callers-a'), await runOnce('ctx-callers-a'), await runOnce('ctx-callers-a')];
      await runOnce('ctx-callers-b');

      const status = await getStatus();
      expect(status.pending).toBe(0);
      expect(status.sessionActivity.filter((entry: any) => entry.key.startsWith('ctx-callers-'))).toEqual([]);

      const [caller, ...rest] = await callers('ctx-callers-a');
      expect(rest).toEqual([]);
      expect(caller).toMatchObject({
        surface: 'adapter', session: 'site:demo', lastPid: pids[2], lastParentPid: process.pid,
        invocationCount: 3, sameParentCount: 3, inFlight: false,
      });
      expect(caller.lastIntervalMs).toBeGreaterThan(0);
      expect(await callers('ctx-callers-b')).toEqual([
        expect.objectContaining({ lastParentPid: process.pid, invocationCount: 1, lastIntervalMs: null }),
      ]);

      // The parent pid is removed before forwarding; everything else is sent to the extension unchanged.
      expect(extA.received.length).toBeGreaterThan(0);
      expect(extA.received.filter((cmd) => 'parentPid' in cmd)).toEqual([]);
      const wire = {
        id: `cmd_4321_${Date.now()}_1`, action: 'exec', code: '1', session: 'wire', surface: 'browser',
        contextId: 'ctx-callers-a', runId: 'run_4321_1_a', command: 'demo list', access: 'read', timeout: 30,
      };
      await postCommand({ ...wire, parentPid: 4242 });
      expect(extA.received.at(-1)).toEqual(wire);
      expect((await callers('ctx-callers-a')).find((entry: any) => entry.session === 'wire'))
        .toMatchObject({ lastPid: 4321, lastParentPid: 4242 });

      // An older client reports no parent; its command is current until it settles.
      extA.onCommand = () => null;
      const id = `cmd_987654_${Date.now()}_1`;
      const held = postCommand({ id, action: 'exec', code: '1', session: 'legacy', surface: 'browser', contextId: 'ctx-callers-a' });
      await waitFor(() => extA.dispatchCountFor(id) === 1, 5_000, 'command was not dispatched');
      const legacy = async () => (await callers('ctx-callers-a')).find((entry: any) => entry.session === 'legacy');
      expect(await legacy()).toMatchObject({ lastPid: 987654, lastParentPid: null, sameParentCount: null, inFlight: true });
      extA.send({ id, ok: true });
      await held;
      expect(await legacy()).toMatchObject({ lastPid: 987654, inFlight: false });
    } finally {
      extA.close();
      extB.close();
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
