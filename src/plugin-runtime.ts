/** Plugin runtime paths must resolve package imports against the running host. */

import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getErrorMessage } from './errors.js';
import { log } from './logger.js';
import { getMonoreposDir } from './config-paths.js';

export function resolveHostOpencliRoot(startFile = fileURLToPath(import.meta.url)): string {
  let dir = path.dirname(startFile);

  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        if (pkg?.name === '@jackwener/opencli') {
          return dir;
        }
      } catch {
        // Keep walking; a malformed package.json should not hide an ancestor package root.
      }
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new Error(`Could not resolve the host OpenCLI package root from ${startFile}.`);
}

// Rename failures that mean "the destination exists and cannot be replaced".
// Windows refuses to rename over a directory junction (EPERM/EACCES); other
// platforms report a non-empty or existing destination.
const REPLACE_REFUSED = new Set(['EPERM', 'EACCES', 'EEXIST', 'ENOTEMPTY', 'EISDIR']);

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** Remove a link itself. unlink never follows a symlink or junction into the host package. */
function removeLink(linkPath: string): void {
  try {
    fs.unlinkSync(linkPath);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err;
  }
}

// Local plugin roots may themselves be links. Never create or replace
// anything through a linked dependency parent beneath the selected root.
export function hostPackagePath(root: string, createParents = false): string {
  let dir = root;
  for (const name of ['node_modules', '@jackwener']) {
    dir = path.join(dir, name);
    if (createParents && !fs.existsSync(dir)) {
      try { fs.mkdirSync(dir); } catch (err) {
        if (errorCode(err) !== 'EEXIST') throw err;
      }
    }
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Expected a real dependency directory at ${dir}`);
  }
  return path.join(dir, 'opencli');
}

/** Shared imports resolve from the repo root even after switching OpenCLI installations. */
export function linkPluginRuntime(pluginDir: string): boolean {
  try {
    if (fs.lstatSync(pluginDir).isSymbolicLink() && fs.existsSync(getMonoreposDir())) {
      const root = fs.realpathSync(getMonoreposDir());
      const relative = path.relative(root, fs.realpathSync(pluginDir));
      const [repo, ...subpath] = relative.split(path.sep);
      if (repo && repo !== '..' && !path.isAbsolute(relative) && subpath.length &&
          !linkHostOpencli(path.join(root, repo))) return false;
    }
    return linkHostOpencli(pluginDir);
  } catch (err) {
    log.warn(`Failed to resolve plugin ${pluginDir}: ${getErrorMessage(err)}`);
    return false;
  }
}

export function linkHostOpencli(pluginDir: string): boolean {
  let stagedLink: string | undefined;
  try {
    const hostRoot = resolveHostOpencliRoot();
    const hostRealpath = fs.realpathSync(hostRoot);
    const targetLink = hostPackagePath(pluginDir, true);
    const resolvesToHost = (): boolean => {
      try {
        return fs.realpathSync(targetLink) === hostRealpath;
      } catch (err) {
        if (errorCode(err) === 'ENOENT') return false;
        throw err;
      }
    };
    const current = fs.lstatSync(targetLink, { throwIfNoEntry: false });
    if (current?.isSymbolicLink() && resolvesToHost()) return true;

    if (current && !current.isSymbolicLink()) {
      // Only a real npm-installed copy is eligible for migration.
      const manifest = path.join(targetLink, 'package.json');
      if (!current.isDirectory() || !fs.lstatSync(manifest).isFile() ||
          JSON.parse(fs.readFileSync(manifest, 'utf8')).name !== '@jackwener/opencli') {
        throw new Error(`Refusing to replace unrelated data at ${targetLink}`);
      }
    }
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    stagedLink = `${targetLink}.host-${randomUUID()}`;
    fs.symlinkSync(hostRoot, stagedLink, linkType);
    publishHostLink(stagedLink, targetLink, resolvesToHost, current?.isDirectory() ?? false);
    // Success means the plugin imports this host, not that some link exists.
    if (!resolvesToHost()) {
      throw new Error(`${targetLink} does not resolve to the running host ${hostRealpath}`);
    }
    log.debug(`Linked host opencli into plugin: ${targetLink} → ${hostRoot}`);
    return true;
  } catch (err) {
    log.warn(`Failed to link host opencli at ${pluginDir}: ${getErrorMessage(err)}`);
    return false;
  } finally {
    if (stagedLink) {
      try { removeLink(stagedLink); } catch (err) {
        log.debug(`Could not remove temporary host link ${stagedLink}: ${getErrorMessage(err)}`);
      }
    }
  }
}

function publishHostLink(
  staged: string,
  target: string,
  resolvesToHost: () => boolean,
  installedCopy: boolean,
): void {
  if (!installedCopy) {
    try {
      fs.renameSync(staged, target);
      return;
    } catch (err) {
      if (resolvesToHost()) return;
      // Windows cannot rename over an existing junction.
      if (!REPLACE_REFUSED.has(errorCode(err) ?? '')) throw err;
      const current = fs.lstatSync(target, { throwIfNoEntry: false });
      if (current && !current.isSymbolicLink()) throw err;
    }
  }

  const backup = `${target}.stale-${randomUUID()}`;
  let moved = false;
  try {
    fs.renameSync(target, backup);
    moved = true;
  } catch (err) {
    if (resolvesToHost()) return;
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw err;
  }
  try {
    fs.renameSync(staged, target);
  } catch (err) {
    if (!resolvesToHost()) {
      if (moved && !fs.lstatSync(target, { throwIfNoEntry: false })) fs.renameSync(backup, target);
      throw err;
    }
  }
  if (moved) {
    try {
      if (installedCopy) fs.rmSync(backup, { recursive: true, force: true });
      else removeLink(backup);
    } catch (err) {
      log.warn(`Could not clean up old host package ${backup}: ${getErrorMessage(err)}`);
    }
  }
}
