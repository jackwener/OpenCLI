/**
 * Tests for plugin management: install, uninstall, list, and lock file support.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import fsDefault from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDirLinkSync } from '../tests/helpers/fs-links.js';
import { PluginError } from './errors.js';
import type { LockEntry } from './plugin.js';

const testIsolation = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousConfigDir = process.env.OPENCLI_CONFIG_DIR;
  const tempDirectory = os.tmpdir();
  const isolatedRoot = fs.mkdtempSync(path.join(tempDirectory, 'opencli-plugin-test-'));
  const fakeHome = path.join(isolatedRoot, 'home');
  const fakeConfigDir = path.join(isolatedRoot, 'opencli-config');

  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeConfigDir, { recursive: true });
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.OPENCLI_CONFIG_DIR = fakeConfigDir;

  return {
    tempDirectory,
    isolatedRoot,
    fakeHome,
    fakeConfigDir,
    previousHome,
    previousUserProfile,
    previousConfigDir,
  };
});

afterAll(() => {
  try {
    const tempDirectory = path.resolve(testIsolation.tempDirectory);
    const isolatedRoot = path.resolve(testIsolation.isolatedRoot);
    const relative = path.relative(tempDirectory, isolatedRoot);
    const isOwnedChild = relative !== ''
      && relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative);

    if (!isOwnedChild) {
      throw new Error(`Refusing to remove isolation path outside ${tempDirectory}: ${isolatedRoot}`);
    }

    fs.rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } finally {
    if (testIsolation.previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = testIsolation.previousHome;
    if (testIsolation.previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = testIsolation.previousUserProfile;
    if (testIsolation.previousConfigDir === undefined) delete process.env.OPENCLI_CONFIG_DIR;
    else process.env.OPENCLI_CONFIG_DIR = testIsolation.previousConfigDir;
  }
});

const [{ PLUGINS_DIR }, pluginModule] = await Promise.all([
  import('./discovery.js'),
  import('./plugin.js'),
]);

const { mockExecFileSync, mockExecSync } = vi.hoisted(() => ({
  mockExecFileSync: vi.fn(),
  mockExecSync: vi.fn(),
}));

const {
  _getCommitHash,
  _installDependencies,
  _postInstallMonorepoLifecycle,
  installPlugin,
  listPlugins,
  _readLockFile,
  _readLockFileWithWriter,
  _resolveEsbuildBin,
  _resolveHostOpencliRoot,
  uninstallPlugin,
  updatePlugin,
  _parseSource,
  _updateAllPlugins,
  _validatePluginStructure,
  _writeLockFile,
  _writeLockFileWithFs,
  _isSymlinkSync,
  _getMonoreposDir,
  getLockFilePath,
  _installLocalPlugin,
  _isLocalPluginSource,
  _moveDir,
  _beginReplaceDir,
  _resolvePluginSource,
  _resolveStoredPluginSource,
  _toStoredPluginSource,
  _toLocalPluginSource,
} = pluginModule;

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === ''
    || (relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative));
}

function mockLstatErrorForPath(target: string, code: string) {
  const originalLstatSync = fsDefault.lstatSync;
  fsDefault.lstatSync = ((p: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (path.resolve(String(p)) === path.resolve(target)) {
      throw Object.assign(new Error(`${code}: mocked lstat failure`), { code, syscall: 'lstat' });
    }
    return originalLstatSync(p, options);
  }) as typeof fsDefault.lstatSync;
  syncBuiltinESMExports();

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    fsDefault.lstatSync = originalLstatSync;
    syncBuiltinESMExports();
  };
}

const isolatedConfigDir = path.resolve(testIsolation.fakeConfigDir);
if (path.resolve(os.homedir()) !== path.resolve(testIsolation.fakeHome)) {
  throw new Error(`os.homedir() escaped test isolation: ${os.homedir()}`);
}
if (!isWithin(isolatedConfigDir, PLUGINS_DIR)
  || !isWithin(isolatedConfigDir, getLockFilePath())
  || !isWithin(isolatedConfigDir, _getMonoreposDir())) {
  throw new Error('Plugin paths escaped test isolation');
}

describe('parseSource', () => {
  it('parses github:user/repo format', () => {
    const result = _parseSource('github:ByteYue/opencli-plugin-github-trending');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'https://github.com/ByteYue/opencli-plugin-github-trending.git',
      name: 'github-trending',
    });
  });

  it('parses https URL format', () => {
    const result = _parseSource('https://github.com/ByteYue/opencli-plugin-hot-digest');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'https://github.com/ByteYue/opencli-plugin-hot-digest.git',
      name: 'hot-digest',
    });
  });

  it('strips opencli-plugin- prefix from name', () => {
    const result = _parseSource('github:user/opencli-plugin-my-tool');
    expect(result!.name).toBe('my-tool');
  });

  it('keeps name without prefix', () => {
    const result = _parseSource('github:user/awesome-cli');
    expect(result!.name).toBe('awesome-cli');
  });

  it('returns null for invalid source', () => {
    expect(_parseSource('invalid')).toBeNull();
    expect(_parseSource('npm:some-package')).toBeNull();
  });

  it('parses file:// local plugin directories', () => {
    const localDir = path.join(os.tmpdir(), 'opencli-plugin-test');
    const fileUrl = pathToFileURL(localDir).href;
    const result = _parseSource(fileUrl);
    expect(result).toEqual({
      type: 'local',
      localPath: localDir,
      name: 'test',
    });
  });

  it('parses plain absolute local plugin directories', () => {
    const localDir = path.join(os.tmpdir(), 'my-plugin');
    const result = _parseSource(localDir);
    expect(result).toEqual({
      type: 'local',
      localPath: localDir,
      name: 'my-plugin',
    });
  });

  it('strips opencli-plugin- prefix for local paths', () => {
    const localDir = path.join(os.tmpdir(), 'opencli-plugin-foo');
    const result = _parseSource(localDir);
    expect(result!.name).toBe('foo');
  });

  // ── Generic git URL support ──
  it('parses ssh:// URLs', () => {
    const result = _parseSource('ssh://git@gitlab.com/team/opencli-plugin-tools.git');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'ssh://git@gitlab.com/team/opencli-plugin-tools.git',
      name: 'tools',
    });
  });

  it('parses ssh:// URLs without .git suffix', () => {
    const result = _parseSource('ssh://git@gitlab.com/team/my-plugin');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'ssh://git@gitlab.com/team/my-plugin',
      name: 'my-plugin',
    });
  });

  it('parses git@ SCP-style URLs', () => {
    const result = _parseSource('git@gitlab.com:team/my-plugin.git');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'git@gitlab.com:team/my-plugin.git',
      name: 'my-plugin',
    });
  });

  it('parses git@ SCP-style URLs and strips opencli-plugin- prefix', () => {
    const result = _parseSource('git@github.com:user/opencli-plugin-awesome.git');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'git@github.com:user/opencli-plugin-awesome.git',
      name: 'awesome',
    });
  });

  it('parses generic HTTPS git URLs (non-GitHub)', () => {
    const result = _parseSource('https://codehub.example.com/Team/App/opencli-plugins-app.git');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'https://codehub.example.com/Team/App/opencli-plugins-app.git',
      name: 'opencli-plugins-app',
    });
  });

  it('parses generic HTTPS git URLs without .git suffix', () => {
    const result = _parseSource('https://gitlab.example.com/org/my-plugin');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'https://gitlab.example.com/org/my-plugin.git',
      name: 'my-plugin',
    });
  });

  it('parses generic git URLs with fragment sub-plugin selectors', () => {
    const result = _parseSource('https://gitlab.example.com/org/opencli-plugins.git#analytics');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'https://gitlab.example.com/org/opencli-plugins.git',
      name: 'opencli-plugins',
      subPlugin: 'analytics',
    });
  });

  it('parses fragment sub-plugin selectors on SSH and GitHub HTTPS sources', () => {
    expect(_parseSource('ssh://git@gitlab.com/team/opencli-plugins.git#alpha')).toMatchObject({
      type: 'git',
      cloneUrl: 'ssh://git@gitlab.com/team/opencli-plugins.git',
      name: 'opencli-plugins',
      subPlugin: 'alpha',
    });
    expect(_parseSource('https://github.com/user/opencli-plugins#beta')).toMatchObject({
      type: 'git',
      cloneUrl: 'https://github.com/user/opencli-plugins.git',
      name: 'opencli-plugins',
      subPlugin: 'beta',
    });
  });

  it('rejects malformed fragment sub-plugin selectors', () => {
    expect(_parseSource('https://gitlab.example.com/org/opencli-plugins.git#')).toBeNull();
    expect(_parseSource('https://gitlab.example.com/org/opencli-plugins.git#../alpha')).toBeNull();
    expect(_parseSource('https://gitlab.example.com/org/opencli-plugins.git#alpha%2Fbeta')).toBeNull();
    expect(_parseSource('https://gitlab.example.com/org/opencli-plugins.git#%E0%A4%A')).toBeNull();
  });

  it('rejects duplicate sub-plugin selectors instead of ignoring one', () => {
    expect(_parseSource('github:user/opencli-plugins/polymarket#analytics')).toBeNull();
  });

  it('does not allow fragment sub-plugin selectors on local sources', () => {
    const localDir = path.join(os.tmpdir(), 'opencli-plugin-test');
    expect(_parseSource(`${pathToFileURL(localDir).href}#analytics`)).toBeNull();
    expect(_parseSource(`${localDir}#analytics`)).toBeNull();
  });

  it('still prefers GitHub shorthand over generic HTTPS for github.com', () => {
    const result = _parseSource('https://github.com/user/repo');
    // Should be handled by the GitHub-specific matcher (normalizes URL)
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'https://github.com/user/repo.git',
      name: 'repo',
    });
  });
});

describe('validatePluginStructure', () => {
  const testDir = path.join(PLUGINS_DIR, '__test-validate__');

  beforeEach(() => {
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    try { fs.rmSync(testDir, { recursive: true }); } catch {}
  });

  it('returns invalid for non-existent directory', () => {
    const res = _validatePluginStructure(path.join(PLUGINS_DIR, '__does_not_exist__'));
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain('does not exist');
  });

  it('returns invalid for empty directory', () => {
    const res = _validatePluginStructure(testDir);
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain('No command files found');
  });

  it('returns invalid for YAML-only plugin (YAML no longer supported)', () => {
    fs.writeFileSync(path.join(testDir, 'cmd.yaml'), 'site: test');
    const res = _validatePluginStructure(testDir);
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain('No command files found');
  });

  it('returns valid for JS plugin', () => {
    fs.writeFileSync(path.join(testDir, 'cmd.js'), 'console.log("hi");');
    const res = _validatePluginStructure(testDir);
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });

  it('returns invalid for TS plugin without package.json', () => {
    fs.writeFileSync(path.join(testDir, 'cmd.ts'), 'console.log("hi");');
    const res = _validatePluginStructure(testDir);
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain('contains .ts files but no package.json');
  });

  it('returns invalid for TS plugin with missing type: module', () => {
    fs.writeFileSync(path.join(testDir, 'cmd.ts'), 'console.log("hi");');
    fs.writeFileSync(path.join(testDir, 'package.json'), JSON.stringify({ name: 'test' }));
    const res = _validatePluginStructure(testDir);
    expect(res.valid).toBe(false);
    expect(res.errors[0]).toContain('must have "type": "module"');
  });

  it('returns valid for TS plugin with correct package.json', () => {
    fs.writeFileSync(path.join(testDir, 'cmd.ts'), 'console.log("hi");');
    fs.writeFileSync(path.join(testDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const res = _validatePluginStructure(testDir);
    expect(res.valid).toBe(true);
    expect(res.errors).toHaveLength(0);
  });
});

describe('lock file', () => {
  const backupPath = `${getLockFilePath()}.test-backup`;
  let hadOriginal = false;

  beforeEach(() => {
    hadOriginal = fs.existsSync(getLockFilePath());
    if (hadOriginal) {
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.copyFileSync(getLockFilePath(), backupPath);
    }
  });

  afterEach(() => {
    if (hadOriginal) {
      fs.copyFileSync(backupPath, getLockFilePath());
      fs.unlinkSync(backupPath);
      return;
    }
    try { fs.unlinkSync(getLockFilePath()); } catch {}
  });

  it('reads empty lock when file does not exist', () => {
    try { fs.unlinkSync(getLockFilePath()); } catch {}
    expect(_readLockFile()).toEqual({});
  });

  it('round-trips lock entries', () => {
    const entries: Record<string, LockEntry> = {
      'test-plugin': {
        source: { kind: 'git', url: 'https://github.com/user/repo.git' },
        commitHash: 'abc1234567890def',
        installedAt: '2025-01-01T00:00:00.000Z',
      },
      'another-plugin': {
        source: { kind: 'git', url: 'https://github.com/user/another.git' },
        commitHash: 'def4567890123abc',
        installedAt: '2025-02-01T00:00:00.000Z',
        updatedAt: '2025-03-01T00:00:00.000Z',
      },
    };

    _writeLockFile(entries);
    expect(_readLockFile()).toEqual(entries);
  });

  it('handles malformed lock file gracefully', () => {
    fs.mkdirSync(path.dirname(getLockFilePath()), { recursive: true });
    fs.writeFileSync(getLockFilePath(), 'not valid json');
    expect(_readLockFile()).toEqual({});
  });

  it('keeps the previous lockfile contents when atomic rewrite fails', () => {
    const existing: Record<string, LockEntry> = {
      stable: {
        source: { kind: 'git', url: 'https://github.com/user/stable.git' },
        commitHash: 'stable1234567890',
        installedAt: '2025-01-01T00:00:00.000Z',
      },
    };
    _writeLockFile(existing);

    const renameSync = vi.fn(() => {
      throw new Error('rename failed');
    });
    const rmSync = vi.fn(() => undefined);

    expect(() => _writeLockFileWithFs({
      broken: {
        source: { kind: 'git', url: 'https://github.com/user/broken.git' },
        commitHash: 'broken1234567890',
        installedAt: '2025-02-01T00:00:00.000Z',
      },
    }, {
      mkdirSync: fs.mkdirSync,
      writeFileSync: fs.writeFileSync,
      renameSync,
      rmSync,
    })).toThrow('rename failed');

    expect(_readLockFile()).toEqual(existing);
    expect(rmSync).toHaveBeenCalledTimes(1);
  });

  it('migrates legacy string sources to structured sources on read', () => {
    const legacyLocalPath = path.resolve(path.join(os.tmpdir(), 'opencli-legacy-local-plugin'));
    fs.mkdirSync(path.dirname(getLockFilePath()), { recursive: true });
    fs.writeFileSync(getLockFilePath(), JSON.stringify({
      alpha: {
        source: 'https://github.com/user/opencli-plugins.git',
        commitHash: 'abc1234567890def',
        installedAt: '2025-01-01T00:00:00.000Z',
        monorepo: { name: 'opencli-plugins', subPath: 'packages/alpha' },
      },
      beta: {
        source: `local:${legacyLocalPath}`,
        commitHash: 'local',
        installedAt: '2025-01-01T00:00:00.000Z',
      },
    }, null, 2));

    expect(_readLockFile()).toEqual({
      alpha: {
        source: {
          kind: 'monorepo',
          url: 'https://github.com/user/opencli-plugins.git',
          repoName: 'opencli-plugins',
          subPath: 'packages/alpha',
        },
        commitHash: 'abc1234567890def',
        installedAt: '2025-01-01T00:00:00.000Z',
      },
      beta: {
        source: { kind: 'local', path: legacyLocalPath },
        commitHash: 'local',
        installedAt: '2025-01-01T00:00:00.000Z',
      },
    });
  });

  it('returns normalized entries even when migration rewrite fails', () => {
    fs.mkdirSync(path.dirname(getLockFilePath()), { recursive: true });
    fs.writeFileSync(getLockFilePath(), JSON.stringify({
      alpha: {
        source: 'https://github.com/user/opencli-plugins.git',
        commitHash: 'abc1234567890def',
        installedAt: '2025-01-01T00:00:00.000Z',
        monorepo: { name: 'opencli-plugins', subPath: 'packages/alpha' },
      },
    }, null, 2));

    expect(_readLockFileWithWriter(() => {
      throw new Error('disk full');
    })).toEqual({
      alpha: {
        source: {
          kind: 'monorepo',
          url: 'https://github.com/user/opencli-plugins.git',
          repoName: 'opencli-plugins',
          subPath: 'packages/alpha',
        },
        commitHash: 'abc1234567890def',
        installedAt: '2025-01-01T00:00:00.000Z',
      },
    });
  });
});

describe('getCommitHash', () => {
  it('returns a hash for a git repo', () => {
    const hash = _getCommitHash(process.cwd());
    expect(hash).toBeDefined();
    expect(hash).toMatch(/^[0-9a-f]{40}$/);
  });

  it('returns undefined for non-git directory', () => {
    expect(_getCommitHash(os.tmpdir())).toBeUndefined();
  });
});

describe('resolveEsbuildBin', () => {
  it('resolves a usable esbuild executable path', () => {
    const binPath = _resolveEsbuildBin();
    expect(binPath).not.toBeNull();
    expect(typeof binPath).toBe('string');
    expect(fs.existsSync(binPath!)).toBe(true);
    expect(binPath).toMatch(/esbuild(\.cmd)?$/);
  });
});

describe('resolveHostOpencliRoot', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-host-root-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('walks up from compiled dist/src files to the package root', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: '@jackwener/opencli' }),
    );
    const distSrcDir = path.join(tmpDir, 'dist', 'src');
    fs.mkdirSync(distSrcDir, { recursive: true });

    expect(_resolveHostOpencliRoot(path.join(distSrcDir, 'plugin.js'))).toBe(tmpDir);
  });
});

describe('listPlugins', () => {
  const testDir = path.join(PLUGINS_DIR, '__test-list-plugin__');

  afterEach(() => {
    try { fs.rmSync(testDir, { recursive: true }); } catch {}
  });

  it('lists installed plugins', () => {
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(path.join(testDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');

    const plugins = listPlugins();
    const found = plugins.find(p => p.name === '__test-list-plugin__');
    expect(found).toBeDefined();
    expect(found!.commands).toContain('hello');
  });

  it('includes version metadata from the lock file', () => {
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(path.join(testDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');

    const lock = _readLockFile();
    lock['__test-list-plugin__'] = {
      source: { kind: 'git', url: 'https://github.com/user/repo.git' },
      commitHash: 'abcdef1234567890abcdef1234567890abcdef12',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    const plugins = listPlugins();
    const found = plugins.find(p => p.name === '__test-list-plugin__');
    expect(found).toBeDefined();
    expect(found!.version).toBe('abcdef1');
    expect(found!.installedAt).toBe('2025-01-01T00:00:00.000Z');

    delete lock['__test-list-plugin__'];
    _writeLockFile(lock);
  });

  it('returns empty array when no plugins dir', () => {
    const plugins = listPlugins();
    expect(Array.isArray(plugins)).toBe(true);
  });

  it('prefers lockfile source for local symlink plugins', () => {
    const localTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-local-list-'));
    const linkPath = path.join(PLUGINS_DIR, '__test-list-plugin__');

    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    fs.writeFileSync(path.join(localTarget, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
    try { fs.unlinkSync(linkPath); } catch {}
    try { fs.rmSync(linkPath, { recursive: true, force: true }); } catch {}
    createDirLinkSync(localTarget, linkPath);

    const lock = _readLockFile();
    lock['__test-list-plugin__'] = {
      source: { kind: 'local', path: localTarget },
      commitHash: 'local',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    const plugins = listPlugins();
    const found = plugins.find(p => p.name === '__test-list-plugin__');
    expect(found?.source).toBe(`local:${localTarget}`);

    try { fs.unlinkSync(linkPath); } catch {}
    try { fs.rmSync(localTarget, { recursive: true, force: true }); } catch {}
    delete lock['__test-list-plugin__'];
    _writeLockFile(lock);
  });
});

describe('uninstallPlugin', () => {
  const testDir = path.join(PLUGINS_DIR, '__test-uninstall__');
  let danglingRoot: string | undefined;

  afterEach(() => {
    try { fs.rmSync(testDir, { recursive: true }); } catch {}
    if (danglingRoot) fs.rmSync(danglingRoot, { recursive: true, force: true });
  });

  it('removes plugin directory', () => {
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(path.join(testDir, 'test.js'), 'cli({ site: "test", name: "test", access: "read" })');

    uninstallPlugin('__test-uninstall__');
    expect(fs.existsSync(testDir)).toBe(false);
  });

  it('removes lock entry on uninstall', () => {
    fs.mkdirSync(testDir, { recursive: true });
    fs.writeFileSync(path.join(testDir, 'test.js'), 'cli({ site: "test", name: "test", access: "read" })');

    const lock = _readLockFile();
    lock['__test-uninstall__'] = {
      source: { kind: 'git', url: 'https://github.com/user/repo.git' },
      commitHash: 'abc123',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    uninstallPlugin('__test-uninstall__');
    expect(_readLockFile()['__test-uninstall__']).toBeUndefined();
  });

  it('removes a dangling link and lock entry without deleting the moved target', () => {
    const pluginName = '__test-uninstall-dangling__';
    const linkPath = path.join(PLUGINS_DIR, pluginName);
    danglingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-dangling-uninstall-'));
    const sourceDir = path.join(danglingRoot, 'source');
    const movedDir = path.join(danglingRoot, 'moved-source');
    fs.mkdirSync(sourceDir);
    fs.writeFileSync(path.join(sourceDir, 'sentinel.txt'), 'keep me');
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(sourceDir, linkPath);
    fs.renameSync(sourceDir, movedDir);

    const lock = _readLockFile();
    lock[pluginName] = {
      source: { kind: 'local', path: sourceDir },
      commitHash: 'local',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    expect(fs.existsSync(linkPath)).toBe(false);
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);

    uninstallPlugin(pluginName);

    expect(() => fs.lstatSync(linkPath)).toThrow();
    expect(_readLockFile()[pluginName]).toBeUndefined();
    expect(fs.readFileSync(path.join(movedDir, 'sentinel.txt'), 'utf-8')).toBe('keep me');
  });

  it('propagates access errors without modifying the link or lock entry', () => {
    const pluginName = '__test-uninstall-access-error__';
    const linkPath = path.join(PLUGINS_DIR, pluginName);
    danglingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-uninstall-access-error-'));
    const sourceDir = path.join(danglingRoot, 'source');
    fs.mkdirSync(sourceDir);
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(sourceDir, linkPath);

    const lockEntry: LockEntry = {
      source: { kind: 'local', path: sourceDir },
      commitHash: 'local',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    const lock = _readLockFile();
    lock[pluginName] = lockEntry;
    _writeLockFile(lock);
    const restoreLstat = mockLstatErrorForPath(linkPath, 'EACCES');

    try {
      let error: unknown;
      try {
        uninstallPlugin(pluginName);
      } catch (caught) {
        error = caught;
      } finally {
        restoreLstat();
      }

      expect((error as NodeJS.ErrnoException).code).toBe('EACCES');
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(_readLockFile()[pluginName]).toEqual(lockEntry);
    } finally {
      restoreLstat();
      try { fs.unlinkSync(linkPath); } catch {}
      const finalLock = _readLockFile();
      delete finalLock[pluginName];
      _writeLockFile(finalLock);
    }
  });

  it('throws for non-existent plugin', () => {
    expect(() => uninstallPlugin('__nonexistent__')).toThrow('not installed');
  });
});

describe('updatePlugin', () => {
  it('throws for non-existent plugin', () => {
    expect(() => updatePlugin('__nonexistent__')).toThrow(PluginError);
    expect(() => updatePlugin('__nonexistent__')).toThrow('not installed');
  });

  it('refreshes local plugins without running git pull', () => {
    const localTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-local-update-'));
    const linkPath = path.join(PLUGINS_DIR, '__test-local-update__');

    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    fs.writeFileSync(path.join(localTarget, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
    createDirLinkSync(localTarget, linkPath);

    const lock = _readLockFile();
    lock['__test-local-update__'] = {
      source: { kind: 'local', path: localTarget },
      commitHash: 'local',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    mockExecFileSync.mockClear();
    updatePlugin('__test-local-update__');

    expect(
      mockExecFileSync.mock.calls.some(
        ([cmd, args, opts]) => cmd === 'git'
          && Array.isArray(args)
          && args[0] === 'pull'
          && opts?.cwd === linkPath,
      ),
    ).toBe(false);

    const updated = _readLockFile()['__test-local-update__'];
    expect(updated?.source).toEqual({ kind: 'local', path: path.resolve(localTarget) });
    expect(updated?.updatedAt).toBeDefined();

    try { fs.unlinkSync(linkPath); } catch {}
    try { fs.rmSync(localTarget, { recursive: true, force: true }); } catch {}
    const finalLock = _readLockFile();
    delete finalLock['__test-local-update__'];
    _writeLockFile(finalLock);
  });

  it('keeps a dangling local link and metadata when its source is missing', () => {
    const pluginName = '__test-local-update-missing__';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-local-update-missing-'));
    const sourceDir = path.join(root, 'source');
    const movedDir = path.join(root, 'moved-source');
    const linkPath = path.join(PLUGINS_DIR, pluginName);
    const lockEntry: LockEntry = {
      source: { kind: 'local', path: sourceDir },
      commitHash: 'local',
      installedAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-02-01T00:00:00.000Z',
    };

    fs.mkdirSync(sourceDir);
    fs.writeFileSync(path.join(sourceDir, 'sentinel.txt'), 'keep me');
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(sourceDir, linkPath);
    const lock = _readLockFile();
    lock[pluginName] = lockEntry;
    _writeLockFile(lock);
    fs.renameSync(sourceDir, movedDir);

    try {
      let error: unknown;
      try {
        updatePlugin(pluginName);
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(PluginError);
      expect((error as PluginError).message).toContain(sourceDir);
      expect((error as PluginError).hint).toMatch(new RegExp(`uninstall ${pluginName}.*reinstall`, 'i'));
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(_readLockFile()[pluginName]).toEqual(lockEntry);
      expect(fs.readFileSync(path.join(movedDir, 'sentinel.txt'), 'utf-8')).toBe('keep me');
    } finally {
      try { fs.unlinkSync(linkPath); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
      const finalLock = _readLockFile();
      delete finalLock[pluginName];
      _writeLockFile(finalLock);
    }
  });

  it('propagates update access errors without modifying the link or metadata', () => {
    const pluginName = '__test-local-update-access-error__';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-local-update-access-error-'));
    const sourceDir = path.join(root, 'source');
    const linkPath = path.join(PLUGINS_DIR, pluginName);
    const lockEntry: LockEntry = {
      source: { kind: 'local', path: sourceDir },
      commitHash: 'local',
      installedAt: '2025-01-01T00:00:00.000Z',
    };

    fs.mkdirSync(sourceDir);
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(sourceDir, linkPath);
    const lock = _readLockFile();
    lock[pluginName] = lockEntry;
    _writeLockFile(lock);
    const restoreLstat = mockLstatErrorForPath(linkPath, 'EPERM');

    try {
      let error: unknown;
      try {
        updatePlugin(pluginName);
      } catch (caught) {
        error = caught;
      } finally {
        restoreLstat();
      }

      expect((error as NodeJS.ErrnoException).code).toBe('EPERM');
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(_readLockFile()[pluginName]).toEqual(lockEntry);
    } finally {
      restoreLstat();
      try { fs.unlinkSync(linkPath); } catch {}
      fs.rmSync(root, { recursive: true, force: true });
      const finalLock = _readLockFile();
      delete finalLock[pluginName];
      _writeLockFile(finalLock);
    }
  });
});

vi.mock('node:child_process', () => {
  return {
    execFileSync: mockExecFileSync.mockImplementation((_cmd, args, opts) => {
      if (Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        if (opts?.cwd === os.tmpdir()) {
          throw new Error('not a git repository');
        }
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      if (opts && opts.cwd && String(opts.cwd).endsWith('plugin-b')) {
        throw new Error('Network error');
      }
      return '';
    }),
    execSync: mockExecSync.mockImplementation(() => ''),
  };
});

describe('installDependencies', () => {
  beforeEach(() => {
    mockExecFileSync.mockClear();
    mockExecSync.mockClear();
  });

  it('throws when npm install fails', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-plugin-b-'));
    const failingDir = path.join(tmpDir, 'plugin-b');
    fs.mkdirSync(failingDir, { recursive: true });
    fs.writeFileSync(path.join(failingDir, 'package.json'), JSON.stringify({ name: 'plugin-b' }));

    expect(() => _installDependencies(failingDir)).toThrow('npm install failed');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs npm install with --ignore-scripts so untrusted lifecycle scripts cannot execute (#1753)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-plugin-scripts-'));
    const pluginDir = path.join(tmpDir, 'plugin-c');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'plugin-c' }));

    _installDependencies(pluginDir);

    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    const [bin, args] = mockExecFileSync.mock.calls[0];
    expect(bin).toBe('npm');
    expect(args).toContain('install');
    expect(args).toContain('--ignore-scripts');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe('postInstallMonorepoLifecycle', () => {
  let repoDir: string;
  let subDir: string;

  beforeEach(() => {
    mockExecFileSync.mockClear();
    mockExecSync.mockClear();
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-monorepo-'));
    subDir = path.join(repoDir, 'packages', 'alpha');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
      name: 'opencli-plugins',
      private: true,
      workspaces: ['packages/*'],
    }));
    fs.writeFileSync(path.join(subDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('links the host package at the monorepo root for shared helpers', async () => {
    const sharedDir = path.join(repoDir, 'packages', 'shared');
    const sharedFile = path.join(sharedDir, 'errors.js');
    fs.mkdirSync(sharedDir, { recursive: true });
    fs.writeFileSync(
      sharedFile,
      "import { ArgumentError } from '@jackwener/opencli/errors';\nexport { ArgumentError };\n",
    );

    _postInstallMonorepoLifecycle(repoDir, [subDir]);

    const hostLink = path.join(repoDir, 'node_modules', '@jackwener', 'opencli');
    expect(fs.realpathSync(hostLink)).toBe(_resolveHostOpencliRoot());
    const shared = await import(pathToFileURL(sharedFile).href);
    expect(shared.ArgumentError.name).toBe('ArgumentError');
  });

  it('rejects an unusable shared host link before publishing the monorepo', () => {
    fs.writeFileSync(path.join(repoDir, 'node_modules'), 'not a directory');
    expect(() => _postInstallMonorepoLifecycle(repoDir, [subDir])).toThrow('Failed to link the host');
  });

  it('installs dependencies at the monorepo root and skips sub-plugins without own dependencies', () => {
    _postInstallMonorepoLifecycle(repoDir, [subDir]);

    const npmCalls = mockExecFileSync.mock.calls.filter(
      ([cmd, args]) => cmd === 'npm' && Array.isArray(args) && args[0] === 'install',
    );

    expect(npmCalls).toHaveLength(1);
    expect(npmCalls[0][2]).toMatchObject({ cwd: repoDir });
    expect(npmCalls.some(([, , opts]) => opts?.cwd === subDir)).toBe(false);
  });

  it('also installs dependencies in sub-plugins that declare their own production dependencies', () => {
    // Give the sub-plugin its own production dependencies
    fs.writeFileSync(path.join(subDir, 'package.json'), JSON.stringify({
      name: 'opencli-plugin-alpha',
      version: '1.0.0',
      type: 'module',
      dependencies: { undici: '^8.0.0' },
    }));

    _postInstallMonorepoLifecycle(repoDir, [subDir]);

    const npmCalls = mockExecFileSync.mock.calls.filter(
      ([cmd, args]) => cmd === 'npm' && Array.isArray(args) && args[0] === 'install',
    );

    expect(npmCalls).toHaveLength(2);
    expect(npmCalls[0][2]).toMatchObject({ cwd: repoDir });
    expect(npmCalls[1][2]).toMatchObject({ cwd: subDir });
  });
});

describe('updateAllPlugins', () => {
  const testDirA = path.join(PLUGINS_DIR, 'plugin-a');
  const testDirB = path.join(PLUGINS_DIR, 'plugin-b');
  const testDirC = path.join(PLUGINS_DIR, 'plugin-c');

  beforeEach(() => {
    fs.mkdirSync(testDirA, { recursive: true });
    fs.mkdirSync(testDirB, { recursive: true });
    fs.mkdirSync(testDirC, { recursive: true });
    fs.writeFileSync(path.join(testDirA, 'cmd.js'), 'cli({ site: "a", name: "cmd", access: "read" })');
    fs.writeFileSync(path.join(testDirB, 'cmd.js'), 'cli({ site: "b", name: "cmd", access: "read" })');
    fs.writeFileSync(path.join(testDirC, 'cmd.js'), 'cli({ site: "c", name: "cmd", access: "read" })');

    const lock = _readLockFile();
    lock['plugin-a'] = {
      source: { kind: 'git', url: 'https://github.com/user/plugin-a.git' },
      commitHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    lock['plugin-b'] = {
      source: { kind: 'git', url: 'https://github.com/user/plugin-b.git' },
      commitHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    lock['plugin-c'] = {
      source: { kind: 'git', url: 'https://github.com/user/plugin-c.git' },
      commitHash: 'cccccccccccccccccccccccccccccccccccccccc',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);
  });

  afterEach(() => {
    try { fs.rmSync(testDirA, { recursive: true }); } catch {}
    try { fs.rmSync(testDirB, { recursive: true }); } catch {}
    try { fs.rmSync(testDirC, { recursive: true }); } catch {}
    const lock = _readLockFile();
    delete lock['plugin-a'];
    delete lock['plugin-b'];
    delete lock['plugin-c'];
    _writeLockFile(lock);
    vi.clearAllMocks();
  });

  it('collects successes and failures without throwing', () => {
    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneUrl = String(args[3]);
        const cloneDir = String(args[4]);
        fs.mkdirSync(cloneDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'cmd.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        if (cloneUrl.includes('plugin-b')) {
          fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({ name: 'plugin-b' }));
        }
        return '';
      }
      if (cmd === 'npm' && Array.isArray(args) && args[0] === 'install') {
        throw new Error('Network error');
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    const results = _updateAllPlugins();

    const resA = results.find(r => r.name === 'plugin-a');
    const resB = results.find(r => r.name === 'plugin-b');
    const resC = results.find(r => r.name === 'plugin-c');

    expect(resA).toBeDefined();
    expect(resA!.success).toBe(true);

    expect(resB).toBeDefined();
    expect(resB!.success).toBe(false);
    expect(resB!.error).toContain('Network error');

    expect(resC).toBeDefined();
    expect(resC!.success).toBe(true);
  });
});

// ── Monorepo-specific tests ─────────────────────────────────────────────────

describe('parseSource with monorepo subplugin', () => {
  it('parses github:user/repo/subplugin format', () => {
    const result = _parseSource('github:ByteYue/opencli-plugins/polymarket');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'https://github.com/ByteYue/opencli-plugins.git',
      name: 'opencli-plugins',
      subPlugin: 'polymarket',
    });
  });

  it('strips opencli-plugin- prefix from repo name in subplugin format', () => {
    const result = _parseSource('github:user/opencli-plugin-collection/defi');
    expect(result!.name).toBe('collection');
    expect(result!.subPlugin).toBe('defi');
  });

  it('still parses github:user/repo without subplugin', () => {
    const result = _parseSource('github:user/my-repo');
    expect(result).toEqual({
      type: 'git',
      cloneUrl: 'https://github.com/user/my-repo.git',
      name: 'my-repo',
    });
    expect(result!.subPlugin).toBeUndefined();
  });
});

describe('isSymlinkSync', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-symlink-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns false for a regular directory', () => {
    const dir = path.join(tmpDir, 'regular');
    fs.mkdirSync(dir);
    expect(_isSymlinkSync(dir)).toBe(false);
  });

  it('returns true for a symlink', () => {
    const target = path.join(tmpDir, 'target');
    const link = path.join(tmpDir, 'link');
    fs.mkdirSync(target);
    createDirLinkSync(target, link);
    expect(_isSymlinkSync(link)).toBe(true);
  });

  it('returns false for non-existent path', () => {
    expect(_isSymlinkSync(path.join(tmpDir, 'nope'))).toBe(false);
  });
});

describe('monorepo uninstall with symlink', () => {
  let tmpDir: string;
  let pluginDir: string;
  let monoDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-mono-uninstall-'));
    pluginDir = path.join(PLUGINS_DIR, '__test-mono-sub__');
    monoDir = path.join(_getMonoreposDir(), '__test-mono__');

    const subDir = path.join(monoDir, 'packages', 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'cmd.js'), 'cli({ site: "test", name: "cmd", access: "read" })');

    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(subDir, pluginDir);

    const lock = _readLockFile();
    lock['__test-mono-sub__'] = {
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/test.git',
        repoName: '__test-mono__',
        subPath: 'packages/sub',
      },
      commitHash: 'abc123',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);
  });

  afterEach(() => {
    try { fs.unlinkSync(pluginDir); } catch {}
    try { fs.rmSync(pluginDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(monoDir, { recursive: true, force: true }); } catch {}
    const lock = _readLockFile();
    delete lock['__test-mono-sub__'];
    _writeLockFile(lock);
  });

  it('removes symlink but keeps monorepo if other sub-plugins reference it', () => {
    const lock = _readLockFile();
    lock['__test-mono-other__'] = {
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/test.git',
        repoName: '__test-mono__',
        subPath: 'packages/other',
      },
      commitHash: 'abc123',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    uninstallPlugin('__test-mono-sub__');

    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(fs.existsSync(monoDir)).toBe(true);
    expect(_readLockFile()['__test-mono-sub__']).toBeUndefined();
    expect(_readLockFile()['__test-mono-other__']).toBeDefined();

    const finalLock = _readLockFile();
    delete finalLock['__test-mono-other__'];
    _writeLockFile(finalLock);
  });

  it('removes symlink AND monorepo dir when last sub-plugin is uninstalled', () => {
    uninstallPlugin('__test-mono-sub__');

    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(fs.existsSync(monoDir)).toBe(false);
    expect(_readLockFile()['__test-mono-sub__']).toBeUndefined();
  });
});

describe('listPlugins with monorepo metadata', () => {
  const testSymlinkTarget = path.join(os.tmpdir(), 'opencli-list-mono-target');
  const testLink = path.join(PLUGINS_DIR, '__test-mono-list__');

  beforeEach(() => {
    fs.mkdirSync(testSymlinkTarget, { recursive: true });
    fs.writeFileSync(path.join(testSymlinkTarget, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');

    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    try { fs.unlinkSync(testLink); } catch {}
    createDirLinkSync(testSymlinkTarget, testLink);

    const lock = _readLockFile();
    lock['__test-mono-list__'] = {
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/test-mono.git',
        repoName: 'test-mono',
        subPath: 'packages/list',
      },
      commitHash: 'def456def456def456def456def456def456def4',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);
  });

  afterEach(() => {
    try { fs.unlinkSync(testLink); } catch {}
    try { fs.rmSync(testSymlinkTarget, { recursive: true, force: true }); } catch {}
    const lock = _readLockFile();
    delete lock['__test-mono-list__'];
    _writeLockFile(lock);
  });

  it('lists symlinked plugins with monorepoName', () => {
    const plugins = listPlugins();
    const found = plugins.find(p => p.name === '__test-mono-list__');
    expect(found).toBeDefined();
    expect(found!.monorepoName).toBe('test-mono');
    expect(found!.commands).toContain('hello');
    expect(found!.source).toBe('https://github.com/user/test-mono.git');
  });
});

describe('installLocalPlugin', () => {
  let tmpDir: string;
  const pluginName = '__test-local-plugin__';

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-local-install-'));
    fs.writeFileSync(path.join(tmpDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
  });

  afterEach(() => {
    const linkPath = path.join(PLUGINS_DIR, pluginName);
    try { fs.unlinkSync(linkPath); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    const lock = _readLockFile();
    delete lock[pluginName];
    _writeLockFile(lock);
  });

  it('does not publish a local plugin when host setup fails', () => {
    fs.writeFileSync(path.join(tmpDir, 'node_modules'), 'busy');
    expect(() => _installLocalPlugin(tmpDir, pluginName)).toThrow('Failed to link the host');
    expect(fs.existsSync(path.join(PLUGINS_DIR, pluginName))).toBe(false);
    expect(_readLockFile()[pluginName]).toBeUndefined();
  });

  it('creates a symlink to the local directory', () => {
    const result = _installLocalPlugin(tmpDir, pluginName);
    expect(result).toBe(pluginName);
    const linkPath = path.join(PLUGINS_DIR, pluginName);
    expect(fs.existsSync(linkPath)).toBe(true);
    expect(_isSymlinkSync(linkPath)).toBe(true);
  });

  it('records local: source in lockfile', () => {
    _installLocalPlugin(tmpDir, pluginName);
    const lock = _readLockFile();
    expect(lock[pluginName]).toBeDefined();
    expect(lock[pluginName].source).toEqual({ kind: 'local', path: path.resolve(tmpDir) });
  });

  it('lists the recorded local source', () => {
    _installLocalPlugin(tmpDir, pluginName);
    const plugins = listPlugins();
    const found = plugins.find(p => p.name === pluginName);
    expect(found).toBeDefined();
    expect(found!.source).toBe(`local:${path.resolve(tmpDir)}`);
  });

  it('throws for non-existent path', () => {
    expect(() => _installLocalPlugin('/does/not/exist', 'x')).toThrow('does not exist');
  });

  it('reports an existing dangling entry instead of attempting to replace it', () => {
    const linkPath = path.join(PLUGINS_DIR, pluginName);
    const danglingTarget = path.join(tmpDir, 'dangling-target');
    fs.mkdirSync(danglingTarget);
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(danglingTarget, linkPath);
    fs.rmSync(danglingTarget, { recursive: true, force: true });

    let error: unknown;
    try {
      _installLocalPlugin(tmpDir, pluginName);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(PluginError);
    expect((error as PluginError).message).toContain('already installed');
    expect((error as PluginError).hint).toContain('opencli plugin uninstall');
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
  });
});

describe('isLocalPluginSource', () => {
  it('detects lockfile local sources', () => {
    expect(_isLocalPluginSource('local:/tmp/plugin')).toBe(true);
    expect(_isLocalPluginSource('https://github.com/user/repo.git')).toBe(false);
    expect(_isLocalPluginSource(undefined)).toBe(false);
  });
});

describe('plugin source helpers', () => {
  it('formats local plugin sources consistently', () => {
    const dir = path.join(os.tmpdir(), 'opencli-plugin-source');
    expect(_toLocalPluginSource(dir)).toBe(`local:${path.resolve(dir)}`);
  });

  it('serializes structured local sources consistently', () => {
    const dir = path.join(os.tmpdir(), 'opencli-plugin-source');
    expect(_toStoredPluginSource({ kind: 'local', path: dir })).toBe(`local:${path.resolve(dir)}`);
  });

  it('prefers lockfile source over git remote lookup', () => {
    const dir = path.join(os.tmpdir(), 'opencli-plugin-source');
    const localPath = path.resolve(path.join(os.tmpdir(), 'opencli-plugin-source-local'));
    const source = _resolveStoredPluginSource({
      source: { kind: 'local', path: localPath },
      commitHash: 'local',
      installedAt: '2025-01-01T00:00:00.000Z',
    }, dir);
    expect(source).toBe(`local:${localPath}`);
  });

  it('returns structured monorepo sources unchanged', () => {
    const dir = path.join(os.tmpdir(), 'opencli-plugin-source');
    const source = _resolvePluginSource({
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/opencli-plugins.git',
        repoName: 'opencli-plugins',
        subPath: 'packages/alpha',
      },
      commitHash: 'abcdef1234567890abcdef1234567890abcdef12',
      installedAt: '2025-01-01T00:00:00.000Z',
    }, dir);
    expect(source).toEqual({
      kind: 'monorepo',
      url: 'https://github.com/user/opencli-plugins.git',
      repoName: 'opencli-plugins',
      subPath: 'packages/alpha',
    });
  });
});

describe('moveDir', () => {
  it('cleans up destination when EXDEV fallback copy fails', () => {
    const src = path.join(os.tmpdir(), 'opencli-move-src');
    const dest = path.join(os.tmpdir(), 'opencli-move-dest');
    const renameErr = Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
    const copyErr = new Error('copy failed');
    const renameSync = vi.fn(() => { throw renameErr; });
    const cpSync = vi.fn(() => { throw copyErr; });
    const rmSync = vi.fn(() => undefined);

    expect(() => _moveDir(src, dest, { renameSync, cpSync, rmSync })).toThrow(copyErr);
    expect(renameSync).toHaveBeenCalledWith(src, dest);
    expect(cpSync).toHaveBeenCalledWith(src, dest, { recursive: true });
    expect(rmSync).toHaveBeenCalledWith(dest, { recursive: true, force: true });
  });
});

describe('installPlugin transactional staging', () => {
  const standaloneSource = 'github:user/opencli-plugin-__test-transactional-standalone__';
  const standaloneName = '__test-transactional-standalone__';
  const standaloneDir = path.join(PLUGINS_DIR, standaloneName);
  const monorepoSource = 'github:user/opencli-plugins-__test-transactional__';
  const monorepoRepoDir = path.join(_getMonoreposDir(), 'opencli-plugins-__test-transactional__');
  const monorepoLink = path.join(PLUGINS_DIR, 'alpha');

  beforeEach(() => {
    mockExecFileSync.mockClear();
    mockExecSync.mockClear();
  });

  afterEach(() => {
    try { fs.unlinkSync(monorepoLink); } catch {}
    try { fs.rmSync(monorepoLink, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(monorepoRepoDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(standaloneDir, { recursive: true, force: true }); } catch {}
    const lock = _readLockFile();
    delete lock[standaloneName];
    delete lock.alpha;
    _writeLockFile(lock);
    vi.clearAllMocks();
  });

  it('does not expose the final standalone plugin dir when lifecycle fails in staging', () => {
    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[args.length - 1]);
        fs.mkdirSync(cloneDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({ name: standaloneName }));
        return '';
      }
      if (cmd === 'npm' && Array.isArray(args) && args[0] === 'install') {
        throw new Error('boom');
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    expect(() => installPlugin(standaloneSource)).toThrow(`npm install failed`);
    expect(fs.existsSync(standaloneDir)).toBe(false);
    expect(_readLockFile()[standaloneName]).toBeUndefined();
  });

  it('fails instead of installing root plugin when a sub-plugin selector targets a single-plugin repo', () => {
    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[args.length - 1]);
        fs.mkdirSync(cloneDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        fs.writeFileSync(path.join(cloneDir, 'opencli-plugin.json'), JSON.stringify({
          name: standaloneName,
        }));
        return '';
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    expect(() => installPlugin(`${standaloneSource}#analytics`)).toThrow('not an OpenCLI plugin monorepo');
    expect(() => installPlugin(`${standaloneSource}/analytics`)).toThrow('not an OpenCLI plugin monorepo');
    expect(fs.existsSync(standaloneDir)).toBe(false);
    expect(_readLockFile()[standaloneName]).toBeUndefined();
  });

  it('does not expose monorepo links or repo dir when lifecycle fails in staging', () => {
    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[args.length - 1]);
        const alphaDir = path.join(cloneDir, 'packages', 'alpha');
        fs.mkdirSync(alphaDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({
          name: 'opencli-plugins-__test-transactional__',
          private: true,
        }));
        fs.writeFileSync(path.join(cloneDir, 'opencli-plugin.json'), JSON.stringify({
          plugins: {
            alpha: { path: 'packages/alpha' },
          },
        }));
        fs.writeFileSync(path.join(alphaDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        return '';
      }
      if (cmd === 'npm' && Array.isArray(args) && args[0] === 'install') {
        throw new Error('boom');
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    expect(() => installPlugin(monorepoSource)).toThrow(`npm install failed`);
    expect(fs.existsSync(monorepoRepoDir)).toBe(false);
    expect(fs.existsSync(monorepoLink)).toBe(false);
    expect(_readLockFile().alpha).toBeUndefined();
  });
});

describe('installPlugin with existing monorepo', () => {
  const repoName = '__test-existing-monorepo__';
  const repoDir = path.join(_getMonoreposDir(), repoName);
  const pluginName = 'beta';
  const pluginLink = path.join(PLUGINS_DIR, pluginName);

  beforeEach(() => {
    mockExecFileSync.mockClear();
    mockExecSync.mockClear();
  });

  afterEach(() => {
    try { fs.unlinkSync(pluginLink); } catch {}
    try { fs.rmSync(pluginLink, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(repoDir, { recursive: true, force: true }); } catch {}
    const lock = _readLockFile();
    delete lock[pluginName];
    _writeLockFile(lock);
    vi.clearAllMocks();
  });

  it('reinstalls root dependencies when adding a sub-plugin from an existing monorepo', () => {
    const subDir = path.join(repoDir, 'packages', pluginName);
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
      name: repoName,
      private: true,
      workspaces: ['packages/*'],
    }));
    fs.writeFileSync(path.join(repoDir, 'opencli-plugin.json'), JSON.stringify({
      plugins: {
        [pluginName]: { path: `packages/${pluginName}` },
      },
    }));
    fs.writeFileSync(path.join(subDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');

    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[4]);
        fs.mkdirSync(cloneDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'opencli-plugin.json'), JSON.stringify({
          plugins: {
            [pluginName]: { path: `packages/${pluginName}` },
          },
        }));
        return '';
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    installPlugin(`github:user/${repoName}/${pluginName}`);

    const npmCalls = mockExecFileSync.mock.calls.filter(
      ([cmd, args]) => cmd === 'npm' && Array.isArray(args) && args[0] === 'install',
    );
    expect(npmCalls.some(([, , opts]) => opts?.cwd === repoDir)).toBe(true);
    expect(fs.realpathSync(pluginLink)).toBe(fs.realpathSync(subDir));
  });
});

describe('updatePlugin transactional staging', () => {
  const standaloneName = '__test-transactional-update__';
  const standaloneDir = path.join(PLUGINS_DIR, standaloneName);
  const monorepoName = '__test-transactional-mono-update__';
  const monorepoRepoDir = path.join(_getMonoreposDir(), monorepoName);
  const monorepoPluginName = 'alpha-update';
  const monorepoLink = path.join(PLUGINS_DIR, monorepoPluginName);

  beforeEach(() => {
    mockExecFileSync.mockClear();
    mockExecSync.mockClear();
  });

  afterEach(() => {
    try { fs.unlinkSync(monorepoLink); } catch {}
    try { fs.rmSync(monorepoLink, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(monorepoRepoDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(standaloneDir, { recursive: true, force: true }); } catch {}
    const lock = _readLockFile();
    delete lock[standaloneName];
    delete lock[monorepoPluginName];
    _writeLockFile(lock);
    vi.clearAllMocks();
  });

  it('keeps the existing standalone plugin when staged update preparation fails', () => {
    fs.mkdirSync(standaloneDir, { recursive: true });
    fs.writeFileSync(path.join(standaloneDir, 'old.js'), 'cli({ site: "old", name: "old", access: "read" })');

    const lock = _readLockFile();
    lock[standaloneName] = {
      source: {
        kind: 'git',
        url: 'https://github.com/user/opencli-plugin-__test-transactional-update__.git',
      },
      commitHash: 'oldhasholdhasholdhasholdhasholdhasholdh',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[4]);
        fs.mkdirSync(cloneDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({ name: standaloneName }));
        return '';
      }
      if (cmd === 'npm' && Array.isArray(args) && args[0] === 'install') {
        throw new Error('boom');
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    expect(() => updatePlugin(standaloneName)).toThrow('npm install failed');
    expect(fs.existsSync(standaloneDir)).toBe(true);
    expect(fs.readFileSync(path.join(standaloneDir, 'old.js'), 'utf-8')).toContain('site: "old"');
    expect(_readLockFile()[standaloneName]?.commitHash).toBe('oldhasholdhasholdhasholdhasholdhasholdh');
  });

  it('keeps the existing monorepo repo and link when staged update preparation fails', () => {
    const subDir = path.join(monorepoRepoDir, 'packages', monorepoPluginName);
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'old.js'), 'cli({ site: "old", name: "old", access: "read" })');
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(subDir, monorepoLink);

    const lock = _readLockFile();
    lock[monorepoPluginName] = {
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/opencli-plugins-__test-transactional-mono-update__.git',
        repoName: monorepoName,
        subPath: `packages/${monorepoPluginName}`,
      },
      commitHash: 'oldmonooldmonooldmonooldmonooldmonoold',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[4]);
        const alphaDir = path.join(cloneDir, 'packages', monorepoPluginName);
        fs.mkdirSync(alphaDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'package.json'), JSON.stringify({
          name: 'opencli-plugins-__test-transactional-mono-update__',
          private: true,
        }));
        fs.writeFileSync(path.join(cloneDir, 'opencli-plugin.json'), JSON.stringify({
          plugins: {
            [monorepoPluginName]: { path: `packages/${monorepoPluginName}` },
          },
        }));
        fs.writeFileSync(path.join(alphaDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        return '';
      }
      if (cmd === 'npm' && Array.isArray(args) && args[0] === 'install') {
        throw new Error('boom');
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    expect(() => updatePlugin(monorepoPluginName)).toThrow('npm install failed');
    expect(fs.existsSync(monorepoRepoDir)).toBe(true);
    expect(fs.existsSync(monorepoLink)).toBe(true);
    expect(fs.readFileSync(path.join(subDir, 'old.js'), 'utf-8')).toContain('site: "old"');
    expect(_readLockFile()[monorepoPluginName]?.commitHash).toBe('oldmonooldmonooldmonooldmonooldmonoold');
  });

  it('relinks monorepo plugins when the updated manifest moves their subPath', () => {
    const oldSubDir = path.join(monorepoRepoDir, 'packages', 'old-alpha');
    fs.mkdirSync(oldSubDir, { recursive: true });
    fs.writeFileSync(path.join(oldSubDir, 'old.js'), 'cli({ site: "old", name: "old", access: "read" })');
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(oldSubDir, monorepoLink);

    const lock = _readLockFile();
    lock[monorepoPluginName] = {
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/opencli-plugins-__test-transactional-mono-update__.git',
        repoName: monorepoName,
        subPath: 'packages/old-alpha',
      },
      commitHash: 'oldmonooldmonooldmonooldmonooldmonoold',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[4]);
        const movedDir = path.join(cloneDir, 'packages', 'moved-alpha');
        fs.mkdirSync(movedDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'opencli-plugin.json'), JSON.stringify({
          plugins: {
            [monorepoPluginName]: { path: 'packages/moved-alpha' },
          },
        }));
        fs.writeFileSync(path.join(movedDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        return '';
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    updatePlugin(monorepoPluginName);

    const expectedTarget = path.join(monorepoRepoDir, 'packages', 'moved-alpha');
    expect(fs.realpathSync(monorepoLink)).toBe(fs.realpathSync(expectedTarget));
    expect(_readLockFile()[monorepoPluginName]?.source).toMatchObject({
      kind: 'monorepo',
      subPath: 'packages/moved-alpha',
    });
  });

  it('repairs a dangling monorepo link through the staged update flow', () => {
    const oldSubDir = path.join(monorepoRepoDir, 'packages', 'old-alpha');
    const movedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-dangling-mono-update-'));
    const movedSubDir = path.join(movedRoot, 'old-alpha');
    fs.mkdirSync(oldSubDir, { recursive: true });
    fs.writeFileSync(path.join(oldSubDir, 'sentinel.txt'), 'keep me');
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(oldSubDir, monorepoLink);
    fs.renameSync(oldSubDir, movedSubDir);

    const lock = _readLockFile();
    lock[monorepoPluginName] = {
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/opencli-plugins-__test-transactional-mono-update__.git',
        repoName: monorepoName,
        subPath: 'packages/old-alpha',
      },
      commitHash: 'oldmonooldmonooldmonooldmonooldmonoold',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[4]);
        const movedDir = path.join(cloneDir, 'packages', 'moved-alpha');
        fs.mkdirSync(movedDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'opencli-plugin.json'), JSON.stringify({
          plugins: {
            [monorepoPluginName]: { path: 'packages/moved-alpha' },
          },
        }));
        fs.writeFileSync(path.join(movedDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        return '';
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    try {
      expect(fs.existsSync(monorepoLink)).toBe(false);
      expect(fs.lstatSync(monorepoLink).isSymbolicLink()).toBe(true);

      updatePlugin(monorepoPluginName);

      const expectedTarget = path.join(monorepoRepoDir, 'packages', 'moved-alpha');
      expect(fs.realpathSync(monorepoLink)).toBe(fs.realpathSync(expectedTarget));
      expect(_readLockFile()[monorepoPluginName]?.source).toMatchObject({
        kind: 'monorepo',
        subPath: 'packages/moved-alpha',
      });
      expect(fs.readFileSync(path.join(movedSubDir, 'sentinel.txt'), 'utf-8')).toBe('keep me');
    } finally {
      fs.rmSync(movedRoot, { recursive: true, force: true });
    }
  });

  it('rejects monorepo updates whose manifest path escapes the repo root', () => {
    const oldSubDir = path.join(monorepoRepoDir, 'packages', 'old-alpha');
    fs.mkdirSync(oldSubDir, { recursive: true });
    fs.writeFileSync(path.join(oldSubDir, 'old.js'), 'cli({ site: "old", name: "old", access: "read" })');
    fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    createDirLinkSync(oldSubDir, monorepoLink);

    const lock = _readLockFile();
    lock[monorepoPluginName] = {
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/opencli-plugins-__test-transactional-mono-update__.git',
        repoName: monorepoName,
        subPath: 'packages/old-alpha',
      },
      commitHash: 'oldmonooldmonooldmonooldmonooldmonoold',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[4]);
        fs.mkdirSync(cloneDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'opencli-plugin.json'), JSON.stringify({
          plugins: {
            [monorepoPluginName]: { path: '../outside-alpha' },
          },
        }));
        return '';
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    expect(() => updatePlugin(monorepoPluginName)).toThrow('escapes repo root');
    expect(fs.realpathSync(monorepoLink)).toBe(fs.realpathSync(oldSubDir));
    expect(_readLockFile()[monorepoPluginName]?.source).toMatchObject({
      kind: 'monorepo',
      subPath: 'packages/old-alpha',
    });
  });

  it('rolls back the monorepo repo swap when relinking fails', () => {
    const oldSubDir = path.join(monorepoRepoDir, 'packages', 'old-alpha');
    fs.mkdirSync(oldSubDir, { recursive: true });
    fs.writeFileSync(path.join(oldSubDir, 'old.js'), 'cli({ site: "old", name: "old", access: "read" })');
    fs.mkdirSync(monorepoLink, { recursive: true });
    fs.writeFileSync(path.join(monorepoLink, 'blocker.txt'), 'not a symlink');

    const lock = _readLockFile();
    lock[monorepoPluginName] = {
      source: {
        kind: 'monorepo',
        url: 'https://github.com/user/opencli-plugins-__test-transactional-mono-update__.git',
        repoName: monorepoName,
        subPath: 'packages/old-alpha',
      },
      commitHash: 'oldmonooldmonooldmonooldmonooldmonoold',
      installedAt: '2025-01-01T00:00:00.000Z',
    };
    _writeLockFile(lock);

    mockExecFileSync.mockImplementation((cmd, args) => {
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'clone') {
        const cloneDir = String(args[4]);
        const movedDir = path.join(cloneDir, 'packages', 'moved-alpha');
        fs.mkdirSync(movedDir, { recursive: true });
        fs.writeFileSync(path.join(cloneDir, 'opencli-plugin.json'), JSON.stringify({
          plugins: {
            [monorepoPluginName]: { path: 'packages/moved-alpha' },
          },
        }));
        fs.writeFileSync(path.join(movedDir, 'hello.js'), 'cli({ site: "test", name: "hello", access: "read" })');
        return '';
      }
      if (cmd === 'git' && Array.isArray(args) && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return '1234567890abcdef1234567890abcdef12345678\n';
      }
      return '';
    });

    expect(() => updatePlugin(monorepoPluginName)).toThrow('to be a symlink');
    expect(fs.existsSync(path.join(monorepoRepoDir, 'packages', 'old-alpha', 'old.js'))).toBe(true);
    expect(fs.existsSync(path.join(monorepoRepoDir, 'packages', 'moved-alpha'))).toBe(false);
    expect(fs.readFileSync(path.join(monorepoLink, 'blocker.txt'), 'utf-8')).toBe('not a symlink');
    expect(_readLockFile()[monorepoPluginName]?.source).toMatchObject({
      kind: 'monorepo',
      subPath: 'packages/old-alpha',
    });
  });
});

describe('Windows transient rename retry (#2940)', () => {
  const errno = (code: string, message: string): NodeJS.ErrnoException => {
    const err = new Error(message) as NodeJS.ErrnoException;
    err.code = code;
    return err;
  };

  it.each(['EPERM', 'EBUSY', 'EACCES'] as const)(
    'retries transient Windows %s errors with bounded backoff and succeeds once unlocked',
    (code) => {
      let calls = 0;
      const sleeps: number[] = [];
      const renameSync = vi.fn(() => {
        calls += 1;
        if (calls <= 2) throw errno(code, `${code}: transient lock`);
      });

      _moveDir('a', 'b', { ...fs, renameSync }, {
        platform: 'win32',
        sleepMs: (ms) => sleeps.push(ms),
      });

      expect(renameSync).toHaveBeenCalledTimes(3);
      expect(sleeps).toEqual([50, 100]);
    },
  );

  it('rethrows after exhausting the bounded retry schedule on Windows', () => {
    const sleeps: number[] = [];
    const renameSync = vi.fn(() => {
      throw errno('EPERM', 'still locked');
    });

    expect(() => _moveDir('a', 'b', { ...fs, renameSync }, {
      platform: 'win32',
      sleepMs: (ms) => sleeps.push(ms),
    })).toThrow('still locked');

    expect(renameSync).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([50, 100, 200]);
  });

  it('never retries EPERM on POSIX platforms', () => {
    const sleeps: number[] = [];
    const renameSync = vi.fn(() => {
      throw errno('EPERM', 'posix permission denied');
    });

    expect(() => _moveDir('a', 'b', { ...fs, renameSync }, {
      platform: 'linux',
      sleepMs: (ms) => sleeps.push(ms),
    })).toThrow('posix permission denied');

    expect(renameSync).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('falls straight through to EXDEV copy+remove in moveDir without sleeping on Windows', () => {
    const sleeps: number[] = [];
    const renameSync = vi.fn(() => {
      throw errno('EXDEV', 'cross-device link');
    });
    const cpSync = vi.fn();
    const rmSync = vi.fn();

    _moveDir('/tmp/src', '/home/dest', { renameSync, cpSync, rmSync }, {
      platform: 'win32',
      sleepMs: (ms) => sleeps.push(ms),
    });

    expect(renameSync).toHaveBeenCalledTimes(1);
    expect(cpSync).toHaveBeenCalledWith('/tmp/src', '/home/dest', { recursive: true });
    expect(rmSync).toHaveBeenCalledWith('/tmp/src', { recursive: true, force: true });
    expect(sleeps).toEqual([]);
  });

  it('recovers transactional beginReplaceDir swaps and rollbacks from transient Windows EPERM', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-replace-retry-'));
    try {
      const staging = path.join(root, 'staging');
      const dest = path.join(root, 'dest');
      fs.mkdirSync(staging, { recursive: true });
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(staging, 'v.txt'), 'new');
      fs.writeFileSync(path.join(dest, 'v.txt'), 'old');

      let failBackupOnce = true;
      let failRestoreOnce = true;
      const sleeps: number[] = [];
      const wrappedFs = {
        ...fs,
        renameSync: (from: fs.PathLike, to: fs.PathLike) => {
          const fromStr = String(from);
          const toStr = String(to);
          if (failBackupOnce && fromStr === dest && toStr.includes('.bak-')) {
            failBackupOnce = false;
            throw errno('EPERM', 'antivirus handle lock on dest');
          }
          if (failRestoreOnce && fromStr.includes('.bak-') && toStr === dest) {
            failRestoreOnce = false;
            throw errno('EBUSY', 'transient handle lock on rollback');
          }
          fs.renameSync(from, to);
        },
      };

      const handle = _beginReplaceDir(staging, dest, wrappedFs, {
        platform: 'win32',
        sleepMs: (ms) => sleeps.push(ms),
      });
      expect(fs.readFileSync(path.join(dest, 'v.txt'), 'utf-8')).toBe('new');

      handle.rollback();
      expect(fs.readFileSync(path.join(dest, 'v.txt'), 'utf-8')).toBe('old');
      expect(sleeps).toEqual([50, 50]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
