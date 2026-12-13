export type ThemeMode = 'system' | 'light' | 'dark';
export type Language = 'en' | 'zh-CN';

export type { ColorPalette } from './palettes';

export type DetectedBrowser = {
  id: string;
  name: string;
  path: string;
  version: string | null;
  extensionsUrl: string;
};

export type BrowserWindowMode = 'default' | 'background';

export type BrowserPreferences = {
  selectedBrowserId: string | null;
  customBrowserPath: string | null;
  windowMode: BrowserWindowMode;
  closeOwnedTab: boolean;
};

export type AppEnvironment = {
  platform: 'macos' | 'windows' | 'linux';
  systemLocale?: string;
  capabilities: {
    keepAwake: boolean;
    privilegedUninstall: boolean;
  };
  skillTargets: {
    claude: string;
    agents: string;
  };
};

export type AppStatus = {
  appVersion: string;
  environment: AppEnvironment;
  server: {
    status: 'not_started' | 'starting' | 'running' | 'error';
    endpoint: string;
    pid: number | null;
  };
  cli: {
    expectedPath: string;
    activePath: string | null;
    duplicatePaths: string[];
    expectedKind: string;
    activeKind: string;
    backupDir: string;
    installed: boolean;
    managed: boolean;
    needsRefresh: boolean;
    takeoverRequired: boolean;
  };
  runtime: {
    available: boolean;
    runtimeKind: string;
    nodePath: string | null;
    opencliEntry: string | null;
    opencliVersion: string | null;
    lastError: string | null;
  };
  browserBridge: {
    chromeDetected: boolean;
    chromePath: string | null;
    chromeVersion: string | null;
    detectedBrowsers?: DetectedBrowser[];
    selectedBrowserId?: string | null;
    customBrowserPath?: string | null;
    activeBrowserId?: string | null;
    activeBrowserName?: string | null;
    activeExtensionsUrl?: string | null;
    daemonRunning: boolean;
    daemonVersion: string | null;
    daemonPort: number;
    daemonStartError?: string | null;
    extensionConnected: boolean;
    extensionVersion: string | null;
    profilesConnected: number;
    lastError: string | null;
  };
};

export type UpdateCheckResult = {
  status: 'up_to_date' | 'update_available' | 'installed' | 'not_configured' | 'error';
  currentVersion: string;
  targetVersion: string | null;
  message: string;
};

export type UpdateDownloadProgress = {
  status: 'downloading' | 'downloaded';
  downloaded: number;
  total: number | null;
  percent: number | null;
  targetVersion: string;
};

export type InstallCliOutcome = {
  kind: 'installed' | 'alreadyInstalled' | 'takeoverConfirmationRequired';
  message: string;
  existingPath?: string;
  existingKind?: string;
  backupDir?: string;
};

export type SkillInstallResult = {
  status: 'installed' | 'not_available' | 'conflict' | 'error';
  message: string;
  installed: string[];
  skipped: string[];
};

export type SkillTargetReport = {
  target: 'claude' | 'agents' | string;
  path: string;
  installed: string[];
  linked: string[];
  unmanaged: string[];
  missing: string[];
};

export type SkillsStatus = {
  availableSkills: string[];
  targets: SkillTargetReport[];
  anyInstalled: boolean;
  allInstalled: boolean;
};

export type AutostartStatus = {
  enabled: boolean;
  loaded: boolean;
  label: string;
  plistPath: string;
  appPath: string;
  status: 'ok' | 'enabled' | 'enabled_pending' | 'disabled' | 'error';
  message: string;
};

export type AuthRefreshSiteEntry = {
  lastAttempt: string | null;
  lastTouched: string | null;
  status: string | null;
  message: string | null;
  consecutiveFailures: number;
};

export type AuthRefreshConfig = {
  enabled: boolean;
  scheduleTime: string;
  perSiteEnabled: Record<string, boolean>;
};

export type AuthRefreshRunState = {
  lastFullRun: string | null;
  lastFullRunSummary: string | null;
  perSite: Record<string, AuthRefreshSiteEntry>;
};

export type AuthLoggedInSite = {
  site: string;
  status: string;
  identity: string | null;
  checked: string | null;
};

export type AuthRefreshSnapshot = {
  schemaVersion: number;
  config: AuthRefreshConfig;
  runState: AuthRefreshRunState;
};

export type OpenCLICommandArg = {
  name: string;
  type?: string;
  default?: unknown;
  required?: boolean;
  valueRequired?: boolean;
  positional?: boolean;
  help?: string;
  choices?: string[];
};

export type CommandOrigin = 'builtin' | 'user' | 'override' | 'plugin';

export type OpenCLICommandCatalogEntry = {
  site: string;
  name: string;
  description: string;
  access: string;
  browser: boolean;
  domain?: string;
  strategy?: string;
  args: OpenCLICommandArg[];
  commandTemplate: string;
  defaultFormat?: string;
  origin?: CommandOrigin | string;
};

export type OpenCLICommandCatalog = {
  commands: OpenCLICommandCatalogEntry[];
};

export type OpenCLICommandStartRequest = {
  site: string;
  command: string;
  args?: string[];
  runId: string;
  timeoutMs?: number;
};

export type OpenCLICommandStartResponse = {
  runId: string;
};

export type OpenCLICommandOutputEvent = {
  runId: string;
  stream: 'stdout' | 'stderr';
  chunk: string;
};

export type OpenCLICommandDoneEvent = {
  runId: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  canceled: boolean;
};

export type WebMarkdownConvertRequest = {
  runId: string;
  url: string;
  wait?: number;
  waitFor?: string;
  frames?: boolean;
};

export type WebMarkdownConvertResponse = {
  runId: string;
};

export type WebMarkdownOutputEvent = {
  runId: string;
  stream: 'stdout' | 'stderr';
  chunk: string;
};

export type WebMarkdownDoneEvent = {
  runId: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  canceled: boolean;
};

export type AccountArchivePost = {
  id: string;
  platform: string;
  author: string;
  createdAt: string;
  text: string;
  url: string;
  likes: number;
  retweets: number;
  replies: number;
  views: number;
  hasMedia: boolean;
  mediaUrls: string[];
};

export type AccountArchiveSyncTwitterRequest = {
  handle: string;
  limit?: number;
};

export type AccountArchiveAccount = {
  platform: string;
  handle: string;
  displayName: string;
  profileUrl: string;
  totalPosts: number;
  firstPostAt: string | null;
  latestPostAt: string | null;
  lastSyncAt: number | null;
  lastSyncedPostId: string | null;
};

export type AccountArchiveListResult = {
  dbPath: string;
  accounts: AccountArchiveAccount[];
};

export type AccountArchiveDbSnapshotResult = {
  path: string;
  sourcePath: string;
  readOnly: boolean;
};

export type AccountArchiveSyncResult = {
  account: string;
  fetched: number;
  inserted: number;
  updated: number;
  totalPosts: number;
  latestPosts: AccountArchivePost[];
};

export type AccountArchiveQueryRequest = {
  account?: string;
  query?: string;
  limit?: number;
  offset?: number;
};

export type AccountArchiveQueryResult = {
  posts: AccountArchivePost[];
};

export type AccountArchiveExportRequest = AccountArchiveQueryRequest & {
  format: 'jsonl' | 'markdown';
};

export type AccountArchiveExportResult = {
  format: 'jsonl' | 'markdown';
  content: string;
  count: number;
};

export type KeepAwakeConfig = {
  enabled: boolean;
};

export type KeepAwakeState = {
  schemaVersion: number;
  enabled: boolean;
  since: string | null;
  activeUsers: number[];
  lastError: string | null;
  lastHelperWrite: string | null;
};

export type KeepAwakeSnapshot = {
  schemaVersion: number;
  config: KeepAwakeConfig;
  state: KeepAwakeState | null;
  helperInstalled: boolean;
};

export type SettingsPage =
  | 'overview'
  | 'capabilities-login'
  | 'capabilities-commands'
  | 'capabilities-web-markdown'
  | 'capabilities-account-archive'
  | 'features'
  | 'appearance'
  | 'system';

export const SETTINGS_PAGES: SettingsPage[] = [
  'overview',
  'capabilities-login',
  'capabilities-commands',
  'capabilities-web-markdown',
  'capabilities-account-archive',
  'features',
  'appearance',
  'system',
];

export const CAPABILITY_PAGES: SettingsPage[] = [
  'capabilities-login',
  'capabilities-commands',
  'capabilities-web-markdown',
  'capabilities-account-archive',
];

export type SettingsChangedPayload = {
  theme?: ThemeMode;
  language?: Language;
  palette?: import('./palettes').ColorPalette;
};

export const SETTINGS_CHANGED_EVENT = 'browser-bridge://settings-changed';
export const SETTINGS_OPEN_FEEDBACK_EVENT = 'settings://open-feedback';
export const UPDATE_PROGRESS_EVENT = 'update:progress';
export const OPENCLI_COMMAND_OUTPUT_EVENT = 'opencli-command://output';
export const OPENCLI_COMMAND_DONE_EVENT = 'opencli-command://done';
export const WEB_MARKDOWN_OUTPUT_EVENT = 'web-markdown://output';
export const WEB_MARKDOWN_DONE_EVENT = 'web-markdown://done';
