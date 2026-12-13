import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GITHUB_REPO_URL, isStarHintDisabled, maybePrintStarHint, STAR_HINT_TEXT } from './star-prompt.js';

describe('star-prompt', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-star-hint-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips when stderr is not a TTY (e.g. AI agent / piped runs)', () => {
    const dir = makeTempDir();
    const writes: string[] = [];
    const shown = maybePrintStarHint({
      isStderrTTY: false,
      env: {},
      configDir: dir,
      write: (c) => writes.push(c),
    });
    expect(shown).toBe(false);
    expect(writes).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'star-hint-shown'))).toBe(false);
  });

  it('skips in CI or when OPENCLI_NO_STAR_PROMPT=1', () => {
    expect(isStarHintDisabled({ CI: 'true' })).toBe(true);
    expect(isStarHintDisabled({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(isStarHintDisabled({ OPENCLI_NO_STAR_PROMPT: '1' })).toBe(true);
    expect(isStarHintDisabled({})).toBe(false);

    const dir = makeTempDir();
    const writes: string[] = [];
    const shown = maybePrintStarHint({
      isStderrTTY: true,
      env: { OPENCLI_NO_STAR_PROMPT: '1' },
      configDir: dir,
      write: (c) => writes.push(c),
    });
    expect(shown).toBe(false);
    expect(writes).toEqual([]);
  });

  it('prints exactly once to stderr in an interactive TTY and persists marker', () => {
    const dir = makeTempDir();
    const writes: string[] = [];

    const first = maybePrintStarHint({
      isStderrTTY: true,
      env: {},
      configDir: dir,
      write: (c) => writes.push(c),
    });
    expect(first).toBe(true);
    expect(writes).toEqual([STAR_HINT_TEXT]);
    expect(writes[0]).toContain(GITHUB_REPO_URL);
    expect(fs.existsSync(path.join(dir, 'star-hint-shown'))).toBe(true);

    const second = maybePrintStarHint({
      isStderrTTY: true,
      env: {},
      configDir: dir,
      write: (c) => writes.push(c),
    });
    expect(second).toBe(false);
    expect(writes).toHaveLength(1);
  });
});
