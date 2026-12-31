import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BrowserCommandError,
  bindTab,
  clearDaemonRunContext,
  fetchDaemonStatus,
  getDaemonHealth,
  isUnknownOutcomeError,
  requestDaemonShutdown,
  sendCommand,
  sendCommandFull,
  setDaemonCommandTimeoutSeconds,
  setDaemonRunContext,
} from './daemon-client.js';
import { SessionBusyError } from '../errors.js';
import * as daemonLifecycle from './daemon-lifecycle.js';

describe('daemon-client', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setDaemonRunContext(null);
  });

  it('fetchDaemonStatus sends the shared status request and returns parsed data', async () => {
    const status = {
      ok: true,
      pid: 123,
      uptime: 10,
      extensionConnected: true,
      extensionVersion: '1.2.3',
      pending: 0,
      memoryMB: 32,
      port: 19825,
    };
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(status),
    } as Response);

    await expect(fetchDaemonStatus()).resolves.toEqual(status);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/status$/),
      expect.objectContaining({
        headers: expect.objectContaining({ 'X-OpenCLI': '1' }),
      }),
    );
  });

  it('fetchDaemonStatus returns null on network failure', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(fetchDaemonStatus()).resolves.toBeNull();
  });

  it('requestDaemonShutdown POSTs to the shared shutdown endpoint', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue({ ok: true } as Response);

    await expect(requestDaemonShutdown()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/shutdown$/),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'X-OpenCLI': '1' }),
      }),
    );
  });

  it('getDaemonHealth returns stopped when daemon is not reachable', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(getDaemonHealth()).resolves.toEqual({ state: 'stopped', status: null });
  });

  it('getDaemonHealth returns no-extension when daemon is running but extension disconnected', async () => {
    const status = {
      ok: true,
      pid: 123,
      uptime: 10,
      extensionConnected: false,
      pending: 0,
      memoryMB: 16,
      port: 19825,
    };
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(status),
    } as Response);

    await expect(getDaemonHealth()).resolves.toEqual({ state: 'no-extension', status });
  });

  it('getDaemonHealth returns ready when daemon and extension are both connected', async () => {
    const status = {
      ok: true,
      pid: 123,
      uptime: 10,
      extensionConnected: true,
      extensionVersion: '1.2.3',
      pending: 0,
      memoryMB: 32,
      port: 19825,
    };
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(status),
    } as Response);

    await expect(getDaemonHealth()).resolves.toEqual({ state: 'ready', status });
  });

  it('getDaemonHealth returns profile-required when multiple profiles are connected without a selection', async () => {
    const status = {
      ok: true,
      pid: 123,
      uptime: 10,
      extensionConnected: false,
      profileRequired: true,
      profiles: [
        { contextId: 'work', extensionConnected: true, pending: 0 },
        { contextId: 'personal', extensionConnected: true, pending: 0 },
      ],
      pending: 0,
      memoryMB: 32,
      port: 19825,
    };
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(status),
    } as Response);

    await expect(getDaemonHealth()).resolves.toEqual({ state: 'profile-required', status });
  });

  it('fetchDaemonStatus includes contextId in the status query', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        ok: true,
        pid: 1,
        uptime: 0,
        extensionConnected: true,
        pending: 0,
        memoryMB: 1,
        port: 19825,
      }),
    } as Response);

    await fetchDaemonStatus({ contextId: 'work' });

    expect(vi.mocked(fetch).mock.calls[0][0]).toMatch(/\/status\?contextId=work$/);
  });

  it('fetchDaemonStatus joins contextId and preferredContextId in the status query', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        ok: true,
        pid: 1,
        uptime: 0,
        extensionConnected: true,
        pending: 0,
        memoryMB: 1,
        port: 19825,
      }),
    } as Response);

    await fetchDaemonStatus({ preferredContextId: 'zvypsyje' });
    await fetchDaemonStatus({ contextId: 'work', preferredContextId: 'zvypsyje' });

    expect(vi.mocked(fetch).mock.calls[0][0]).toMatch(/\/status\?preferredContextId=zvypsyje$/);
    expect(vi.mocked(fetch).mock.calls[1][0]).toMatch(/\/status\?contextId=work&preferredContextId=zvypsyje$/);
  });

  it('rejects OPENCLI_DAEMON_PORT so CLI and extension cannot split bridge ports', async () => {
    vi.resetModules();
    vi.stubEnv('OPENCLI_DAEMON_PORT', '19999');
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        ok: true,
        pid: 1,
        uptime: 0,
        extensionConnected: true,
        pending: 0,
        memoryMB: 1,
        port: 19825,
      }),
    } as Response);

    const freshClient = await import('./daemon-client.js');
    await expect(freshClient.fetchDaemonStatus()).rejects.toThrow('OPENCLI_DAEMON_PORT is no longer supported');

    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('tolerates OPENCLI_DAEMON_PORT when it equals the default port (launchers inject it, #2068)', async () => {
    vi.resetModules();
    vi.stubEnv('OPENCLI_DAEMON_PORT', '19825');
    const status = {
      ok: true,
      pid: 1,
      uptime: 0,
      extensionConnected: true,
      pending: 0,
      memoryMB: 1,
      port: 19825,
    };
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(status),
    } as Response);

    const freshClient = await import('./daemon-client.js');
    await expect(freshClient.fetchDaemonStatus()).resolves.toEqual(status);
  });

  it('sendCommand includes the current pid in generated command ids', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_763_000_000_000);
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);

    await expect(sendCommand('exec', { code: '1 + 1' })).resolves.toBe('ok');
    await expect(sendCommand('exec', { code: '2 + 2' })).resolves.toBe('ok');

    const ids = vi.mocked(fetch).mock.calls.map(([, init]) => {
      const body = JSON.parse(String(init?.body)) as { id: string };
      return body.id;
    });

    expect(ids).toHaveLength(2);
    expect(ids[0]).toMatch(new RegExp(`^cmd_${process.pid}_1763000000000_\\d+$`));
    expect(ids[1]).toMatch(new RegExp(`^cmd_${process.pid}_1763000000000_\\d+$`));
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('reports the parent pid captured at startup, not a later reparented one', async () => {
    const spawner = process.ppid;
    vi.spyOn(process, 'ppid', 'get').mockReturnValue(1);
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);

    await sendCommand('exec', { code: '1 + 1' });

    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)).parentPid).toBe(spawner);
  });

  it('attaches the run context (runId/command/access) to every command as a lease heartbeat', async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);
    setDaemonRunContext({ runId: 'run_4242_1_a', command: 'chatgpt ask', access: 'write' });

    await sendCommand('exec', { code: '1 + 1', surface: 'adapter', session: 'site:chatgpt', siteSession: 'persistent' });
    await sendCommand('exec', { code: '2 + 2', surface: 'adapter', session: 'site:chatgpt', siteSession: 'persistent' });

    for (const call of vi.mocked(fetch).mock.calls) {
      const body = JSON.parse(String(call[1]?.body)) as { runId?: string; command?: string; access?: string };
      expect(body.runId).toBe('run_4242_1_a');
      expect(body.command).toBe('chatgpt ask');
      expect(body.access).toBe('write');
    }
  });

  it('clearDaemonRunContext only clears the context that still belongs to the runId', async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);
    setDaemonRunContext({ runId: 'run_4242_1_a', command: 'chatgpt ask', access: 'write' });

    // A stale run's deferred cleanup must not strip a different owner's context.
    clearDaemonRunContext('run_9999_2_b');
    await sendCommand('exec', { code: '1 + 1', surface: 'adapter', session: 'site:chatgpt', siteSession: 'persistent' });
    const kept = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { runId?: string };
    expect(kept.runId).toBe('run_4242_1_a');

    clearDaemonRunContext('run_4242_1_a');
    await sendCommand('exec', { code: '2 + 2', surface: 'adapter', session: 'site:chatgpt', siteSession: 'persistent' });
    const cleared = JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body)) as { runId?: string };
    expect(cleared.runId).toBeUndefined();
  });

  it('omits run-context fields when no run context is set (read/ephemeral commands)', async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);

    await sendCommand('exec', { code: '1 + 1' });

    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { runId?: string; access?: string };
    expect(body.runId).toBeUndefined();
    expect(body.access).toBeUndefined();
  });

  it('throws a terminal SessionBusyError on a session_busy response without retrying', async () => {
    vi.mocked(fetch).mockResolvedValue({
      status: 409,
      json: () => Promise.resolve({
        id: 'server',
        ok: false,
        errorCode: 'session_busy',
        error: 'Session "site:chatgpt" is busy: chatgpt ask (pid 111) has been driving it for 42s.',
        errorHint: 'Wait for it to finish, or stop it with `kill 111` if it is stuck. Read-only commands are not blocked.',
      }),
    } as Response);

    await expect(
      sendCommand('exec', { code: '1 + 1', surface: 'adapter', session: 'site:chatgpt', siteSession: 'persistent' }),
    ).rejects.toBeInstanceOf(SessionBusyError);
    // Terminal: no ensure-bridge / re-dispatch — exactly one request went out.
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it.each(['slot_wait_timeout', 'slot_conflict'])('treats %s as a terminal SessionBusyError', async (errorCode) => {
    vi.mocked(fetch).mockResolvedValue({
      status: 503,
      json: () => Promise.resolve({ id: 'server', ok: false, errorCode, error: 'Slot admission rejected.' }),
    } as Response);

    await expect(sendCommand('slot-acquire', { site: 'xiaohongshu', runId: 'run_1_1_1', poolSize: 1 })).rejects.toBeInstanceOf(SessionBusyError);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it('sendCommand forwards OPENCLI_PROFILE as a hard contextId requirement', async () => {
    vi.stubEnv('OPENCLI_PROFILE', 'work');
    vi.spyOn(Date, 'now').mockReturnValue(1_763_000_000_000);
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);

    await sendCommand('exec', { code: '1 + 1' });

    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { contextId?: string; preferredContextId?: string };
    expect(body.contextId).toBe('work');
    expect(body.preferredContextId).toBeUndefined();
  });

  it('sendCommand forwards the config default as a soft preferredContextId, not a requirement', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-dc-profile-'));
    fs.writeFileSync(
      path.join(configDir, 'browser-profiles.json'),
      JSON.stringify({ version: 1, aliases: {}, defaultContextId: 'zvypsyje' }),
    );
    vi.stubEnv('OPENCLI_CONFIG_DIR', configDir);
    vi.stubEnv('OPENCLI_PROFILE', '');
    try {
      vi.mocked(fetch).mockResolvedValue({
        status: 200,
        json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
      } as Response);

      await sendCommand('exec', { code: '1 + 1' });

      const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { contextId?: string; preferredContextId?: string };
      expect(body.preferredContextId).toBe('zvypsyje');
      expect(body.contextId).toBeUndefined();
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('sendCommand uses explicit windowMode before OPENCLI_WINDOW env fallback', async () => {
    vi.stubEnv('OPENCLI_WINDOW', 'foreground');
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);

    await sendCommand('exec', { code: '1 + 1', windowMode: 'background' });

    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { windowMode?: string };
    expect(body.windowMode).toBe('background');
  });

  it('sendCommand forwards OPENCLI_BROWSER_IDLE_TIMEOUT (seconds) as idleTimeout', async () => {
    vi.stubEnv('OPENCLI_BROWSER_IDLE_TIMEOUT', '300');
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);

    await sendCommand('exec', { code: '1 + 1' });

    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { idleTimeout?: number };
    expect(body.idleTimeout).toBe(300);
  });

  it('sendCommand uses explicit idleTimeout before OPENCLI_BROWSER_IDLE_TIMEOUT env fallback', async () => {
    vi.stubEnv('OPENCLI_BROWSER_IDLE_TIMEOUT', '300');
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);

    await sendCommand('exec', { code: '1 + 1', idleTimeout: 45 });

    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { idleTimeout?: number };
    expect(body.idleTimeout).toBe(45);
  });

  it.each(['0', '-5', '1.5', 'abc', ''])('sendCommand ignores invalid OPENCLI_BROWSER_IDLE_TIMEOUT=%j', async (raw) => {
    vi.stubEnv('OPENCLI_BROWSER_IDLE_TIMEOUT', raw);
    vi.mocked(fetch).mockResolvedValue({
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
    } as Response);

    await sendCommand('exec', { code: '1 + 1' });

    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)) as { idleTimeout?: number };
    expect(body.idleTimeout).toBeUndefined();
  });

  it('sendCommand retries executor-transient errors ONCE with a NEW id (re-execution is a new logical attempt)', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.mocked(fetch);
      fetchMock
        .mockResolvedValueOnce({
          ok: false,
          status: 200,
          json: () => Promise.resolve({ id: 'server', ok: false, error: 'attach failed: interference', errorCode: 'attach_failed' }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ id: 'server', ok: true, data: 42 }),
        } as Response);

      const settled = expect(sendCommand('exec', { code: '6 * 7' })).resolves.toBe(42);
      await Promise.all([settled, vi.runAllTimersAsync()]);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const ids = fetchMock.mock.calls.map(([, init]) => {
        const body = JSON.parse(String(init?.body)) as { id: string };
        return body.id;
      });
      expect(ids[0]).not.toBe(ids[1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sendCommand does NOT retry mid-execution failures (detached_mid_command) — outcome is unknown', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: false, error: 'Detached while handling command', errorCode: 'detached_mid_command' }),
    } as Response);

    await expect(sendCommand('exec', { code: 'submit()' })).rejects.toMatchObject({
      name: 'BrowserCommandError',
      code: 'detached_mid_command',
    } satisfies Partial<BrowserCommandError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sendCommand does not retry command_result_unknown even when the message looks transient', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      json: () => Promise.resolve({
        id: 'server',
        ok: false,
        errorCode: 'command_result_unknown',
        error: 'Extension disconnected after command timeout',
        errorHint: 'Inspect state before retrying.',
      }),
    } as Response);

    await expect(sendCommand('exec', { code: 'window.__mutate = true' })).rejects.toMatchObject({
      name: 'BrowserCommandError',
      code: 'command_result_unknown',
      hint: 'Inspect state before retrying.',
    } satisfies Partial<BrowserCommandError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  function mockEnsureReady(extensionVersion?: string, extensionCompatRange: string | null = '>=1.7.0') {
    return vi.spyOn(daemonLifecycle, 'ensureBrowserBridgeReady').mockResolvedValue({
      state: 'ready',
      status: {
        ok: true,
        pid: 1,
        uptime: 1,
        extensionConnected: true,
        ...(extensionVersion && { extensionVersion }),
        ...(extensionCompatRange && { extensionCompatRange }),
        pending: 0,
        memoryMB: 0,
        port: 19825,
      },
    });
  }

  it('sendCommand runs full bridge ensure on a pre-dispatch failure, then resends the SAME id', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_763_000_000_321);
    const ensureSpy = mockEnsureReady('1.0.22');
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: () => Promise.resolve({
          ok: false,
          errorCode: 'extension_not_connected',
          error: 'Extension not connected.',
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: 'server', ok: true, data: 7 }),
      } as Response);

    await expect(sendCommand('exec', { code: '1 + 6', contextId: 'work', preferredContextId: 'zvypsyje' })).resolves.toBe(7);

    expect(ensureSpy).toHaveBeenCalledWith(expect.objectContaining({ contextId: 'work', preferredContextId: 'zvypsyje', verbose: false }));
    const ids = fetchMock.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { id: string }).id);
    expect(ids).toHaveLength(2);
    // Transport retries keep the id stable so the executor's journal can dedupe.
    expect(ids[0]).toBe(ids[1]);
  });

  it('sendCommand runs full bridge ensure on a pre-connect TypeError (ECONNREFUSED) before resending', async () => {
    const ensureSpy = mockEnsureReady();
    const refused = new TypeError('fetch failed');
    (refused as { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:19825'), { code: 'ECONNREFUSED' });
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: 'server', ok: true, data: 'ok' }),
      } as Response);

    await expect(sendCommand('exec', { code: 'document.title' })).resolves.toBe('ok');

    expect(ensureSpy).toHaveBeenCalledWith(expect.objectContaining({ verbose: false }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sendCommand retries a post-connect drop with the SAME id when the extension journals ids', async () => {
    mockEnsureReady('1.0.22');
    const reset = new TypeError('fetch failed');
    (reset as { cause?: unknown }).cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockRejectedValueOnce(reset)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: 'server', ok: true, data: 'replayed' }),
      } as Response);

    await expect(sendCommand('navigate', { url: 'https://example.com' })).resolves.toBe('replayed');

    const ids = fetchMock.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { id: string }).id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it('sendCommand does NOT resend a post-connect drop when the extension predates the journal', async () => {
    const ensureSpy = mockEnsureReady('1.0.21');
    const reset = new TypeError('fetch failed');
    (reset as { cause?: unknown }).cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    vi.mocked(fetch).mockRejectedValueOnce(reset);

    await expect(sendCommand('navigate', { url: 'https://example.com' })).rejects.toMatchObject({
      name: 'BrowserCommandError',
      code: 'command_result_unknown',
    } satisfies Partial<BrowserCommandError>);

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sendCommand does NOT resend a post-connect drop on the legacy extension version line', async () => {
    const ensureSpy = mockEnsureReady('1.7.2', null);
    const reset = new TypeError('fetch failed');
    (reset as { cause?: unknown }).cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    vi.mocked(fetch)
      .mockRejectedValueOnce(reset)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: 'server', ok: true, data: 'executed again' }),
      } as Response);

    await expect(sendCommand('navigate', { url: 'https://example.com' })).rejects.toMatchObject({
      code: 'command_result_unknown',
    });

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sendCommand retries daemon_shutting_down with the same id when the extension journals ids', async () => {
    mockEnsureReady('1.0.22');
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: () => Promise.resolve({ ok: false, errorCode: 'daemon_shutting_down', error: 'Daemon shutting down before the command completed.' }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ id: 'server', ok: true, data: 'replayed' }),
      } as Response);

    await expect(sendCommand('navigate', { url: 'https://example.com' })).resolves.toBe('replayed');

    const ids = fetchMock.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { id: string }).id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it('sendCommand does NOT resend daemon_shutting_down on a legacy extension — outcome unknown', async () => {
    mockEnsureReady('1.0.21');
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: () => Promise.resolve({ ok: false, errorCode: 'daemon_shutting_down', error: 'Daemon shutting down before the command completed.' }),
    } as Response);

    await expect(sendCommand('navigate', { url: 'https://example.com' })).rejects.toMatchObject({
      name: 'BrowserCommandError',
      code: 'command_result_unknown',
    } satisfies Partial<BrowserCommandError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sendCommand does NOT resend a bare TypeError on a legacy extension', async () => {
    const ensureSpy = mockEnsureReady('1.0.15');
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(sendCommand('exec', { code: 'window.__mutate = true' })).rejects.toMatchObject({
      name: 'BrowserCommandError',
      code: 'command_result_unknown',
    } satisfies Partial<BrowserCommandError>);

    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sendCommand does NOT wait when the bridge reports profile_required', async () => {
    const ensureSpy = vi.spyOn(daemonLifecycle, 'ensureBrowserBridgeReady');
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: () => Promise.resolve({
        ok: false,
        errorCode: 'profile_required',
        error: 'Multiple Browser Bridge profiles are connected; choose one with --profile.',
        errorHint: 'Run opencli profile list, then opencli profile use <name>.',
      }),
    } as Response);

    await expect(sendCommand('exec', { code: '1' })).rejects.toMatchObject({
      name: 'BrowserCommandError',
      code: 'profile_required',
    } satisfies Partial<BrowserCommandError>);

    expect(ensureSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sendCommand plumbs the default command timeout into body.timeout', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 1 }),
    } as Response);

    await expect(sendCommand('exec', { code: '1' })).resolves.toBe(1);

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { timeout?: number };
    expect(body.timeout).toBe(120);
  });

  it('sendCommand extends body.timeout past an extension-side timeoutMs (wait-download)', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: { downloaded: true } }),
    } as Response);

    await sendCommand('wait-download', { timeoutMs: 240_000 });

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { timeout?: number };
    // 240s extension wait + 15s margin
    expect(body.timeout).toBe(255);
  });

  it('setDaemonCommandTimeoutSeconds raises the transport deadline for the user --timeout', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 1 }),
    } as Response);

    setDaemonCommandTimeoutSeconds(300);
    try {
      await sendCommand('exec', { code: '1' });
    } finally {
      setDaemonCommandTimeoutSeconds(null);
    }

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { timeout?: number };
    expect(body.timeout).toBe(300);
  });

  it('honors OPENCLI_BROWSER_COMMAND_TIMEOUT for the daemon transport deadline when --timeout is not set', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ id: 'server', ok: true, data: 1 }),
    } as Response);

    vi.stubEnv('OPENCLI_BROWSER_COMMAND_TIMEOUT', '240');
    try {
      await sendCommand('navigate', { url: 'https://www.xiaohongshu.com' });
      const envBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { timeout?: number };
      expect(envBody.timeout).toBe(240);

      // Explicit --timeout still takes precedence over the env var.
      setDaemonCommandTimeoutSeconds(360);
      await sendCommand('navigate', { url: 'https://www.xiaohongshu.com' });
      const cliBody = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as { timeout?: number };
      expect(cliBody.timeout).toBe(360);
    } finally {
      setDaemonCommandTimeoutSeconds(null);
      vi.unstubAllEnvs();
    }
  });

  it('client HTTP abort fires only after the daemon timer margin (timeout*1000 + 10s)', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.mocked(fetch);
      let aborted = false;
      fetchMock.mockImplementationOnce((_url, init) => new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        });
      }));

      const pending = sendCommand('exec', { code: '1' });
      const assertion = expect(pending).rejects.toMatchObject({
        name: 'BrowserCommandError',
        code: 'command_result_unknown',
      } satisfies Partial<BrowserCommandError>);

      // Just before the margin the daemon still owns the deadline — no abort.
      await vi.advanceTimersByTimeAsync(120_000 + 9_999);
      expect(aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(aborted).toBe(true);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('sendCommand surfaces an AbortError as command_result_unknown without ensure or resend', async () => {
    const ensureSpy = vi.spyOn(daemonLifecycle, 'ensureBrowserBridgeReady');
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    vi.mocked(fetch).mockRejectedValueOnce(abortErr);

    await expect(sendCommand('exec', { code: 'window.__mutate = true' })).rejects.toMatchObject({
      name: 'BrowserCommandError',
      code: 'command_result_unknown',
    } satisfies Partial<BrowserCommandError>);

    expect(ensureSpy).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('forwards atomic interact, dialog, console, finish, and explicit bind payloads and preserves pageMeta', async () => {
    const fetchMock = vi.mocked(fetch);
    const pageMeta = {
      url: 'https://example.com/done',
      title: 'Done',
      dialog: { type: 'confirm', open: true as const, message: 'Continue?' },
    };
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          id: 'cmd-1',
          ok: true,
          page: 'target-1',
          pageMeta,
          data: { filled: true, verified: true, actual: 'hello', pageMeta },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          id: 'cmd-2',
          ok: true,
          data: { finished: true, mode: 'handoff', handedOffPages: ['target-1'], closedPages: [] },
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          id: 'cmd-3',
          ok: true,
          data: { session: 'work', url: 'https://example.com/app' },
        }),
      } as Response);

    const interactRes = await sendCommandFull('interact', {
      session: 'work',
      surface: 'browser',
      op: 'fill',
      value: 'hello',
      locator: {
        role: 'textbox',
        placeholder: 'Email',
        exact: true,
        nth: 0,
        chain: [{ hasText: 'Primary' }],
      },
    });
    expect(interactRes.page).toBe('target-1');
    expect(interactRes.pageMeta).toEqual(pageMeta);

    const finishRes = await sendCommand('finish', {
      session: 'work',
      surface: 'browser',
      finishMode: 'handoff',
      keepPages: ['target-1'],
    });
    expect(finishRes).toEqual({ finished: true, mode: 'handoff', handedOffPages: ['target-1'], closedPages: [] });

    await bindTab('work', { page: 'target-42', bindTabId: 42, url: 'https://example.com/app' });

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[0]).toMatchObject({
      action: 'interact',
      op: 'fill',
      value: 'hello',
      locator: { role: 'textbox', placeholder: 'Email', exact: true, nth: 0, chain: [{ hasText: 'Primary' }] },
    });
    expect(bodies[1]).toMatchObject({
      action: 'finish',
      finishMode: 'handoff',
      keepPages: ['target-1'],
    });
    expect(bodies[2]).toMatchObject({
      action: 'bind',
      session: 'work',
      surface: 'browser',
      page: 'target-42',
      bindTabId: 42,
      url: 'https://example.com/app',
    });
  });
});

describe('isUnknownOutcomeError', () => {
  it('is true for each unknown-outcome code', () => {
    for (const code of ['command_result_unknown', 'command_lost', 'result_evicted', 'detached_mid_command', 'cdp_timeout', 'chrome_call_timeout']) {
      expect(isUnknownOutcomeError(new BrowserCommandError('unknown', code))).toBe(true);
    }
  });

  it('is false for an ordinary failure code and for a success (no error)', () => {
    expect(isUnknownOutcomeError(new BrowserCommandError('boom', 'attach_failed'))).toBe(false);
    expect(isUnknownOutcomeError(new Error('plain failure'))).toBe(false);
    expect(isUnknownOutcomeError(undefined)).toBe(false);
    expect(isUnknownOutcomeError(null)).toBe(false);
  });

  it('unwraps an unknown-outcome error nested in a cause chain', () => {
    const wrapped = new Error('adapter failed', { cause: new BrowserCommandError('lost', 'command_lost') });
    expect(isUnknownOutcomeError(wrapped)).toBe(true);
  });
});
