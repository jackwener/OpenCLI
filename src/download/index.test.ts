import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectContentType, exportCookiesToNetscape, formatCookieHeader, generateFilename, httpDownload, requiresYtdlp, reserveFilename, resolveRedirectUrl, sanitizeFilename, sanitizeFilenameWithExtension } from './index.js';

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.map((server) => new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  })));
  servers.length = 0;
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  tempDirs.length = 0;
});

async function startServer(handler: http.RequestListener, hostname = '127.0.0.1'): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, hostname, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to start test server');
  }
  return `http://${hostname}:${address.port}`;
}

// Windows Defender can briefly lock newly-written .tmp files, causing EPERM.
// Retry once to handle this flakiness.
describe('download helpers', { retry: process.platform === 'win32' ? 2 : 0 }, () => {
  it('resolves relative redirects against the original URL', () => {
    expect(resolveRedirectUrl('https://example.com/a/file', '/cdn/file.bin')).toBe('https://example.com/cdn/file.bin');
    expect(resolveRedirectUrl('https://example.com/a/file', '../next')).toBe('https://example.com/next');
  });

  it('formats browser cookies into a Cookie header', () => {
    expect(formatCookieHeader([
      { name: 'sid', value: 'abc', domain: 'example.com' },
      { name: 'ct0', value: 'def', domain: 'example.com' },
    ])).toBe('sid=abc; ct0=def');
  });

  it('preserves host-only and domain cookie scope in Netscape exports', async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-'));
    tempDirs.push(tempDir);
    const cookiesPath = path.join(tempDir, 'cookies.txt');

    exportCookiesToNetscape([
      { name: 'host', value: 'host-secret', domain: 'example.com', expirationDate: 2_000_000_000 },
      { name: 'domain', value: 'domain-secret', domain: '.example.com', expirationDate: 2_000_000_000 },
    ], cookiesPath);

    const rows = fs.readFileSync(cookiesPath, 'utf8')
      .split('\n')
      .filter(line => line && !line.startsWith('#'))
      .map(line => line.split('\t'));
    expect(rows.map(row => row.slice(0, 2))).toEqual([
      ['example.com', 'FALSE'],
      ['.example.com', 'TRUE'],
    ]);
  });

  it('applies an adapter URL check before each request, including redirects', async () => {
    const requested: string[] = [];
    const origin = await startServer((req, res) => {
      requested.push(req.url!);
      if (req.url === '/start') res.writeHead(302, { Location: '/other' });
      res.end('data');
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-dl-'));
    tempDirs.push(dir);
    const target = path.join(dir, 'item');
    const options = { allowHttpUrl: (url: string) => url === origin + '/start' };
    const redirected = await httpDownload(origin + '/start', target, options);
    const direct = await httpDownload(origin + '/other', target, options);
    expect(requested).toEqual(['/start']);
    expect(redirected.success).toBe(false);
    expect(direct.success).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('fails after exceeding the redirect limit', async () => {
    const baseUrl = await startServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', '/loop');
      res.end();
    });

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-'));
    tempDirs.push(tempDir);
    const destPath = path.join(tempDir, 'file.txt');
    const result = await httpDownload(`${baseUrl}/loop`, destPath, { maxRedirects: 2 });

    expect(result).toEqual({
      success: false,
      size: 0,
      error: 'Too many redirects (> 2)',
    });
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('does not forward cookies across cross-domain redirects', async () => {
    let forwardedCookie: string | undefined;
    const targetUrl = await startServer((req, res) => {
      forwardedCookie = req.headers.cookie;
      res.statusCode = 200;
      res.end('ok');
    }, 'localhost');

    const redirectUrl = await startServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', targetUrl);
      res.end();
    });

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-'));
    tempDirs.push(tempDir);
    const destPath = path.join(tempDir, 'redirect.txt');
    const result = await httpDownload(`${redirectUrl}/start`, destPath, { cookies: 'sid=abc' });

    expect(result).toEqual({ success: true, size: 2 });
    expect(forwardedCookie).toBeUndefined();
    expect(fs.readFileSync(destPath, 'utf8')).toBe('ok');
  });

  it('does not forward cookie headers across cross-domain redirects', async () => {
    let forwardedCookie: string | undefined;
    const targetUrl = await startServer((req, res) => {
      forwardedCookie = req.headers.cookie;
      res.statusCode = 200;
      res.end('ok');
    }, 'localhost');

    const redirectUrl = await startServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader('Location', targetUrl);
      res.end();
    });

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-'));
    tempDirs.push(tempDir);
    const destPath = path.join(tempDir, 'redirect-header.txt');
    const result = await httpDownload(`${redirectUrl}/start`, destPath, {
      headers: { Cookie: 'sid=header-cookie' },
    });

    expect(result).toEqual({ success: true, size: 2 });
    expect(forwardedCookie).toBeUndefined();
    expect(fs.readFileSync(destPath, 'utf8')).toBe('ok');
  });

  it('scopes the first request and recomputes cookie paths on a same-origin redirect', async () => {
    const seen: unknown[] = [];
    const server = await startServer((req, res) => {
      seen.push(req.headers.cookie);
      if (req.url === '/private/file') res.writeHead(302, { location: '/privately' });
      res.end('ok');
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-scope-'));
    tempDirs.push(dir);
    const base = { name: 'root', value: 'ok', domain: '127.0.0.1' };
    const result = await httpDownload(server + '/private/file', path.join(dir, 'file'), {
      cookies: 'raw=legacy',
      headers: { cookie: 'also=legacy' },
      browserCookies: [
        { ...base, name: 'private', path: '/private' }, base,
        { ...base, name: 'secure', secure: true },
        { ...base, name: 'expired', expirationDate: 1 },
        { ...base, name: 'other', domain: 'cdn.example' },
      ],
    });
    expect(result.success).toBe(true);
    expect(seen).toEqual(['private=ok; root=ok', 'root=ok']);
  });

  it('drops credentials on a port change, including a redirect back to the first origin', async () => {
    const seen: unknown[] = [];
    const record = ({ headers }: http.IncomingMessage) => seen.push([headers.cookie, headers.authorization]);
    const first = await startServer((req, res) => {
      record(req);
      if (req.url === '/start') res.writeHead(302, { location: second });
      res.end('ok');
    });
    const second = await startServer((req, res) => {
      record(req);
      res.writeHead(302, { location: first + '/end' });
      res.end();
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-scope-'));
    tempDirs.push(dir);
    const result = await httpDownload(first + '/start', path.join(dir, 'file'), {
      cookies: 'a=b', headers: { aUtHoRiZaTiOn: 'example' },
    });
    expect(result.success).toBe(true);
    expect(seen).toEqual([['a=b', 'example'], [undefined, undefined], [undefined, undefined]]);
  });

  it('bypasses proxy settings for loopback downloads', async () => {
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:9');

    const baseUrl = await startServer((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-'));
    tempDirs.push(tempDir);
    const destPath = path.join(tempDir, 'loopback.txt');
    const result = await httpDownload(`${baseUrl}/ok`, destPath);

    expect(result).toEqual({ success: true, size: 2 });
    expect(fs.readFileSync(destPath, 'utf8')).toBe('ok');
  });

  it.each(['complete', 'disconnect'])('isolates concurrent downloads when the second response will %s', async (outcome) => {
    let finishFirst: (() => void) | undefined;
    const baseUrl = await startServer((req, res) => {
      if (req.url === '/first') {
        res.write('first-');
        finishFirst = () => res.end('complete');
      } else if (outcome === 'complete') {
        res.end('second-complete');
      } else {
        req.socket.destroy();
      }
    });
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-concurrent-'));
    tempDirs.push(tempDir);
    const destPath = path.join(tempDir, 'file.txt');
    const first = httpDownload(`${baseUrl}/first`, destPath);

    let second;
    try {
      // Let the first response reach disk, then complete the second while it is open.
      await vi.waitFor(() => {
        expect(fs.readdirSync(tempDir).some((file) => fs.statSync(path.join(tempDir, file)).size > 0)).toBe(true);
      });
      second = await httpDownload(`${baseUrl}/second`, destPath);
      if (outcome === 'complete') expect(fs.readFileSync(destPath, 'utf8')).toBe('second-complete');
      else expect(fs.existsSync(destPath)).toBe(false);
    } finally {
      finishFirst?.();
    }

    expect(await first).toEqual({ success: true, size: 14 });
    if (outcome === 'complete') expect(second).toEqual({ success: true, size: 15 });
    else expect(second).toMatchObject({ success: false, size: 0, error: expect.any(String) });
    expect(fs.readFileSync(destPath, 'utf8')).toBe('first-complete');
    expect(fs.readdirSync(tempDir)).toEqual(['file.txt']);
  });

  it.each([false, true])('times out a stalled body without replacing an existing destination (%s)', async (existing) => {
    const baseUrl = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write('partial');
      // Bound the pre-fix failure: without a body timeout this completes successfully.
      const finish = setTimeout(() => res.end('late'), 600);
      res.once('close', () => clearTimeout(finish));
    });
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-timeout-'));
    tempDirs.push(tempDir);
    const destPath = path.join(tempDir, 'file.bin');
    if (existing) fs.writeFileSync(destPath, 'original');
    let received = 0;

    const result = await httpDownload(`${baseUrl}/stalled`, destPath, {
      timeout: 80,
      onProgress: (size) => { received = size; },
    });

    expect(result).toMatchObject({ success: false, size: 0, error: 'Download idle for 80 ms' });
    expect(received).toBeGreaterThan(0);
    expect(fs.readdirSync(tempDir)).toEqual(existing ? ['file.bin'] : []);
    if (existing) expect(fs.readFileSync(destPath, 'utf8')).toBe('original');
    else expect(fs.existsSync(destPath)).toBe(false);
  });

  it('allows a transfer to outlast its idle timeout while data keeps arriving', async () => {
    const baseUrl = await startServer((_req, res) => {
      res.write('start');
      let chunks = 0;
      const send = setInterval(() => {
        if (++chunks === 8) res.end('end');
        else res.write('.');
      }, 25);
      res.once('close', () => clearInterval(send));
    });
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-progress-'));
    tempDirs.push(dir);
    const dest = path.join(dir, 'file.bin');

    const result = await httpDownload(`${baseUrl}/steady`, dest, { timeout: 100 });

    expect(result).toEqual({ success: true, size: 15 });
    expect(fs.readFileSync(dest, 'utf8')).toBe('start.......end');
  });

  it.skipIf(process.platform === 'win32')('writes the Netscape cookie file with 0o600 owner-only permissions', async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-'));
    tempDirs.push(tempDir);
    const cookiesPath = path.join(tempDir, 'cookies.txt');

    exportCookiesToNetscape([
      { name: 'sid', value: 'secret', domain: 'example.com' },
    ], cookiesPath);

    const mode = fs.statSync(cookiesPath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('tightens an existing Netscape cookie file before rewriting it', async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-dl-'));
    tempDirs.push(tempDir);
    const cookiesPath = path.join(tempDir, 'cookies.txt');
    fs.writeFileSync(cookiesPath, 'stale-cookie', { mode: 0o644 });

    exportCookiesToNetscape([
      { name: 'sid', value: 'secret', domain: 'example.com' },
    ], cookiesPath);

    const mode = fs.statSync(cookiesPath).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(fs.readFileSync(cookiesPath, 'utf8')).toContain('sid\tsecret');
  });
});

describe('video-platform host detection', () => {
  it('matches real video-platform hosts (host or subdomain)', () => {
    for (const url of [
      'https://www.youtube.com/watch?v=abc',
      'https://youtu.be/abc',
      'https://m.bilibili.com/video/BV1xx',
      'https://twitter.com/u/status/1',
      'https://x.com/u/status/1',
      'https://www.tiktok.com/@u/video/1',
      'https://vimeo.com/12345',
      'https://www.twitch.tv/u',
    ]) {
      expect(requiresYtdlp(url)).toBe(true);
      expect(detectContentType(url)).toBe('video');
    }
  });

  it('does not match hosts that merely end with a token or carry it in the path', () => {
    // netflix.com / max.com / phoenix.com all *contain* the substring "x.com";
    // the path-only token "youtu.be-guide" must not match either.
    for (const url of [
      'https://netflix.com/watch/123',
      'https://www.phoenix.com/a.zip',
      'https://max.com/movie',
      'https://cdn.site.com/youtu.be-guide.bin',
      'https://notx.com/a',
    ]) {
      expect(requiresYtdlp(url)).toBe(false);
      expect(detectContentType(url)).not.toBe('video');
    }
  });

  it('returns false for an unparseable URL instead of throwing', () => {
    expect(requiresYtdlp('not a url')).toBe(false);
    expect(detectContentType('not a url')).toBe('binary');
  });

  it('classifies relative and protocol-relative media URLs by extension', () => {
    // Site JSON often returns unqualified media paths; `new URL()` rejects
    // them, so classification has to fall back to the raw path.
    expect(detectContentType('/media/photo.jpg')).toBe('image');
    expect(detectContentType('//cdn.example.com/clip.mp4')).toBe('video');
    expect(detectContentType('media/notes.md?v=2')).toBe('document');
    expect(detectContentType('/media/photo.jpg?w=320#top')).toBe('image');
  });
});

describe('sanitizeFilename', () => {
  it('replaces characters that are invalid in path segments', () => {
    expect(sanitizeFilename('a<b>c:d"e/f\\g|h?i*j')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(sanitizeFilename('tab\tand\nnewline')).toBe('tab_and_newline');
  });

  it('keeps ordinary titles readable', () => {
    expect(sanitizeFilename('How to build a browser CLI')).toBe('How_to_build_a_browser_CLI');
    expect(sanitizeFilename('A.B.C')).toBe('A.B.C');
    expect(sanitizeFilename('.env')).toBe('.env');
  });

  it('never returns a segment that resolves somewhere else', () => {
    // `..` used to survive sanitizing and made path.join(output, title) point
    // at the parent directory.
    for (const name of ['.', '..', '...', ' . . ', '?', '///']) {
      const segment = sanitizeFilename(name);
      // Either a real segment, or '' so the caller can supply its own fallback,
      // but never '.'/'..' or a name the filesystem would reinterpret.
      expect(segment).not.toMatch(/^\.+$/);
      if (!segment) continue;
      const joined = path.join('/output', segment);
      expect(path.dirname(joined)).toBe(path.join('/output'));
      expect(path.basename(joined)).toBe(segment);
    }
  });

  it('returns empty when nothing survives, so callers can pick a fallback', () => {
    expect(sanitizeFilename('???')).toBe('');
    expect(sanitizeFilename('   ')).toBe('');
    expect(sanitizeFilename('<>:"/\\|?*')).toBe('');
  });

  it('drops trailing dots that Windows would silently strip', () => {
    expect(sanitizeFilename('Hello.')).toBe('Hello');
    expect(sanitizeFilename('Hello... ')).toBe('Hello');
  });

  it('escapes Windows reserved device names, including with an extension', () => {
    for (const name of ['CON', 'nul', 'Aux.txt', 'COM1', 'lpt9.md']) {
      const segment = sanitizeFilename(name);
      expect(segment.startsWith('_')).toBe(true);
      expect(segment.slice(1).toLowerCase()).toBe(name.toLowerCase());
    }
    expect(sanitizeFilename('console')).toBe('console');
    expect(sanitizeFilename('COM10')).toBe('COM10');
  });

  it('validates the final segment after shortening it', () => {
    expect(sanitizeFilename('..hidden', 2)).toBe('');
    expect(sanitizeFilename('file.name', 5)).toBe('file');
    expect(sanitizeFilename('CONSOLE', 3)).toHaveLength(3);
    expect(sanitizeFilename('CONSOLE', 3)).not.toBe('CON');
    expect(sanitizeFilename('abc', 0)).toBe('');
    expect(generateFilename('https://example.org/...', 0)).toBe('example.org_1.bin');
  });

  it('honours maxLength without splitting a surrogate pair', () => {
    expect(sanitizeFilename('abcdefgh', 4)).toBe('abcd');
    expect(sanitizeFilename('abcd\u{1F600}', 5)).toBe('abcd');
    expect(sanitizeFilename('\u{1F600}\u{1F600}', 3)).toBe('\u{1F600}');
  });

  it('keeps names within the 255-byte limit of Linux filesystems', () => {
    const title = '中文标题'.repeat(40);
    const segment = sanitizeFilename(title);
    expect(title.startsWith(segment)).toBe(true);
    expect(Buffer.byteLength(`${segment}.md`)).toBeLessThanOrEqual(255);
    expect(sanitizeFilename('\u{1F600}'.repeat(100))).toMatch(/^\u{1F600}+$/u);
  });

  it('shortens a long file name before its extension', () => {
    for (const title of ['a'.repeat(230), '中文标题'.repeat(40)]) {
      const name = sanitizeFilenameWithExtension(`${title}.jpg`);
      expect(name.endsWith('.jpg')).toBe(true);
      expect(Buffer.byteLength(name)).toBeLessThanOrEqual(240);
    }
    expect(sanitizeFilenameWithExtension('photo.jpg')).toBe('photo.jpg');
    expect(sanitizeFilenameWithExtension('???.jpg')).toBe('.jpg');
  });

  it('gives each file of a batch its own name', () => {
    const reserved = new Set<string>();
    expect(['a.jpg', 'A.jpg', 'a_2.jpg', 'b', 'b'].map(name => reserveFilename(name, reserved)))
      .toEqual(['a.jpg', 'A_2.jpg', 'a_2_2.jpg', 'b', 'b_2']);
  });
});
