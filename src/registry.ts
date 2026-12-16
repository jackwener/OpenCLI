/**
 * Core registry: Strategy enum, Arg/CliCommand interfaces, cli() registration.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { ConfigError } from './errors.js';
import type { IPage } from './types.js';

export enum Strategy {
  PUBLIC = 'public',
  LOCAL = 'local',
  COOKIE = 'cookie',
  INTERCEPT = 'intercept',
  UI = 'ui',
}

export interface Arg {
  name: string;
  /** Unique ASCII letter for a named option. Both forms set kwargs[name]. */
  short?: string;
  type?: string;
  default?: unknown;
  required?: boolean;
  valueRequired?: boolean;
  positional?: boolean;
  help?: string;
  choices?: string[];
}

export type CommandArgs = Record<string, any>;
export type BrowserCommandFunc = (page: IPage, kwargs: CommandArgs, debug?: boolean) => Promise<unknown>;
export type NonBrowserCommandFunc = (kwargs: CommandArgs, debug?: boolean) => Promise<unknown>;
export type CommandAccess = 'read' | 'write';
export type CommandOrigin = 'builtin' | 'user' | 'override' | 'plugin';
export type SiteSessionMode = 'ephemeral' | 'persistent';

export interface AuthStatusMetadata {
  quickCheck?: BrowserCommandFunc;
  refresh?: BrowserCommandFunc;
}

interface BaseCliCommand {
  site: string;
  name: string;
  aliases?: string[];
  description: string;
  access: CommandAccess;
  /** Canonical invocation shown in agent-facing help. Generated when omitted. */
  example?: string;
  domain?: string;
  strategy?: Strategy;
  args: Arg[];
  columns?: string[];
  pipeline?: Record<string, unknown>[];
  /** Origin of this command: 'yaml', 'ts', or plugin name. */
  source?: string;
  /** Discovery tier for runtime catalogs and desktop UI badges. */
  origin?: CommandOrigin;
  footerExtra?: (kwargs: CommandArgs) => string | undefined;
  validateArgs?: (kwargs: CommandArgs) => void;
  /**
   * Control pre-navigation and browser-session requirement.
   *
   * After normalizeCommand() expands strategy, this field carries the
   * resolved runtime intent:
   *
   * - `undefined`: no pre-navigation, browser session decided by pipeline steps
   * - `false`: explicitly skip pre-navigation (adapter handles its own navigation)
   * - `true`: needs authenticated browser context but no specific pre-nav URL
   *   (e.g. INTERCEPT/UI adapters, or COOKIE without domain)
   * - `string`: pre-navigate to this URL before running the adapter
   *   (e.g. `'https://x.com'` for COOKIE strategy with domain)
   *
   * Adapter authors can set this explicitly to override the strategy-based default.
   */
  navigateBefore?: boolean | string;
  /** Site session lifecycle for adapter commands. */
  siteSession?: SiteSessionMode;
  /** Default browser window mode for commands whose UX requires visibility. */
  defaultWindowMode?: 'foreground' | 'background';
  /** Override the default CLI output format when the user does not pass -f/--format. */
  defaultFormat?: 'table' | 'plain' | 'json' | 'yaml' | 'yml' | 'md' | 'markdown' | 'csv';
  /** Optional auth-status metadata attached by shared auth adapters. */
  authStatus?: AuthStatusMetadata;
}

export interface BrowserCliCommand extends BaseCliCommand {
  /** Browser commands receive an IPage. Omitted means true after normalization. */
  browser?: true;
  func?: BrowserCommandFunc;
}

export interface NonBrowserCliCommand extends BaseCliCommand {
  /** Non-browser commands do not receive a page argument. */
  browser: false;
  func?: NonBrowserCommandFunc;
}

export type CliCommand = BrowserCliCommand | NonBrowserCliCommand;
type RawCliCommand = BaseCliCommand & {
  browser?: boolean;
  func?: BrowserCommandFunc | NonBrowserCommandFunc;
};

/** Internal extension for lazy-loaded TS modules (not exposed in public API) */
export type InternalCliCommand = CliCommand & {
  _lazy?: boolean;
  _modulePath?: string;
};

type RequiredCliOptions = {
  site: string;
  name: string;
  access: CommandAccess;
  description?: string;
  args?: Arg[];
};

type BrowserStrategy = Exclude<Strategy, Strategy.PUBLIC | Strategy.LOCAL>;
type BrowserCliOptions = Partial<Omit<BrowserCliCommand, 'args' | 'description' | 'browser' | 'strategy' | 'origin'>> & RequiredCliOptions & (
  | { browser: true; strategy?: Strategy }
  | { browser?: true; strategy?: BrowserStrategy }
);
type NonBrowserCliOptions = Partial<Omit<NonBrowserCliCommand, 'args' | 'description' | 'origin'>> & RequiredCliOptions & (
  | { browser: false }
  | { strategy: Strategy.PUBLIC | Strategy.LOCAL; browser?: false }
);

export type CliOptions = BrowserCliOptions | NonBrowserCliOptions;

// Use globalThis to ensure a single shared registry across all module instances.
// This is critical for TS plugins loaded via npm link / peerDependency — without
// this, the plugin's import creates a separate module instance with its own Map.
declare global {
  var __opencli_registry__: Map<string, CliCommand> | undefined;
  var __opencli_registration_scope__: AsyncLocalStorage<Map<string, CliCommand>> | undefined;
}
const _registry: Map<string, CliCommand> =
  globalThis.__opencli_registry__ ??= new Map<string, CliCommand>();

export function cli(opts: CliOptions): CliCommand {
  const cmd: RawCliCommand = {
    site: opts.site,
    name: opts.name,
    aliases: opts.aliases,
    description: opts.description ?? '',
    access: opts.access,
    example: opts.example,
    domain: opts.domain,
    strategy: opts.strategy,
    browser: opts.browser,
    args: opts.args ?? [],
    columns: opts.columns,
    func: opts.func,
    pipeline: opts.pipeline,
    footerExtra: opts.footerExtra,
    validateArgs: opts.validateArgs,
    navigateBefore: opts.navigateBefore,
    siteSession: opts.siteSession,
    defaultWindowMode: opts.defaultWindowMode,
    defaultFormat: opts.defaultFormat,
    authStatus: opts.authStatus,
  };

  registerCommand(cmd);
  return getRegistry().get(fullName(cmd))!;
}

export function getRegistry(): Map<string, CliCommand> {
  return globalThis.__opencli_registration_scope__?.getStore() ?? _registry;
}

// Both manifest compilation and user module loading need the commands
// registered by one import without publishing side effects to other callers.
export async function collectRegistrations<T>(load: () => Promise<T>) {
  const scope = globalThis.__opencli_registration_scope__ ??= new AsyncLocalStorage();
  const commands = new Map<string, CliCommand>();
  const result = await scope.run(commands, load);
  return { result, commands };
}

export function fullName(cmd: Pick<BaseCliCommand, 'site' | 'name'>): string {
  return `${cmd.site}/${cmd.name}`;
}

/**
 * Snapshot canonical command entries (ignoring alias keys) so origin tagging
 * is immune to added or colliding command aliases.
 */
export function snapshotCanonicalCommands(
  registry: ReadonlyMap<string, CliCommand>,
): Map<string, CliCommand> {
  const snapshot = new Map<string, CliCommand>();
  for (const [key, cmd] of registry.entries()) {
    if (key === fullName(cmd)) snapshot.set(key, cmd);
  }
  return snapshot;
}

/**
 * Stamp `origin` on commands added or replaced since `beforeSnapshot`.
 * Evaluates strictly on canonical `site/name` keys so new aliases on an
 * override never downgrade `'override'` to `'user'`, and user aliases
 * colliding with built-in aliases never misclassify `'user'` as `'override'`.
 */
export function stampDiscoveredOrigins(
  registry: ReadonlyMap<string, CliCommand>,
  beforeSnapshot: ReadonlyMap<string, CliCommand>,
  tier: 'builtin' | 'user' | 'plugin',
): void {
  for (const [key, cmd] of registry.entries()) {
    if (key !== fullName(cmd)) continue;
    if (tier === 'builtin') {
      cmd.origin ??= 'builtin';
      continue;
    }
    if (beforeSnapshot.get(key) === cmd) continue;
    cmd.origin = tier === 'plugin'
      ? 'plugin'
      : beforeSnapshot.has(key)
        ? 'override'
        : 'user';
  }
}

export function strategyLabel(cmd: CliCommand): string {
  return cmd.strategy ?? Strategy.PUBLIC;
}

/**
 * Normalize a command's runtime fields. This is the single place where
 * `strategy` is decoded into the concrete fields that the execution path
 * reads (`browser`, `navigateBefore`). After normalization, execution code
 * (resolvePreNav, shouldUseBrowserSession) never reads `cmd.strategy`.
 *
 * `strategy` itself is preserved as metadata for `opencli list`, cascade
 * probe, adapter generation, and human documentation.
 *
 * Override priority (highest wins):
 *   1. Explicit field on the command (`browser: false`, `navigateBefore: false`)
 *   2. Derived from strategy + domain (the defaults below)
 */
function assertShortOptions(cmd: RawCliCommand): void {
  let used: Set<string> | undefined;
  for (const arg of cmd.args) {
    if (arg.short === undefined) continue;
    used ??= new Set(['f', 'v', 'h']);
    if (arg.positional || typeof arg.short !== 'string' || !/^[A-Za-z]$/.test(arg.short) || used.has(arg.short)) {
      throw new ConfigError(
        `Invalid or duplicate short option for ${fullName(cmd)} argument "${arg.name}".`,
        'Use a unique ASCII letter for a named option. The flags -f, -v and -h are reserved.',
      );
    }
    used.add(arg.short);
  }
}

function normalizeCommand(cmd: RawCliCommand): CliCommand {
  assertCommandAccess(cmd);
  assertSiteSession(cmd);
  assertShortOptions(cmd);

  const strategy = cmd.strategy ?? (cmd.browser === false ? Strategy.PUBLIC : Strategy.COOKIE);
  const browser = cmd.browser ?? (strategy !== Strategy.PUBLIC && strategy !== Strategy.LOCAL);

  let navigateBefore = cmd.navigateBefore;
  if (navigateBefore === undefined) {
    if (strategy === Strategy.COOKIE && cmd.domain) {
      navigateBefore = `https://${cmd.domain}`;
    } else if (strategy !== Strategy.PUBLIC && strategy !== Strategy.LOCAL) {
      // Non-PUBLIC without domain: needs authenticated browser context
      // but no specific pre-navigation URL. `true` signals this to
      // shouldUseBrowserSession without triggering resolvePreNav.
      navigateBefore = true;
    }
  }

  return browser
    ? { ...cmd, strategy, browser: true, navigateBefore } as BrowserCliCommand
    : { ...cmd, strategy, browser: false, navigateBefore } as NonBrowserCliCommand;
}

function assertCommandAccess(cmd: Pick<RawCliCommand, 'site' | 'name'> & { access?: unknown }): asserts cmd is RawCliCommand {
  if (cmd.access === 'read' || cmd.access === 'write') return;
  const key = `${cmd.site}/${cmd.name}`;
  throw new Error(`Command ${key} must declare access: 'read' | 'write'`);
}

function assertSiteSession(cmd: Pick<RawCliCommand, 'site' | 'name'> & { siteSession?: unknown }): void {
  if (cmd.siteSession === undefined) return;
  const key = `${cmd.site}/${cmd.name}`;
  if (cmd.siteSession !== 'ephemeral' && cmd.siteSession !== 'persistent') {
    throw new Error(`Command ${key} siteSession must be one of: ephemeral, persistent`);
  }
}

export function registerCommand(cmd: RawCliCommand): void {
  const registry = getRegistry();
  const normalized = normalizeCommand(cmd);
  const canonicalKey = fullName(normalized);
  const existing = registry.get(canonicalKey);
  if (existing) {
    if (fullName(existing) === canonicalKey) {
      if (existing.aliases) {
        for (const alias of existing.aliases) {
          const aliasKey = `${existing.site}/${alias}`;
          if (registry.get(aliasKey) === existing) {
            registry.delete(aliasKey);
          }
        }
      }
    } else if (existing.aliases) {
      const remaining = existing.aliases.filter(alias => `${existing.site}/${alias}` !== canonicalKey);
      existing.aliases = remaining.length > 0 ? remaining : undefined;
    }
  }

  const aliases = normalizeAliases(normalized.aliases, normalized.name);
  normalized.aliases = aliases.length > 0 ? aliases : undefined;
  registry.set(canonicalKey, normalized);
  for (const alias of aliases) {
    const aliasKey = `${normalized.site}/${alias}`;
    const prevAtAlias = registry.get(aliasKey);
    if (prevAtAlias && prevAtAlias !== normalized) {
      if (fullName(prevAtAlias) === aliasKey) {
        if (prevAtAlias.aliases) {
          for (const prevAlias of prevAtAlias.aliases) {
            const prevAliasKey = `${prevAtAlias.site}/${prevAlias}`;
            if (registry.get(prevAliasKey) === prevAtAlias) {
              registry.delete(prevAliasKey);
            }
          }
        }
      } else if (prevAtAlias.aliases) {
        const remaining = prevAtAlias.aliases.filter(a => `${prevAtAlias.site}/${a}` !== aliasKey);
        prevAtAlias.aliases = remaining.length > 0 ? remaining : undefined;
      }
    }
    registry.set(aliasKey, normalized);
  }
}

function normalizeAliases(aliases: string[] | undefined, commandName: string): string[] {
  if (!Array.isArray(aliases) || aliases.length === 0) return [];

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const alias of aliases) {
    const value = typeof alias === 'string' ? alias.trim() : '';
    if (!value || value === commandName || seen.has(value)) continue;
    seen.add(value);
    normalized.push(value);
  }
  return normalized;
}
