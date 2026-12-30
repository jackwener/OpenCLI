/**
 * Download utilities: HTTP downloads, yt-dlp wrapper, format conversion.
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { URL } from 'node:url';
import type { BrowserCookie } from '../types.js';
import { cookiesForUrl, cookieHeaderForUrl } from '../browser/cookies.js';
export { formatCookieHeader } from '../browser/cookies.js';
import { getErrorMessage } from '../errors.js';
import { fetchWithNodeNetwork } from '../node-network.js';

export type { BrowserCookie } from '../types.js';

export interface DownloadOptions {
  cookies?: string;
  /** Filter browser credentials against each request URL. */
  browserCookies?: BrowserCookie[];
  headers?: Record<string, string>;
  /** Maximum idle time in milliseconds while waiting for headers or the next chunk. */
  timeout?: number;
  onProgress?: (received: number, total: number) => void;
  maxRedirects?: number;
  /** Applied before the first HTTP request and each redirect, before adding any credentials. */
  allowHttpUrl?: (url: string) => boolean;
  /** Include the final response MIME type in the result. */
  includeContentType?: boolean;
}

export interface HttpDownloadResult {
  success: boolean;
  size: number;
  error?: string;
  contentType?: string;
  finalUrl?: string;
}

export interface YtdlpOptions {
  cookies?: string;
  /** Filter browser credentials against each request URL. */
  browserCookies?: BrowserCookie[];
  cookiesFile?: string;
  format?: string;
  extraArgs?: string[];
  onProgress?: (percent: number) => void;
}

/** Check if yt-dlp is available in PATH. */
export function checkYtdlp(): boolean {
  try {
    execFileSync(os.platform() === 'win32' ? 'where' : 'which', ['yt-dlp'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Domains that host video content and can be downloaded via yt-dlp. */
const VIDEO_PLATFORM_DOMAINS = [
  'youtube.com', 'youtu.be', 'bilibili.com', 'twitter.com',
  'x.com', 'tiktok.com', 'vimeo.com', 'twitch.tv',
];

/**
 * Whether a URL's host is a known video platform.
 *
 * Matches on the parsed hostname with a domain boundary (exact host or a
 * subdomain) rather than a raw substring of the whole URL. A plain
 * `url.includes('x.com')` wrongly classifies `netflix.com`, `max.com`, etc.
 * (and any URL whose path merely contains a token like `youtu.be`) as a
 * video platform, routing ordinary files to yt-dlp and mislabelling content
 * types. Mirrors the host-boundary check used in execution.ts.
 */
function isVideoPlatformUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return VIDEO_PLATFORM_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * Path portion of a URL, for extension sniffing.
 *
 * `new URL()` throws on relative (`/media/a.jpg`) and protocol-relative
 * (`//cdn.example.com/a.jpg`) values, which adapters hand us whenever a site's
 * JSON returns unqualified media paths. Trimming the query and hash by hand
 * keeps those classified by extension instead of throwing out of a caller that
 * has no reason to expect it. Mirrors the tolerance `isVideoPlatformUrl`
 * already has.
 */
function urlPathForExtension(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split(/[?#]/, 1)[0];
  }
}

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.ico', '.bmp', '.avif']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.avi', '.mov', '.mkv', '.flv', '.m3u8', '.ts']);
const DOC_EXTENSIONS = new Set(['.html', '.htm', '.json', '.xml', '.txt', '.md', '.markdown']);

/**
 * Detect content type from URL and optional headers.
 */
export function detectContentType(url: string, contentType?: string): 'image' | 'video' | 'document' | 'binary' {
  if (contentType) {
    if (contentType.startsWith('image/')) return 'image';
    if (contentType.startsWith('video/')) return 'video';
    if (contentType.startsWith('text/') || contentType.includes('json') || contentType.includes('xml')) return 'document';
  }

  const ext = path.extname(urlPathForExtension(url)).toLowerCase();

  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (isVideoPlatformUrl(url)) return 'video';
  if (DOC_EXTENSIONS.has(ext)) return 'document';
  return 'binary';
}

/**
 * Check if URL requires yt-dlp for download.
 */
export function requiresYtdlp(url: string): boolean {
  return isVideoPlatformUrl(url);
}

/**
 * HTTP download with progress callback.
 */
export async function httpDownload(
  url: string,
  destPath: string,
  options: DownloadOptions = {},
  redirectCount = 0,
): Promise<HttpDownloadResult> {
  const {
    cookies, browserCookies, headers = {}, timeout = 30000, onProgress, maxRedirects = 10, includeContentType = false,
  } = options;

  // Keep each in-flight download isolated, including its failure cleanup.
  const tempPath = path.join(path.dirname(destPath), `.opencli-download-${randomUUID()}.tmp`);

  const cleanupTempFile = async () => {
    try {
      await fs.promises.rm(tempPath, { force: true });
    } catch {
      // Ignore cleanup errors so the original failure is preserved.
    }
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    if (options.allowHttpUrl && !options.allowHttpUrl(url)) {
      return { success: false, size: 0, error: 'Download URL is outside the allowed media sources' };
    }
    const requestHeaders = new Headers(headers);
    if (!requestHeaders.has('user-agent')) {
      requestHeaders.set('User-Agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36');
    }
    if (browserCookies) requestHeaders.delete('cookie');
    const cookie = browserCookies ? cookieHeaderForUrl(browserCookies, url) : cookies;
    if (cookie) requestHeaders.set('Cookie', cookie);

    const response = await fetchWithNodeNetwork(url, {
      headers: requestHeaders,
      signal: controller.signal,
      redirect: 'manual',
    });
    timer.refresh();

    // Release the connection when we won't consume the response stream.
    if (response.status !== 200) await response.body?.cancel();

    // Handle redirects before creating any file handles.
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location) {
        if (redirectCount >= maxRedirects) {
          return { success: false, size: 0, error: `Too many redirects (> ${maxRedirects})` };
        }
        const redirectUrl = resolveRedirectUrl(url, location);
        const redirectOptions = new URL(url).origin === new URL(redirectUrl).origin
          ? options
          : { ...options, cookies: undefined, browserCookies: undefined, headers: publicHeaders(headers) };
        return httpDownload(redirectUrl, destPath, redirectOptions, redirectCount + 1);
      }
    }

    if (response.status !== 200) {
      return { success: false, size: 0, error: `HTTP ${response.status}` };
    }

    if (!response.body) {
      return { success: false, size: 0, error: 'Empty response body' };
    }

    const totalSize = parseInt(response.headers.get('content-length') || '0', 10);
    let received = 0;
    const progressStream = new Transform({
      transform(chunk, _encoding, callback) {
        timer.refresh();
        received += chunk.length;
        if (onProgress) onProgress(received, totalSize);
        callback(null, chunk);
      },
    });

    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    await pipeline(
      Readable.fromWeb(response.body as unknown as WebReadableStream),
      progressStream,
      fs.createWriteStream(tempPath),
      { signal: controller.signal },
    );
    clearTimeout(timer);
    await fs.promises.rename(tempPath, destPath);
    const contentType = includeContentType
      ? response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      : undefined;
    return {
      success: true,
      size: received,
      ...(includeContentType && { finalUrl: url }),
      ...(contentType && { contentType }),
    };
  } catch (err) {
    const error = controller.signal.aborted ? `Download idle for ${timeout} ms` : getErrorMessage(err);
    await cleanupTempFile();
    return { success: false, size: 0, error };
  } finally {
    clearTimeout(timer);
  }
}

export function resolveRedirectUrl(currentUrl: string, location: string): string {
  return new URL(location, currentUrl).toString();
}

// Custom headers can carry credentials too. A redirect never restores stripped headers.
function publicHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([key]) =>
    /^(accept|accept-language|user-agent|range)$/i.test(key)));
}

/**
 * Export cookies to Netscape format for yt-dlp.
 */
export function exportCookiesToNetscape(
  cookies: BrowserCookie[],
  filePath: string,
): void {
  const lines = [
    '# Netscape HTTP Cookie File',
    '# https://curl.se/docs/http-cookies.html',
    '# This is a generated file!  Do not edit.',
    '',
  ];

  for (const cookie of cookies) {
    // Chrome uses a leading dot for domain cookies; no dot means host-only.
    const domain = cookie.domain;
    const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const cookiePath = cookie.path || '/';
    if (/[\t\n\r]/.test(domain) || /[\t\n\r]/.test(cookiePath)) continue;
    const secure = cookie.secure ? 'TRUE' : 'FALSE';
    const expiry = typeof cookie.expirationDate === 'number' && cookie.expirationDate > 0
      ? Math.floor(cookie.expirationDate)
      : Math.floor(Date.now() / 1000) + 86400 * 365; // fallback: 1 year from now
    const safeName = cookie.name.replace(/[\t\n\r]/g, '');
    const safeValue = cookie.value.replace(/[\t\n\r]/g, '');
    lines.push(`${domain}\t${includeSubdomains}\t${cookiePath}\t${secure}\t${expiry}\t${safeName}\t${safeValue}`);
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // 0o600: file holds live session cookies, must be owner-only. fchmod before
  // writing also tightens a pre-existing broad file before new secrets land.
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, lines.join('\n'), 'utf8');
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * Download video using yt-dlp.
 */
export async function ytdlpDownload(
  url: string,
  destPath: string,
  options: YtdlpOptions = {},
): Promise<{ success: boolean; size: number; error?: string }> {
  const { cookiesFile, format = 'best', extraArgs = [], onProgress } = options;

  if (!checkYtdlp()) {
    return { success: false, size: 0, error: 'yt-dlp not installed. Install with: pip install yt-dlp' };
  }

  let privateDir: string | undefined;
  try {
    const dir = path.dirname(destPath);
    const args = ['--ignore-config', '-o', destPath, '-f', format, '--no-playlist', '--progress'];
    if (cookiesFile) {
      if (!fs.existsSync(cookiesFile)) {
        return { success: false, size: 0, error: 'Explicit yt-dlp cookies file not found' };
      }
      args.push('--cookies', cookiesFile);
    } else if (options.browserCookies) {
      const selected = cookiesForUrl(options.browserCookies, url);
      if (selected.length) {
        privateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-yt-'));
        const jar = path.join(privateDir, 'cookies.txt');
        exportCookiesToNetscape(selected, jar);
        args.push('--cookies', jar);
      }
    }
    fs.mkdirSync(dir, { recursive: true });
    args.push(...extraArgs, '--', url);
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let lastPercent = 0;
    let errorOutput = '';
    const progress = (data: Buffer) => {
      const match = data.toString().match(/(\d+\.?\d*)%/);
      if (!match || !onProgress) return;
      const percent = parseFloat(match[1]);
      if (percent > lastPercent) {
        lastPercent = percent;
        onProgress(percent);
      }
    };
    proc.stdout.on('data', progress);
    proc.stderr.on('data', (data: Buffer) => {
      if (errorOutput.length < 200) errorOutput += data.toString().slice(0, 200 - errorOutput.length);
      progress(data);
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      proc.once('error', reject);
      proc.once('close', resolve);
    });
    if (code !== 0) return { success: false, size: 0, error: errorOutput || `Exit code ${code}` };

    // A successful conversion can choose another container, never a prefix match or a partial file.
    let file = destPath;
    if (!fs.existsSync(file)) {
      const stem = path.parse(destPath).name;
      const alternate = fs.readdirSync(dir).find(name => path.parse(name).name === stem &&
        VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()));
      if (!alternate) return { success: false, size: 0, error: 'yt-dlp produced no video file' };
      file = path.join(dir, alternate);
    }
    return { success: true, size: fs.statSync(file).size };
  } catch (err) {
    return { success: false, size: 0, error: getErrorMessage(err) };
  } finally {
    if (privateDir) fs.rmSync(privateDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * Save document content to file.
 */
export async function saveDocument(
  content: string,
  destPath: string,
  format: 'json' | 'markdown' | 'html' | 'text' = 'markdown',
  metadata?: Record<string, unknown>,
): Promise<{ success: boolean; size: number; error?: string }> {
  try {
    const dir = path.dirname(destPath);
    fs.mkdirSync(dir, { recursive: true });

    let output: string;

    if (format === 'json') {
      output = JSON.stringify({ ...metadata, content }, null, 2);
    } else if (format === 'markdown') {
      // Add frontmatter if metadata exists
      const frontmatter = metadata ? `---\n${Object.entries(metadata).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\n` : '';
      output = frontmatter + content;
    } else {
      output = content;
    }

    fs.writeFileSync(destPath, output, 'utf-8');
    return { success: true, size: Buffer.byteLength(output, 'utf-8') };
  } catch (err) {
    return { success: false, size: 0, error: getErrorMessage(err) };
  }
}

// Windows reserves these names even with an extension.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

// Linux limits a name to 255 bytes, not characters. Leave room for the suffixes
// that callers and yt-dlp add, such as `.md` and `.f137.mp4.part`.
const MAX_FILENAME_BYTES = 240;

function limitBytes(value: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) return value.slice(0, end);
    end += char.length;
  }
  return value;
}

/** Return one usable path segment, or '' so the caller can choose a fallback. */
export function sanitizeFilename(name: string, maxLength: number = 200, maxBytes: number = MAX_FILENAME_BYTES): string {
  if (maxLength <= 0) return '';
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f\s]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  // Shortening can itself create a device name, a dot segment or half a surrogate.
  const shorten = (value: string) => limitBytes(value.slice(0, maxLength), maxBytes)
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/\.+$/, '');
  const safe = shorten(cleaned);
  return WINDOWS_RESERVED_NAME.test(safe) ? shorten(`_${safe}`) : safe;
}

/** Like sanitizeFilename, but a long name is shortened before its extension. */
export function sanitizeFilenameWithExtension(name: string): string {
  const safe = sanitizeFilename(name);
  const ext = path.extname(name.trim());
  if (!/^\.[a-z\d]{1,8}$/i.test(ext) || safe.endsWith(ext)) return safe;
  const stem = sanitizeFilename(name.trim().slice(0, -ext.length), 200 - ext.length, MAX_FILENAME_BYTES - ext.length);
  return stem ? stem + ext : safe;
}

/**
 * Return `name`, or `name_2`, `name_3`, ... if another file of the same batch uses it.
 * macOS and Windows treat names that differ only in case as the same file.
 */
export function reserveFilename(name: string, reserved: Set<string>): string {
  const { name: stem, ext } = path.parse(name);
  let candidate = name;
  for (let n = 2; reserved.has(candidate.toLowerCase()); n++) candidate = `${stem}_${n}${ext}`;
  reserved.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Generate filename from URL if not provided.
 */
export function generateFilename(url: string, index: number, extension?: string): string {
  try {
    const parsedUrl = new URL(url);
    const pathname = parsedUrl.pathname;
    const basename = path.basename(pathname);

    if (basename && basename !== '/' && basename.includes('.')) {
      const filename = sanitizeFilenameWithExtension(basename);
      if (filename) return filename;
    }

    // Generate from hostname and index
    const ext = extension || detectExtension(url);
    const hostname = parsedUrl.hostname.replace(/^www\./, '');
    return sanitizeFilename(`${hostname}_${index + 1}${ext}`);
  } catch {
    const ext = extension || '.bin';
    return sanitizeFilename(`download_${index + 1}${ext}`);
  }
}

/**
 * Detect file extension from URL.
 */
function detectExtension(url: string): string {
  const type = detectContentType(url);
  switch (type) {
    case 'image': return '.jpg';
    case 'video': return '.mp4';
    case 'document': return '.md';
    default: return '.bin';
  }
}

/**
 * Get temp directory for cookie files.
 */
export function getTempDir(): string {
  return path.join(os.tmpdir(), 'opencli-download');
}
