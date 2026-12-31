/**
 * opencli doctor — diagnose browser connectivity.
 *
 * Simplified for the daemon-based architecture.
 */

import { release } from 'node:os';
import { DEFAULT_DAEMON_PORT, OFFICIAL_EXTENSION_ID } from './constants.js';
import { BrowserCommandError, MIN_JOURNAL_EXTENSION_VERSION, sendCommand, setDaemonCommandTimeoutSeconds, supportsCommandJournal } from './browser/daemon-client.js';
import { getDaemonHealth } from './browser/daemon-transport.js';
import { BrowserConnectError, getErrorMessage } from './errors.js';
import { getRuntimeLabel } from './runtime-detect.js';
import { getCachedLatestExtensionVersion, isAppManagedRuntime } from './update-check.js';
import type { BrowserProfileStatus } from './browser/daemon-transport.js';
import { aliasForContextId, loadProfileConfig, profileRouteParams, resolveProfileSelection } from './browser/profile.js';
import { formatDaemonVersion, isDaemonStale, staleDaemonIssue } from './browser/daemon-version.js';
import { findShadowedUserAdapters, formatAdapterShadowIssue, type AdapterShadow } from './adapter-shadow.js';
import { loadUserConfig } from './user-config.js';

const DOCTOR_LIVE_TIMEOUT_SECONDS = 8;
const DOCTOR_SESSION = '__doctor__';

/** Parse a semver string into [major, minor, patch]. Returns null on invalid input. */
function parseSemver(v: string): [number, number, number] | null {
  const parts = v.replace(/^v/, '').split('-')[0].split('.').map(Number);
  if (parts.length < 3 || parts.some(isNaN)) return null;
  return [parts[0], parts[1], parts[2]];
}

/** Returns true if `a` is strictly newer than `b`. */
function isNewerVersion(a: string, b: string): boolean {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va || !vb) return false;
  const cmp = va[0] - vb[0] || va[1] - vb[1] || va[2] - vb[2];
  return cmp > 0;
}

/** Check if version satisfies a simple range like ">=1.7.0". */
function satisfiesRange(version: string, range: string): boolean {
  const match = range.match(/^(>=?)\s*(\S+)$/);
  if (!match) return true; // Unknown range format — don't block
  const [, op, rangeVer] = match;
  const v = parseSemver(version);
  const r = parseSemver(rangeVer);
  if (!v || !r) return true;
  const cmp = v[0] - r[0] || v[1] - r[1] || v[2] - r[2];
  return op === '>=' ? cmp >= 0 : cmp > 0;
}

export type DoctorOptions = {
  yes?: boolean;
  cliVersion?: string;
  /** Profile alias or contextId from the global --profile flag. */
  profile?: string;
};

export type ConnectivityResult = {
  ok: boolean;
  error?: string;
  durationMs: number;
  /** The probe was rejected only because no single browser profile could be selected. */
  blockedByProfileSelection?: boolean;
};


export type DoctorReport = {
  /** True when the diagnostics found no issues, including update and configuration warnings. */
  ok: boolean;
  cliVersion?: string;
  daemonRunning: boolean;
  daemonFlaky?: boolean;
  daemonStale?: boolean;
  daemonVersion?: string;
  extensionConnected: boolean;
  extensionFlaky?: boolean;
  extensionId?: string;
  /** Several profiles are connected and none was selected, so unscoped commands cannot route. */
  profileRequired?: boolean;
  extensionVersion?: string;
  extensionOutdated?: boolean;
  latestExtensionVersion?: string;
  allowedExtensionIds?: string[];
  connectivity?: ConnectivityResult;
  profiles?: BrowserProfileStatus[];
  adapterShadows?: AdapterShadow[];
  issues: string[];
};

/**
 * Test connectivity with a daemon-to-extension command that does not resolve a
 * page or create a Browser Bridge container window.
 */
export async function checkConnectivity(opts?: {
  timeout?: number;
  contextId?: string;
  preferredContextId?: string;
}): Promise<ConnectivityResult> {
  const start = Date.now();
  const timeoutSeconds = opts?.timeout ?? DOCTOR_LIVE_TIMEOUT_SECONDS;
  // This is a health probe: shrink the transport's per-command deadline so a
  // hung daemon/extension fails the check in seconds, not the default 120s.
  setDaemonCommandTimeoutSeconds(timeoutSeconds);
  try {
    await sendCommand('cookies', {
      domain: 'opencli-probe.invalid',
      session: DOCTOR_SESSION,
      surface: 'browser',
      ...(opts?.contextId ? { contextId: opts.contextId } : {}),
      ...(opts?.preferredContextId ? { preferredContextId: opts.preferredContextId } : {}),
    });
    return { ok: true, durationMs: Date.now() - start };
  } catch (err) {
    const blockedByProfileSelection = (err instanceof BrowserCommandError && err.code === 'profile_required')
      || (err instanceof BrowserConnectError && err.kind === 'profile-required');
    return {
      ok: false,
      error: getErrorMessage(err),
      durationMs: Date.now() - start,
      ...(blockedByProfileSelection ? { blockedByProfileSelection: true } : {}),
    };
  } finally {
    setDaemonCommandTimeoutSeconds(null);
  }
}

function isWslEnvironment(): boolean {
  return process.platform === 'linux' && Boolean(
    process.env.WSL_DISTRO_NAME?.trim() || process.env.WSL_INTEROP?.trim() || /microsoft/i.test(release()),
  );
}

export async function runBrowserDoctor(opts: DoctorOptions = {}): Promise<DoctorReport> {
  // Resolve the profile the same way command dispatch does: --profile, then
  // OPENCLI_PROFILE, then the configured default (#2259).
  const selection = resolveProfileSelection(opts.profile);
  const route = profileRouteParams(selection);

  // Live connectivity is the core of doctor. The command transport doubles as
  // daemon auto-start and validates end-to-end Browser Bridge health.
  const connectivity = await checkConnectivity(route);

  // Single status read *after* connectivity side-effects settle, routed to the
  // same profile so a selection is arbitrated instead of read as multi-profile
  // ambiguity.
  const health = await getDaemonHealth(route);
  const daemonRunning = health.state !== 'stopped';
  const extensionConnected = health.state === 'ready';
  const profileRequired = health.state === 'profile-required';
  const daemonFlaky = connectivity.ok && !daemonRunning;
  const extensionFlaky = connectivity.ok && health.state === 'no-extension';
  const daemonStale = isDaemonStale(health.status, opts.cliVersion);
  const profiles = health.status?.profiles;
  const extensionId = health.status?.extensionId;
  const extensionVersion = health.status?.extensionVersion;
  const allowedExtensionIds = health.status?.allowedExtensionIds;
  let extensionOutdated = false;
  const adapterShadows = findShadowedUserAdapters();

  // A persisted default profile routinely outlives the extension instance it
  // names (reinstalls regenerate the contextId). An explicitly selected
  // profile does not use the default, so it is not checked there.
  const profileConfig = loadProfileConfig();
  const defaultContextId = profileConfig.defaultContextId;
  const staleDefault = selection?.source !== 'explicit' && !!defaultContextId && !!profiles?.length
    && !profiles.some((p) => p.contextId === defaultContextId);

  const issues: string[] = [];
  if (daemonFlaky) {
    issues.push(
      'Daemon connectivity is unstable. The live browser test succeeded, but the daemon was no longer running immediately afterward.\n' +
      'This usually means the daemon crashed or exited right after serving the live probe.',
    );
  } else if (!daemonRunning) {
    issues.push('Daemon is not running. It should start automatically when you run an opencli browser command.');
  }
  if (daemonStale && opts.cliVersion) {
    issues.push(staleDaemonIssue(health.status, opts.cliVersion));
  }
  if (extensionFlaky) {
    issues.push(
      'Extension connection is unstable. The live browser test succeeded, but the daemon reported the extension disconnected immediately afterward.\n' +
      'This usually means the Browser Bridge service worker is reconnecting slowly or Chrome suspended it.',
    );
  } else if (daemonRunning && !extensionConnected) {
    if (health.state === 'profile-required') {
      issues.push(
        (staleDefault
          ? 'Multiple Chrome profiles are connected to the daemon and the default profile is not connected, so no profile could be selected.\n'
          : 'Multiple Chrome profiles are connected to the daemon, but no default profile is set.\n') +
        '  Run opencli profile list, then opencli profile use <name>, or pass --profile <name>.',
      );
    } else if (health.state === 'profile-disconnected') {
      issues.push(
        `Selected browser profile is not connected: ${health.status?.contextId ?? 'unknown'}.\n` +
        '  Open that Chrome profile and make sure the OpenCLI extension is enabled.',
      );
    } else {
      const allowlistNote = allowedExtensionIds?.length
        ? `\nExtension ID allowlist is active: ${allowedExtensionIds.join(', ')}\n`
          + 'If you loaded a local unpacked extension, add its ID from chrome://extensions/ to '
          + 'allowedExtensionIds in config.json (or OPENCLI_ALLOWED_EXTENSION_IDS) and run: opencli daemon restart'
        : '';
      issues.push(
        'Daemon is running but the Chrome/Chromium extension is not connected.\n' +
        'If the extension is already installed, try: opencli daemon restart\n' +
        'If the extension is not installed:\n' +
        '  1. Download from https://github.com/jackwener/opencli/releases\n' +
        '  2. Open chrome://extensions/ → Enable Developer Mode\n' +
        '  3. Click "Load unpacked" → select the extension folder' +
        allowlistNote,
      );
    }
  }
  if (health.state === 'no-extension' && isWslEnvironment()) {
    issues.push(
      'WSL detected. If Chrome runs on Windows, check the networking mode with wslinfo --networking-mode. '
      + 'Compare opencli doctor from a native Windows shell to isolate a Windows-to-WSL connection issue.',
    );
  }
  if (extensionConnected && !extensionVersion) {
    issues.push(
      'Extension is connected but did not report a version.\n' +
      '  This usually means an outdated Browser Bridge extension.\n' +
      '  Reload or reinstall the extension from: https://github.com/jackwener/opencli/releases',
    );
  }
  // A probe rejected only for lack of a profile selection fails for the reason
  // already reported above. Any other probe failure is reported as such.
  if (!connectivity.ok && !(profileRequired && connectivity.blockedByProfileSelection)) {
    issues.push(`Browser connectivity test failed: ${connectivity.error ?? 'unknown'}`);
  }
  // With one profile online, commands keep working via the daemon's
  // single-profile fallback, but the user should refresh the default so
  // multi-profile setups stay predictable.
  if (staleDefault && defaultContextId && profiles?.length) {
    const alias = aliasForContextId(profileConfig, defaultContextId);
    const label = alias ? `${alias} (${defaultContextId})` : defaultContextId;
    const fallbackNote = profiles.length === 1
      ? `Commands currently fall back to the only connected profile: ${profiles[0].contextId}.`
      : 'Multiple profiles are connected, so commands will ask you to choose.';
    issues.push(
      `Default browser profile is stale: ${label} is not currently connected (its extension instance may have been closed or reinstalled).\n` +
      `  ${fallbackNote}\n` +
      '  Refresh it with: opencli profile list, then opencli profile use <name>.',
    );
  }
  const extensionCompatRange = health.status?.extensionCompatRange;
  if (extensionVersion && opts.cliVersion && extensionCompatRange) {
    if (!satisfiesRange(opts.cliVersion, extensionCompatRange)) {
      const updateHint = isAppManagedRuntime()
        ? '  Update OpenCLIApp via Settings → System → Check Updates (npm install -g only updates an external CLI)\n'
        : '  Update the CLI: npm install -g @jackwener/opencli\n';
      issues.push(
        `CLI version incompatible with extension: extension v${extensionVersion} requires CLI ${extensionCompatRange}, but CLI is v${opts.cliVersion}\n` +
        updateHint +
        '  Or download a compatible extension from: https://github.com/jackwener/opencli/releases',
      );
    }
  }
  if (extensionVersion && !supportsCommandJournal(extensionVersion, health.status?.extensionCompatRange)) {
    extensionOutdated = true;
    issues.push(
      `Extension v${extensionVersion} does not report command journal support (introduced in v${MIN_JOURNAL_EXTENSION_VERSION}).\n` +
      '  Automatic retries are limited; update the extension from: https://github.com/jackwener/opencli/releases',
    );
  }

  // Extension update check (from cached background fetch)
  const latestExtensionVersion = getCachedLatestExtensionVersion();
  if (extensionVersion && latestExtensionVersion && isNewerVersion(latestExtensionVersion, extensionVersion)) {
    extensionOutdated = true;
    issues.push(
      `Extension update available: v${extensionVersion} → v${latestExtensionVersion}\n` +
      '  Download from: https://github.com/jackwener/opencli/releases',
    );
  }
  if (daemonRunning) {
    const configuredAllowlist = [...loadUserConfig().allowedExtensionIds].sort();
    if (configuredAllowlist.length > 0) {
      const activeAllowlist = [...(allowedExtensionIds ?? [])].sort();
      const matches = configuredAllowlist.length === activeAllowlist.length
        && configuredAllowlist.every((id, index) => id === activeAllowlist[index]);
      if (!matches) {
        const activeLabel = activeAllowlist.length > 0 ? activeAllowlist.join(', ') : 'none';
        issues.push(
          `Configured extension ID allowlist (${configuredAllowlist.join(', ')}) does not match the running daemon (${activeLabel}).\n` +
          '  Run: opencli daemon restart',
        );
      }
    }
  }
  if (adapterShadows.length > 0) {
    issues.push(formatAdapterShadowIssue(adapterShadows));
  }

  return {
    ok: issues.length === 0,
    cliVersion: opts.cliVersion,
    daemonRunning,
    daemonFlaky,
    daemonStale,
    daemonVersion: health.status?.daemonVersion,
    extensionConnected,
    extensionFlaky,
    extensionId,
    ...(profileRequired ? { profileRequired: true } : {}),
    extensionVersion,
    extensionOutdated,
    latestExtensionVersion,
    allowedExtensionIds,
    connectivity,
    profiles,
    adapterShadows,
    issues,
  };
}

function defaultProfileStale(report: DoctorReport): boolean {
  const defaultContextId = loadProfileConfig().defaultContextId;
  return !!defaultContextId && !report.profiles?.some((p) => p.contextId === defaultContextId);
}

export function renderBrowserDoctorReport(report: DoctorReport): string {
  const lines = [`opencli v${report.cliVersion ?? 'unknown'} doctor` + ` (${getRuntimeLabel()})`, ''];

  // Daemon status
  const daemonIcon = report.daemonFlaky
    ? '[WARN]'
    : report.daemonStale
      ? '[WARN]'
      : report.daemonRunning ? '[OK]' : '[MISSING]';
  const daemonLabel = report.daemonFlaky
    ? 'unstable (running during live check, then stopped)'
    : report.daemonRunning
      ? `running on port ${DEFAULT_DAEMON_PORT} (${report.daemonStale
        ? `${formatDaemonVersion(report)}, stale; CLI v${report.cliVersion ?? 'unknown'}`
        : formatDaemonVersion(report)})`
      : 'not running';
  lines.push(`${daemonIcon} Daemon: ${daemonLabel}`);

  // Extension status. With several profiles online, "not connected" only
  // means no single profile was resolved, so say which case applies.
  const connectedProfileCount = report.profiles?.filter((p) => p.extensionConnected).length ?? 0;
  const otherProfilesConnected = !report.extensionConnected && !report.extensionFlaky && connectedProfileCount > 0;
  const extIcon = report.extensionFlaky || report.extensionOutdated || (report.extensionConnected && !report.extensionVersion) || otherProfilesConnected
    ? '[WARN]'
    : report.extensionConnected ? '[OK]' : '[MISSING]';
  const extUpdateHint = report.extensionVersion && report.latestExtensionVersion && isNewerVersion(report.latestExtensionVersion, report.extensionVersion)
    ? ` → v${report.latestExtensionVersion} available`
    : '';
  const extVersion = !report.extensionConnected
    ? ''
    : report.extensionVersion
      ? ` (v${report.extensionVersion})` + extUpdateHint
      : ' (version unknown)';
  const extLabel = report.extensionFlaky
    ? 'unstable (connected during live check, then disconnected)'
    : report.extensionConnected
      ? 'connected'
      : !otherProfilesConnected
        ? 'not connected'
        : report.profileRequired
          ? `${connectedProfileCount} profiles connected (${defaultProfileStale(report)
            ? 'default profile not connected'
            : 'no default profile set'}; profile selection required)`
          : `selected profile not connected (${connectedProfileCount} other ${connectedProfileCount === 1 ? 'profile' : 'profiles'} connected)`;
  lines.push(`${extIcon} Extension: ${extLabel}${extVersion}`);

  if (report.allowedExtensionIds?.length) {
    lines.push(`[OK] Extension allowlist: ${report.allowedExtensionIds.join(', ')}`);
  }

  if (report.profiles && report.profiles.length > 0) {
    const config = loadProfileConfig();
    lines.push('', 'Profiles:');
    for (const profile of report.profiles) {
      const alias = aliasForContextId(config, profile.contextId);
      const aliasText = alias ? ` (${alias})` : '';
      const defaultText = config.defaultContextId === profile.contextId ? ', default' : '';
      const version = profile.extensionVersion ? `v${profile.extensionVersion}` : 'version unknown';
      const idText = profile.extensionId
        ? `, id ${profile.extensionId}${profile.extensionId === OFFICIAL_EXTENSION_ID ? ' (official)' : ' (unpacked)'}`
        : '';
      lines.push(`  • ${profile.contextId}${aliasText}: connected ${version}${idText}${defaultText}`);
    }
  }

  // Connectivity
  if (report.connectivity) {
    const blocked = report.profileRequired && !report.connectivity.ok && report.connectivity.blockedByProfileSelection;
    const connIcon = report.connectivity.ok ? '[OK]' : blocked ? '[WARN]' : '[FAIL]';
    const detail = report.connectivity.ok
      ? `connected in ${(report.connectivity.durationMs / 1000).toFixed(1)}s`
      : blocked
        ? 'blocked (select a profile with --profile <name> or opencli profile use <name>)'
        : `failed (${report.connectivity.error ?? 'unknown'})`;
    lines.push(`${connIcon} Connectivity: ${detail}`);
  }

  if (report.issues.length) {
    lines.push('', 'Issues:');
    for (const issue of report.issues) {
      lines.push(`  • ${issue}`);
    }
  } else if (report.daemonRunning && report.extensionConnected) {
    lines.push('', 'Everything looks good!');
  }

  return lines.join('\n');
}
