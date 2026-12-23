import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetDaemonHealth,
  mockSendCommand,
  mockSetDaemonCommandTimeoutSeconds,
  mockFindShadowedUserAdapters,
  mockGetCachedLatestExtensionVersion,
} = vi.hoisted(() => ({
  mockGetDaemonHealth: vi.fn(),
  mockSendCommand: vi.fn(),
  mockSetDaemonCommandTimeoutSeconds: vi.fn(),
  mockFindShadowedUserAdapters: vi.fn(),
  mockGetCachedLatestExtensionVersion: vi.fn(),
}));

vi.mock('./browser/daemon-transport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./browser/daemon-transport.js')>();
  return {
    ...actual,
    getDaemonHealth: mockGetDaemonHealth,
  };
});

vi.mock('./browser/daemon-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./browser/daemon-client.js')>();
  return {
    ...actual,
    sendCommand: mockSendCommand,
    setDaemonCommandTimeoutSeconds: mockSetDaemonCommandTimeoutSeconds,
  };
});

vi.mock('./adapter-shadow.js', async () => {
  const actual = await vi.importActual<typeof import('./adapter-shadow.js')>('./adapter-shadow.js');
  return {
    ...actual,
    findShadowedUserAdapters: mockFindShadowedUserAdapters,
  };
});

const {
  mockIsAppManagedRuntime,
} = vi.hoisted(() => ({
  mockIsAppManagedRuntime: vi.fn(() => false),
}));

vi.mock('./update-check.js', () => ({
  getCachedLatestExtensionVersion: mockGetCachedLatestExtensionVersion,
  isAppManagedRuntime: mockIsAppManagedRuntime,
}));

import { BrowserCommandError } from './browser/daemon-client.js';
import { BrowserConnectError } from './errors.js';
import { renderBrowserDoctorReport, runBrowserDoctor } from './doctor.js';

describe('doctor report rendering', () => {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
  let isolatedConfigDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    isolatedConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-doctor-isolated-'));
    vi.stubEnv('OPENCLI_CONFIG_DIR', isolatedConfigDir);
    vi.stubEnv('OPENCLI_PROFILE', '');
    vi.stubEnv('OPENCLI_ALLOWED_EXTENSION_IDS', '');
    mockFindShadowedUserAdapters.mockReturnValue([]);
    mockGetCachedLatestExtensionVersion.mockReturnValue(undefined);
    mockIsAppManagedRuntime.mockReturnValue(false);
    // Doctor always runs a live daemon-to-extension command. Tests that want
    // connectivity to fail override this result.
    mockSendCommand.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(isolatedConfigDir, { recursive: true, force: true });
  });

  it('renders OK-style report when daemon and extension connected', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: true,
      cliVersion: '1.7.9',
      daemonRunning: true,
      daemonVersion: '1.7.9',
      extensionConnected: true,
      extensionVersion: '1.6.8',
      issues: [],
    }));

    expect(text).toContain('[OK] Daemon: running on port 19825');
    expect(text).toContain('(v1.7.9)');
    expect(text).toContain('[OK] Extension: connected (v1.6.8)');
    expect(text).toContain('Everything looks good!');
    expect(text).not.toContain('opencli browser analyze <url>');
  });

  it('renders a warning when daemon version is stale', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      cliVersion: '1.7.9',
      daemonRunning: true,
      daemonVersion: '1.7.6',
      daemonStale: true,
      extensionConnected: true,
      extensionVersion: '1.0.3',
      issues: ['Stale daemon detected: daemon v1.7.6 != CLI v1.7.9.\n  Run: opencli daemon restart'],
    }));

    expect(text).toContain('[WARN] Daemon: running on port 19825 (v1.7.6, stale; CLI v1.7.9)');
    expect(text).toContain('Run: opencli daemon restart');
    expect(text).not.toContain('Everything looks good!');
  });

  it('renders MISSING when daemon not running', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      daemonRunning: false,
      extensionConnected: false,
      issues: ['Daemon is not running.'],
    }));

    expect(text).toContain('[MISSING] Daemon: not running');
    expect(text).toContain('[MISSING] Extension: not connected');
    expect(text).toContain('Daemon is not running.');
  });

  it('renders extension not connected when daemon is running', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      daemonRunning: true,
      extensionConnected: false,
      issues: ['Daemon is running but the Chrome extension is not connected.'],
    }));

    expect(text).toContain('[OK] Daemon: running on port 19825');
    expect(text).toContain('[MISSING] Extension: not connected');
  });

  it('renders a warning when the extension version is unknown', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      daemonRunning: true,
      extensionConnected: true,
      issues: ['Extension is connected but did not report a version.'],
    }));

    expect(text).toContain('[WARN] Extension: connected (version unknown)');
    expect(text).toContain('Extension is connected but did not report a version.');
    expect(text).not.toContain('Everything looks good!');
  });

  it('renders connectivity OK when live test succeeds', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: true,
      daemonRunning: true,
      extensionConnected: true,
      connectivity: { ok: true, durationMs: 1234 },
      issues: [],
    }));

    expect(text).toContain('[OK] Connectivity: connected in 1.2s');
  });

  it('renders connected profiles when multiple are present', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      daemonRunning: true,
      extensionConnected: false,
      profileRequired: true,
      profiles: [
        { contextId: 'work', extensionConnected: true, extensionVersion: '1.2.3', pending: 0 },
        { contextId: 'personal', extensionConnected: true, extensionVersion: '1.2.3', pending: 0 },
      ],
      connectivity: { ok: false, error: 'Multiple Browser Bridge profiles are connected', durationMs: 20, blockedByProfileSelection: true },
      issues: ['Multiple Chrome profiles are connected to the daemon, but no default profile is set.'],
    }));

    expect(text).toContain('[WARN] Extension: 2 profiles connected (no default profile set; profile selection required)');
    expect(text).not.toContain('[MISSING] Extension');
    expect(text).toContain('Profiles:');
    expect(text).toContain('work: connected v1.2.3');
    expect(text).toContain('personal: connected v1.2.3');
    expect(text).toContain('[WARN] Connectivity: blocked (select a profile with --profile <name> or opencli profile use <name>)');
    expect(text).not.toContain('[FAIL] Connectivity');
  });

  it('keeps an independent probe failure as FAIL even when profile selection is required', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      daemonRunning: true,
      extensionConnected: false,
      profileRequired: true,
      profiles: [
        { contextId: 'work', extensionConnected: true, extensionVersion: '1.2.3', pending: 0 },
        { contextId: 'personal', extensionConnected: true, extensionVersion: '1.2.3', pending: 0 },
      ],
      connectivity: { ok: false, error: 'Command timed out', durationMs: 8000 },
      issues: ['Multiple Chrome profiles are connected to the daemon, but no default profile is set.', 'Browser connectivity test failed: Command timed out'],
    }));

    expect(text).toContain('[FAIL] Connectivity: failed (Command timed out)');
    expect(text).not.toContain('blocked');
  });

  it('renders a disconnected selected profile while other profiles are online', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      daemonRunning: true,
      extensionConnected: false,
      profiles: [{ contextId: 'personal', extensionConnected: true, extensionVersion: '1.2.3', pending: 0 }],
      connectivity: { ok: false, error: 'Browser profile is not connected: work', durationMs: 20 },
      issues: ['Selected browser profile is not connected: work.'],
    }));

    expect(text).toContain('[WARN] Extension: selected profile not connected (1 other profile connected)');
    expect(text).toContain('[FAIL] Connectivity: failed (Browser profile is not connected: work)');
  });

  it('renders unstable extension state when live connectivity and status disagree', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      daemonRunning: true,
      extensionConnected: true,
      extensionFlaky: true,
      connectivity: { ok: true, durationMs: 1234 },
      issues: ['Extension connection is unstable.'],
    }));

    expect(text).toContain('[WARN] Extension: unstable');
    expect(text).toContain('Extension connection is unstable.');
  });

  it('renders unstable daemon state when live connectivity and status disagree', () => {
    const text = strip(renderBrowserDoctorReport({
      ok: false,
      daemonRunning: false,
      daemonFlaky: true,
      extensionConnected: false,
      connectivity: { ok: true, durationMs: 1234 },
      issues: ['Daemon connectivity is unstable.'],
    }));

    expect(text).toContain('[WARN] Daemon: unstable');
    expect(text).toContain('Daemon connectivity is unstable.');
  });

  it('reports daemon not running when connectivity fails and daemon stays stopped', async () => {
    mockSendCommand.mockRejectedValueOnce(new Error('Could not start daemon'));
    mockGetDaemonHealth.mockResolvedValueOnce({ state: 'stopped', status: null });

    const report = await runBrowserDoctor();

    expect(report.daemonRunning).toBe(false);
    expect(report.extensionConnected).toBe(false);
    expect(report.connectivity?.ok).toBe(false);
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Daemon is not running'),
    ]));
  });

  // `ok` is what `doctor --strict` turns into an exit code, so it must track the
  // same condition the text renderer uses for "Everything looks good!".
  it('reports ok: false when the report carries issues', async () => {
    mockSendCommand.mockRejectedValueOnce(new Error('Could not start daemon'));
    mockGetDaemonHealth.mockResolvedValueOnce({ state: 'stopped', status: null });

    const report = await runBrowserDoctor();

    expect(report.issues.length).toBeGreaterThan(0);
    expect(report.ok).toBe(false);
  });

  it('reports ok: true when the bridge is healthy', async () => {
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: { extensionConnected: true, extensionVersion: '1.0.23', extensionCompatRange: '>=1.8.0', daemonVersion: '1.8.7' },
    });

    const report = await runBrowserDoctor({ cliVersion: '1.8.7' });

    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('reports a stale default profile when it is not among the connected profiles', async () => {
    fs.writeFileSync(
      path.join(isolatedConfigDir, 'browser-profiles.json'),
      JSON.stringify({ version: 1, aliases: { work: 'zvypsyje' }, defaultContextId: 'zvypsyje' }),
    );
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: {
        extensionConnected: true,
        extensionVersion: '1.0.22',
        extensionCompatRange: '>=1.8.0',
        profiles: [{ contextId: 'pavmrekj', extensionConnected: true }],
      },
    });

    const report = await runBrowserDoctor();

    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Default browser profile is stale: work (zvypsyje)'),
    ]));
    expect(report.issues.join('\n')).toContain('fall back to the only connected profile: pavmrekj');
    expect(report.issues.join('\n')).toContain('is not currently connected');
    // The fallback keeps commands working, but the stale default still fails --strict.
    expect(report.ok).toBe(false);

    const text = strip(renderBrowserDoctorReport(report));
    expect(text).toContain('[OK] Extension: connected (v1.0.22)');
    expect(text).toContain('[OK] Connectivity: connected');
    expect(text).toContain('Default browser profile is stale: work (zvypsyje)');
  });

  it('reports a stale default with several connected profiles as a selection problem', async () => {
    fs.writeFileSync(
      path.join(isolatedConfigDir, 'browser-profiles.json'),
      JSON.stringify({ version: 1, aliases: { work: 'zvypsyje' }, defaultContextId: 'zvypsyje' }),
    );
    mockGetDaemonHealth.mockResolvedValue({
      state: 'profile-required',
      status: {
        extensionConnected: false,
        profileRequired: true,
        profiles: [
          { contextId: 'pavmrekj', extensionConnected: true, pending: 0 },
          { contextId: 'aaaaaaaa', extensionConnected: true, pending: 0 },
        ],
      },
    });
    mockSendCommand.mockRejectedValueOnce(new BrowserCommandError(
      'Default browser profile is not connected and multiple profiles are online.',
      'profile_required',
    ));

    const report = await runBrowserDoctor();

    expect(mockGetDaemonHealth).toHaveBeenCalledWith({ preferredContextId: 'zvypsyje' });
    const issues = report.issues.join('\n');
    expect(issues).toContain('the default profile is not connected, so no profile could be selected');
    expect(issues).toContain('Default browser profile is stale: work (zvypsyje)');
    expect(issues).toContain('Multiple profiles are connected, so commands will ask you to choose.');
    expect(issues).not.toContain('no default profile is set');
    expect(issues).not.toContain('Browser connectivity test failed');
    expect(report.ok).toBe(false);

    const text = strip(renderBrowserDoctorReport(report));
    expect(text).toContain('[WARN] Extension: 2 profiles connected (default profile not connected; profile selection required)');
    expect(text).toContain('[WARN] Connectivity: blocked (select a profile with --profile <name> or opencli profile use <name>)');
    expect(text).not.toContain('no default');
  });

  it('threads the configured default profile into the health read', async () => {
    fs.writeFileSync(
      path.join(isolatedConfigDir, 'browser-profiles.json'),
      JSON.stringify({ version: 1, aliases: {}, defaultContextId: 'zvypsyje' }),
    );
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: { extensionConnected: true },
    });

    await runBrowserDoctor();

    expect(mockGetDaemonHealth).toHaveBeenCalledWith({ preferredContextId: 'zvypsyje' });
  });

  it.each(['profile-required', 'profile-disconnected'])('prioritizes %s over a successful earlier probe', async state => {
    mockGetDaemonHealth.mockResolvedValueOnce({ state, status: { extensionConnected: false, contextId: 'work' } });
    const report = await runBrowserDoctor();
    expect(report.extensionFlaky).toBe(false);
    expect(report.issues.join(' ')).toMatch(/profile/i);
    expect(report.issues.join(' ')).not.toContain('WSL');
  });

  it.each([false, true])('shows WSL guidance only for a disconnected extension (probe success %s)', async ok => {
    const saved = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
      if (!ok) mockSendCommand.mockRejectedValueOnce(new Error('Bridge disconnected'));
      mockGetDaemonHealth.mockResolvedValueOnce({ state: 'no-extension', status: { extensionConnected: false } });
      const report = await runBrowserDoctor();
      expect(report.issues.join(' ')).toContain('wslinfo --networking-mode');
      expect(report.extensionFlaky).toBe(ok);
    } finally {
      Object.defineProperty(process, 'platform', saved);
      vi.unstubAllEnvs();
    }
  });

  it('reports flapping when live check succeeds but final status shows extension disconnected', async () => {
    mockGetDaemonHealth.mockResolvedValueOnce({ state: 'no-extension', status: { extensionConnected: false } });

    const report = await runBrowserDoctor();

    expect(report.daemonRunning).toBe(true);
    expect(report.extensionConnected).toBe(false);
    expect(report.extensionFlaky).toBe(true);
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Extension connection is unstable'),
    ]));
  });

  it('reports daemon flapping when live check succeeds but daemon disappears afterward', async () => {
    mockGetDaemonHealth.mockResolvedValueOnce({ state: 'stopped', status: null });

    const report = await runBrowserDoctor();

    expect(report.daemonRunning).toBe(false);
    expect(report.daemonFlaky).toBe(true);
    expect(report.extensionConnected).toBe(false);
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Daemon connectivity is unstable'),
    ]));
  });

  it('uses a windowless extension command and the fast default timeout for live connectivity checks', async () => {
    mockGetDaemonHealth.mockResolvedValueOnce({ state: 'ready', status: { extensionConnected: true } });

    await runBrowserDoctor();

    expect(mockSetDaemonCommandTimeoutSeconds.mock.calls).toEqual([[8], [null]]);
    expect(mockSendCommand).toHaveBeenCalledWith('cookies', {
      domain: 'opencli-probe.invalid',
      session: '__doctor__',
      surface: 'browser',
    });
  });

  it('reports an issue when the extension is connected but does not report a version', async () => {
    const status = {
      state: 'ready' as const,
      status: {
        extensionConnected: true,
        extensionVersion: undefined,
      },
    };
    mockGetDaemonHealth.mockResolvedValue(status);

    const report = await runBrowserDoctor();

    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('did not report a version'),
    ]));
  });

  it('reports an issue when daemon version differs from CLI version', async () => {
    const status = {
      state: 'ready' as const,
      status: {
        daemonVersion: '1.7.6',
        extensionConnected: true,
        extensionVersion: '1.0.3',
      },
    };
    mockGetDaemonHealth.mockResolvedValue(status);

    const report = await runBrowserDoctor({ cliVersion: '1.7.9' });

    expect(report.daemonStale).toBe(true);
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Stale daemon detected: daemon v1.7.6 != CLI v1.7.9'),
    ]));
  });

  it('warns when the connected extension predates command journal support', async () => {
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: {
        daemonVersion: '1.8.8',
        extensionConnected: true,
        extensionVersion: '1.0.21',
        extensionCompatRange: '>=1.7.0',
      },
    });

    const report = await runBrowserDoctor({ cliVersion: '1.8.8' });
    const text = strip(renderBrowserDoctorReport(report));

    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Extension v1.0.21 does not report command journal support'),
    ]));
    expect(text).toContain('[WARN] Extension: connected (v1.0.21)');
    expect(text).not.toContain('Everything looks good!');
  });

  it('does not warn at the command journal compatibility floor', async () => {
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: {
        daemonVersion: '1.8.8',
        extensionConnected: true,
        extensionVersion: '1.0.22',
        extensionCompatRange: '>=1.7.0',
      },
    });

    const report = await runBrowserDoctor({ cliVersion: '1.8.8' });

    expect(report.issues).not.toEqual(expect.arrayContaining([
      expect.stringContaining('does not report command journal support'),
    ]));
  });

  it('warns for legacy extension versions without the independent-version handshake', async () => {
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: { daemonVersion: '1.8.8', extensionConnected: true, extensionVersion: '1.7.2' },
    });

    const report = await runBrowserDoctor({ cliVersion: '1.8.8' });

    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Extension v1.7.2 does not report command journal support'),
    ]));
  });

  it('reports local adapter shadows as a warning issue', async () => {
    const status = {
      state: 'ready' as const,
      status: {
        daemonVersion: '1.7.9',
        extensionConnected: true,
        extensionVersion: '1.0.3',
      },
    };
    mockGetDaemonHealth.mockResolvedValue(status);
    mockFindShadowedUserAdapters.mockReturnValueOnce([
      {
        name: 'instagram/saved',
        userPath: '/home/me/.opencli/clis/instagram/saved.js',
        builtinPath: '/pkg/clis/instagram/saved.js',
      },
    ]);

    const report = await runBrowserDoctor({ cliVersion: '1.7.9' });

    expect(report.adapterShadows).toHaveLength(1);
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Local adapter overrides shadow packaged adapters'),
    ]));
  });

  it('routes the live probe and the health read to an explicit --profile alias', async () => {
    fs.writeFileSync(
      path.join(isolatedConfigDir, 'browser-profiles.json'),
      JSON.stringify({ version: 1, aliases: { work: 'zvypsyje', personal: 'pavmrekj' } }),
    );
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: {
        extensionConnected: true,
        extensionVersion: '1.0.23',
        extensionCompatRange: '>=1.8.0',
        contextId: 'zvypsyje',
        profiles: [
          { contextId: 'zvypsyje', extensionConnected: true, pending: 0 },
          { contextId: 'pavmrekj', extensionConnected: true, pending: 0 },
        ],
      },
    });

    const report = await runBrowserDoctor({ profile: 'work' });

    expect(mockSendCommand).toHaveBeenCalledWith('cookies', {
      domain: 'opencli-probe.invalid',
      session: '__doctor__',
      surface: 'browser',
      contextId: 'zvypsyje',
    });
    expect(mockGetDaemonHealth).toHaveBeenCalledWith({ contextId: 'zvypsyje' });
    expect(report.profileRequired).toBeUndefined();
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it.each([
    { profile: 'work', env: 'personal', contextId: 'zvypsyje' },
    { profile: undefined, env: 'personal', contextId: 'pavmrekj' },
  ])('resolves --profile=$profile over OPENCLI_PROFILE=$env', async ({ profile, env, contextId }) => {
    fs.writeFileSync(
      path.join(isolatedConfigDir, 'browser-profiles.json'),
      JSON.stringify({ version: 1, aliases: { work: 'zvypsyje', personal: 'pavmrekj' } }),
    );
    vi.stubEnv('OPENCLI_PROFILE', env);
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: { extensionConnected: true, extensionVersion: '1.0.23', extensionCompatRange: '>=1.8.0', contextId },
    });

    await runBrowserDoctor(profile ? { profile } : {});

    expect(mockSendCommand).toHaveBeenCalledWith('cookies', expect.objectContaining({ contextId }));
    expect(mockGetDaemonHealth).toHaveBeenCalledWith({ contextId });
  });

  it('does not report a stale default when an explicit profile is selected', async () => {
    fs.writeFileSync(
      path.join(isolatedConfigDir, 'browser-profiles.json'),
      JSON.stringify({ version: 1, aliases: { work: 'zvypsyje', personal: 'pavmrekj' }, defaultContextId: 'aaaaaaaa' }),
    );
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: {
        extensionConnected: true,
        extensionVersion: '1.0.23',
        extensionCompatRange: '>=1.8.0',
        profiles: [
          { contextId: 'zvypsyje', extensionConnected: true, pending: 0 },
          { contextId: 'pavmrekj', extensionConnected: true, pending: 0 },
        ],
      },
    });

    const report = await runBrowserDoctor({ profile: 'personal' });

    expect(mockGetDaemonHealth).toHaveBeenCalledWith({ contextId: 'pavmrekj' });
    expect(report.issues.join('\n')).not.toContain('Default browser profile is stale');
    expect(report.ok).toBe(true);
  });

  const profileRequiredHealth = {
    state: 'profile-required' as const,
    status: {
      extensionConnected: false,
      profileRequired: true,
      profiles: [
        { contextId: 'work', extensionConnected: true, pending: 0 },
        { contextId: 'personal', extensionConnected: true, pending: 0 },
      ],
    },
  };

  it.each([
    ['BrowserCommandError profile_required', () => new BrowserCommandError(
      'Multiple Browser Bridge profiles are connected; choose one with --profile.',
      'profile_required',
    )],
    ['BrowserConnectError profile-required', () => new BrowserConnectError(
      'Multiple Browser Bridge profiles are connected; choose one with --profile.',
      'Run opencli profile list.',
      'profile-required',
    )],
  ])('reports profile-required once when the probe is rejected with %s', async (_label, makeError) => {
    mockGetDaemonHealth.mockResolvedValue(profileRequiredHealth);
    mockSendCommand.mockRejectedValueOnce(makeError());

    const report = await runBrowserDoctor();

    expect(report.profiles).toHaveLength(2);
    expect(report.connectivity?.blockedByProfileSelection).toBe(true);
    expect(report.issues).toEqual([
      expect.stringContaining('Multiple Chrome profiles are connected to the daemon, but no default profile is set.'),
    ]);
    expect(report.profileRequired).toBe(true);
    expect(report.extensionConnected).toBe(false);
    expect(report.ok).toBe(false);

    const text = strip(renderBrowserDoctorReport(report));
    expect(text).toContain('[WARN] Extension: 2 profiles connected (no default profile set; profile selection required)');
    expect(text).toContain('[WARN] Connectivity: blocked (select a profile with --profile <name> or opencli profile use <name>)');
    expect(text).not.toContain('[MISSING] Extension');
  });

  it('keeps an independent probe failure when profile-required is reported afterwards', async () => {
    mockGetDaemonHealth.mockResolvedValue(profileRequiredHealth);
    mockSendCommand.mockRejectedValueOnce(new Error('Command timed out after 8s'));

    const report = await runBrowserDoctor();

    expect(report.connectivity?.blockedByProfileSelection).toBeUndefined();
    expect(report.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Multiple Chrome profiles are connected'),
      'Browser connectivity test failed: Command timed out after 8s',
    ]));
    const text = strip(renderBrowserDoctorReport(report));
    expect(text).toContain('[FAIL] Connectivity: failed (Command timed out after 8s)');
    expect(text).not.toContain('Connectivity: blocked');
  });

  it('keeps a successful probe when profile-required is reported afterwards', async () => {
    mockGetDaemonHealth.mockResolvedValue(profileRequiredHealth);

    const report = await runBrowserDoctor();

    expect(report.connectivity?.ok).toBe(true);
    expect(report.issues).toEqual([
      expect.stringContaining('Multiple Chrome profiles are connected'),
    ]);
    expect(report.ok).toBe(false);
    const text = strip(renderBrowserDoctorReport(report));
    expect(text).toContain('[OK] Connectivity: connected');
    expect(text).toContain('[WARN] Extension: 2 profiles connected (no default profile set; profile selection required)');
  });

  it('uses OpenCLIApp update hint for incompatible extension when app-managed', async () => {
    const status = {
      state: 'ready' as const,
      status: {
        daemonVersion: '1.8.6',
        extensionConnected: true,
        extensionVersion: '2.0.0',
        extensionCompatRange: '>=2.0.0',
        pending: 0,
      },
    };
    mockGetDaemonHealth.mockResolvedValue(status);
    mockIsAppManagedRuntime.mockReturnValue(true);

    const appReport = await runBrowserDoctor({ cliVersion: '1.8.6' });
    expect(appReport.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Update OpenCLIApp'),
    ]));
    expect(appReport.issues.join('\n')).not.toContain('Update the CLI: npm install -g @jackwener/opencli');

    mockIsAppManagedRuntime.mockReturnValue(false);
    const cliReport = await runBrowserDoctor({ cliVersion: '1.8.6' });
    expect(cliReport.issues).toEqual(expect.arrayContaining([
      expect.stringContaining('Update the CLI: npm install -g @jackwener/opencli'),
    ]));
  });

  it('displays official vs unpacked extension IDs and active allowlist diagnostics', async () => {
    const rendered = strip(renderBrowserDoctorReport({
      ok: true,
      cliVersion: '2.1.0',
      daemonRunning: true,
      daemonVersion: '2.1.0',
      extensionConnected: true,
      extensionId: 'ildkmabpimmkaediidaifkhjpohdnifk',
      extensionVersion: '1.0.28',
      allowedExtensionIds: ['ildkmabpimmkaediidaifkhjpohdnifk'],
      profiles: [
        {
          contextId: 'work',
          extensionId: 'ildkmabpimmkaediidaifkhjpohdnifk',
          extensionConnected: true,
          extensionVersion: '1.0.28',
          pending: 0,
        },
        {
          contextId: 'dev',
          extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          extensionConnected: true,
          extensionVersion: '1.0.28',
          pending: 0,
        },
      ],
      issues: [],
    }));
    expect(rendered).toContain('[OK] Extension allowlist: ildkmabpimmkaediidaifkhjpohdnifk');
    expect(rendered).toContain('work: connected v1.0.28, id ildkmabpimmkaediidaifkhjpohdnifk (official)');
    expect(rendered).toContain('dev: connected v1.0.28, id aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa (unpacked)');

    mockSendCommand.mockRejectedValueOnce(new Error('Extension not connected'));
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'no-extension',
      status: {
        extensionConnected: false,
        allowedExtensionIds: ['ildkmabpimmkaediidaifkhjpohdnifk'],
      },
    });
    const blockedReport = await runBrowserDoctor({ cliVersion: '2.1.0' });
    expect(blockedReport.allowedExtensionIds).toEqual(['ildkmabpimmkaediidaifkhjpohdnifk']);
    expect(blockedReport.issues.join('\n')).toContain('Extension ID allowlist is active: ildkmabpimmkaediidaifkhjpohdnifk');
    expect(blockedReport.issues.join('\n')).toContain('OPENCLI_ALLOWED_EXTENSION_IDS');
  });

  it('warns when configured allowedExtensionIds is not yet active on the running daemon', async () => {
    fs.writeFileSync(
      path.join(isolatedConfigDir, 'config.json'),
      JSON.stringify({ allowedExtensionIds: ['ildkmabpimmkaediidaifkhjpohdnifk'] }),
      'utf-8',
    );
    mockGetDaemonHealth.mockResolvedValueOnce({
      state: 'ready',
      status: {
        daemonVersion: '2.1.0',
        extensionConnected: true,
        extensionVersion: '1.0.28',
        extensionCompatRange: '>=1.7.0',
      },
    });
    const report = await runBrowserDoctor({ cliVersion: '2.1.0' });
    expect(report.ok).toBe(false);
    expect(report.issues.join('\n')).toContain('Configured extension ID allowlist (ildkmabpimmkaediidaifkhjpohdnifk) does not match the running daemon (none)');
    expect(report.issues.join('\n')).toContain('opencli daemon restart');
  });
});
