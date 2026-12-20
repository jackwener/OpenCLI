import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { discoverClis, discoverCliRoot, discoverPlugins, ensureUserCliCompatShims, ensureUserAdapters, PLUGINS_DIR } from './discovery.js';
import { executeCommand } from './execution.js';
import { getRegistry, cli, Strategy } from './registry.js';
import { clearAllHooks, onAfterExecute } from './hooks.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; writes: string[] }> {
  const writes: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  });
  try {
    return { result: await fn(), writes };
  } finally {
    stderr.mockRestore();
  }
}

describe('discoverClis', () => {
  it('handles non-existent directories gracefully', async () => {
    // Should not throw for missing directories
    await expect(discoverClis(path.join(os.tmpdir(), 'nonexistent-opencli-test-dir'))).resolves.not.toThrow();
  });

  it('imports only CLI command modules during filesystem discovery', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-discovery-'));
    const siteDir = path.join(tempRoot, 'temp-site');
    const helperPath = path.join(siteDir, 'helper.js');
    const commandPath = path.join(siteDir, 'hello.js');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(helperPath, `
globalThis.__opencli_helper_loaded__ = true;
export const helper = true;
`);
      await fs.promises.writeFile(commandPath, `
import { cli, Strategy } from '${pathToFileURL(path.join(process.cwd(), 'src', 'registry.ts')).href}';
cli({
  site: 'temp-site',
  name: 'hello', access: 'read',
  description: 'hello command',
  strategy: Strategy.PUBLIC,
  browser: false,
  func: async () => [{ ok: true }],
});
`);

      delete (globalThis as { __opencli_helper_loaded__?: unknown }).__opencli_helper_loaded__;
      await discoverClis(tempRoot);

      expect((globalThis as { __opencli_helper_loaded__?: unknown }).__opencli_helper_loaded__).toBeUndefined();
      expect(getRegistry().get('temp-site/hello')).toBeDefined();
    } finally {
      delete (globalThis as { __opencli_helper_loaded__?: unknown }).__opencli_helper_loaded__;
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('warns once per site directory that holds skipped yaml adapters', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-skip-'));
    const siteDir = path.join(tempRoot, 'yaml-site');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(path.join(siteDir, 'one.yaml'), 'name: one\ndescription: one command\nbrowser: false\n');
      await fs.promises.writeFile(path.join(siteDir, 'two.yml'), 'name: two\ndescription: two command\nbrowser: false\n');

      const { writes } = await captureStderr(() => discoverClis(tempRoot));

      const warnings = writes.filter((line) => line.includes('YAML adapter'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Ignoring 2 YAML adapters');
      expect(warnings[0]).toContain('site yaml-site');
      expect(warnings[0]).toContain('one.yaml, two.yml');
      expect(warnings[0]).toContain('cli() API');
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('stays silent for a yaml adapter that already has a .js replacement beside it', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-migrated-'));
    const siteDir = path.join(tempRoot, 'migrated-site');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(path.join(siteDir, 'done.yaml'), 'name: done\ndescription: migrated command\nbrowser: false\n');
      await fs.promises.writeFile(path.join(siteDir, 'done.js'), `
import { cli, Strategy } from '${pathToFileURL(path.join(process.cwd(), 'src', 'registry.ts')).href}';
cli({
  site: 'migrated-site',
  name: 'done', access: 'read',
  description: 'migrated command',
  strategy: Strategy.PUBLIC,
  browser: false,
  func: async () => [{ ok: true }],
});
`);
      await fs.promises.writeFile(path.join(siteDir, 'pending.yml'), 'name: pending\ndescription: pending command\nbrowser: false\n');

      const { writes } = await captureStderr(() => discoverClis(tempRoot));

      const warnings = writes.filter((line) => line.includes('YAML adapter'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('Ignoring 1 YAML adapter ');
      expect(warnings[0]).toContain('pending.yml');
      expect(warnings[0]).not.toContain('done.yaml');
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('warns when the same-basename js replacement is not a CLI module', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-bad-js-'));
    const siteDir = path.join(tempRoot, 'bad-replacement-site');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(path.join(siteDir, 'ghost.yaml'), 'name: ghost\ndescription: ghost command\nbrowser: false\n');
      await fs.promises.writeFile(path.join(siteDir, 'ghost.js'), 'export const helper = true;\n');

      const { writes } = await captureStderr(() => discoverClis(tempRoot));

      const warnings = writes.filter((line) => line.includes('YAML adapter'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('ghost.yaml');
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('warns when the same-basename js replacement is not loadable', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-broken-js-'));
    const siteDir = path.join(tempRoot, 'broken-replacement-site');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(path.join(siteDir, 'broken.yaml'), 'name: broken\ndescription: broken command\nbrowser: false\n');
      await fs.promises.writeFile(path.join(siteDir, 'broken.js'), `
import { cli } from '${pathToFileURL(path.join(process.cwd(), 'src', 'registry.ts')).href}';
cli({
`);

      const { writes } = await captureStderr(() => discoverClis(tempRoot));

      const warnings = writes.filter((line) => line.includes('YAML adapter'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('broken.yaml');
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('warns during valid-manifest fast path when yaml adapters are skipped', async () => {
    const tempBuildRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-manifest-'));
    const distDir = path.join(tempBuildRoot, 'dist');
    const siteDir = path.join(distDir, 'manifest-site');
    const manifestPath = path.join(tempBuildRoot, 'cli-manifest.json');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(manifestPath, '[]\n');
      await fs.promises.writeFile(path.join(siteDir, 'lost.yaml'), 'name: lost\ndescription: lost command\nbrowser: false\n');

      const { writes } = await captureStderr(() => discoverClis(distDir));

      const warnings = writes.filter((line) => line.includes('YAML adapter'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('site manifest-site');
      expect(warnings[0]).toContain('lost.yaml');
    } finally {
      await fs.promises.rm(tempBuildRoot, { recursive: true, force: true });
    }
  });

  it('trusts a same-basename js replacement only when it is present in the valid manifest', async () => {
    const tempBuildRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-manifest-replacement-'));
    const distDir = path.join(tempBuildRoot, 'dist');
    const siteDir = path.join(distDir, 'manifest-replacement-site');
    const manifestPath = path.join(tempBuildRoot, 'cli-manifest.json');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(path.join(siteDir, 'done.yaml'), 'name: done\ndescription: done command\nbrowser: false\n');
      await fs.promises.writeFile(path.join(siteDir, 'done.js'), 'export const helper = true;\n');
      await fs.promises.writeFile(path.join(siteDir, 'ghost.yaml'), 'name: ghost\ndescription: ghost command\nbrowser: false\n');
      await fs.promises.writeFile(path.join(siteDir, 'ghost.js'), 'export const helper = true;\n');
      await fs.promises.writeFile(manifestPath, `${JSON.stringify([{
        site: 'manifest-replacement-site',
        name: 'done',
        access: 'read',
        browser: false,
        modulePath: 'manifest-replacement-site/done.js',
        sourceFile: 'manifest-replacement-site/done.js',
      }])}\n`);

      const { writes } = await captureStderr(() => discoverClis(distDir));

      const warnings = writes.filter((line) => line.includes('YAML adapter'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('ghost.yaml');
      expect(warnings[0]).not.toContain('done.yaml');
    } finally {
      await fs.promises.rm(tempBuildRoot, { recursive: true, force: true });
    }
  });

  it('does not repeat the same yaml warning across repeated discovery calls', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-repeat-'));
    const siteDir = path.join(tempRoot, 'repeat-site');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(path.join(siteDir, 'once.yaml'), 'name: once\ndescription: once command\nbrowser: false\n');

      const { writes } = await captureStderr(async () => {
        await discoverClis(tempRoot);
        await discoverClis(tempRoot);
      });

      expect(writes.filter((line) => line.includes('YAML adapter'))).toHaveLength(1);
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('still warns for a newly added skipped yaml adapter after an earlier discovery call', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-repeat-new-'));
    const siteDir = path.join(tempRoot, 'repeat-new-site');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(path.join(siteDir, 'first.yaml'), 'name: first\ndescription: first command\nbrowser: false\n');

      const first = await captureStderr(() => discoverClis(tempRoot));
      await fs.promises.writeFile(path.join(siteDir, 'second.yml'), 'name: second\ndescription: second command\nbrowser: false\n');
      const second = await captureStderr(() => discoverClis(tempRoot));

      expect(first.writes.filter((line) => line.includes('YAML adapter'))).toHaveLength(1);
      const secondWarnings = second.writes.filter((line) => line.includes('YAML adapter'));
      expect(secondWarnings).toHaveLength(1);
      expect(secondWarnings[0]).toContain('second.yml');
      expect(secondWarnings[0]).not.toContain('first.yaml');
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('stays silent for a site directory with no yaml adapters', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-yaml-none-'));
    const siteDir = path.join(tempRoot, 'js-only-site');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(path.join(siteDir, 'notes.md'), '# notes\n');

      const { writes } = await captureStderr(() => discoverClis(tempRoot));

      expect(writes.filter((line) => line.includes('YAML adapter'))).toEqual([]);
    } finally {
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  describe('lazy user adapter revisions', () => {
    const command = { site: 'local-demo', name: 'read', access: 'read', browser: false, args: [] };
    const key = 'local-demo/read';
    const lookup = () => getRegistry().get(key)!;
    let root: string;
    let file: string;
    function replace(revision: number, fields = '', after = '', time = revision) {
      fs.writeFileSync(file + '.new', `
import { cli } from '${pathToFileURL(path.resolve('src/registry.ts')).href}';
cli({ ...${JSON.stringify(command)}, func: async () => ${revision}, ${fields} });
${after}
`);
      fs.utimesSync(file + '.new', 1_700_000_000, 1_700_000_000 + time);
      fs.renameSync(file + '.new', file);
    }

    beforeEach(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-lazy-user-'));
      const clis = path.join(root, 'clis');
      file = path.join(clis, 'local-demo', 'read.js');
      vi.stubEnv('OPENCLI_CONFIG_DIR', root);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(path.join(root, 'cli-manifest.json'), JSON.stringify([
        { ...command, modulePath: 'local-demo/read.js' },
      ]));
      replace(1);
      await discoverClis(clis);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      getRegistry().delete(key);
      getRegistry().delete('local-demo/other');
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('reloads edits through both the manifest and subsequent registry lookups', async () => {
      const lazy = lookup();
      expect(await executeCommand(lazy, {})).toBe(1);
      replace(2);
      expect(await executeCommand(lookup(), {})).toBe(2);
      fs.unlinkSync(file);
      await expect(executeCommand(lazy, {})).rejects.toMatchObject({ code: 'ADAPTER_LOAD' });
      replace(3);
      expect(await executeCommand(lazy, {})).toBe(3);
    });

    it('detects an atomic replacement with the same length and mtime', async () => {
      const lazy = lookup();
      expect(await executeCommand(lazy, {})).toBe(1);
      replace(2, '', '', 1);
      expect(await executeCommand(lazy, {})).toBe(2);
    });

    it.each(["name: 'other'", "access: 'write'"])('rejects a changed dispatch contract (%s)', async fields => {
      const lazy = lookup();
      expect(await executeCommand(lazy, {})).toBe(1);
      replace(2, fields);
      await expect(executeCommand(lazy, {})).rejects.toMatchObject({ code: 'ADAPTER_LOAD' });
      expect(getRegistry().has('local-demo/other')).toBe(false);
    });

    it('never exposes registrations from a failed import', async () => {
      replace(2, '', 'throw new Error("incomplete registration");');
      await expect(executeCommand(lookup(), {})).rejects.toMatchObject({ code: 'ADAPTER_LOAD' });
      replace(3);
      expect(await executeCommand(lookup(), {})).toBe(3);
    });

    it('runs the revision-specific validator before calling its handler', async () => {
      replace(2, 'validateArgs: () => { throw new Error("invalid local input"); }');
      await expect(executeCommand(lookup(), {})).rejects.toThrow('invalid local input');
    });
  });

  it('falls back to filesystem discovery when the manifest is invalid', async () => {
    const tempBuildRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-manifest-fallback-'));
    const distDir = path.join(tempBuildRoot, 'dist');
    const siteDir = path.join(distDir, 'fallback-site');
    const commandPath = path.join(siteDir, 'hello.js');
    const manifestPath = path.join(tempBuildRoot, 'cli-manifest.json');

    try {
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(manifestPath, '{ invalid json');
      await fs.promises.writeFile(commandPath, `
import { cli, Strategy } from '${pathToFileURL(path.join(process.cwd(), 'src', 'registry.ts')).href}';
cli({
  site: 'fallback-site',
  name: 'hello', access: 'read',
  description: 'hello command',
  strategy: Strategy.PUBLIC,
  browser: false,
  func: async () => [{ ok: true }],
});
`);

      await discoverClis(distDir);

      expect(getRegistry().get('fallback-site/hello')).toBeDefined();
    } finally {
      await fs.promises.rm(tempBuildRoot, { recursive: true, force: true });
    }
  });

  it('loads user CLI modules via package exports symlink', async () => {
    const tempOpencliRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-user-clis-'));
    const userClisDir = path.join(tempOpencliRoot, 'clis');
    const siteDir = path.join(userClisDir, 'legacy-site');
    const commandPath = path.join(siteDir, 'hello.js');

    try {
      await ensureUserCliCompatShims(tempOpencliRoot);
      await fs.promises.mkdir(siteDir, { recursive: true });
      await fs.promises.writeFile(commandPath, `
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { htmlToMarkdown } from '@jackwener/opencli/utils';

cli({
  site: 'legacy-site',
  name: 'hello', access: 'read',
  description: 'hello command',
  strategy: Strategy.PUBLIC,
  browser: false,
  func: async () => [{ ok: true, errorName: new CommandExecutionError('boom').name, markdown: htmlToMarkdown('<p>hello</p>') }],
});
`);

      await discoverClis(userClisDir);

      const cmd = getRegistry().get('legacy-site/hello');
      expect(cmd).toBeDefined();
      await expect(executeCommand(cmd!, {})).resolves.toEqual([{ ok: true, errorName: 'CommandExecutionError', markdown: 'hello' }]);
    } finally {
      await fs.promises.rm(tempOpencliRoot, { recursive: true, force: true });
    }
  });

  it('discovers and loads adapters from directory junctions and symlinks pointing outside ~/.opencli', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-linked-clis-'));
    const tempOpencliRoot = path.join(tempRoot, 'home-opencli');
    const userClisDir = path.join(tempOpencliRoot, 'clis');
    const externalSiteDir = path.join(tempRoot, 'external-adapters', 'linked-demo');
    const linkedSiteDir = path.join(userClisDir, 'linked-demo');
    const brokenLinkDir = path.join(userClisDir, 'broken-site');
    const dirLinkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir';

    try {
      await ensureUserCliCompatShims(tempOpencliRoot);
      await fs.promises.mkdir(userClisDir, { recursive: true });
      await fs.promises.mkdir(externalSiteDir, { recursive: true });
      await fs.promises.writeFile(path.join(externalSiteDir, 'helper.js'), `
export const helperTag = 'linked-helper';
`);
      await fs.promises.writeFile(path.join(externalSiteDir, 'hello.js'), `
import { cli, Strategy } from '@jackwener/opencli/registry';
import { helperTag } from './helper.js';

cli({
  site: 'linked-demo',
  name: 'hello',
  access: 'read',
  description: 'linked demo command',
  strategy: Strategy.PUBLIC,
  browser: false,
  func: async () => [{ ok: true, helperTag }],
});
`);
      await fs.promises.writeFile(
        path.join(externalSiteDir, 'legacy.yaml'),
        'name: legacy\ndescription: legacy yaml command\nbrowser: false\n',
      );
      await fs.promises.symlink(externalSiteDir, linkedSiteDir, dirLinkType);
      await fs.promises.symlink(path.join(tempRoot, 'missing-target'), brokenLinkDir, dirLinkType);

      const { writes } = await captureStderr(() => discoverClis(userClisDir));

      const cmd = getRegistry().get('linked-demo/hello');
      expect(cmd, writes.join('')).toBeDefined();
      await expect(executeCommand(cmd!, {})).resolves.toEqual([{ ok: true, helperTag: 'linked-helper' }]);
      expect(writes.some((line) => line.includes('YAML adapter') && line.includes('site linked-demo') && line.includes('legacy.yaml'))).toBe(true);
      // Must not pollute the external adapter directory with generated node_modules.
      expect(fs.existsSync(path.join(externalSiteDir, 'node_modules'))).toBe(false);
    } finally {
      getRegistry().delete('linked-demo/hello');
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('discovers adapters when the clis root itself is linked (including trailing separator) and skips broken/cyclic links', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-linked-root-'));
    const externalClisRoot = path.join(tempRoot, 'external-clis');
    const externalSiteDir = path.join(externalClisRoot, 'root-linked-site');
    const linkedClisRoot = path.join(tempRoot, 'home-opencli', 'clis');
    const dirLinkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir';

    try {
      await ensureUserCliCompatShims(path.join(tempRoot, 'home-opencli'));
      await fs.promises.mkdir(externalSiteDir, { recursive: true });
      await fs.promises.writeFile(path.join(externalSiteDir, 'ping.js'), `
import { cli, Strategy } from '@jackwener/opencli/registry';

cli({
  site: 'root-linked-site',
  name: 'ping',
  access: 'read',
  description: 'ping command',
  strategy: Strategy.PUBLIC,
  browser: false,
  func: async () => [{ pong: true }],
});
`);
      // A directory junction named *.js inside a site directory must be skipped cleanly.
      const subTarget = path.join(tempRoot, 'subdir');
      await fs.promises.mkdir(subTarget, { recursive: true });
      await fs.promises.symlink(subTarget, path.join(externalSiteDir, 'dir-as-js.js'), dirLinkType);
      // A self-referencing directory link (ELOOP / loop) in clis root must not crash discovery.
      const loopLink = path.join(externalClisRoot, 'loop-site');
      await fs.promises.symlink(loopLink, loopLink, dirLinkType);

      await fs.promises.symlink(externalClisRoot, linkedClisRoot, dirLinkType);

      await expect(discoverClis(`${linkedClisRoot}${path.sep}`)).resolves.not.toThrow();

      const cmd = getRegistry().get('root-linked-site/ping');
      expect(cmd).toBeDefined();
      await expect(executeCommand(cmd!, {})).resolves.toEqual([{ pong: true }]);
    } finally {
      getRegistry().delete('root-linked-site/ping');
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it.each([
    { access: 'bad' }, { args: [{ name: 'limit', short: 'h' }] }, { name: null }, { modulePath: '' },
  ])('discards every registration from a rejected manifest, including alias edits (%j)', async invalid => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-rejected-source-'));
    const dir = path.join(root, 'clis');
    fs.mkdirSync(dir);
    const original = cli({ site: 'manifest-fallback', name: 'item', aliases: ['detail'], access: 'read', browser: false });
    const entry = { site: original.site, access: 'read', browser: false, modulePath: 'item.js' };
    try {
      fs.writeFileSync(path.join(root, 'cli-manifest.json'), JSON.stringify([
        { ...entry, name: 'detail', aliases: ['partial'] },
        { ...entry, name: 'other', ...invalid },
      ]));
      const { writes } = await captureStderr(() => discoverCliRoot(dir));
      expect(getRegistry().get('manifest-fallback/detail')).toBe(original);
      expect(original.aliases).toEqual(['detail']);
      expect(getRegistry().has('manifest-fallback/partial')).toBe(false);
      expect(writes.join('')).toContain('Failed to load manifest');
    } finally {
      for (const k of getRegistry().keys()) if (k.startsWith('manifest-fallback/')) getRegistry().delete(k);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips disabledSites on both manifest fast-path and filesystem fallback (#1423)', async () => {
    const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-disabled-sites-'));
    const manifestRoot = path.join(tempRoot, 'with-manifest');
    const manifestClis = path.join(manifestRoot, 'clis');
    const fsClis = path.join(tempRoot, 'fs-only');
    try {
      // 1. Manifest fast-path
      await fs.promises.mkdir(path.join(manifestClis, 'kept-site'), { recursive: true });
      await fs.promises.mkdir(path.join(manifestClis, 'blocked-site'), { recursive: true });
      await fs.promises.writeFile(
        path.join(manifestRoot, 'cli-manifest.json'),
        JSON.stringify([
          { site: 'kept-site', name: 'ping', access: 'read', description: 'kept', strategy: 'PUBLIC', browser: false, args: [], modulePath: 'kept-site/ping.js' },
          { site: 'blocked-site', name: 'ping', access: 'read', description: 'blocked', strategy: 'PUBLIC', browser: false, args: [], modulePath: 'blocked-site/ping.js' },
        ]),
        'utf-8',
      );
      await discoverCliRoot(manifestClis, new Set(['blocked-site']));
      expect(getRegistry().has('kept-site/ping')).toBe(true);
      expect(getRegistry().has('blocked-site/ping')).toBe(false);

      // 2. Filesystem fallback (blocked module must not even be imported)
      await fs.promises.mkdir(path.join(fsClis, 'fs-kept'), { recursive: true });
      await fs.promises.mkdir(path.join(fsClis, 'fs-blocked'), { recursive: true });
      await fs.promises.writeFile(
        path.join(fsClis, 'fs-kept', 'hello.js'),
        `import { cli, Strategy } from '${pathToFileURL(path.resolve('src/registry-api.ts')).href}';\ncli({ site: 'fs-kept', name: 'hello', access: 'read', strategy: Strategy.PUBLIC, browser: false, func: async () => [{ ok: true }] });\n`,
      );
      await fs.promises.writeFile(
        path.join(fsClis, 'fs-blocked', 'boom.js'),
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(path.join(tempRoot, 'imported'))}, 'yes');\n`,
      );
      await discoverCliRoot(fsClis, new Set(['fs-blocked']));
      expect(getRegistry().has('fs-kept/hello')).toBe(true);
      expect(fs.existsSync(path.join(tempRoot, 'imported'))).toBe(false);
    } finally {
      getRegistry().delete('kept-site/ping');
      getRegistry().delete('blocked-site/ping');
      getRegistry().delete('fs-kept/hello');
      getRegistry().delete('fs-blocked/boom');
      await fs.promises.rm(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('ensureUserAdapters', () => {
  it('creates user clis directory without triggering full copy', async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-ensure-'));
    const clisDir = path.join(tempDir, 'clis');
    try {
      // Patch USER_CLIS_DIR is not easy, so we test the function behavior indirectly:
      // ensureUserAdapters should not throw and should be very fast (no fetch script)
      const start = Date.now();
      await ensureUserAdapters();
      const elapsed = Date.now() - start;
      // Should complete quickly (< 1s) since it only creates a directory
      expect(elapsed).toBeLessThan(1000);
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('discoverClis handles empty user directory gracefully', async () => {
    const emptyDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-empty-'));
    try {
      // Should not throw for an empty directory (no adapters to discover)
      await expect(discoverClis(emptyDir)).resolves.not.toThrow();
    } finally {
      await fs.promises.rm(emptyDir, { recursive: true, force: true });
    }
  });
});

describe('discoverPlugins', () => {
  const testPluginDir = path.join(PLUGINS_DIR, '__test-plugin__');
  const yamlPath = path.join(testPluginDir, 'greeting.yaml');
  const symlinkTargetDir = path.join(os.tmpdir(), '__test-plugin-symlink-target__');
  const symlinkPluginDir = path.join(PLUGINS_DIR, '__test-plugin-symlink__');
  const brokenSymlinkDir = path.join(PLUGINS_DIR, '__test-plugin-broken__');
  const dirSymlinkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir';

  afterEach(async () => {
    try { await fs.promises.rm(testPluginDir, { recursive: true }); } catch {}
    try { await fs.promises.rm(symlinkPluginDir, { recursive: true, force: true }); } catch {}
    try { await fs.promises.rm(symlinkTargetDir, { recursive: true, force: true }); } catch {}
    try { await fs.promises.rm(brokenSymlinkDir, { recursive: true, force: true }); } catch {}
  });

  it('ignores YAML files in plugin directories (YAML format removed)', async () => {
    await fs.promises.mkdir(testPluginDir, { recursive: true });
    await fs.promises.writeFile(yamlPath, `
site: __test-plugin__
name: greeting
description: Test plugin greeting
strategy: public
browser: false
`);
    await fs.promises.writeFile(path.join(testPluginDir, 'config.yaml'), `
name: config
version: 1
`);
    await fs.promises.writeFile(path.join(testPluginDir, 'data.yml'), `
- just
- data
`);

    const { writes } = await captureStderr(() => discoverPlugins());

    const registry = getRegistry();
    const cmd = registry.get('__test-plugin__/greeting');
    expect(cmd).toBeUndefined();
    const warnings = writes.filter((line) => line.includes('YAML adapter') && line.includes('plugin __test-plugin__'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('greeting.yaml');
    expect(warnings[0]).not.toContain('config.yaml');
    expect(warnings[0]).not.toContain('data.yml');
  });

  it('handles non-existent plugins directory gracefully', async () => {
    // discoverPlugins should not throw if ~/.opencli/plugins/ does not exist
    await expect(discoverPlugins()).resolves.not.toThrow();
  });

  it('ignores YAML files in symlinked plugin directories (YAML format removed)', async () => {
    await fs.promises.mkdir(PLUGINS_DIR, { recursive: true });
    await fs.promises.mkdir(symlinkTargetDir, { recursive: true });
    await fs.promises.writeFile(path.join(symlinkTargetDir, 'hello.yaml'), `
site: __test-plugin-symlink__
name: hello
description: Test plugin greeting via symlink
strategy: public
browser: false
`);
    await fs.promises.symlink(symlinkTargetDir, symlinkPluginDir, dirSymlinkType);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await discoverPlugins();
    } finally {
      stderr.mockRestore();
    }

    const cmd = getRegistry().get('__test-plugin-symlink__/hello');
    expect(cmd).toBeUndefined();
  });

  it('skips broken plugin symlinks without throwing', async () => {
    await fs.promises.mkdir(PLUGINS_DIR, { recursive: true });
    await fs.promises.symlink(path.join(os.tmpdir(), '__missing-plugin-target__'), brokenSymlinkDir, dirSymlinkType);

    await expect(discoverPlugins()).resolves.not.toThrow();
    expect(getRegistry().get('__test-plugin-broken__/hello')).toBeUndefined();
  });

  it('repairs a managed monorepo root and skips unpublished plugin swaps', async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-discovery-'));
    vi.stubEnv('OPENCLI_CONFIG_DIR', config);
    try {
      const pluginRoot = path.join(config, 'plugins');
      const repo = path.join(config, 'monorepos', 'workspace');
      const sub = path.join(repo, 'packages', 'demo');
      const tmp = path.join(pluginRoot, '.demo.tmp-1-1234-abc');
      fs.mkdirSync(sub, { recursive: true });
      fs.mkdirSync(tmp, { recursive: true });
      fs.symlinkSync(sub, path.join(pluginRoot, 'demo'), process.platform === 'win32' ? 'junction' : 'dir');
      await discoverPlugins(pluginRoot);
      for (const dir of [repo, sub]) {
        expect(fs.realpathSync(path.join(dir, 'node_modules', '@jackwener', 'opencli'))).toBe(fs.realpathSync('.'));
      }
      expect(fs.existsSync(path.join(tmp, 'node_modules'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(config, { recursive: true, force: true });
    }
  });

  it('keeps existing user package metadata and linked dependency trees untouched', async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-user-shim-'));
    try {
      const shared = path.join(config, 'shared');
      const manifest = path.join(config, 'package.json');
      fs.mkdirSync(shared);
      fs.writeFileSync(manifest, '{"type":"module","private":true}');
      fs.symlinkSync(shared, path.join(config, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      await ensureUserCliCompatShims(config);
      expect(fs.readdirSync(shared)).toEqual([]);
      expect(JSON.parse(fs.readFileSync(manifest, 'utf8'))).toEqual({ type: 'module', private: true });
    } finally {
      fs.rmSync(config, { recursive: true, force: true });
    }
  });

  it('restores the host package link before loading a plugin', async () => {
    const pluginRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-plugin-runtime-'));
    const pluginDir = path.join(pluginRoot, 'peer-demo');
    const installedCopy = path.join(pluginDir, 'node_modules', '@jackwener', 'opencli');

    try {
      await fs.promises.mkdir(installedCopy, { recursive: true });
      await fs.promises.writeFile(path.join(installedCopy, 'package.json'), JSON.stringify({
        name: '@jackwener/opencli',
        version: '1.8.8',
      }));
      await fs.promises.writeFile(path.join(pluginDir, 'peer-demo.js'), `
import { cli, Strategy } from '@jackwener/opencli/registry';
cli({ site: 'peer-demo', name: 'host-link', description: 'host link test', strategy: Strategy.PUBLIC, browser: false, access: 'read', columns: [], func: async () => [] });
`);

      await discoverPlugins(pluginRoot);

      expect(fs.lstatSync(installedCopy).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(installedCopy)).toBe(fs.realpathSync(path.resolve('')));
      expect(getRegistry().get('peer-demo/host-link')).toBeDefined();
    } finally {
      await fs.promises.rm(pluginRoot, { recursive: true, force: true });
    }
  });

  it('skips a plugin removed after the root scan without recreating it or dropping its sibling', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-plugin-race-'));
    const gone = path.join(root, 'gone');
    const other = path.join(root, 'other');
    await fs.promises.mkdir(gone);
    await fs.promises.mkdir(other);
    await fs.promises.writeFile(path.join(other, 'hello.js'), `
import { cli } from '@jackwener/opencli/registry';
cli({ site: 'race-sibling', name: 'hello', description: 'Surviving plugin', access: 'read', browser: false, func: async () => [{ ok: true }] });
`);
    const read = fs.promises.readdir.bind(fs.promises);
    const scan = vi.spyOn(fs.promises, 'readdir').mockImplementationOnce(async (dir, options) => {
      const entries = await read(dir, options);
      await fs.promises.rmdir(gone);
      return entries;
    });
    try {
      await discoverPlugins(root);
      expect(fs.existsSync(gone)).toBe(false);
      expect(getRegistry().get('race-sibling/hello')).toBeDefined();
    } finally {
      scan.mockRestore();
      getRegistry().delete('race-sibling/hello');
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  it('skips plugins when the host package link cannot be created', async () => {
    const pluginRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-plugin-link-failure-'));
    const pluginDir = path.join(pluginRoot, 'peer-demo');

    try {
      await fs.promises.mkdir(pluginDir, { recursive: true });
      await fs.promises.writeFile(path.join(pluginDir, 'node_modules'), 'blocks directory creation');
      await fs.promises.writeFile(path.join(pluginDir, 'peer-demo.js'), `
import { cli, Strategy } from '@jackwener/opencli/registry';
cli({ site: 'peer-demo', name: 'link-failure', description: 'link failure test', strategy: Strategy.PUBLIC, browser: false, access: 'read', columns: [], func: async () => [] });
`);

      const { writes } = await captureStderr(() => discoverPlugins(pluginRoot));

      expect(getRegistry().get('peer-demo/link-failure')).toBeUndefined();
      expect(writes.join('')).toContain('Skipping plugin peer-demo because its host package could not be linked.');
    } finally {
      await fs.promises.rm(pluginRoot, { recursive: true, force: true });
    }
  });
});

describe('executeCommand', () => {
  beforeEach(() => {
    clearAllHooks();
    vi.unstubAllEnvs();
  });

  it('accepts kebab-case option names after Commander camelCases them', async () => {
    const cmd = cli({
      site: 'test-engine',
      name: 'kebab-arg-test', access: 'read',
      description: 'test command with kebab-case arg',
      browser: false,
      strategy: Strategy.PUBLIC,
      args: [
        { name: 'note-id', required: true, help: 'Note ID' },
      ],
      func: async (kwargs) => [{ noteId: kwargs['note-id'] }],
    });

    const result = await executeCommand(cmd, { 'note-id': 'abc123' });
    expect(result).toEqual([{ noteId: 'abc123' }]);
  });

  it('executes a command with func', async () => {
    const cmd = cli({
      site: 'test-engine',
      name: 'func-test', access: 'read',
      description: 'test command with func',
      browser: false,
      strategy: Strategy.PUBLIC,
      func: async (kwargs) => {
        return [{ title: kwargs.query ?? 'default' }];
      },
    });

    const result = await executeCommand(cmd, { query: 'hello' });
    expect(result).toEqual([{ title: 'hello' }]);
  });

  it('executes a command with pipeline', async () => {
    const cmd = cli({
      site: 'test-engine',
      name: 'pipe-test', access: 'read',
      description: 'test command with pipeline',
      browser: false,
      strategy: Strategy.PUBLIC,
      pipeline: [
        { evaluate: '() => [{ n: 1 }, { n: 2 }, { n: 3 }]' },
        { limit: '2' },
      ],
    });

    // Pipeline commands require page for evaluate step, so we'll test the error path
    await expect(executeCommand(cmd, {})).rejects.toThrow();
  });

  it('throws for command with no func or pipeline', async () => {
    const cmd = cli({
      site: 'test-engine',
      name: 'empty-test', access: 'read',
      description: 'empty command',
      browser: false,
    });

    await expect(executeCommand(cmd, {})).rejects.toThrow('has no func or pipeline');
  });

  it('passes debug flag to func', async () => {
    let receivedDebug = false;
    const cmd = cli({
      site: 'test-engine',
      name: 'debug-test', access: 'read',
      description: 'debug test',
      browser: false,
      func: async (_kwargs, debug) => {
        receivedDebug = debug ?? false;
        return [];
      },
    });

    await executeCommand(cmd, {}, true);
    expect(receivedDebug).toBe(true);
  });

  it('fires onAfterExecute even when command execution throws', async () => {
    const seen: Array<{ error?: unknown; finishedAt?: number }> = [];
    onAfterExecute((ctx) => {
      seen.push({ error: ctx.error, finishedAt: ctx.finishedAt });
    });

    const cmd = cli({
      site: 'test-engine',
      name: 'failing-test', access: 'read',
      description: 'failing command',
      browser: false,
      strategy: Strategy.PUBLIC,
      func: async () => {
        throw new Error('boom');
      },
    });

    await expect(executeCommand(cmd, {})).rejects.toThrow('boom');
    expect(seen).toHaveLength(1);
    expect(seen[0].error).toBeInstanceOf(Error);
    expect((seen[0].error as Error).message).toBe('boom');
    expect(typeof seen[0].finishedAt).toBe('number');
  });


});
