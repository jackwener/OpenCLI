import { afterEach, describe, expect, it, vi } from 'vitest';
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
