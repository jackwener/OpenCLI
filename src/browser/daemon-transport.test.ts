import { afterEach, describe, expect, it, vi } from 'vitest';
import { InvalidDaemonUrlError } from '../constants.js';
import {
  DaemonUnauthorizedError,
  fetchDaemonStatus,
  getDaemonUrl,
  isRemoteDaemon,
  requestDaemon,
} from './daemon-transport.js';
import { daemonLifecycleHooks, ensureBrowserBridgeReady, restartDaemon } from './daemon-lifecycle.js';

describe('daemon-transport remote configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses OPENCLI_DAEMON_URL and OPENCLI_DAEMON_TOKEN on requests', async () => {
    vi.stubEnv('OPENCLI_DAEMON_URL', 'http://host.docker.internal:19825');
    vi.stubEnv('OPENCLI_DAEMON_TOKEN', 'my-secret');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(getDaemonUrl()).toBe('http://host.docker.internal:19825');
    expect(isRemoteDaemon()).toBe(true);

    await requestDaemon('/status');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://host.docker.internal:19825/status');
    expect(init.headers).toMatchObject({
      'X-OpenCLI': '1',
      Authorization: 'Bearer my-secret',
    });
  });

  it('omits Authorization header when OPENCLI_DAEMON_TOKEN is unset', async () => {
    vi.stubEnv('OPENCLI_DAEMON_URL', '');
    vi.stubEnv('OPENCLI_DAEMON_TOKEN', '');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    expect(isRemoteDaemon()).toBe(false);
    await requestDaemon('/status');
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('does not spawn a local daemon when a remote daemon is unreachable', async () => {
    vi.stubEnv('OPENCLI_DAEMON_URL', 'http://host.docker.internal:19825');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    const spawnSpy = vi.spyOn(daemonLifecycleHooks, 'spawnDaemonProcess');

    await expect(ensureBrowserBridgeReady({ verbose: false })).rejects.toThrow(
      /Remote opencli daemon is not reachable at http:\/\/host\.docker\.internal:19825/,
    );
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('surfaces HTTP 401 as DaemonUnauthorizedError instead of treating daemon as stopped', async () => {
    vi.stubEnv('OPENCLI_DAEMON_URL', 'http://host.docker.internal:19825');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 401 })));
    const spawnSpy = vi.spyOn(daemonLifecycleHooks, 'spawnDaemonProcess');

    await expect(fetchDaemonStatus()).rejects.toBeInstanceOf(DaemonUnauthorizedError);
    await expect(ensureBrowserBridgeReady({ verbose: false })).rejects.toBeInstanceOf(DaemonUnauthorizedError);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('re-throws InvalidDaemonUrlError from fetchDaemonStatus instead of swallowing it', async () => {
    vi.stubEnv('OPENCLI_DAEMON_URL', 'ftp://invalid-scheme:19825');
    await expect(fetchDaemonStatus()).rejects.toBeInstanceOf(InvalidDaemonUrlError);
  });

  it('does not kill or spawn a local process when a remote daemon is outdated or restarted', async () => {
    vi.stubEnv('OPENCLI_DAEMON_URL', 'http://host.docker.internal:19825');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      pid: 999999,
      uptime: 10,
      daemonVersion: '0.0.1',
      extensionConnected: true,
      pending: 0,
      memoryMB: 30,
      port: 19825,
    }), { status: 200 })));
    const spawnSpy = vi.spyOn(daemonLifecycleHooks, 'spawnDaemonProcess');

    await expect(ensureBrowserBridgeReady({ verbose: false })).rejects.toThrow(/Remote daemon .* is outdated/);
    expect(spawnSpy).not.toHaveBeenCalled();

    // restartDaemon stops remote (if shutdown returns ok) without spawning locally
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls++;
      if (url.endsWith('/shutdown')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (calls === 1) {
        return new Response(JSON.stringify({
          ok: true, pid: 1, uptime: 1, extensionConnected: true, pending: 0, memoryMB: 10, port: 19825,
        }), { status: 200 });
      }
      throw new Error('ECONNREFUSED');
    }));
    const restarted = await restartDaemon({ stopTimeoutMs: 500 });
    expect(restarted.stopped).toBe(true);
    expect(restarted.spawned).toBe(false);
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});
