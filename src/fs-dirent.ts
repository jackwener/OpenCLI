/**
 * Symlink- and Windows junction-aware fs.Dirent helpers.
 *
 * fs.readdir / fs.readdirSync with `{ withFileTypes: true }` returns Dirent
 * objects where `isDirectory()` and `isFile()` are `false` for symlinks and
 * Windows NTFS directory junctions (`isSymbolicLink()` is `true`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function isExpectedLinkTargetError(err: unknown): boolean {
  const code = errorCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function isDirectoryEntry(
  entry: fs.Dirent,
  entryPath: string,
  onUnexpectedError?: (err: unknown) => void,
): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;

  try {
    return (await fs.promises.stat(entryPath)).isDirectory();
  } catch (err) {
    if (!isExpectedLinkTargetError(err)) {
      onUnexpectedError?.(err);
    }
    return false;
  }
}

export async function isFileEntry(
  entry: fs.Dirent,
  entryPath: string,
  onUnexpectedError?: (err: unknown) => void,
): Promise<boolean> {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;

  try {
    return (await fs.promises.stat(entryPath)).isFile();
  } catch (err) {
    if (!isExpectedLinkTargetError(err)) {
      onUnexpectedError?.(err);
    }
    return false;
  }
}

/**
 * Matches real directories, directory symlinks/junctions, and dangling or
 * cyclic symlinks (while excluding regular files and symlinks to regular files).
 */
export async function isDirectoryOrDanglingLinkEntry(
  entry: fs.Dirent,
  entryPath: string,
): Promise<boolean> {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;

  try {
    return (await fs.promises.stat(entryPath)).isDirectory();
  } catch (err) {
    const code = errorCode(err);
    return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP';
  }
}

export async function filterDirectoryEntries(
  dir: string,
  entries: fs.Dirent[],
  onUnexpectedError?: (entryPath: string, err: unknown) => void,
): Promise<fs.Dirent[]> {
  const resolved = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(dir, entry.name);
      return (await isDirectoryEntry(entry, entryPath, (err) => onUnexpectedError?.(entryPath, err)))
        ? entry
        : null;
    }),
  );
  return resolved.filter((entry): entry is fs.Dirent => entry !== null);
}

export function isDirectoryEntrySync(entry: fs.Dirent, entryPath: string): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;

  try {
    return fs.statSync(entryPath).isDirectory();
  } catch {
    return false;
  }
}

export function isFileEntrySync(entry: fs.Dirent, entryPath: string): boolean {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;

  try {
    return fs.statSync(entryPath).isFile();
  } catch {
    return false;
  }
}
