import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('npm postinstall', () => {
  let home = '';

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('syncs the adapters in the shell that npm uses', () => {
    home = mkdtempSync(join(tmpdir(), 'opencli-install-'));
    const stale = join(home, '.opencli', 'clis', 'reddit');
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, 'old.js'), '');

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, OPENCLI_FETCH: '1' };
    delete env.CI;
    delete env.CONTINUOUS_INTEGRATION;
    execSync('npm run postinstall', { cwd: ROOT, env, stdio: 'pipe' });

    expect(existsSync(join(home, '.opencli', 'adapter-manifest.json'))).toBe(true);
    expect(existsSync(stale)).toBe(false);
  }, 60_000);
});
