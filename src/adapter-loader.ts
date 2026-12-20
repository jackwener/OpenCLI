import { statSync } from 'node:fs';
import { sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getUserClisDir } from './config-paths.js';
import { adapterLoadError, getErrorMessage } from './errors.js';
import { collectRegistrations, fullName, getRegistry, type CliCommand, type InternalCliCommand } from './registry.js';

const userModules = new Map<string, { revision: string; commands: Promise<Map<string, CliCommand>> }>();
let generation = 0;

async function userCommands(file: string): Promise<Map<string, CliCommand>> {
  // Editors can replace a file atomically while preserving its size and mtime.
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
  const revision = [dev, ino, size, mtimeNs, ctimeNs].join(':');
  const cached = userModules.get(file);
  if (cached?.revision === revision) return cached.commands;

  // A fresh URL bypasses Node's ESM cache, including earlier rejected imports.
  const url = pathToFileURL(file);
  url.searchParams.set('opencli', String(++generation));
  const commands = collectRegistrations(() => import(url.href)).then(scope => scope.commands);
  const entry = { revision, commands };
  userModules.set(file, entry);
  try {
    return await entry.commands;
  } catch (error) {
    if (userModules.get(file) === entry) userModules.delete(file);
    throw error;
  }
}

/** Resolve once before validation, session selection or any auth shortcut. */
export async function loadLazyCommand(cmd: InternalCliCommand): Promise<CliCommand> {
  const file = cmd._modulePath;
  if (!cmd._lazy || !file) return cmd;
  const key = fullName(cmd);
  let registry: Map<string, CliCommand>;
  try {
    if (file.startsWith(getUserClisDir() + sep)) {
      registry = await userCommands(file);
    } else {
      await import(pathToFileURL(file).href);
      registry = getRegistry();
    }
  } catch (err) {
    throw adapterLoadError(
      `Failed to load adapter module ${file}: ${getErrorMessage(err)}`,
      'Check that the adapter file exists and has no syntax errors.',
    );
  }
  const loaded = registry.get(key);
  if (!loaded || fullName(loaded) !== key || loaded.access !== cmd.access || loaded.browser !== cmd.browser
      || (!loaded.func && !loaded.pipeline)) {
    throw adapterLoadError(
      `Adapter module does not match the manifest entry for ${key}`,
      'Check the command name, access and browser settings, then rebuild the adapter manifest.',
    );
  }
  return { ...loaded, source: cmd.source ?? file, origin: cmd.origin ?? loaded.origin };
}
