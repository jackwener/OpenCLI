import { invoke } from '@tauri-apps/api/core';
import { devMockInvoke } from './dev-mock';
import type {
  AccountArchiveDbSnapshotResult,
  AccountArchiveExportRequest,
  AccountArchiveExportResult,
  AccountArchiveListResult,
  AccountArchiveQueryRequest,
  AccountArchiveQueryResult,
  AccountArchiveSyncResult,
  AccountArchiveSyncTwitterRequest,
  AppEnvironment,
  AppStatus,
  AuthLoggedInSite,
  AuthRefreshConfig,
  AuthRefreshRunState,
  AuthRefreshSnapshot,
  AutostartStatus,
  BrowserPreferences,
  InstallCliOutcome,
  KeepAwakeConfig,
  KeepAwakeSnapshot,
  Language,
  OpenCLICommandCatalog,
  OpenCLICommandStartRequest,
  OpenCLICommandStartResponse,
  SkillInstallResult,
  SkillsStatus,
  UpdateCheckResult,
  WebMarkdownConvertRequest,
  WebMarkdownConvertResponse,
} from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (import.meta.env.DEV && !isTauriRuntime()) {
    return devMockInvoke<T>(cmd, args);
  }
  return invoke<T>(cmd, args);
}

export const tauri = {
  appStatus: () => call<AppStatus>('app_status'),
  appEnvironment: () => call<AppEnvironment>('app_environment'),
  copyDiagnostics: () => call<string>('copy_diagnostics'),
  refreshBrowserBridge: () => call<AppStatus['browserBridge']>('refresh_browser_bridge'),
  ensureOpencliDaemon: (force = false) =>
    call<AppStatus['browserBridge']>('ensure_opencli_daemon', { force }),
  browserPreferences: () => call<BrowserPreferences>('browser_preferences'),
  setBrowserPreferences: (preferences: BrowserPreferences) =>
    call<BrowserPreferences>('set_browser_preferences', { preferences }),
  installCliShim: (confirmTakeover: boolean) =>
    call<InstallCliOutcome>('install_cli_shim', { confirmTakeover }),
  uninstallNpmOpencli: () =>
    call<{
      kind: string;
      message: string;
      removedPath?: string;
    }>('uninstall_npm_opencli'),
  showSettingsWindow: () => call<void>('show_settings_window'),
  openBridgeTarget: async (target: string) => {
    const res = await call<{ status: string; message: string }>('open_browser_bridge_target', {
      target,
    });
    if (res && res.status === 'error') {
      throw new Error(res.message || `Failed to open ${target}`);
    }
    return res;
  },
  updateStatus: () => call<UpdateCheckResult | null>('update_status'),
  checkUpdates: () => call<UpdateCheckResult>('check_for_updates'),
  installUpdate: () => call<UpdateCheckResult>('install_update'),
  skillsStatus: () => call<SkillsStatus>('skills_status'),
  installOpencliSkills: (target: 'claude' | 'agents' | 'both') =>
    call<SkillInstallResult>('install_opencli_skills', { target }),
  uninstallBrowserBridge: (deleteSkills: boolean) =>
    call<{ kind: string; message: string }>('uninstall_browserbridge', { deleteSkills }),
  autostartStatus: () => call<AutostartStatus>('autostart_status'),
  autostartSetEnabled: (enabled: boolean) =>
    call<AutostartStatus>('autostart_set_enabled', { enabled }),

  authRefreshStatus: () => call<AuthRefreshSnapshot>('auth_refresh_status'),
  authLoggedInSites: () => call<AuthLoggedInSite[]>('auth_logged_in_sites'),
  authRefreshSetEnabled: (enabled: boolean) =>
    call<AuthRefreshConfig>('auth_refresh_set_enabled', { enabled }),
  authRefreshSetScheduleTime: (time: string) =>
    call<AuthRefreshConfig>('auth_refresh_set_schedule_time', { time }),
  authRefreshSetSiteEnabled: (site: string, enabled: boolean) =>
    call<AuthRefreshConfig>('auth_refresh_set_site_enabled', { site, enabled }),
  authRefreshRunSite: (site: string) =>
    call<AuthRefreshRunState>('auth_refresh_run_site', { site }),

  opencliCommandCatalog: (forceRefresh = false) =>
    call<OpenCLICommandCatalog>('opencli_command_catalog', { forceRefresh }),
  opencliCommandStart: (request: OpenCLICommandStartRequest) =>
    call<OpenCLICommandStartResponse>('opencli_command_start', { request }),
  opencliCommandCancel: (runId: string) =>
    call<boolean>('opencli_command_cancel', { runId }),

  webMarkdownConvert: (request: WebMarkdownConvertRequest) =>
    call<WebMarkdownConvertResponse>('web_markdown_convert', { request }),
  webMarkdownCancel: (runId: string) =>
    call<boolean>('web_markdown_cancel', { runId }),

  accountArchiveList: () => call<AccountArchiveListResult>('account_archive_list'),
  accountArchiveDbSnapshot: () =>
    call<AccountArchiveDbSnapshotResult>('account_archive_db_snapshot'),
  accountArchiveSyncTwitter: (request: AccountArchiveSyncTwitterRequest) =>
    call<AccountArchiveSyncResult>('account_archive_sync_twitter', { request }),
  accountArchiveQuery: (request: AccountArchiveQueryRequest) =>
    call<AccountArchiveQueryResult>('account_archive_query', { request }),
  accountArchiveExport: (request: AccountArchiveExportRequest) =>
    call<AccountArchiveExportResult>('account_archive_export', { request }),
  accountArchiveDelete: (platform: string, handle: string) =>
    call<number>('account_archive_delete', { platform, handle }),

  keepAwakeStatus: () => call<KeepAwakeSnapshot>('keep_awake_status'),
  keepAwakeSetEnabled: (enabled: boolean) =>
    call<KeepAwakeConfig>('keep_awake_set_enabled', { enabled }),

  dumpStateSnapshot: () => call<unknown>('dump_state_snapshot'),
  openExternalUrl: (url: string) => call<void>('open_external_url', { url }),
  frontendReady: (windowLabel: string) =>
    call<void>('frontend_ready', { windowLabel }),
  reportFrontendError: (windowLabel: string, message: string) =>
    call<void>('report_frontend_error', { windowLabel, message }),
};

export function formatTimestamp(value: string | null, language: Language = 'en'): string {
  if (!value) return '';
  const match = /^@(\d+)$/.exec(value);
  if (!match) return value;
  const secs = parseInt(match[1], 10);
  if (!Number.isFinite(secs)) return value;
  return new Date(secs * 1000).toLocaleString(language === 'zh-CN' ? 'zh-CN' : 'en-US');
}

export function formatShortDate(
  value: string | number | null | undefined,
  language: Language = 'en',
): string {
  if (value === null || value === undefined || value === '') return '';
  const date =
    typeof value === 'number'
      ? new Date(value > 1e12 ? value : value * 1000)
      : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString(language === 'zh-CN' ? 'zh-CN' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
