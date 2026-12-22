import * as fs from 'node:fs';
import { getOpenCliConfigPath } from './config-paths.js';
import { CHROME_EXTENSION_ID_RE, OFFICIAL_EXTENSION_ID } from './constants.js';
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
    throw new ConfigError(
      `Expected a JSON object in ${file}.`,
      'Use an object with optional disableBuiltins, disabledSites, and allowedExtensionIds fields.',
    );
  }
  return value as Record<string, unknown>;
}

function normalizeExtensionId(raw: string, sourceLabel: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!CHROME_EXTENSION_ID_RE.test(normalized)) {
    throw new ConfigError(
      `Invalid extension ID in ${sourceLabel}.`,
      `Use 32-character Chromium extension IDs (a-p), for example "${OFFICIAL_EXTENSION_ID}".`,
    );
  }
  return normalized;
}

/**
 * Load user settings from `config.json` and `OPENCLI_*` env overrides.
 *
 * - `disableBuiltins` / `disabledSites` filter only the built-in adapter source.
 * - `allowedExtensionIds` (optional, opt-in) locks the Browser Bridge daemon to
 *   specific 32-character Chromium extension IDs.
 */
export function loadUserConfig({ configPath = getOpenCliConfigPath(), env = process.env }: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): {
  disableBuiltins: boolean;
  disabledSites: ReadonlySet<string>;
  allowedExtensionIds: ReadonlySet<string>;
} {
  const config = readSettings(configPath);
  if (config.disableBuiltins !== undefined && typeof config.disableBuiltins !== 'boolean') {
    throw new ConfigError(`Invalid disableBuiltins in ${configPath}.`, 'Set disableBuiltins to true or false.');
  }
  const sites = config.disabledSites === undefined ? [] : config.disabledSites;
  if (!Array.isArray(sites) || sites.some(site => typeof site !== 'string' || !site.trim())) {
    throw new ConfigError(`Invalid disabledSites in ${configPath}.`, 'Use an array of non-empty site names.');
  }
  const configuredExtIds = config.allowedExtensionIds === undefined ? [] : config.allowedExtensionIds;
  if (!Array.isArray(configuredExtIds) || configuredExtIds.some(id => typeof id !== 'string')) {
    throw new ConfigError(
      `Invalid allowedExtensionIds in ${configPath}.`,
      `Use an array of 32-character Chromium extension IDs, for example ["${OFFICIAL_EXTENSION_ID}"].`,
    );
  }
  const allowedExtensionIds = new Set<string>(
    configuredExtIds.map(id => normalizeExtensionId(id, `allowedExtensionIds in ${configPath}`)),
  );

  let disableBuiltins = config.disableBuiltins === true;
  const flag = env.OPENCLI_DISABLE_BUILTINS?.trim().toLowerCase();
  if (flag) {
    if (['1', 'true', 'yes'].includes(flag)) disableBuiltins = true;
    else if (['0', 'false', 'no'].includes(flag)) disableBuiltins = false;
    else throw new ConfigError('Invalid OPENCLI_DISABLE_BUILTINS.', 'Use 1 or 0, or unset this variable.');
  }
  const extra = env.OPENCLI_DISABLED_SITES?.split(',') ?? [];
  const disabledSites = new Set([...sites, ...extra].map(site => site.trim().toLowerCase()).filter(Boolean));

  const envExtIdsRaw = env.OPENCLI_ALLOWED_EXTENSION_IDS;
  if (envExtIdsRaw !== undefined && envExtIdsRaw.trim().length > 0) {
    const tokens = envExtIdsRaw.split(',').map(part => part.trim()).filter(Boolean);
    if (tokens.length === 0) {
      throw new ConfigError(
        'Invalid OPENCLI_ALLOWED_EXTENSION_IDS.',
        `Use comma-separated 32-character Chromium extension IDs (e.g. "${OFFICIAL_EXTENSION_ID}"), or unset this variable.`,
      );
    }
    for (const token of tokens) {
      allowedExtensionIds.add(normalizeExtensionId(token, 'OPENCLI_ALLOWED_EXTENSION_IDS'));
    }
  }

  return { disableBuiltins, disabledSites, allowedExtensionIds };
}
