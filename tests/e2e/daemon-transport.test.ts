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
  error?: string;
  errorCode?: string;
  errorHint?: string;
};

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

  async connect(contextId: string, version = '1.0.22', host = '127.0.0.1'): Promise<void> {
    const ws = new WebSocket(`ws://${host}:${install.port}/ext`, {
      headers: { origin: 'chrome-extension://e2e-fake-extension' },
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
