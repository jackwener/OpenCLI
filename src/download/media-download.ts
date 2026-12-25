/**
 * Media download helper — shared logic for batch downloading images/videos.
 *
 * Used by: xiaohongshu/download, twitter/download, bilibili/download,
 * and future media adapters.
 *
 * Flow: MediaItem[] → DownloadProgressTracker → httpDownload/ytdlpDownload → results
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ArgumentError, getErrorMessage } from '../errors.js';
import {
  httpDownload,
  type DownloadOptions,
  ytdlpDownload,
  reserveFilename,
  sanitizeFilenameWithExtension,
} from './index.js';
import type { BrowserCookie } from '../types.js';
import { DownloadProgressTracker, formatBytes } from './progress.js';

// ============================================================
// Types
// ============================================================

export interface MediaItem {
  type: 'image' | 'video' | 'video-tweet' | 'video-ytdlp';
  url: string;
  /** Optional custom filename (without directory) */
  filename?: string;
}

export interface MediaDownloadOptions {
  output: string;
  /** Subdirectory inside output */
  subdir?: string;
  /** Cookie string for HTTP downloads */
  cookies?: string;
  /** Browser credentials scoped to the individual HTTP or yt-dlp URL */
  browserCookies?: BrowserCookie[];
  /** Applies to direct HTTP transfers, including every redirect. */
  allowHttpUrl?: DownloadOptions['allowHttpUrl'];
  /** HTTP idle timeout in ms (default: 30000 for images, 60000 for videos) */
  timeout?: number;
  /** File name prefix (default: 'download') */
  filenamePrefix?: string;
  /** Extra yt-dlp args */
  ytdlpExtraArgs?: string[];
  /** Whether to show progress (default: true) */
  verbose?: boolean;
}

export interface MediaDownloadResult {
  index: number;
  type: string;
  status: string;
  size: string;
}

// ============================================================
// Main API
// ============================================================

/**
 * Batch download media files with progress tracking.
 *
 * Handles:
 * - DownloadProgressTracker for terminal UX
 * - Automatic httpDownload vs ytdlpDownload routing via MediaItem.type
 * - Cookie export to Netscape format for yt-dlp (auto-cleanup)
 * - Directory creation
 * - Error handling with per-file results
 */
export async function downloadMedia(
  items: MediaItem[],
  options: MediaDownloadOptions,
): Promise<MediaDownloadResult[]> {
  const {
    output,
    subdir,
    cookies,
    browserCookies,
    timeout,
    filenamePrefix = 'download',
    ytdlpExtraArgs = [],
    verbose = true,
  } = options;

  if (!items || items.length === 0) {
    return [{ index: 0, type: '-', status: 'failed', size: 'No media found' }];
  }

  const outputDir = mediaDirectory(output, subdir);

  const tracker = new DownloadProgressTracker(items.length, verbose);
  const results: MediaDownloadResult[] = [];
  const reserved = new Set<string>();

  try {
    for (let i = 0; i < items.length; i++) {
      const media = items[i];
      const isVideo = media.type !== 'image';
      const ext = isVideo ? 'mp4' : 'jpg';
      const filename = reserveFilename(resolveMediaFilename(media.filename, filenamePrefix, i + 1, ext), reserved);
      const destPath = path.join(outputDir, filename);

      const progressBar = tracker.onFileStart(filename, i);

      try {
        let result: { success: boolean; size: number; error?: string };
        const useYtdlp = media.type === 'video-tweet' || media.type === 'video-ytdlp';

        if (useYtdlp) {
          result = await ytdlpDownload(media.url, destPath, {
            browserCookies,
            extraArgs: ytdlpExtraArgs,
            onProgress: (percent) => {
              if (progressBar) progressBar.update(percent, 100);
            },
          });
        } else {
          // Direct HTTP download for images and direct video URLs
          const dlTimeout = timeout || (isVideo ? 60000 : 30000);
          result = await httpDownload(media.url, destPath, {
            cookies,
            browserCookies,
            allowHttpUrl: options.allowHttpUrl,
            timeout: dlTimeout,
            onProgress: (received, total) => {
              if (progressBar) progressBar.update(received, total);
            },
          });
        }

        if (progressBar) {
          progressBar.complete(result.success, result.success ? formatBytes(result.size) : undefined);
        }
        tracker.onFileComplete(result.success);

        results.push({
          index: i + 1,
          type: media.type === 'video-tweet' || media.type === 'video-ytdlp' ? 'video' : media.type,
          status: result.success ? 'success' : 'failed',
          size: result.success ? formatBytes(result.size) : (result.error || 'unknown error'),
        });
      } catch (err) {
        const msg = getErrorMessage(err);
        if (progressBar) progressBar.fail(msg);
        tracker.onFileComplete(false);

        results.push({
          index: i + 1,
          type: media.type,
          status: 'failed',
          size: msg,
        });
      }
    }
  } finally {
    tracker.finish();
  }

  return results;
}

function mediaDirectory(output: string, subdir = ''): string {
  const parts = subdir.split(/[\\/]/);
  if (path.win32.parse(subdir).root || parts.some(part => part === '..' || part.includes(':'))) {
    throw new ArgumentError('Media subdirectory must be relative and stay inside the output directory');
  }
  let dir = output;
  fs.mkdirSync(dir, { recursive: true });
  for (const part of parts) {
    if (!part || part === '.') continue;
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) fs.mkdirSync(dir);
    else if (!stat.isDirectory()) throw new ArgumentError('Expected a real media subdirectory inside the output directory');
  }
  return dir;
}

function resolveMediaFilename(filename: string | undefined, prefix: string, index: number, ext: string): string {
  const safePrefix = sanitizePathSegment(path.basename(path.win32.basename(prefix))) || 'download';
  const fallback = `${safePrefix}_${index}.${ext}`;
  if (!filename) return fallback;

  const basename = path.basename(path.win32.basename(filename));
  const safeName = sanitizePathSegment(basename);
  return safeName || fallback;
}

function sanitizePathSegment(value: string): string {
  const sanitized = sanitizeFilenameWithExtension(value);
  return sanitized && sanitized !== '.' && sanitized !== '..' ? sanitized : '';
}
