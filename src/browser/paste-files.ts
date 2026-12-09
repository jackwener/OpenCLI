import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ArgumentError } from '../errors.js';
import type { TargetMatchLevel } from './target-resolver.js';

/** Hard upper bounds to keep daemon IPC payloads bounded (daemon HTTP limit is 1 MB). */
export const MAX_PASTE_FILES = 20;
export const MAX_PASTE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_PASTE_TOTAL_BYTES = 20 * 1024 * 1024;
export const PASTE_CHUNK_BYTES = 192 * 1024;

export interface PreparedPasteFile {
  path: string;
  name: string;
  mime: string;
  size: number;
  lastModified: number;
  chunks: string[];
}

export interface PasteFilesResult {
  pasted: boolean;
  files: number;
  file_names: string[];
  mime_types: string[];
  total_bytes: number;
  target: string;
  target_tag: string;
  focused: boolean;
  default_prevented: boolean;
  matches_n?: number;
  match_level?: TargetMatchLevel;
}

export interface PasteValidationError {
  code: string;
  message: string;
  hint?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

export function inferPasteMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function expandHomePath(raw: string): string {
  if (raw === '~') return os.homedir();
  if (raw.startsWith(`~${path.sep}`) || raw.startsWith('~/')) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return raw;
}

/**
 * Validate local file paths for `browser paste` before touching the browser.
 * Checks existence, regular-file type, file count, per-file size, and total size.
 */
export function validatePasteFilePaths(
  rawFiles: unknown,
): { files: string[] } | { error: PasteValidationError } {
  const inputs = Array.isArray(rawFiles) ? rawFiles : [];
  if (inputs.length === 0) {
    return {
      error: {
        code: 'usage_error',
        message: 'At least one file path is required.',
        hint: 'Example: opencli browser paste ./screenshot.png  or  opencli browser paste --target "#composer" ./a.png ./b.pdf',
      },
    };
  }
  if (inputs.length > MAX_PASTE_FILES) {
    return {
      error: {
        code: 'too_many_files',
        message: `Too many files to paste (${inputs.length}); maximum is ${MAX_PASTE_FILES}.`,
      },
    };
  }

  const files: string[] = [];
  let totalBytes = 0;
  for (const input of inputs) {
    const resolved = path.resolve(expandHomePath(String(input)));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      return { error: { code: 'file_not_found', message: `File not found: ${resolved}` } };
    }
    if (!stat.isFile()) {
      return { error: { code: 'not_a_file', message: `Not a regular file: ${resolved}` } };
    }
    if (stat.size > MAX_PASTE_FILE_BYTES) {
      return {
        error: {
          code: 'file_too_large',
          message: `File exceeds ${Math.round(MAX_PASTE_FILE_BYTES / (1024 * 1024))} MiB paste limit: ${resolved} (${stat.size} bytes)`,
        },
      };
    }
    totalBytes += stat.size;
    if (totalBytes > MAX_PASTE_TOTAL_BYTES) {
      return {
        error: {
          code: 'file_too_large',
          message: `Total paste payload exceeds ${Math.round(MAX_PASTE_TOTAL_BYTES / (1024 * 1024))} MiB limit (${totalBytes} bytes across ${files.length + 1} files).`,
        },
      };
    }
    files.push(resolved);
  }
  return { files };
}

/**
 * Validate and read local files into base64 chunks ready for browser injection.
 * Enforces the same structural limits for programmatic `page.pasteFiles()` callers.
 */
export function preparePasteFiles(rawFiles: string[]): { files: PreparedPasteFile[]; totalBytes: number } {
  const validated = validatePasteFilePaths(rawFiles);
  if ('error' in validated) {
    throw new ArgumentError(validated.error.message);
  }

  const prepared: PreparedPasteFile[] = [];
  let totalBytes = 0;
  for (const filePath of validated.files) {
    const stat = fs.statSync(filePath);
    if (stat.size > MAX_PASTE_FILE_BYTES) {
      throw new ArgumentError(`File exceeds ${Math.round(MAX_PASTE_FILE_BYTES / (1024 * 1024))} MiB paste limit: ${filePath}`);
    }
    const buf = fs.readFileSync(filePath);
    if (buf.length > MAX_PASTE_FILE_BYTES) {
      throw new ArgumentError(`File exceeds ${Math.round(MAX_PASTE_FILE_BYTES / (1024 * 1024))} MiB paste limit: ${filePath}`);
    }
    totalBytes += buf.length;
    if (totalBytes > MAX_PASTE_TOTAL_BYTES) {
      throw new ArgumentError(`Total paste payload exceeds ${Math.round(MAX_PASTE_TOTAL_BYTES / (1024 * 1024))} MiB limit.`);
    }

    const chunks: string[] = [];
    if (buf.length === 0) {
      chunks.push('');
    } else {
      for (let offset = 0; offset < buf.length; offset += PASTE_CHUNK_BYTES) {
        chunks.push(buf.subarray(offset, offset + PASTE_CHUNK_BYTES).toString('base64'));
      }
    }
    prepared.push({
      path: filePath,
      name: path.basename(filePath),
      mime: inferPasteMimeType(filePath),
      size: buf.length,
      lastModified: Math.trunc(stat.mtimeMs),
      chunks,
    });
  }
  return { files: prepared, totalBytes };
}

export function buildStagePasteChunkJs(stagingKey: string, fileIndex: number, chunkBase64: string): string {
  return `(() => {
    const key = ${JSON.stringify(stagingKey)};
    let store = window[key];
    if (!store || typeof store !== 'object') {
      store = {};
      Object.defineProperty(window, key, { value: store, writable: true, enumerable: false, configurable: true });
    }
    const idx = ${fileIndex};
    if (!Array.isArray(store[idx])) store[idx] = [];
    store[idx].push(${JSON.stringify(chunkBase64)});
    return store[idx].length;
  })()`;
}

export function buildCleanupPasteStagingJs(stagingKey: string): string {
  return `(() => { try { delete window[${JSON.stringify(stagingKey)}]; } catch {} return true; })()`;
}

export interface PasteDispatchFileMeta {
  name: string;
  mime: string;
  lastModified: number;
  chunkCount: number;
  inlineChunks?: string[];
}

export function buildPasteDispatchJs(
  stagingKey: string | null,
  filesMeta: PasteDispatchFileMeta[],
  useResolvedTarget: boolean,
): string {
  return `(() => {
    const stagingKey = ${JSON.stringify(stagingKey)};
    const filesMeta = ${JSON.stringify(filesMeta)};
    const useResolvedTarget = ${JSON.stringify(useResolvedTarget)};
    const cleanup = () => {
      if (stagingKey) {
        try { delete window[stagingKey]; } catch {}
      }
    };
    try {
      if (typeof DataTransfer === 'undefined' || typeof File === 'undefined') {
        return { ok: false, error: 'Page environment does not support DataTransfer/File APIs.' };
      }

      const resolveActiveTarget = () => {
        let el = document.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) {
          el = el.shadowRoot.activeElement;
        }
        return el || document.body || document.documentElement;
      };

      const targetEl = useResolvedTarget ? window.__resolved : resolveActiveTarget();
      if (!targetEl || targetEl.nodeType !== 1) {
        return {
          ok: false,
          error: useResolvedTarget
            ? 'Resolved paste target is not an element.'
            : 'No active or fallback DOM element is available to receive paste.',
        };
      }

      if (useResolvedTarget && typeof targetEl.focus === 'function') {
        try { targetEl.focus({ preventScroll: false }); } catch {}
      }

      const decodeChunks = (chunks) => {
        const parts = [];
        let total = 0;
        for (const b64 of chunks) {
          if (!b64) continue;
          const binary = atob(b64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          parts.push(bytes);
          total += bytes.length;
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          merged.set(part, offset);
          offset += part.length;
        }
        return merged;
      };

      const staged = stagingKey ? window[stagingKey] : null;
      const dt = new DataTransfer();
      const builtNames = [];
      for (let i = 0; i < filesMeta.length; i++) {
        const meta = filesMeta[i];
        const chunks = Array.isArray(meta.inlineChunks)
          ? meta.inlineChunks
          : (staged && Array.isArray(staged[i]) ? staged[i] : null);
        if (!chunks || chunks.length !== meta.chunkCount) {
          return { ok: false, error: 'Incomplete staged chunks for file ' + meta.name };
        }
        const bytes = decodeChunks(chunks);
        const file = new File([bytes], meta.name, {
          type: meta.mime,
          lastModified: meta.lastModified,
        });
        dt.items.add(file);
        builtNames.push(file.name);
      }

      if (dt.files.length !== filesMeta.length) {
        return {
          ok: false,
          error: 'DataTransfer accepted ' + dt.files.length + ' of ' + filesMeta.length + ' files.',
        };
      }

      let pasteEvent;
      try {
        pasteEvent = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
      } catch {
        pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
      }
      if (!pasteEvent.clipboardData || pasteEvent.clipboardData.files.length !== filesMeta.length) {
        try {
          Object.defineProperty(pasteEvent, 'clipboardData', {
            value: dt,
            configurable: true,
          });
        } catch {}
      }

      const notCanceled = targetEl.dispatchEvent(pasteEvent);
      const activeAfter = resolveActiveTarget();
      return {
        ok: true,
        files: dt.files.length,
        file_names: builtNames,
        target_tag: (targetEl.tagName || '').toLowerCase(),
        focused: activeAfter === targetEl,
        default_prevented: !notCanceled,
      };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    } finally {
      cleanup();
    }
  })()`;
}
