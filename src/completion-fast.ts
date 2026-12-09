/**
 * Lightweight manifest-based completion for the fast path.
 *
 * This module MUST NOT import registry, discovery, or any heavy module.
 * It only reads pre-compiled cli-manifest.json files synchronously.
 */

import * as fs from 'node:fs';
import {
  BUILTIN_COMMANDS,
  bashCompletionScript,
  zshCompletionScript,
  fishCompletionScript,
} from './completion-shared.js';

interface ManifestCompletionEntry {
  site: string;
  name: string;
  aliases?: string[];
}

/**
 * Returns true only if ALL manifest files exist and are readable.
 * If any source lacks a manifest (e.g. user adapters without a compiled manifest),
 * the fast path must not be used — otherwise those adapters would silently
 * disappear from completion results.
 */
export function hasAllManifests(manifestPaths: string[]): boolean {
  for (const p of manifestPaths) {
    try {
      fs.accessSync(p);
    } catch {
      return false;
    }
  }
  return manifestPaths.length > 0;
}

export interface ManifestCompletionOptions {
  /** Per-manifest site exclusions (key = exact manifestPath, value = lowercase site names). */
  excludeSitesByManifest?: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Lightweight completion that reads directly from manifest JSON files,
 * bypassing full CLI discovery and adapter loading.
 */
export function getCompletionsFromManifest(
  words: string[],
  cursor: number,
  manifestPaths: string[],
  opts: ManifestCompletionOptions = {},
): string[] | null {
  const entries = loadManifestEntries(manifestPaths, opts.excludeSitesByManifest);
  if (entries === null) {
    return null;
  }

  if (cursor <= 1) {
    const sites = new Set<string>();
    for (const entry of entries) {
      sites.add(entry.site);
    }
    return [...BUILTIN_COMMANDS, ...sites].sort();
  }

  const site = words[0];
  if (BUILTIN_COMMANDS.includes(site)) {
    return [];
  }

  if (cursor === 2) {
    const subcommands: string[] = [];
    for (const entry of entries) {
      if (entry.site === site) {
        subcommands.push(entry.name);
        if (entry.aliases?.length) subcommands.push(...entry.aliases);
      }
    }
    return [...new Set(subcommands)].sort();
  }

  return [];
}

// ── Shell script generators (re-exported from shared, no registry dependency) ───────

const SHELL_SCRIPTS: Record<string, () => string> = {
  bash: bashCompletionScript,
  zsh: zshCompletionScript,
  fish: fishCompletionScript,
};

/**
 * Print completion script for the given shell. Returns true if handled, false if unknown shell.
 */
export function printCompletionScriptFast(shell: string): boolean {
  const gen = SHELL_SCRIPTS[shell];
  if (!gen) return false;
  process.stdout.write(gen());
  return true;
}

function loadManifestEntries(
  manifestPaths: string[],
  excludeSitesByManifest?: ReadonlyMap<string, ReadonlySet<string>>,
): ManifestCompletionEntry[] | null {
  const entries: ManifestCompletionEntry[] = [];
  if (manifestPaths.length === 0) return null;
  for (const manifestPath of manifestPaths) {
    try {
      const raw = fs.readFileSync(manifestPath, 'utf-8');
      const manifest = JSON.parse(raw) as ManifestCompletionEntry[];
      if (!Array.isArray(manifest)) return null;
      const excluded = excludeSitesByManifest?.get(manifestPath);
      if (excluded && excluded.size > 0) {
        for (const entry of manifest) {
          if (!excluded.has(entry.site.toLowerCase())) entries.push(entry);
        }
      } else {
        entries.push(...manifest);
      }
    } catch {
      return null;
    }
  }
  return entries;
}
