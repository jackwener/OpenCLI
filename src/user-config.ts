import * as fs from 'node:fs';
import { getOpenCliConfigPath } from './config-paths.js';

export interface OpenCliUserConfig {
  disableBuiltins: boolean;
  disabledSites: ReadonlySet<string>;
}

export class UserConfigError extends Error {
  readonly hint?: string;

  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'UserConfigError';
    this.hint = hint;
  }
}

const TRUE_VALUES = new Set(['1', 'true', 'yes']);
const FALSE_VALUES = new Set(['0', 'false', 'no']);

function parseBooleanEnv(raw: string | undefined, varName: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return undefined;
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  throw new UserConfigError(
    `Invalid ${varName} value "${raw}". Expected 1/true/yes or 0/false/no.`,
    `Unset ${varName} or set it to 1 or 0.`,
  );
}

function parseSiteListEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/**
 * Load user-level OpenCLI configuration from `<OPENCLI_CONFIG_DIR>/config.json`
 * (default `~/.opencli/config.json`) merged with environment overrides:
 *   - `OPENCLI_DISABLE_BUILTINS`: 1/true/yes or 0/false/no (overrides config.json `disableBuiltins`)
 *   - `OPENCLI_DISABLED_SITES`: comma-separated site names (unioned with config.json `disabledSites`)
 *
 * Only affects built-in adapter discovery; user adapters and plugins are never disabled by these settings.
 */
export function loadUserConfig(opts: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): OpenCliUserConfig {
  const env = opts.env ?? process.env;
  const configPath = opts.configPath ?? getOpenCliConfigPath();

  let disableBuiltins = false;
  const disabledSites = new Set<string>();

  if (fs.existsSync(configPath)) {
    let raw: string;
    try {
      raw = fs.readFileSync(configPath, 'utf-8');
    } catch (err) {
      throw new UserConfigError(
        `Failed to read OpenCLI config file ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
        `Check permissions on ${configPath}.`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new UserConfigError(
        `Invalid JSON in OpenCLI config file ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
        `Fix the JSON syntax in ${configPath}.`,
      );
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new UserConfigError(
        `OpenCLI config file ${configPath} must contain a JSON object.`,
        `Example: { "disableBuiltins": false, "disabledSites": ["1688", "amazon"] }`,
      );
    }

    const record = parsed as Record<string, unknown>;
    if (record.disableBuiltins !== undefined) {
      if (typeof record.disableBuiltins !== 'boolean') {
        throw new UserConfigError(
          `Invalid "disableBuiltins" in ${configPath}: expected a boolean.`,
          `Set "disableBuiltins" to true or false.`,
        );
      }
      disableBuiltins = record.disableBuiltins;
    }

    if (record.disabledSites !== undefined) {
      if (!Array.isArray(record.disabledSites)) {
        throw new UserConfigError(
          `Invalid "disabledSites" in ${configPath}: expected an array of site names.`,
          `Example: { "disabledSites": ["1688", "amazon"] }`,
        );
      }
      for (const item of record.disabledSites) {
        if (typeof item !== 'string' || item.trim().length === 0) {
          throw new UserConfigError(
            `Invalid entry in "disabledSites" (${configPath}): every entry must be a non-empty string.`,
          );
        }
        disabledSites.add(item.trim().toLowerCase());
      }
    }
  }

  const envDisableBuiltins = parseBooleanEnv(env.OPENCLI_DISABLE_BUILTINS, 'OPENCLI_DISABLE_BUILTINS');
  if (envDisableBuiltins !== undefined) {
    disableBuiltins = envDisableBuiltins;
  }

  for (const site of parseSiteListEnv(env.OPENCLI_DISABLED_SITES)) {
    disabledSites.add(site);
  }

  return {
    disableBuiltins,
    disabledSites,
  };
}
