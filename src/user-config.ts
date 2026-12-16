import * as fs from 'node:fs';
import { getOpenCliConfigPath } from './config-paths.js';
import { ConfigError } from './errors.js';

function readSettings(file: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new ConfigError(`Cannot read OpenCLI config at ${file}.`, 'Check the file path and read permissions.');
  }
  // Parser diagnostics may include private configuration values.
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ConfigError(`Invalid JSON in ${file}.`, 'Correct the JSON syntax.');
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    throw new ConfigError(`Expected a JSON object in ${file}.`, 'Use an object with optional disableBuiltins and disabledSites fields.');
  }
  return value as Record<string, unknown>;
}

/** Filter only the built-in source. Local adapters and plugins can use the same site names. */
export function loadUserConfig({ configPath = getOpenCliConfigPath(), env = process.env }: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): { disableBuiltins: boolean; disabledSites: ReadonlySet<string> } {
  const config = readSettings(configPath);
  if (config.disableBuiltins !== undefined && typeof config.disableBuiltins !== 'boolean') {
    throw new ConfigError(`Invalid disableBuiltins in ${configPath}.`, 'Set disableBuiltins to true or false.');
  }
  const sites = config.disabledSites === undefined ? [] : config.disabledSites;
  if (!Array.isArray(sites) || sites.some(site => typeof site !== 'string' || !site.trim())) {
    throw new ConfigError(`Invalid disabledSites in ${configPath}.`, 'Use an array of non-empty site names.');
  }
  let disableBuiltins = config.disableBuiltins === true;
  const flag = env.OPENCLI_DISABLE_BUILTINS?.trim().toLowerCase();
  if (flag) {
    if (['1', 'true', 'yes'].includes(flag)) disableBuiltins = true;
    else if (['0', 'false', 'no'].includes(flag)) disableBuiltins = false;
    else throw new ConfigError('Invalid OPENCLI_DISABLE_BUILTINS.', 'Use 1 or 0, or unset this variable.');
  }
  const extra = env.OPENCLI_DISABLED_SITES?.split(',') ?? [];
  const disabledSites = new Set([...sites, ...extra].map(site => site.trim().toLowerCase()).filter(Boolean));
  return { disableBuiltins, disabledSites };
}
