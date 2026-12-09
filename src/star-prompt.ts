import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getOpenCliConfigDir } from './config-paths.js';

export const GITHUB_REPO_URL = 'https://github.com/jackwener/OpenCLI';
export const STAR_HINT_TEXT = `\n  ★ Enjoying OpenCLI? Star us on GitHub: ${GITHUB_REPO_URL}\n`;
const MARKER_FILENAME = 'star-hint-shown';

export interface StarHintOptions {
  isStderrTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  write?: (chunk: string) => void;
}

export function isStarHintDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.CI ||
    env.CONTINUOUS_INTEGRATION ||
    env.GITHUB_ACTIONS ||
    env.OPENCLI_NO_STAR_PROMPT === '1' ||
    env.OPENCLI_NO_STAR_PROMPT === 'true',
  );
}

/**
 * Print a single, one-time GitHub Star hint to stderr in interactive human terminals.
 * Never writes to stdout, never fires in CI or non-TTY agent/piped runs, and never repeats
 * once the marker file has been recorded in the OpenCLI config directory.
 */
export function maybePrintStarHint(options: StarHintOptions = {}): boolean {
  const isStderrTTY = options.isStderrTTY ?? Boolean(process.stderr.isTTY);
  const env = options.env ?? process.env;
  if (!isStderrTTY || isStarHintDisabled(env)) return false;

  const configDir = options.configDir ?? getOpenCliConfigDir(os.homedir());
  const markerPath = path.join(configDir, MARKER_FILENAME);

  try {
    if (fs.existsSync(markerPath)) return false;
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(markerPath, `${new Date().toISOString()}\n`, { encoding: 'utf-8', flag: 'wx' });
  } catch {
    // If marker already exists (race) or directory is unwritable, skip quietly.
    return false;
  }

  const write = options.write ?? ((chunk: string) => {
    try {
      process.stderr.write(chunk);
    } catch {
      // Ignore broken pipe
    }
  });
  write(STAR_HINT_TEXT);
  return true;
}
