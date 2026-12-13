/**
 * Non-blocking update checker.
 *
 * Pattern: register exit-hook + kick-off-background-fetch
 * - On startup: kick off background fetch (non-blocking)
 * - On process exit: read cache, print notice if newer version exists
 * - Check interval: 24 hours
 * - Notice appears AFTER command output, not before (same as npm/gh/yarn)
 * - Never delays or blocks the CLI command
 *
 * Cache is shared between the CLI process (writes latestVersion / latestExtensionVersion
 * via background fetch) and the daemon process (writes currentExtensionVersion /
 * extensionLastSeenAt via `recordExtensionVersion` on each hello). Writes use a
 * read-merge-write pattern so neither side clobbers the other.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { getOpenCliConfigDir } from './config-paths.js';
import { PKG_VERSION } from './version.js';

function getCacheDir(): string {
  return getOpenCliConfigDir(os.homedir());
}

function getCacheFile(): string {
  return path.join(getCacheDir(), 'update-check.json');
}
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h
const RETRY_INTERVAL_MS = 5 * 60 * 1000; // Back off failed requests without consuming the success window.
const EXTENSION_STALE_MS = 7 * 24 * 60 * 60 * 1000; // 7d
const NPM_REGISTRY_URL = 'https://registry.npmjs.org/@jackwener/opencli/latest';
const GITHUB_RELEASES_URL = 'https://api.github.com/repos/jackwener/OpenCLI/releases?per_page=20';

interface UpdateCache {
  // CLI npm fetch fields — present once `checkForUpdateBackground` has succeeded.
  // Optional because the daemon may write the cache first via `recordExtensionVersion`.
  lastCheck?: number;
  latestVersion?: string;
  lastAttempt?: number;
  extensionLastCheck?: number;
  extensionLastAttempt?: number;
  latestExtensionVersion?: string;
  // Daemon hello fields.
  currentExtensionVersion?: string;
  extensionLastSeenAt?: number;
}

interface GitHubReleaseAsset {
  name: string;
}

interface GitHubRelease {
  tag_name: string;
  assets?: GitHubReleaseAsset[];
}

function readCacheSync(): UpdateCache | null {
  try {
    return JSON.parse(fs.readFileSync(getCacheFile(), 'utf-8')) as UpdateCache;
  } catch {
    return null;
  }
}

// Read cache once at module load — shared by both exported functions
const _cache: UpdateCache | null = readCacheSync();

function writeCacheMerge(updates: Partial<UpdateCache>): void {
  try {
    const cacheDir = getCacheDir();
    fs.mkdirSync(cacheDir, { recursive: true });
    const existing = readCacheSync() ?? {};
    const merged = { ...existing, ...updates } as UpdateCache;
    fs.writeFileSync(path.join(cacheDir, 'update-check.json'), JSON.stringify(merged), 'utf-8');
  } catch {
    // Best-effort; never fail
  }
}

/** Compare semver strings. Returns true if `a` is strictly newer than `b`. */
function isNewer(a: string, b: string): boolean {
  const parse = (v: string) => v.replace(/^v/, '').split('-')[0].split('.').map(Number);
  const pa = parse(a);
  const pb = parse(b);
  if (pa.some(isNaN) || pb.some(isNaN)) return false;
  const [aMaj, aMin, aPat] = pa;
  const [bMaj, bMin, bPat] = pb;
  if (aMaj !== bMaj) return aMaj > bMaj;
  if (aMin !== bMin) return aMin > bMin;
  return aPat > bPat;
}

function isCI(): boolean {
  return !!(process.env.CI || process.env.CONTINUOUS_INTEGRATION);
}

/**
 * Detect whether the CLI is executing inside OpenCLIApp's bundled runtime.
 * Running `npm install -g @jackwener/opencli` updates an external global install,
 * not the runtime bundled inside OpenCLIApp, so notices must direct app users to
 * OpenCLIApp's built-in updater instead.
 */
export function isAppManagedRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = env.OPENCLI_MANAGED_BY_APP?.trim().toLowerCase();
  if (explicit) {
    if (explicit === '0' || explicit === 'false' || explicit === 'no' || explicit === 'off') {
      return false;
    }
    return true;
  }
  return Boolean(env.BROWSERBRIDGE_APP_ENDPOINT?.trim());
}

interface NoticeInputs {
  cliVersion: string;
  cache: UpdateCache | null;
  now: number;
  appManaged?: boolean;
}

interface NoticeLines {
  cli?: string;
  extension?: string;
}

/** Pure function: derive notice text from cache state. Exported for tests. */
function buildUpdateNotices({ cliVersion, cache, now, appManaged = false }: NoticeInputs): NoticeLines {
  if (!cache) return {};
  const lines: NoticeLines = {};
  if (cache.latestVersion && isNewer(cache.latestVersion, cliVersion)) {
    lines.cli = appManaged
      ? `\n  Update available: v${cliVersion} → v${cache.latestVersion}\n` +
        `  Update OpenCLIApp via Settings → System → Check Updates (npm install -g only updates an external CLI).\n`
      : `\n  Update available: v${cliVersion} → v${cache.latestVersion}\n` +
        `  Run: npm install -g @jackwener/opencli\n`;
  }
  const { currentExtensionVersion, latestExtensionVersion, extensionLastSeenAt } = cache;
  if (
    currentExtensionVersion &&
    latestExtensionVersion &&
    extensionLastSeenAt &&
    now - extensionLastSeenAt < EXTENSION_STALE_MS &&
    isNewer(latestExtensionVersion, currentExtensionVersion)
  ) {
    lines.extension =
      `\n  Extension update available: v${currentExtensionVersion} → v${latestExtensionVersion}\n` +
      `  Download: https://github.com/jackwener/opencli/releases\n`;
  }
  return lines;
}

/**
 * Register a process exit hook that prints an update notice if a newer
 * version was found on the last background check.
 * Notice appears after command output — same pattern as npm/gh/yarn.
 * Skipped during --get-completions to avoid polluting shell completion output.
 */
export function registerUpdateNoticeOnExit(): void {
  if (isCI()) return;
  if (process.argv.includes('--get-completions')) return;

  process.on('exit', (code) => {
    if (code !== 0) return; // Don't show update notice on error exit
    const { cli, extension } = buildUpdateNotices({
      cliVersion: PKG_VERSION,
      cache: _cache,
      now: Date.now(),
      appManaged: isAppManagedRuntime(),
    });
    if (!cli && !extension) return;
    try {
      process.stderr.write(`${cli ?? ''}${extension ?? ''}\n`);
    } catch {
      // Ignore broken pipe (stderr closed before process exits)
    }
  });
}

function extractLatestExtensionVersionFromReleases(releases: GitHubRelease[]): string | undefined {
  for (const release of releases) {
    for (const asset of release.assets ?? []) {
      const assetMatch = asset.name.match(/^opencli-extension-v(.+)\.zip$/);
      if (assetMatch) return assetMatch[1];
    }

    const tagMatch = release.tag_name.match(/^ext-v(.+)$/);
    if (tagMatch) return tagMatch[1];
  }
  return undefined;
}

/** Fetch the latest extension version from GitHub Releases. */
async function fetchLatestExtensionVersion(): Promise<string | undefined> {
  try {
    const res = await fetch(GITHUB_RELEASES_URL, {
      signal: AbortSignal.timeout(3000),
      headers: { 'User-Agent': `opencli/${PKG_VERSION}`, Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return undefined;
    const releases = await res.json() as GitHubRelease[];
    return Array.isArray(releases) ? extractLatestExtensionVersionFromReleases(releases) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Kick off a background fetch to npm registry. Writes to cache for next run.
 * Fully non-blocking — never awaited.
 */
export function checkForUpdateBackground(): void {
  if (isCI()) return;
  const cache = readCacheSync();
  const now = Date.now();
  const due = (success?: number, attempt?: number) =>
    (!success || now - success >= CHECK_INTERVAL_MS) &&
    (!attempt || now - attempt >= RETRY_INTERVAL_MS);

  // Independent services must not share a success timestamp or gate one another.
  if (due(cache?.lastCheck, cache?.lastAttempt)) {
    writeCacheMerge({ lastAttempt: now });
    void (async () => {
      try {
        const res = await fetch(NPM_REGISTRY_URL, {
          signal: AbortSignal.timeout(3000),
          headers: { 'User-Agent': `opencli/${PKG_VERSION}` },
        });
        if (!res.ok) return;
        const data = await res.json() as { version?: string };
        if (typeof data.version === 'string' && data.version.trim()) {
          writeCacheMerge({ lastCheck: Date.now(), latestVersion: data.version });
        }
      } catch { /* Retry after the short failure backoff. */ }
    })();
  }
  if (due(cache?.extensionLastCheck, cache?.extensionLastAttempt)) {
    writeCacheMerge({ extensionLastAttempt: now });
    void (async () => {
      const version = await fetchLatestExtensionVersion();
      if (version) writeCacheMerge({ extensionLastCheck: Date.now(), latestExtensionVersion: version });
    })();
  }
}

/**
 * Stash the current extension version into the shared cache. Called by the
 * daemon on each hello handshake. Lets the next CLI process compare against
 * the latest known release and print an exit notice without any extra I/O.
 */
export function recordExtensionVersion(version: string): void {
  if (typeof version !== 'string' || !version.trim()) return;
  writeCacheMerge({
    currentExtensionVersion: version.trim(),
    extensionLastSeenAt: Date.now(),
  });
}

/**
 * Get the cached latest extension version (if available).
 * Used by `opencli doctor` to report extension updates.
 */
export function getCachedLatestExtensionVersion(): string | undefined {
  return _cache?.latestExtensionVersion;
}

export {
  extractLatestExtensionVersionFromReleases as _extractLatestExtensionVersionFromReleases,
  buildUpdateNotices as _buildUpdateNotices,
  EXTENSION_STALE_MS as _EXTENSION_STALE_MS,
};
