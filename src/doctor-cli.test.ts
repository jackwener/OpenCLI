import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from './cli.js';
import { runBrowserDoctor } from './doctor.js';

vi.mock(import('./doctor.js'), async original => ({ ...await original(), runBrowserDoctor: vi.fn() }));
vi.mock('./star-prompt.js', () => ({ maybePrintStarHint: vi.fn() }));

const initialExitCode = process.exitCode;
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = initialExitCode;
});

describe('doctor health gate', () => {
  it.each([
    { args: [], healthy: false, exit: 0 },
    { args: ['--strict'], healthy: true, exit: 0 },
    { args: ['--strict', '-f', 'json'], healthy: false, exit: 1 },
  ])('emits one JSON envelope with exit $exit for $args (healthy=$healthy)', async ({ args, healthy, exit }) => {
    const report = { ok: healthy, daemonRunning: true, extensionConnected: healthy, issues: healthy ? [] : ['Extension disconnected'] };
    vi.mocked(runBrowserDoctor).mockResolvedValue(report);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = 0;
    await createProgram('', '').parseAsync(['doctor', ...args], { from: 'user' });
    expect(process.exitCode).toBe(exit);
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject(exit
      ? { ok: false, error: { code: 'doctor_issues', exitCode: exit, details: report } }
      : { ok: true, data: report });
  });
});

describe('doctor profile selection', () => {
  const healthy = { ok: true, daemonRunning: true, extensionConnected: true, issues: [] };

  beforeEach(() => {
    vi.mocked(runBrowserDoctor).mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { args: ['--profile', 'work', 'doctor'], env: '', expected: { profile: 'work' } },
    { args: ['--profile', '  work  ', 'doctor', '-f', 'json'], env: '', expected: { profile: 'work' } },
    // The flag wins over OPENCLI_PROFILE; doctor receives only the flag value.
    { args: ['--profile', 'work', 'doctor'], env: 'personal', expected: { profile: 'work' } },
    // A blank flag is treated as absent, so doctor falls back to OPENCLI_PROFILE or the default.
    { args: ['--profile', '   ', 'doctor'], env: 'personal', expected: {} },
    { args: ['doctor'], env: 'personal', expected: {} },
    { args: ['doctor'], env: '', expected: {} },
  ])('forwards the global --profile for $args (OPENCLI_PROFILE=$env)', async ({ args, env, expected }) => {
    vi.stubEnv('OPENCLI_PROFILE', env);
    vi.mocked(runBrowserDoctor).mockResolvedValue(healthy);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await createProgram('', '').parseAsync(args, { from: 'user' });
    expect(runBrowserDoctor).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runBrowserDoctor).mock.calls[0][0]).toEqual({ cliVersion: expect.any(String), ...expected });
  });

  it('fails --strict with the profile-required report in the JSON envelope', async () => {
    const report = {
      ok: false,
      daemonRunning: true,
      extensionConnected: false,
      profileRequired: true,
      connectivity: { ok: false, error: 'Multiple Browser Bridge profiles are connected; choose one with --profile.', durationMs: 5, blockedByProfileSelection: true },
      issues: ['Multiple Chrome profiles are connected to the daemon, but no default profile is set.'],
    };
    vi.mocked(runBrowserDoctor).mockResolvedValue(report);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = 0;
    await createProgram('', '').parseAsync(['doctor', '--strict', '-f', 'json'], { from: 'user' });
    expect(runBrowserDoctor).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      ok: false,
      error: { code: 'doctor_issues', exitCode: 1, details: report },
    });
  });
});
