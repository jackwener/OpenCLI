/**
 * CLI discovery: finds JS CLI definitions and registers them.
 *
 * Supports two modes:
 * 1. FAST PATH (manifest): If a pre-compiled cli-manifest.json exists,
 *    registers commands instantly. JS modules are loaded lazily only
 *    when their command is executed.
 * 2. FALLBACK (filesystem scan): Traditional runtime discovery for development.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { type InternalCliCommand, Strategy, registerCommand } from './registry.js';
import { getErrorMessage } from './errors.js';
import { filterDirectoryEntries, isDirectoryEntry, isFileEntry } from './fs-dirent.js';
import { isSymbolicLinkPath, registerLinkedAdapterRoot } from './linked-adapter-hooks.js';
import { log } from './logger.js';
import type { ManifestEntry } from './manifest-types.js';
import { getOpenCliConfigDir, getPluginsDir, getUserClisDir } from './config-paths.js';
import { findPackageRoot, getCliManifestPath } from './package-paths.js';
import { linkHostOpencli } from './plugin-runtime.js';

/** User runtime directory: $OPENCLI_CONFIG_DIR or ~/.opencli */
export const USER_OPENCLI_DIR = getOpenCliConfigDir();
/** User CLIs directory: $OPENCLI_CONFIG_DIR/clis or ~/.opencli/clis */
export const USER_CLIS_DIR = getUserClisDir();
/** Plugins directory: $OPENCLI_CONFIG_DIR/plugins or ~/.opencli/plugins/ */
export const PLUGINS_DIR = getPluginsDir();
/** Matches files that register commands via cli() or lifecycle hooks */
const PLUGIN_MODULE_PATTERN = /\b(?:cli|registerSiteAuthCommands|onStartup|onBeforeExecute|onAfterExecute)\s*\(/;
const YAML_ADAPTER_EXT_RE = /\.ya?ml$/i;
const warnedYamlAdapterPaths = new Set<string>();
const cliModuleLoadResults = new Map<string, Promise<boolean>>();

function parseStrategy(rawStrategy: string | undefined, fallback: Strategy = Strategy.COOKIE): Strategy {
  if (!rawStrategy) return fallback;
  const key = rawStrategy.toUpperCase() as keyof typeof Strategy;
  return Strategy[key] ?? fallback;
}

const PACKAGE_ROOT = findPackageRoot(fileURLToPath(import.meta.url));

/**
 * Ensure ~/.opencli/node_modules/@jackwener/opencli symlink exists so that
 * user CLIs in ~/.opencli/clis/ can `import { cli } from '@jackwener/opencli/registry'`.
 *
 * This is the sole resolution mechanism — adapters use package exports
 * (e.g. `@jackwener/opencli/registry`, `@jackwener/opencli/errors`) and
 * Node.js resolves them through this symlink.
 */
export async function ensureUserCliCompatShims(baseDir: string = getOpenCliConfigDir()): Promise<void> {
  await fs.promises.mkdir(baseDir, { recursive: true });

  // package.json for ESM resolution in ~/.opencli/
  const pkgJsonPath = path.join(baseDir, 'package.json');
  const pkgJsonContent = `${JSON.stringify({ name: 'opencli-user-runtime', private: true, type: 'module' }, null, 2)}\n`;
  try {
    const existing = await fs.promises.readFile(pkgJsonPath, 'utf-8');
    if (existing !== pkgJsonContent) await fs.promises.writeFile(pkgJsonPath, pkgJsonContent, 'utf-8');
  } catch {
    await fs.promises.writeFile(pkgJsonPath, pkgJsonContent, 'utf-8');
  }

  // Create node_modules/@jackwener/opencli symlink pointing to the installed package root.
  const opencliRoot = PACKAGE_ROOT;
  const symlinkDir = path.join(baseDir, 'node_modules', '@jackwener');
  const symlinkPath = path.join(symlinkDir, 'opencli');
  try {
    let needsUpdate = true;
    try {
      const existing = await fs.promises.readlink(symlinkPath);
      if (existing === opencliRoot) needsUpdate = false;
    } catch { /* doesn't exist */ }
    if (needsUpdate) {
      await fs.promises.mkdir(symlinkDir, { recursive: true });
      try { await fs.promises.rm(symlinkPath, { recursive: true, force: true }); } catch { /* doesn't exist */ }
      const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
      await fs.promises.symlink(opencliRoot, symlinkPath, symlinkType);
    }
  } catch (err) {
    log.warn(`Could not create symlink at ${symlinkPath}: ${getErrorMessage(err)}`);
  }
}

/**
 * Ensure the user adapters directory exists.
 *
 * With smart sync, ~/.opencli/clis/ only holds files that differ from the
 * package baseline (upstream-synced cache + autofix output + user overrides).
 * Built-in adapters are loaded directly from the installed package.
 */
export async function ensureUserAdapters(): Promise<void> {
  await fs.promises.mkdir(getUserClisDir(), { recursive: true });
}

export interface DiscoverClisOptions {
  /** Normalized (lowercase) site names to skip during discovery. */
  disabledSites?: ReadonlySet<string>;
}

/**
 * Discover and register CLI commands.
 * Uses pre-compiled manifest when available for instant startup.
 */
export async function discoverClis(...dirs: string[]): Promise<void> {
  await discoverClisWithOptions(dirs);
}

/**
 * Discover and register CLI commands with optional site filtering
 * (used to honor `disabledSites` on built-in adapters without touching user/plugin overrides).
 */
export async function discoverClisWithOptions(
  dirs: string[],
  opts: DiscoverClisOptions = {},
): Promise<void> {
  // Fast path: try manifest first (production / post-build)
  for (const dir of dirs) {
    const manifestPath = getCliManifestPath(dir);
    try {
      await fs.promises.access(manifestPath);
      const loaded = await loadFromManifest(manifestPath, dir, opts.disabledSites);
      if (loaded) {
        await warnIgnoredYamlAdaptersInCliRoot(dir, loaded.manifestFiles);
        continue; // Skip filesystem scan only when manifest is usable
      }
    } catch {
      // Fall through to filesystem scan
    }
    await discoverClisFromFs(dir, opts.disabledSites);
  }
}

/**
 * Fast-path: register commands from pre-compiled manifest.
 * TS modules are deferred — loaded lazily on first execution.
 */
async function loadFromManifest(
  manifestPath: string,
  clisDir: string,
  disabledSites?: ReadonlySet<string>,
): Promise<{ manifestFiles: Set<string> } | null> {
  try {
    const raw = await fs.promises.readFile(manifestPath, 'utf-8');
    const manifest = JSON.parse(raw) as ManifestEntry[];
    const manifestFiles = new Set<string>();
    for (const entry of manifest) {
      if (!entry.modulePath) continue;
      if (disabledSites?.has(entry.site.toLowerCase())) continue;
      const modulePath = path.resolve(clisDir, entry.modulePath);
      manifestFiles.add(modulePath);
      if (entry.sourceFile) manifestFiles.add(path.resolve(clisDir, entry.sourceFile));
      const cmd: InternalCliCommand = {
        site: entry.site,
        name: entry.name,
        aliases: entry.aliases,
        description: entry.description ?? '',
        access: entry.access,
        example: entry.example,
        domain: entry.domain,
        strategy: parseStrategy(entry.strategy),
        browser: entry.browser,
        args: entry.args ?? [],
        columns: entry.columns,
        defaultFormat: entry.defaultFormat,
        pipeline: entry.pipeline,
        source: entry.sourceFile ? path.resolve(clisDir, entry.sourceFile) : modulePath,
        navigateBefore: entry.navigateBefore,
        siteSession: entry.siteSession,
        defaultWindowMode: entry.defaultWindowMode,
        _lazy: true,
        _modulePath: modulePath,
      };
      // normalizeCommand inside registerCommand handles strategy → browser/navigateBefore
      registerCommand(cmd);
    }
    return { manifestFiles };
  } catch (err) {
    log.warn(`Failed to load manifest ${manifestPath}: ${getErrorMessage(err)}`);
    return null;
  }
}

/**
 * Fallback: traditional filesystem scan (used during development with tsx).
 */
async function discoverClisFromFs(
  dir: string,
  disabledSites?: ReadonlySet<string>,
): Promise<void> {
  try { await fs.promises.access(dir); } catch { return; }
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const siteEntries = (await filterDirectoryEntries(dir, entries, (entryPath, err) => {
    log.warn(`Failed to inspect adapter link ${entryPath}: ${getErrorMessage(err)}`);
  })).filter((entry) => !disabledSites?.has(entry.name.toLowerCase()));

  if (await isSymbolicLinkPath(dir)) {
    await registerLinkedAdapterRoot(dir);
  }
  for (const entry of siteEntries) {
    if (entry.isSymbolicLink()) {
      await registerLinkedAdapterRoot(path.join(dir, entry.name));
    }
  }

  await warnIgnoredYamlAdaptersInCliRoot(dir);

  const sitePromises = siteEntries.map(async (entry) => {
    const site = entry.name;
    const siteDir = path.join(dir, site);
    const files = await fs.promises.readdir(siteDir, { withFileTypes: true });
    const jsEntries: Array<{ fileEntry: fs.Dirent; filePath: string }> = [];

    for (const fileEntry of files) {
      const file = fileEntry.name;
      const filePath = path.join(siteDir, file);
      if (isYamlAdapterFile(file)) {
        continue;
      }
      if (file.endsWith('.ts') && !file.endsWith('.d.ts') && !file.endsWith('.test.ts')) {
        log.warn(`Ignoring TypeScript adapter ${filePath} — .ts adapters are no longer loaded. Rename to .js or convert to JavaScript.`);
        continue;
      }
      if (file.endsWith('.js') && !file.endsWith('.d.js') && !file.endsWith('.test.js')) {
        jsEntries.push({ fileEntry, filePath });
      }
    }

    // Pre-register symlinked JS file roots before importing any module in the site
    // so relative imports into a symlinked helper resolve host package exports cleanly.
    const loadableJsPaths: string[] = [];
    await Promise.all(jsEntries.map(async ({ fileEntry, filePath }) => {
      if (!(await isFileEntry(fileEntry, filePath, (err) => {
        log.warn(`Failed to inspect adapter link ${filePath}: ${getErrorMessage(err)}`);
      }))) {
        return;
      }
      if (fileEntry.isSymbolicLink()) {
        await registerLinkedAdapterRoot(filePath);
      }
      loadableJsPaths.push(filePath);
    }));

    await Promise.all(loadableJsPaths.map(async (filePath) => {
      if (!(await isCliModule(filePath))) return;
      await import(pathToFileURL(filePath).href).catch((err) => {
        log.warn(`Failed to load module ${filePath}: ${getErrorMessage(err)}`);
      });
    }));
  });
  await Promise.all(sitePromises);
}

/**
 * Discover and register plugins from ~/.opencli/plugins/.
 * Each subdirectory is treated as a plugin (site = directory name).
 * Files inside are scanned flat (no nested site subdirs).
 */
export async function discoverPlugins(pluginRoot: string = getPluginsDir()): Promise<void> {
  try { await fs.promises.access(pluginRoot); } catch { return; }
  const entries = (await fs.promises.readdir(pluginRoot, { withFileTypes: true }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const discoverable: Array<{ entry: fs.Dirent; pluginDir: string }> = [];
  for (const entry of entries) {
    const pluginDir = path.join(pluginRoot, entry.name);
    if (await isDiscoverablePluginDir(entry, pluginDir)) {
      discoverable.push({ entry, pluginDir });
    }
  }
  for (const { entry, pluginDir } of discoverable) {
    await warnIgnoredYamlAdaptersInFlatDir(pluginDir, { owner: `plugin ${entry.name}`, pluginMode: true });
  }
  await Promise.all(discoverable.map(async ({ entry, pluginDir }) => {
    if (!linkHostOpencli(pluginDir)) {
      log.warn(`Skipping plugin ${entry.name} because its host package could not be linked.`);
      return;
    }
    await discoverPluginDir(pluginDir, entry.name);
  }));
}

/**
 * Flat scan: read ts/js files directly in a plugin directory.
 * Unlike discoverClisFromFs, this does NOT expect nested site subdirectories.
 */
async function discoverPluginDir(dir: string, site: string): Promise<void> {
  const files = await fs.promises.readdir(dir);
  const fileSet = new Set(files);
  await Promise.all(files.map(async (file) => {
    const filePath = path.join(dir, file);
    if (isYamlAdapterFile(file)) {
      return;
    }
    if (file.endsWith('.js') && !file.endsWith('.d.js')) {
      if (!(await isCliModule(filePath))) return;
      await import(pathToFileURL(filePath).href).catch((err) => {
        log.warn(`Plugin ${site}/${file}: ${getErrorMessage(err)}`);
      });
    } else if (
      file.endsWith('.ts') && !file.endsWith('.d.ts') && !file.endsWith('.test.ts')
    ) {
      const jsFile = file.replace(/\.ts$/, '.js');
      // Prefer compiled .js — skip the .ts source file
      if (fileSet.has(jsFile)) return;
      // No compiled .js found — cannot import raw .ts in production Node.js.
      // This typically means esbuild transpilation failed during plugin install.
      log.warn(
        `Plugin ${site}/${file}: no compiled .js found. ` +
        `Run "opencli plugin update ${site}" to re-transpile, or install esbuild.`
      );
    }
  }));
}

async function warnIgnoredYamlAdaptersInCliRoot(dir: string, manifestFiles?: Set<string>): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  const siteEntries = (await filterDirectoryEntries(dir, entries))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of siteEntries) {
    const siteDir = path.join(dir, entry.name);
    await warnIgnoredYamlAdaptersInFlatDir(siteDir, { owner: `site ${entry.name}`, manifestFiles });
  }
}

async function warnIgnoredYamlAdaptersInFlatDir(
  dir: string,
  options: { owner: string; manifestFiles?: Set<string>; pluginMode?: boolean },
): Promise<void> {
  let files: string[];
  try {
    files = await fs.promises.readdir(dir);
  } catch (err) {
    log.warn(`Could not inspect YAML adapters for ${options.owner}: ${getErrorMessage(err)}`);
    return;
  }

  const fileSet = new Set(files);
  const ignored: string[] = [];
  for (const file of files.filter(isYamlAdapterFile).sort()) {
    const filePath = path.join(dir, file);
    if (!(await isLikelyYamlAdapter(filePath, options.pluginMode === true))) continue;
    if (await hasUsableJsReplacement(dir, file, fileSet, options.manifestFiles)) continue;
    const warningKey = await stableWarningKey(filePath);
    if (warnedYamlAdapterPaths.has(warningKey)) continue;
    warnedYamlAdapterPaths.add(warningKey);
    ignored.push(file);
  }

  if (ignored.length === 0) return;
  log.warn(
    `Ignoring ${ignored.length} YAML adapter${ignored.length === 1 ? '' : 's'} for ${options.owner}: `
    + `${ignored.join(', ')}. .yaml/.yml adapters are no longer loaded; convert them to .js with the cli() API.`,
  );
}

function isYamlAdapterFile(file: string): boolean {
  return YAML_ADAPTER_EXT_RE.test(file);
}

async function hasUsableJsReplacement(
  dir: string,
  yamlFile: string,
  fileSet: Set<string>,
  manifestFiles?: Set<string>,
): Promise<boolean> {
  const jsFile = yamlFile.replace(YAML_ADAPTER_EXT_RE, '.js');
  if (!fileSet.has(jsFile)) return false;

  const jsPath = path.resolve(dir, jsFile);
  if (manifestFiles) return manifestFiles.has(jsPath);
  return loadCliModule(jsPath);
}

async function isLikelyYamlAdapter(filePath: string, pluginMode: boolean): Promise<boolean> {
  let source: string;
  try {
    source = await fs.promises.readFile(filePath, 'utf-8');
  } catch {
    return !pluginMode;
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(source);
  } catch {
    return !pluginMode;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (typeof record.name !== 'string' || !record.name.trim()) return false;

  const adapterKeys = [
    'site', 'description', 'access', 'strategy', 'browser', 'domain',
    'args', 'columns', 'pipeline', 'url', 'request', 'steps', 'extract',
    'output', 'func', 'method', 'headers',
  ];
  return adapterKeys.some((key) => key in record);
}

async function stableWarningKey(filePath: string): Promise<string> {
  try {
    return await fs.promises.realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

async function cliModuleCacheKey(filePath: string): Promise<string> {
  const resolved = await stableWarningKey(filePath);
  try {
    const stat = await fs.promises.stat(filePath);
    return `${resolved}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return resolved;
  }
}

async function loadCliModule(filePath: string): Promise<boolean> {
  const key = await cliModuleCacheKey(filePath);
  let result = cliModuleLoadResults.get(key);
  if (!result) {
    result = (async () => {
      if (!(await isCliModule(filePath))) return false;
      if (await isSymbolicLinkPath(filePath)) {
        await registerLinkedAdapterRoot(filePath);
      }
      try {
        await import(pathToFileURL(filePath).href);
        return true;
      } catch (err) {
        log.warn(`Failed to load module ${filePath}: ${getErrorMessage(err)}`);
        return false;
      }
    })();
    cliModuleLoadResults.set(key, result);
  }
  return result;
}

async function isCliModule(filePath: string): Promise<boolean> {
  try {
    const source = await fs.promises.readFile(filePath, 'utf-8');
    return PLUGIN_MODULE_PATTERN.test(source);
  } catch (err) {
    log.warn(`Failed to inspect module ${filePath}: ${getErrorMessage(err)}`);
    return false;
  }
}

async function isDiscoverablePluginDir(entry: fs.Dirent, pluginDir: string): Promise<boolean> {
  return isDirectoryEntry(entry, pluginDir, (err) => {
    log.warn(`Failed to inspect plugin link ${pluginDir}: ${getErrorMessage(err)}`);
  });
}
