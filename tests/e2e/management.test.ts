/**
 * E2E tests for management/built-in commands.
 * These commands require no external network access (except verify --smoke).
 */

import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { runCli, parseJsonOutput } from './helpers.js';

describe('management commands E2E', () => {

  it.concurrent.each([['list'], ['auth', 'status', '--site', 'ctrip'], ['yollomi', 'models']])(
    '%s rejects an unknown format with a usage error', async (...args) => {
      const result = await runCli([...args, '-f', 'bogus']);
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { exitCode: 2 } });
    },
  );

  it.concurrent('returns an early configuration failure as one JSON envelope', async () => {
    const result = await runCli(['list'], { env: { OPENCLI_DAEMON_PORT: '9999' } });
    expect(result.code).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'CONFIG', exitCode: result.code } });
  });

  // ── list ──
  it.concurrent('searches and paginates capabilities', async () => {
    const [first, secondRes, siteRes] = await Promise.all([
      runCli(['list', '--limit', '2']),
      runCli(['list', '--offset', '2', '--limit', '2']),
      runCli(['list', 'top', '--site', 'hackernews']),
    ]);
    expect(first.code).toBe(0);
    const data = parseJsonOutput(first.stdout);
    expect(data.commands).toHaveLength(2);
    expect(data.nextOffset).toBe(2);
    expect(data.total).toBeGreaterThan(50);
    const second = parseJsonOutput(secondRes.stdout);
    expect(second.commands[0].command).not.toBe(data.commands[0].command);
    const site = parseJsonOutput(siteRes.stdout);
    expect(site.commands.some((row: any) => row.command === 'hackernews top')).toBe(true);
  });
  it.concurrent.each(['yaml', 'csv', 'md', 'table'])('exports a compact list as %s', async format => {
    const result = await runCli(['list', '--site', 'hackernews', '-f', format]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('hackernews');
  });
  it.concurrent.each([[], ['hackernews'], ['hackernews/top']])('checks adapter definitions %s', async (...target) => {
    const result = await runCli(['adapter', 'check', ...target]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, data: { ok: true } });
  });
  it.concurrent('rejects removed workflow commands with one error envelope', async () => {
    const result = await runCli(['validate']);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout).ok).toBe(false);
  });

  // ── version ──
  it.concurrent('--version shows version number', async () => {
    const { stdout, code } = await runCli(['--version']);
    expect(code).toBe(0);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  // ── help ──
  it.concurrent('--help shows usage', async () => {
    const { stdout, code } = await runCli(['--help']);
    expect(code).toBe(0);
    expect(stdout).toContain('opencli');
    expect(stdout).toContain('list');
    expect(stdout).toContain('adapter');
  });

  // ── unknown command ──
  it.concurrent('unknown command shows error', async () => {
    const { stderr, code } = await runCli(['nonexistent-command-xyz']);
    expect(code).toBe(2);
  });
});

// Run removal checks against a legacy config in an isolated home directory.
describe('removed integrations E2E', () => {
  const removedSites = [
    'cursor', 'codex', 'chatwise', 'discord-app', 'doubao-app',
    'antigravity', 'chatgpt-app', 'qoder', 'trae-solo', 'trae-cn',
  ];
  let home: string;
  let env: Record<string, string>;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'opencli-removed-integrations-'));
    env = { HOME: home, USERPROFILE: home, CI: '1' };
    mkdirSync(join(home, '.opencli', 'plugins', 'legacy-plugin'), { recursive: true });
    writeFileSync(join(home, '.opencli', 'external-clis.yaml'), '- name: legacy-cli\n  binary: echo\n');
    writeFileSync(join(home, '.opencli', 'apps.yaml'), 'apps:\n  legacy-app:\n    port: 9229\n    processName: Legacy\n');
    writeFileSync(
      join(home, '.opencli', 'plugins', 'legacy-plugin', 'hello.js'),
      "import { cli, Strategy } from '@jackwener/opencli/registry';\n"
      + "cli({ site: 'legacy-plugin', name: 'hello', access: 'read', description: 'legacy plugin', strategy: Strategy.PUBLIC, browser: false, func: async () => [{ ok: true }] });\n",
    );
  });

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('excludes removed adapters from discovery, structured help, and fast completions', async () => {
    const [listed, completed, skills] = await Promise.all([
      runCli(['--help', '-f', 'json'], { env }),
      runCli(['--get-completions', '--cursor', '0'], { env }),
      runCli(['skills', 'list', '-f', 'json'], { env }),
    ]);

    expect(listed.code).toBe(0);
    const help = parseJsonOutput(listed.stdout);
    const sites = help.site_adapters.sites;
    expect(sites).toContain('hackernews');
    for (const site of [...removedSites, 'legacy-plugin']) expect(sites).not.toContain(site);
    expect(help).not.toHaveProperty('app_adapters');
    expect(help).not.toHaveProperty('external_clis');
    expect(help.commands.map((entry: { name: string }) => entry.name)).not.toContain('external');
    expect(help.commands.map((entry: { name: string }) => entry.name)).not.toContain('plugin');

    expect(completed.code).toBe(0);
    const candidates = completed.stdout.trim().split('\n');
    expect(candidates).toContain('hackernews');
    for (const name of [...removedSites, 'external', 'legacy-cli', 'legacy-app', 'legacy-plugin', 'plugin']) {
      expect(candidates).not.toContain(name);
    }

    expect(skills.code).toBe(0);
    const names = parseJsonOutput(skills.stdout).map((entry: { name: string }) => entry.name);
    expect(names).toContain('opencli-browser');
    expect(names).not.toContain('opencli-browser-sitemap');
    expect(names).not.toContain('opencli-sitemap-author');
  });

  it('clears removed official overrides during upgrade and preserves custom sites', () => {
    const configDir = join(home, '.opencli');
    const oldFiles = [...removedSites.map(site => `${site}/status.js`), '_shared/desktop-commands.js'];
    for (const file of oldFiles) {
      const target = join(configDir, 'clis', file);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, '// Old official adapter');
    }
    const customDir = join(configDir, 'clis', 'my-custom-site');
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, 'hello.js'), '// User-created adapter');
    writeFileSync(join(configDir, 'adapter-manifest.json'), JSON.stringify({
      version: '0.0.0', files: oldFiles, hashes: {},
    }));

    execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/fetch-adapters.js', import.meta.url))], {
      env: { ...process.env, ...env, CI: '', CONTINUOUS_INTEGRATION: '', OPENCLI_FETCH: '1' },
    });

    for (const file of oldFiles) expect(existsSync(join(configDir, 'clis', file))).toBe(false);
    expect(readFileSync(join(customDir, 'hello.js'), 'utf8')).toBe('// User-created adapter');
    const manifest = JSON.parse(readFileSync(join(configDir, 'adapter-manifest.json'), 'utf8'));
    for (const file of oldFiles) expect(manifest.files).not.toContain(file);
  });

  it.each([
    ['clears only shipped files of changed sites', false, ['ownCommand', 'unchangedSite', 'sharedHelper', 'sinceShipped']],
    ['keeps every override when the manifest was cut short', true, ['ejected', 'onlyEjectedFile', 'ownCommand', 'unchangedSite', 'sharedHelper', 'sinceShipped']],
  ])('%s during upgrade', (_name, truncated, expected) => {
    const upgradeHome = mkdtempSync(join(tmpdir(), 'opencli-upgrade-'));
    const configDir = join(upgradeHome, '.opencli');
    const manifestPath = join(configDir, 'adapter-manifest.json');
    const sync = () => execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/fetch-adapters.js', import.meta.url))], {
      env: { ...process.env, HOME: upgradeHome, USERPROFILE: upgradeHome, CI: '', CONTINUOUS_INTEGRATION: '', OPENCLI_FETCH: '1' },
    });
    const files = {
      ejected: 'twitter/search.js',
      onlyEjectedFile: 'v2ex/hot.js',
      ownCommand: 'twitter/my-digest.js',
      unchangedSite: 'reddit/hot.js',
      sharedHelper: '_shared/site-auth.js',
      sinceShipped: 'hackernews/top.js',
    };
    const present = () => Object.entries(files).filter(([, file]) => existsSync(join(configDir, 'clis', file))).map(([key]) => key);
    try {
      sync();
      for (const file of Object.values(files)) {
        mkdirSync(join(configDir, 'clis', file, '..'), { recursive: true });
        writeFileSync(join(configDir, 'clis', file), '// Local file');
      }
      // The previous release had other versions of these two files and no hackernews site.
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.version = '0.0.0';
      manifest.hashes[files.ejected] = manifest.hashes[files.onlyEjectedFile] = manifest.hashes[files.sharedHelper] = 'previous';
      manifest.files = manifest.files.filter((file: string) => !file.startsWith('hackernews/'));
      for (const file of Object.keys(manifest.hashes)) if (file.startsWith('hackernews/')) delete manifest.hashes[file];
      writeFileSync(manifestPath, JSON.stringify(manifest).slice(0, truncated ? 100 : undefined));

      sync();
      expect(present()).toEqual(expected);
      // `adapter eject` refuses a site whose folder exists, even an empty one.
      expect(existsSync(join(configDir, 'clis', 'v2ex'))).toBe(expected.includes('onlyEjectedFile'));
      expect(JSON.parse(readFileSync(manifestPath, 'utf8')).version).not.toBe('0.0.0');
    } finally {
      rmSync(upgradeHome, { recursive: true, force: true });
    }
  });

  it('rejects representative removed or legacy commands with exit code 2', async () => {
    const samples = ['cursor', 'external', 'legacy-cli', 'legacy-app', 'legacy-plugin', 'sitemap', 'plugin'];
    const results = await Promise.all(samples.map((name) => runCli([name], { env })));
    for (const result of results) {
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout).ok).toBe(false);
    }
  });
});

describe('linked user adapters E2E', () => {
  it('discovers, runs, lists in adapter status, and safely resets junction/symlinked site directories', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opencli-linked-e2e-'));
    const home = join(root, 'home');
    const userClis = join(home, '.opencli', 'clis');
    const externalSite = join(root, 'external-drive', 'linked-demo');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const env = { HOME: home, USERPROFILE: home, CI: '1' };

    try {
      mkdirSync(userClis, { recursive: true });
      mkdirSync(externalSite, { recursive: true });
      const cjsPkgDir = join(externalSite, 'node_modules', 'linked-cjs-dep');
      mkdirSync(cjsPkgDir, { recursive: true });
      writeFileSync(join(cjsPkgDir, 'package.json'), JSON.stringify({ name: 'linked-cjs-dep', main: 'index.js' }));
      writeFileSync(join(cjsPkgDir, 'index.js'), 'module.exports = { depValue: 99 };\n');
      writeFileSync(join(externalSite, 'cjs-helper.js'), 'module.exports = { localCjs: 7 };\n');
      writeFileSync(
        join(externalSite, 'helper.js'),
        "import { CommandExecutionError } from '@jackwener/opencli/errors';\nexport const errName = new CommandExecutionError('linked').name;\n",
      );
      writeFileSync(
        join(externalSite, 'hello.js'),
        "import { cli, Strategy } from '@jackwener/opencli/registry';\n"
        + "import { errName } from './helper.js';\n"
        + "import cjsHelper from './cjs-helper.js';\n"
        + "import cjsDep from 'linked-cjs-dep';\n"
        + "cli({ site: 'linked-demo', name: 'hello', access: 'read', description: 'linked demo command', strategy: Strategy.PUBLIC, browser: false, func: async () => [{ ok: true, errName, localCjs: cjsHelper.localCjs, depValue: cjsDep.depValue }] });\n",
      );
      symlinkSync(externalSite, join(userClis, 'linked-demo'), linkType);
      symlinkSync(join(root, 'missing-target'), join(userClis, 'broken-demo'), linkType);

      const listed = await runCli(['list', '--site', 'linked-demo'], { env });
      expect(listed.code).toBe(0);
      expect(parseJsonOutput(listed.stdout).commands).toEqual([
        { command: 'linked-demo hello', description: 'linked demo command', access: 'read' },
      ]);

      const executed = await runCli(['linked-demo', 'hello'], { env });
      expect(executed.code).toBe(0);
      expect(parseJsonOutput(executed.stdout)).toEqual([
        { ok: true, errName: 'CommandExecutionError', localCjs: 7, depValue: 99 },
      ]);

      const status = await runCli(['adapter', 'status'], { env });
      expect(status.code).toBe(0);
      expect(parseJsonOutput(status.stdout).overrides).toEqual([
        { site: 'linked-demo', kind: 'custom' },
      ]);

      // Must not inject @jackwener/opencli into the external target's node_modules.
      expect(existsSync(join(externalSite, 'node_modules', '@jackwener'))).toBe(false);
      expect(readdirSync(externalSite).sort()).toEqual(['cjs-helper.js', 'hello.js', 'helper.js', 'node_modules']);

      // fetch-adapters upgrade sync must not crash on broken links or delete files inside linked sites.
      writeFileSync(join(home, '.opencli', 'adapter-manifest.json'), JSON.stringify({
        version: '0.0.0', files: [], hashes: {},
      }));
      execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/fetch-adapters.js', import.meta.url))], {
        env: { ...process.env, ...env, CI: '', CONTINUOUS_INTEGRATION: '', OPENCLI_FETCH: '1' },
      });
      expect(readdirSync(externalSite).sort()).toEqual(['cjs-helper.js', 'hello.js', 'helper.js', 'node_modules']);

      const reset = await runCli(['adapter', 'reset', 'linked-demo'], { env });
      expect(reset.code).toBe(0);
      expect(parseJsonOutput(reset.stdout)).toMatchObject({ site: 'linked-demo', reset: true, official: false });
      expect(lstatSync(join(userClis, 'linked-demo'), { throwIfNoEntry: false })).toBeUndefined();
      // Removing the link must preserve files in the external target directory.
      expect(readdirSync(externalSite).sort()).toEqual(['cjs-helper.js', 'hello.js', 'helper.js', 'node_modules']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('disable built-in adapters E2E (#1423)', () => {
  it.concurrent('disables all built-in adapters via OPENCLI_DISABLE_BUILTINS=1 while preserving user adapters', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opencli-disable-builtins-'));
    const home = join(root, 'home');
    const userClis = join(home, '.opencli', 'clis', 'custom-only');
    const env = { HOME: home, USERPROFILE: home, OPENCLI_CONFIG_DIR: join(home, '.opencli'), OPENCLI_DISABLE_BUILTINS: '1' };

    try {
      mkdirSync(userClis, { recursive: true });
      writeFileSync(
        join(userClis, 'ping.js'),
        "import { cli, Strategy } from '@jackwener/opencli/registry';\n"
        + "cli({ site: 'custom-only', name: 'ping', access: 'read', description: 'custom adapter', strategy: Strategy.PUBLIC, browser: false, func: async () => [{ ok: true }] });\n",
      );

      const [customListed, builtinListed, comp] = await Promise.all([
        runCli(['list', '--site', 'custom-only'], { env }),
        runCli(['list', '--site', 'hackernews'], { env }),
        runCli(['--get-completions'], { env }),
      ]);
      expect(customListed.code).toBe(0);
      expect(parseJsonOutput(customListed.stdout).commands).toEqual([
        { command: 'custom-only ping', description: 'custom adapter', access: 'read' },
      ]);
      expect(builtinListed.code).toBe(0);
      expect(parseJsonOutput(builtinListed.stdout).commands).toEqual([]);
      expect(comp.code).toBe(0);
      const candidates = comp.stdout.trim().split('\n');
      expect(candidates).toContain('custom-only');
      expect(candidates).not.toContain('hackernews');
      expect(candidates).not.toContain('twitter');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent('respects literal option names and rejects empty numbers in a local command', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opencli-local-args-'));
    const env = { OPENCLI_CONFIG_DIR: root, OPENCLI_DISABLE_BUILTINS: '1' };
    try {
      const site = join(root, 'clis', 'sample');
      mkdirSync(site, { recursive: true });
      writeFileSync(join(site, 'show.js'), `
        import { cli } from '@jackwener/opencli/registry';
        cli({ site: 'sample', name: 'show', access: 'read', browser: false,
          args: [{ name: 'id', positional: true, required: true }, { name: 'text', positional: true },
                 { name: 'limit', type: 'int', short: 'l', default: 20 }],
          func: async ({ id, text, limit }) => ({ id, text, limit }) });
      `);
      const [missingShort, missingLong, result] = await Promise.all([
        runCli(['sample', 'show', 'id', '-l'], { env }),
        runCli(['sample', 'show', 'id', '--limit'], { env }),
        runCli(['sample', 'show', '-id', '-l10', '--', '--get-completions'], { env }),
      ]);
      for (const missing of [missingShort, missingLong]) {
        expect(missing.code).toBe(2);
        expect(JSON.parse(missing.stdout).error.code).toBe('ARGUMENT');
      }
      expect(parseJsonOutput(result.stdout)).toEqual({ id: '-id', text: '--get-completions', limit: 10 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent('completes only live aliases after a local manifest overrides a built-in command', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opencli-override-completion-'));
    const env = { HOME: root, USERPROFILE: root, OPENCLI_CONFIG_DIR: root };
    try {
      mkdirSync(join(root, 'clis', 'autohome'), { recursive: true });
      const local = { site: 'autohome', name: 'brand', aliases: ['mine'], access: 'read', browser: false, modulePath: 'autohome/brand.js' };
      writeFileSync(join(root, 'cli-manifest.json'), JSON.stringify([local]));
      const names = async () => {
        const result = await runCli(['--get-completions', 'autohome', '--cursor', '2'], { env });
        expect(result.code).toBe(0);
        return result.stdout.trim().split('\n');
      };
      const replaced = await names();
      expect(replaced).toContain('mine');
      expect(replaced).not.toContain('series');
      writeFileSync(join(root, 'cli-manifest.json'), JSON.stringify([local, { ...local, name: 'bad', access: 'unrecognized' }]));
      const restored = await names();
      expect(restored).toContain('series');
      expect(restored).not.toContain('mine');
      expect(restored).not.toContain('bad');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent('honors config.json disabledSites for built-ins while allowing user overrides of the same site', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opencli-disabled-sites-e2e-'));
    const home = join(root, 'home');
    const configDir = join(home, '.opencli');
    const userHnDir = join(configDir, 'clis', 'hackernews');
    const env = { HOME: home, USERPROFILE: home, OPENCLI_CONFIG_DIR: configDir };

    try {
      mkdirSync(userHnDir, { recursive: true });
      writeFileSync(
        join(configDir, 'config.json'),
        JSON.stringify({ disabledSites: ['hackernews', 'arxiv'] }),
      );
      writeFileSync(
        join(userHnDir, 'custom.js'),
        "import { cli, Strategy } from '@jackwener/opencli/registry';\n"
        + "cli({ site: 'hackernews', name: 'custom', access: 'read', description: 'user override', strategy: Strategy.PUBLIC, browser: false, func: async () => [{ source: 'user' }] });\n",
      );

      const [arxivListed, hnListed, executed, comp, local] = await Promise.all([
        runCli(['list', '--site', 'arxiv'], { env }),
        runCli(['list', '--site', 'hackernews'], { env }),
        runCli(['hackernews', 'custom'], { env }),
        runCli(['--get-completions'], { env }),
        runCli(['--get-completions', 'hackernews', '--cursor', '2'], { env }),
      ]);
      expect(arxivListed.code).toBe(0);
      expect(parseJsonOutput(arxivListed.stdout).commands).toEqual([]);
      expect(hnListed.code).toBe(0);
      expect(parseJsonOutput(hnListed.stdout).commands).toEqual([
        { command: 'hackernews custom', description: 'user override', access: 'read' },
      ]);
      expect(executed.code).toBe(0);
      expect(parseJsonOutput(executed.stdout)).toEqual([{ source: 'user' }]);
      expect(comp.code).toBe(0);
      expect(comp.stdout.trim().split('\n')).not.toContain('arxiv');
      expect(local.stdout.trim().split('\n')).toEqual(['custom']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.concurrent('fails fast with a structured CONFIG error envelope when config.json is invalid', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opencli-bad-config-e2e-'));
    const home = join(root, 'home');
    const configDir = join(home, '.opencli');
    const env = { HOME: home, USERPROFILE: home, OPENCLI_CONFIG_DIR: configDir };

    try {
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'config.json'), JSON.stringify({ disableBuiltins: 'not-a-bool' }));

      const [res, ver] = await Promise.all([
        runCli(['list'], { env }),
        runCli(['--version'], { env }),
      ]);
      expect(res.code).not.toBe(0);
      const err = parseJsonOutput(res.stdout);
      expect(err.ok).toBe(false);
      expect(err.error.code).toBe('CONFIG');
      expect(err.error.message).toContain('disableBuiltins');
      expect(res.code).toBe(78);
      expect(ver.code).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
