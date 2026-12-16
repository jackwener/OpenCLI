/** Shared metadata for the build compiler and both runtime readers.
 * Keep this independent of the registry and discovery for shell completion. */
import type { OutputFormat } from './output-format.js';

export interface ManifestEntry {
  site: string;
  name: string;
  aliases?: string[];
  description: string;
  access: 'read' | 'write';
  example?: string;
  domain?: string;
  strategy: string;
  browser: boolean;
  args: Array<{
    name: string;
    /** Single-letter short alias for a named option (e.g. 'l' → -l); see registry Arg.short. */
    short?: string;
    type?: string;
    default?: unknown;
    required?: boolean;
    valueRequired?: boolean;
    positional?: boolean;
    help?: string;
    choices?: string[];
  }>;
  columns?: string[];
  pipeline?: Record<string, unknown>[];
  defaultFormat?: OutputFormat;
  type: 'js';
  /** Relative path from clis/ dir, e.g. 'bilibili/search.js' */
  modulePath?: string;
  /** Relative path to the source file from clis/ dir (e.g. 'site/cmd.js') */
  sourceFile?: string;
  /** Pre-navigation control — see CliCommand.navigateBefore */
  navigateBefore?: boolean | string;
  /** Site session lifecycle defaults — see CliCommand.siteSession */
  siteSession?: 'ephemeral' | 'persistent';
  /** Default browser window visibility — see CliCommand.defaultWindowMode */
  defaultWindowMode?: 'foreground' | 'background';
}

/** Check the catalog shape before discovery or completion sees the first row.
 * Full argument and session contracts are normalized by the registry. */
export function parseManifestEntries(raw: string, excluded?: ReadonlySet<string>) {
  const entries = JSON.parse(raw) as ManifestEntry[];
  if (!Array.isArray(entries)) throw new Error('Expected a command array');
  return entries.filter((entry): entry is ManifestEntry & { modulePath: string } => {
    if (typeof entry?.site !== 'string' || !entry.site.trim()) throw new Error('Missing command site');
    if (excluded?.has(entry.site.toLowerCase())) return false;
    if (typeof entry.name !== 'string' || !entry.name.trim()
        || typeof entry.modulePath !== 'string' || !entry.modulePath.trim()
        || (entry.args != null && !Array.isArray(entry.args))
        || (entry.aliases != null && (!Array.isArray(entry.aliases) || entry.aliases.some(a => typeof a !== 'string')))) {
      throw new Error(`Invalid command entry for ${entry.site}`);
    }
    return true;
  });
}
