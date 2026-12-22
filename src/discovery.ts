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
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { type InternalCliCommand, Strategy, registerCommands } from './registry.js';
import { getErrorMessage } from './errors.js';
import { filterDirectoryEntries, isFileEntry } from './fs-dirent.js';
import { isSymbolicLinkPath, registerLinkedAdapterRoot } from './linked-adapter-hooks.js';
import { log } from './logger.js';
import { parseManifestEntries } from './manifest-types.js';
import { getOpenCliConfigDir, getUserClisDir } from './config-paths.js';
import { getCliManifestPath } from './package-paths.js';
import { linkHostOpencli } from './user-runtime.js';

/** User runtime directory: $OPENCLI_CONFIG_DIR or ~/.opencli */
export const USER_OPENCLI_DIR = getOpenCliConfigDir();
/** User CLIs directory: $OPENCLI_CONFIG_DIR/clis or ~/.opencli/clis */
export const USER_CLIS_DIR = getUserClisDir();
/** Matches files that register commands via cli() or shared auth helpers */
const CLI_MODULE_PATTERN = /\b(?:cli|registerSiteAuthCommands)\s*\(/;
const YAML_ADAPTER_EXT_RE = /\.ya?ml$/i;
const warnedYamlAdapterPaths = new Set<string>();
const cliModuleLoadResults = new Map<string, Promise<boolean>>();

function parseStrategy(rawStrategy: string | undefined, fallback: Strategy = Strategy.COOKIE): Strategy {
  if (!rawStrategy) return fallback;
  const key = rawStrategy.toUpperCase() as keyof typeof Strategy;
  return Strategy[key] ?? fallback;
}

export async function ensureUserCliCompatShims(baseDir: string = getOpenCliConfigDir()): Promise<boolean> {
  await fs.promises.mkdir(baseDir, { recursive: true });
  const pkg = { name: 'opencli-user-runtime', private: true, type: 'module' };
  try {
    await fs.promises.writeFile(path.join(baseDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n', { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  return linkHostOpencli(baseDir);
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

/** The per-source exclusion set never applies to user adapters. */
export async function discoverClis(...dirs: string[]): Promise<void> {
  for (const dir of dirs) await discoverCliRoot(dir);
}

export async function discoverCliRoot(dir: string, disabledSites?: ReadonlySet<string>): Promise<void> {
  const manifestPath = getCliManifestPath(dir);
  if (fs.existsSync(manifestPath)) {
    const loaded = await loadFromManifest(manifestPath, dir, disabledSites);
    if (loaded) {
      await warnIgnoredYamlAdaptersInCliRoot(dir, loaded.manifestFiles, disabledSites);
      return;
    }
  }
  await discoverClisFromFs(dir, disabledSites);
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
    const commands: InternalCliCommand[] = [];
    const manifestFiles = new Set<string>();
    for (const entry of parseManifestEntries(raw, disabledSites)) {
      const modulePath = path.resolve(clisDir, entry.modulePath);
      manifestFiles.add(modulePath);
      if (entry.sourceFile) manifestFiles.add(path.resolve(clisDir, entry.sourceFile));
      commands.push({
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
      });
    }
    registerCommands(commands);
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

async function warnIgnoredYamlAdaptersInCliRoot(dir: string, manifestFiles?: Set<string>, disabledSites?: ReadonlySet<string>): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  const siteEntries = (await filterDirectoryEntries(dir, entries))
    .filter(entry => !disabledSites?.has(entry.name.toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of siteEntries) {
    const siteDir = path.join(dir, entry.name);
    await warnIgnoredYamlAdaptersInFlatDir(siteDir, { owner: `site ${entry.name}`, manifestFiles });
  }
}

async function warnIgnoredYamlAdaptersInFlatDir(
  dir: string,
  options: { owner: string; manifestFiles?: Set<string> },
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
    if (!(await isLikelyYamlAdapter(filePath))) continue;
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

async function isLikelyYamlAdapter(filePath: string): Promise<boolean> {
  let source: string;
  try {
    source = await fs.promises.readFile(filePath, 'utf-8');
  } catch {
    return true;
  }

  let parsed: unknown;
  try {
    parsed = yaml.load(source);
  } catch {
    return true;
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
    return CLI_MODULE_PATTERN.test(source);
  } catch (err) {
    log.warn(`Failed to inspect module ${filePath}: ${getErrorMessage(err)}`);
    return false;
  }
}
