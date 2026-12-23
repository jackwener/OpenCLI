import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError } from './errors.js';
import { loadUserConfig } from './user-config.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-user-config-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('loadUserConfig (#1423)', () => {
  it('returns default empty config when config.json does not exist', () => {
    const dir = makeTempDir();
    const cfg = loadUserConfig({ configPath: path.join(dir, 'config.json'), env: {} });
    expect(cfg.disableBuiltins).toBe(false);
    expect([...cfg.disabledSites]).toEqual([]);
  });

  it('reads disableBuiltins and normalized disabledSites from config.json while ignoring unknown keys', () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      disableBuiltins: true,
      disabledSites: [' 1688 ', 'Amazon', 'bloomberg'],
      futureOption: { nested: true },
    }), 'utf-8');

    const cfg = loadUserConfig({ configPath, env: {} });
    expect(cfg.disableBuiltins).toBe(true);
    expect([...cfg.disabledSites].sort()).toEqual(['1688', 'amazon', 'bloomberg']);
  });

  it('applies OPENCLI_DISABLE_BUILTINS override and OPENCLI_DISABLED_SITES union', () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      disableBuiltins: true,
      disabledSites: ['1688'],
    }), 'utf-8');

    const overridden = loadUserConfig({
      configPath,
      env: { OPENCLI_DISABLE_BUILTINS: '0', OPENCLI_DISABLED_SITES: 'Amazon, ,twitter' },
    });
    expect(overridden.disableBuiltins).toBe(false);
    expect([...overridden.disabledSites].sort()).toEqual(['1688', 'amazon', 'twitter']);

    const enabledByEnv = loadUserConfig({
      configPath: path.join(dir, 'missing.json'),
      env: { OPENCLI_DISABLE_BUILTINS: '1' },
    });
    expect(enabledByEnv.disableBuiltins).toBe(true);
  });

  it('honors OPENCLI_CONFIG_DIR when configPath is omitted', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      disabledSites: ['hackernews'],
    }), 'utf-8');

    const prev = process.env.OPENCLI_CONFIG_DIR;
    process.env.OPENCLI_CONFIG_DIR = dir;
    try {
      const cfg = loadUserConfig({ env: {} });
      expect([...cfg.disabledSites]).toEqual(['hackernews']);
    } finally {
      if (prev === undefined) delete process.env.OPENCLI_CONFIG_DIR;
      else process.env.OPENCLI_CONFIG_DIR = prev;
    }
  });

  it('throws ConfigError on malformed JSON, wrong types, or invalid env boolean', () => {
    const dir = makeTempDir();

    const badJson = path.join(dir, 'bad.json');
    fs.writeFileSync(badJson, '{ PRIVATE_MARKER', 'utf-8');
    expect(() => loadUserConfig({ configPath: badJson, env: {} })).not.toThrow(/PRIVATE_MARKER/);
    expect(() => loadUserConfig({ configPath: badJson, env: {} })).toThrow(ConfigError);

    const badRoot = path.join(dir, 'array.json');
    fs.writeFileSync(badRoot, '[]', 'utf-8');
    expect(() => loadUserConfig({ configPath: badRoot, env: {} })).toThrow(ConfigError);

    const badBool = path.join(dir, 'bad-bool.json');
    fs.writeFileSync(badBool, JSON.stringify({ disableBuiltins: 'yes' }), 'utf-8');
    expect(() => loadUserConfig({ configPath: badBool, env: {} })).toThrow(ConfigError);

    const badSites = path.join(dir, 'bad-sites.json');
    fs.writeFileSync(badSites, JSON.stringify({ disabledSites: 'amazon' }), 'utf-8');
    expect(() => loadUserConfig({ configPath: badSites, env: {} })).toThrow(ConfigError);

    const emptySite = path.join(dir, 'empty-site.json');
    fs.writeFileSync(emptySite, JSON.stringify({ disabledSites: ['  '] }), 'utf-8');
    expect(() => loadUserConfig({ configPath: emptySite, env: {} })).toThrow(ConfigError);

    expect(() => loadUserConfig({
      configPath: path.join(dir, 'missing.json'),
      env: { OPENCLI_DISABLE_BUILTINS: 'maybe' },
    })).toThrow(ConfigError);
  });

  it('reads and merges normalized allowedExtensionIds from config.json and OPENCLI_ALLOWED_EXTENSION_IDS', () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, 'config.json');
    const official = 'ildkmabpimmkaediidaifkhjpohdnifk';
    const localDev = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    fs.writeFileSync(configPath, JSON.stringify({
      allowedExtensionIds: [`  ${official.toUpperCase()}  `],
    }), 'utf-8');

    const fromFileOnly = loadUserConfig({ configPath, env: {} });
    expect([...fromFileOnly.allowedExtensionIds]).toEqual([official]);

    const merged = loadUserConfig({
      configPath,
      env: { OPENCLI_ALLOWED_EXTENSION_IDS: `${localDev}, ${official}` },
    });
    expect([...merged.allowedExtensionIds].sort()).toEqual([localDev, official]);

    const emptyDefault = loadUserConfig({ configPath: path.join(dir, 'missing.json'), env: { OPENCLI_ALLOWED_EXTENSION_IDS: '' } });
    expect([...emptyDefault.allowedExtensionIds]).toEqual([]);
  });

  it('rejects malformed allowedExtensionIds in config.json or OPENCLI_ALLOWED_EXTENSION_IDS', () => {
    const dir = makeTempDir();

    const notArray = path.join(dir, 'bad-ext-type.json');
    fs.writeFileSync(notArray, JSON.stringify({ allowedExtensionIds: 'ildkmabpimmkaediidaifkhjpohdnifk' }), 'utf-8');
    expect(() => loadUserConfig({ configPath: notArray, env: {} })).toThrow(ConfigError);

    const badId = path.join(dir, 'bad-ext-id.json');
    fs.writeFileSync(badId, JSON.stringify({ allowedExtensionIds: ['not-a-valid-extension-id'] }), 'utf-8');
    expect(() => loadUserConfig({ configPath: badId, env: {} })).toThrow(ConfigError);

    expect(() => loadUserConfig({
      configPath: path.join(dir, 'missing.json'),
      env: { OPENCLI_ALLOWED_EXTENSION_IDS: 'ildkmabpimmkaediidaifkhjpohdnifk,bad' },
    })).toThrow(ConfigError);

    expect(() => loadUserConfig({
      configPath: path.join(dir, 'missing.json'),
      env: { OPENCLI_ALLOWED_EXTENSION_IDS: ' , ' },
    })).toThrow(ConfigError);
  });
});
