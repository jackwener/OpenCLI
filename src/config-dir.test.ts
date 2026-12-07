import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getMonoreposDir,
  getOpenCliCacheDir,
  getOpenCliConfigDir,
  getPluginLockFilePath,
  getPluginsDir,
  getUserClisDir,
} from './config-paths.js';
import { fixturePath } from './browser/verify-fixture.js';
import { getCachePath } from './browser/network-cache.js';
import { getTraceDirectory } from './observation/artifact.js';

describe('OPENCLI_CONFIG_DIR resolution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('honors OPENCLI_CONFIG_DIR dynamically across config-paths, discovery, plugin, verify, cache, and traces', async () => {
    const rawCustomDir = `  ${path.join(os.tmpdir(), 'opencli-custom-config-dir')}  `;
    const customDir = path.resolve(rawCustomDir.trim());
    vi.stubEnv('OPENCLI_CONFIG_DIR', rawCustomDir);
    vi.stubEnv('OPENCLI_CACHE_DIR', '');
    vi.resetModules();

    const discovery = await import('./discovery.js');
    const plugin = await import('./plugin.js');

    expect(getOpenCliConfigDir()).toBe(customDir);
    expect(getUserClisDir()).toBe(path.join(customDir, 'clis'));
    expect(getPluginsDir()).toBe(path.join(customDir, 'plugins'));
    expect(getPluginLockFilePath()).toBe(path.join(customDir, 'plugins.lock.json'));
    expect(getMonoreposDir()).toBe(path.join(customDir, 'monorepos'));
    expect(getOpenCliCacheDir()).toBe(path.join(customDir, 'cache'));

    expect(discovery.USER_OPENCLI_DIR).toBe(customDir);
    expect(discovery.USER_CLIS_DIR).toBe(path.join(customDir, 'clis'));
    expect(discovery.PLUGINS_DIR).toBe(path.join(customDir, 'plugins'));
    expect(plugin.getLockFilePath()).toBe(path.join(customDir, 'plugins.lock.json'));
    expect(plugin.getMonoreposDir()).toBe(path.join(customDir, 'monorepos'));

    expect(fixturePath('twitter', 'search')).toBe(path.join(customDir, 'sites', 'twitter', 'verify', 'search.json'));
    expect(getCachePath('research')).toBe(path.join(customDir, 'cache', 'browser-network', 'research.json'));
    expect(getTraceDirectory('default', 'trace-1')).toBe(path.join(customDir, 'profiles', 'default', 'traces', 'trace-1'));
  });

  it('lets OPENCLI_CACHE_DIR override OPENCLI_CONFIG_DIR for cache paths and ignores blank OPENCLI_CONFIG_DIR', () => {
    vi.stubEnv('OPENCLI_CONFIG_DIR', '   ');
    vi.stubEnv('OPENCLI_CACHE_DIR', path.join(os.tmpdir(), 'opencli-explicit-cache'));

    expect(getOpenCliConfigDir('/fake/home')).toBe(path.join('/fake/home', '.opencli'));
    expect(getOpenCliCacheDir()).toBe(path.resolve(path.join(os.tmpdir(), 'opencli-explicit-cache')));
  });
});
