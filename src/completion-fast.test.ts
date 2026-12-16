import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getCompletionsFromManifest, printCompletionScriptFast } from './completion-fast.js';
import { BUILTIN_COMMANDS } from './completion-shared.js';

describe('getCompletionsFromManifest', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    tempDirs.length = 0;
  });

  it('signals fallback when a manifest cannot be parsed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-completion-'));
    tempDirs.push(dir);
    const manifestPath = path.join(dir, 'cli-manifest.json');
    fs.writeFileSync(manifestPath, '{ not valid json', 'utf-8');

    expect(getCompletionsFromManifest([], 1, manifestPath)).toBeNull();
  });

  it('signals fallback when a manifest becomes unavailable', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-completion-'));
    tempDirs.push(dir);
    const manifestPath = path.join(dir, 'missing-manifest.json');

    expect(getCompletionsFromManifest([], 1, manifestPath)).toBeNull();
  });

  it('signals fallback when a manifest is not an array', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-completion-'));
    tempDirs.push(dir);
    const manifestPath = path.join(dir, 'cli-manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({ site: 'twitter', name: 'search' }), 'utf-8');

    expect(getCompletionsFromManifest([], 1, manifestPath)).toBeNull();
  });

  it('keeps an empty valid manifest on the fast path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-completion-'));
    tempDirs.push(dir);
    const manifestPath = path.join(dir, 'cli-manifest.json');
    fs.writeFileSync(manifestPath, '[]', 'utf-8');

    expect(getCompletionsFromManifest([], 1, manifestPath)).toEqual([...BUILTIN_COMMANDS].sort());
  });

  it('filters only the built-in manifest and retains built-in CLI commands when disabled', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-completion-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'cli-manifest.json');
    const entries = ['amazon', 'hackernews', 'twitter'].map(site => ({
      site, name: 'search', aliases: ['find', 'find'], modulePath: `${site}/search.js`, access: 'read',
    }));
    fs.writeFileSync(file, JSON.stringify(entries));
    const disabled = new Set(['amazon', 'hackernews']);
    expect(getCompletionsFromManifest([], 1, file, disabled)).toEqual([...BUILTIN_COMMANDS, 'twitter'].sort());
    expect(getCompletionsFromManifest(['hackernews'], 2, file, disabled)).toEqual([]);
    expect(getCompletionsFromManifest(['twitter'], 2, file, disabled)).toEqual(['find', 'search']);
    expect(getCompletionsFromManifest([], 1, null)).toEqual([...BUILTIN_COMMANDS].sort());
  });

  it.each([null, { site: 'test' }, { site: 'demo', name: 'sample', modulePath: 'demo/sample.js', aliases: 'old' }])(
    'falls back for invalid entries (%j)', entry => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-invalid-completion-'));
      tempDirs.push(root);
      const file = path.join(root, 'manifest.json');
      fs.writeFileSync(file, JSON.stringify([entry]));
      expect(getCompletionsFromManifest([], 1, file)).toBeNull();
    },
  );

  it('does not treat object methods as shells', () => {
    expect(printCompletionScriptFast('toString')).toBe(false);
  });
});
