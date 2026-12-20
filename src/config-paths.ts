import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Root OpenCLI user config/runtime directory.
 * Honors non-empty `OPENCLI_CONFIG_DIR`, otherwise falls back to `<homeDir>/.opencli`.
 */
export function getOpenCliConfigDir(homeDir: string = os.homedir()): string {
  const override = process.env.OPENCLI_CONFIG_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(homeDir, '.opencli');
}

/** Root OpenCLI user config file path: `<configDir>/config.json`. */
export function getOpenCliConfigPath(homeDir?: string): string {
  return path.join(getOpenCliConfigDir(homeDir), 'config.json');
}

/** User adapter overrides directory: `<configDir>/clis`. */
export function getUserClisDir(homeDir?: string): string {
  return path.join(getOpenCliConfigDir(homeDir), 'clis');
}

/** Installed plugins directory: `<configDir>/plugins`. */
export function getPluginsDir(homeDir?: string): string {
  return path.join(getOpenCliConfigDir(homeDir), 'plugins');
}

/** Plugin lock file path: `<configDir>/plugins.lock.json`. */
export function getPluginLockFilePath(homeDir?: string): string {
  return path.join(getOpenCliConfigDir(homeDir), 'plugins.lock.json');
}

/** Cloned plugin monorepos directory: `<configDir>/monorepos`. */
export function getMonoreposDir(homeDir?: string): string {
  return path.join(getOpenCliConfigDir(homeDir), 'monorepos');
}

/** Cache directory: honors `OPENCLI_CACHE_DIR`, otherwise `<configDir>/cache`. */
export function getOpenCliCacheDir(homeDir?: string): string {
  const override = process.env.OPENCLI_CACHE_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(getOpenCliConfigDir(homeDir), 'cache');
}
