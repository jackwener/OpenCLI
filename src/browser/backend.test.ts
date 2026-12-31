import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgram } from '../cli.js';
import { executeCommand } from '../execution.js';
import { cli, Strategy } from '../registry.js';
import { resolveBrowserFactory } from '../runtime.js';

const initialExit = process.exitCode;
let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'opencli provider '));
  file = join(home, 'fixture.mjs');
  vi.stubEnv('OPENCLI_CONFIG_DIR', home);
  vi.stubEnv('OPENCLI_CDP_ENDPOINT', undefined);
  vi.stubEnv('OPENCLI_BACKEND_MODULE', file);
  writeFileSync(file, `
    export default class Fixture {
      static apiVersion = 1;
      static events = [];
      async connect({ session, surface }) {
        Fixture.events.push(surface);
        if (session === 'fail') throw new Error('connect failed');
        return {
          session,
          evaluate: async () => 'fixture',
          closeWindow: async () => Fixture.events.push('release'),
        };
      }
      async close() { Fixture.events.push('disconnect'); }
    }
  `);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = initialExit;
  rmSync(home, { recursive: true, force: true });
});

async function run(...args: string[]) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await createProgram('', '').parseAsync(args, { from: 'user' });
  return JSON.parse(log.mock.calls.at(-1)![0]);
}

describe('external browser backend', () => {
  it('diagnoses the file without executing module code', async () => {
    writeFileSync(file, 'throw new Error("unexpected import")');
    expect(await run('doctor', '--strict')).toMatchObject({
      ok: true, data: {
        backend: 'external', check: 'file-only', ok: true, cliVersion: expect.any(String),
        daemonRunning: false, extensionConnected: false, issues: [],
      },
    });
    await expect(resolveBrowserFactory()).rejects.toThrow(/unexpected import/);
  });

  it('normalizes paths and ignores whitespace-only selection', async () => {
    vi.stubEnv('OPENCLI_BACKEND_MODULE', '  ' + file + '  ');
    expect(await resolveBrowserFactory()).toHaveProperty('name', 'Fixture');
    vi.stubEnv('OPENCLI_BACKEND_MODULE', '   ');
    expect(await resolveBrowserFactory()).toHaveProperty('name', 'BrowserBridge');
  });

  it('prioritizes conflicting configuration over unsupported CDP commands', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'http://localhost:9222');
    expect(await run('browser', '--session', 'demo', 'state')).toMatchObject({
      ok: false, error: { code: 'CONFIG', message: expect.stringContaining('conflicts') },
    });
  });

  it.skipIf(process.platform === 'win32')('rejects FIFOs before attempting an import', async () => {
    const pipe = join(home, 'pipe.mjs');
    execFileSync('mkfifo', [pipe]);
    vi.stubEnv('OPENCLI_BACKEND_MODULE', pipe);
    await expect(resolveBrowserFactory()).rejects.toThrow(/regular file/);
  });

  it('rejects directories', async () => {
    vi.stubEnv('OPENCLI_BACKEND_MODULE', home);
    await expect(resolveBrowserFactory()).rejects.toThrow(/regular file/);
  });

  it.each(['undefined', '2'])('rejects apiVersion %s', async version => {
    writeFileSync(file, `export default class Provider { static apiVersion = ${version}; connect() {} close() {} }`);
    await expect(resolveBrowserFactory()).rejects.toThrow(/apiVersion/);
  });

  it('disconnects after browser commands without releasing the named session', async () => {
    expect(await run('browser', '--session', 'demo', 'eval', 'document.title')).toMatchObject({ ok: true });
    expect(await resolveBrowserFactory()).toHaveProperty('events', ['browser', 'disconnect']);
  });

  it('releases the named session on explicit close', async () => {
    expect(await run('browser', '--session', 'demo', 'close')).toMatchObject({ ok: true });
    expect(await resolveBrowserFactory()).toHaveProperty('events', ['browser', 'release', 'disconnect']);
  });

  it('disconnects even after a partial connection failure', async () => {
    expect(await run('browser', '--session', 'fail', 'eval', '1')).toMatchObject({ ok: false });
    expect(await resolveBrowserFactory()).toHaveProperty('events', ['browser', 'disconnect']);
  });

  it('releases ephemeral adapter pages before disconnecting', async () => {
    const cmd = cli({
      site: 'fixture', name: 'backend', description: 'test provider', access: 'read',
      browser: true, strategy: Strategy.PUBLIC, args: [],
      func: async () => [{ ok: true }],
    });
    await executeCommand(cmd, {});
    expect(await resolveBrowserFactory()).toHaveProperty('events', ['adapter', 'release', 'disconnect']);
  });

  it('rejects persistent adapters before acquiring a lease', async () => {
    const cmd = cli({
      site: 'fixture', name: 'persistent', description: 'test lease', access: 'write',
      browser: true, strategy: Strategy.PUBLIC, args: [], siteSession: 'persistent',
      func: async () => [],
    });
    await expect(executeCommand(cmd, {})).rejects.toThrow(/Persistent adapter sessions/);
    expect(await resolveBrowserFactory()).toHaveProperty('events', []);
  });

  it('reports a missing backend instead of probing the default browser', async () => {
    vi.stubEnv('OPENCLI_BACKEND_MODULE', join(home, 'missing.mjs'));
    expect(await run('doctor')).toMatchObject({
      ok: true, data: { ok: false, issues: [expect.stringContaining('regular file')] },
    });
  });

  it('uses the standard strict diagnostic error envelope', async () => {
    vi.stubEnv('OPENCLI_BACKEND_MODULE', home);
    expect(await run('doctor', '--strict')).toMatchObject({
      ok: false, error: { code: 'doctor_issues', details: { backend: 'external', ok: false } },
    });
  });

  it.each([['bind'], ['unbind'], ['session', 'list'], ['chrome', 'describe']])(
    'rejects extension-only %s before connecting', async (...args) => {
      expect(await run('browser', '--session', 'demo', ...args)).toMatchObject({
        ok: false, error: { code: 'CONFIG' },
      });
      expect(await resolveBrowserFactory()).toHaveProperty('events', []);
    },
  );

  it('rejects conflicting or invalid providers without falling back', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'http://localhost:9222');
    await expect(resolveBrowserFactory()).rejects.toThrow(/conflicts/);
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', undefined);
    vi.stubEnv('OPENCLI_BACKEND_MODULE', './fixture.mjs');
    await expect(resolveBrowserFactory()).rejects.toThrow(/absolute/);
    vi.stubEnv('OPENCLI_BACKEND_MODULE', file);
    writeFileSync(file, 'export default class Invalid {}');
    await expect(resolveBrowserFactory()).rejects.toThrow(/default export/);
  });
});
