import type { AppStatus } from './types';
import type { TranslationKey } from './i18n';

type T = (key: TranslationKey) => string;
export type StatusTone = 'success' | 'warning' | 'danger' | 'neutral';

export function browserBridgeAvailable(status: AppStatus | null): boolean {
  return (
    status?.browserBridge.extensionConnected === true ||
    (status?.browserBridge.profilesConnected ?? 0) > 0
  );
}

export function browserBridgeLabel(status: AppStatus | null, t: T): string {
  if (!status?.browserBridge.daemonRunning) return t('daemonOffline');
  if (status.browserBridge.extensionConnected) {
    return status.browserBridge.extensionVersion
      ? `v${status.browserBridge.extensionVersion}`
      : t('ready');
  }
  const profilesConnected = status.browserBridge.profilesConnected ?? 0;
  if (profilesConnected > 0) return `${profilesConnected} ${t('profilesConnected')}`;
  return t('notConnected');
}

export function activeBrowserDisplayName(status: AppStatus | null, t: T): string {
  return status?.browserBridge.activeBrowserName || t('browserGeneric');
}

export function deriveReadiness(status: AppStatus | null, t: T) {
  const cliReady = status?.cli.installed === true;
  const cliClean = cliReady && status?.cli.takeoverRequired !== true;
  const runtimeReady = status?.runtime.available === true;
  const daemonRunning = status?.browserBridge.daemonRunning === true;
  const extensionReady = browserBridgeAvailable(status);
  // Treat any detected supported Chromium browser OR an already-connected extension as ready (#2170).
  const browserReady =
    status?.browserBridge.chromeDetected === true ||
    (status?.browserBridge.detectedBrowsers?.length ?? 0) > 0 ||
    extensionReady;
  const allReady = cliClean && runtimeReady && browserReady && daemonRunning && extensionReady;

  let label = t('ready');
  let tone: StatusTone = 'success';
  let hint = browserBridgeLabel(status, t);

  if (!allReady) {
    label = t('actionNeeded');
    tone = 'warning';
    if (!runtimeReady) hint = t('blockerRuntime');
    else if (cliReady && !cliClean) hint = t('blockerCliTakeover');
    else if (!cliReady) hint = t('blockerCliMissing');
    else if (!daemonRunning) hint = status?.browserBridge.daemonStartError || t('blockerDaemon');
    else if (!browserReady) hint = t('blockerBrowser');
    else if (!extensionReady) hint = t('blockerExtension');
  }

  return {
    allReady,
    label,
    tone,
    hint,
    cliReady,
    cliClean,
    runtimeReady,
    browserReady,
    daemonRunning,
    extensionReady,
  };
}
