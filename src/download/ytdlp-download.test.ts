import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { spawn, execFileSync } = vi.hoisted(() => ({ spawn: vi.fn(), execFileSync: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn, execFileSync }));

import { ytdlpDownload } from './index.js';

const directories: string[] = [];

beforeEach(() => {
  spawn.mockReset();
  execFileSync.mockReset();
});

afterEach(() => {
  for (const directory of directories) fs.rmSync(directory, { recursive: true, force: true });
  directories.length = 0;
});

function setup(filename: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-ytdlp-'));
  directories.push(directory);
  const existing = path.join(directory, filename);
  fs.writeFileSync(existing, 'existing bytes');
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  spawn.mockReturnValue(child);
  return { child, existing, destination: path.join(directory, 'clip.mp4') };
}

describe('ytdlpDownload exit status', () => {
  it.each(['clip.mp4', 'clip.mp4.part', 'clip-old.webm'])(
    'reports failure after a nonzero exit despite an existing %s', async (filename) => {
      const { child, existing, destination } = setup(filename);
      const pending = ytdlpDownload('https://example.test/video', destination);
      child.stderr.write('ERROR: HTTP Error 503: Service Unavailable');
      child.emit('close', 1);
      await expect(pending).resolves.toEqual({
        success: false, size: 0, error: 'ERROR: HTTP Error 503: Service Unavailable',
      });
      expect(fs.readFileSync(existing, 'utf8')).toBe('existing bytes');
    },
  );

  it.each(['clip.mp4.part', 'clip-old.webm'])('does not count %s as completed output after exit zero', async (filename) => {
    const { child, destination } = setup(filename);
    const pending = ytdlpDownload('https://example.test/video', destination);
    child.emit('close', 0);
    await expect(pending).resolves.toMatchObject({ success: false, size: 0 });
  });

  it('reports signal termination without treating an existing destination as success', async () => {
    const { child, destination } = setup('clip.mp4');
    const pending = ytdlpDownload('https://example.test/video', destination);
    child.emit('close', null, 'SIGTERM');
    await expect(pending).resolves.toMatchObject({ success: false, size: 0 });
  });

  it.each(['clip.mp4', 'clip.webm'])('retains zero-exit handling for %s', async (filename) => {
    const { child, destination } = setup(filename);
    const pending = ytdlpDownload('https://example.test/video', destination);
    child.emit('close', 0);
    await expect(pending).resolves.toEqual({ success: true, size: Buffer.byteLength('existing bytes') });
  });
});

describe('yt-dlp cookie scope', () => {
  it('does not consult a browser profile and separates options from URLs', async () => {
    const { child, destination } = setup('clip.mp4');
    const url = 'https://example.test/video';
    const pending = ytdlpDownload(url, destination);
    child.emit('close', 0);
    await pending;
    const args = spawn.mock.calls[0][1];
    expect(args).not.toContain('--cookies-from-browser');
    expect(args.slice(-2)).toEqual(['--', url]);
  });

  it('reports an absent explicit jar without reading browser cookies', async () => {
    const { child, destination } = setup('clip.mp4');
    const pending = ytdlpDownload('https://example.test/video', destination, { cookiesFile: destination + '.missing' });
    child.emit('close', 0);
    await expect(pending).resolves.toMatchObject({ success: false, error: expect.stringMatching(/cookie/i) });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('isolates concurrent exports and cleans up on exit and spawn failure', async () => {
    const start = () => {
      const { child, destination } = setup('clip.mp4');
      const cookie = { domain: '.example.test', name: 'domain', value: 'ok' };
      const pending = ytdlpDownload('https://a.example.test/watch', destination, {
        browserCookies: [
          cookie, { ...cookie, name: 'host', domain: 'example.test' },
          { ...cookie, name: 'wrong', domain: '.ample.test' },
          { ...cookie, name: 'other', path: '/videos' },
        ],
      });
      const args = spawn.mock.calls.at(-1)![1] as string[];
      expect(args).toContain('--cookies');
      const file = args[args.indexOf('--cookies') + 1];
      const entries = fs.readFileSync(file, 'utf8').split('\n').filter(line => line.startsWith('.'));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toContain('\tdomain\tok');
      return { child, file, pending };
    };
    const a = start();
    const b = start();
    expect(a.file).not.toBe(b.file);
    a.child.emit('error', new Error('could not spawn'));
    await expect(a.pending).resolves.toMatchObject({ success: false });
    expect(fs.existsSync(path.dirname(a.file))).toBe(false);
    expect(fs.existsSync(b.file)).toBe(true);
    b.child.emit('close', 0);
    await expect(b.pending).resolves.toMatchObject({ success: true });
    expect(fs.existsSync(path.dirname(b.file))).toBe(false);
  });
});
