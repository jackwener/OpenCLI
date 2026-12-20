import type {
  AccountArchiveAccount,
  AccountArchivePost,
  AppEnvironment,
  AppStatus,
  AuthLoggedInSite,
  AuthRefreshSnapshot,
  AutostartStatus,
  BrowserPreferences,
  KeepAwakeSnapshot,
  OpenCLICommandCatalog,
  SkillsStatus,
  UpdateCheckResult,
} from './types';

// Stateful in-memory mock strictly for `npm run dev:web` browser previews
// when running outside a Tauri WebView. Never executes inside real Tauri builds.

let mockPrefs: BrowserPreferences = {
  selectedBrowserId: 'edge',
  customBrowserPath: null,
  windowMode: 'background',
  closeOwnedTab: false,
};

let mockKeepAwake = false;
let mockAutostart = false;
let mockAuthRefresh: AuthRefreshSnapshot = {
  schemaVersion: 1,
  config: {
    enabled: true,
    scheduleTime: '12:00',
    perSiteEnabled: { github: true, twitter: true, xiaohongshu: false },
  },
  runState: {
    lastFullRun: `@${Math.floor(Date.now() / 1000) - 7200}`,
    lastFullRunSummary: '2 touched, 0 errors',
    perSite: {
      github: {
        lastAttempt: `@${Math.floor(Date.now() / 1000) - 7200}`,
        lastTouched: `@${Math.floor(Date.now() / 1000) - 7200}`,
        status: 'touched',
        message: null,
        consecutiveFailures: 0,
      },
      twitter: {
        lastAttempt: `@${Math.floor(Date.now() / 1000) - 7200}`,
        lastTouched: `@${Math.floor(Date.now() / 1000) - 7200}`,
        status: 'refreshed',
        message: null,
        consecutiveFailures: 0,
      },
    },
  },
};

let mockAccounts: AccountArchiveAccount[] = [
  {
    platform: 'twitter',
    handle: 'jackwener',
    displayName: 'Jack Wener',
    profileUrl: 'https://x.com/jackwener',
    totalPosts: 342,
    firstPostAt: '2026-01-12T08:15:00Z',
    latestPostAt: '2026-12-09T14:20:00Z',
    lastSyncAt: Math.floor(Date.now() / 1000) - 3600,
    lastSyncedPostId: '1899000000000000001',
  },
];

const mockPosts: AccountArchivePost[] = [
  {
    id: '1899000000000000001',
    platform: 'twitter',
    author: 'jackwener',
    createdAt: '2026-12-09T14:20:00Z',
    text: 'OpenCLIApp is now open source inside jackwener/OpenCLI — rebuilt on shadcn/ui + Base UI with multi-Chromium support and quiet background mode.',
    url: 'https://x.com/jackwener/status/1899000000000000001',
    likes: 428,
    retweets: 89,
    replies: 34,
    views: 19400,
    hasMedia: false,
    mediaUrls: [],
  },
  {
    id: '1899000000000000000',
    platform: 'twitter',
    author: 'jackwener',
    createdAt: '2026-12-07T09:10:00Z',
    text: 'OpenCLI v2.1.0 ships extension-side locator interactions, fail-closed bound tab identity, and live adapter catalog discovery.',
    url: 'https://x.com/jackwener/status/1899000000000000000',
    likes: 312,
    retweets: 54,
    replies: 19,
    views: 12800,
    hasMedia: false,
    mediaUrls: [],
  },
];

const mockEnvironment: AppEnvironment = {
  platform: 'macos',
  systemLocale: 'en-US',
  capabilities: { keepAwake: true, privilegedUninstall: true },
  skillTargets: {
    claude: '/Users/dev/.claude/skills',
    agents: '/Users/dev/.agents/skills',
  },
};

function currentMockStatus(): AppStatus {
  const browsers = [
    {
      id: 'chrome',
      name: 'Google Chrome',
      path: '/Applications/Google Chrome.app',
      version: '157.0.8103.39',
      extensionsUrl: 'chrome://extensions',
    },
    {
      id: 'edge',
      name: 'Microsoft Edge',
      path: '/Applications/Microsoft Edge.app',
      version: '150.0.4078.83',
      extensionsUrl: 'edge://extensions',
    },
    {
      id: 'brave',
      name: 'Brave',
      path: '/Volumes/Apps/Applications/Brave Browser.app',
      version: '1.86.120',
      extensionsUrl: 'brave://extensions',
    },
  ];
  const active = browsers.find((b) => b.id === mockPrefs.selectedBrowserId) ?? browsers[0];
  return {
    appVersion: '0.1.38',
    environment: mockEnvironment,
    server: {
      status: 'running',
      endpoint: 'unix:///Users/dev/Library/Application Support/BrowserBridge/browserbridge.sock',
      pid: 42190,
    },
    cli: {
      expectedPath: '/usr/local/bin/opencli',
      activePath: '/usr/local/bin/opencli',
      duplicatePaths: [],
      expectedKind: 'app-managed',
      activeKind: 'app-managed',
      backupDir: '/Library/Application Support/BrowserBridge/cli-backups',
      installed: true,
      managed: true,
      needsRefresh: false,
      takeoverRequired: false,
    },
    runtime: {
      available: true,
      runtimeKind: 'monorepo-root',
      nodePath: '/Users/dev/code/opencli/app/.runtime-resources/node_modules/node/bin/node',
      opencliEntry: '/Users/dev/code/opencli/dist/src/main.js',
      opencliVersion: '2.1.0',
      lastError: null,
    },
    browserBridge: {
      chromeDetected: true,
      chromePath: active.path,
      chromeVersion: active.version,
      detectedBrowsers: browsers,
      selectedBrowserId: mockPrefs.selectedBrowserId,
      customBrowserPath: mockPrefs.customBrowserPath,
      activeBrowserId: active.id,
      activeBrowserName: active.name,
      activeExtensionsUrl: active.extensionsUrl,
      daemonRunning: true,
      daemonVersion: '2.1.0',
      daemonPort: 19825,
      daemonStartError: null,
      extensionConnected: true,
      extensionVersion: '1.0.28',
      profilesConnected: 2,
      lastError: null,
    },
  };
}

const mockCatalog: OpenCLICommandCatalog = {
  commands: [
    {
      site: 'github',
      name: 'trending',
      description: 'Fetch trending repositories on GitHub by language and timeframe.',
      access: 'read',
      browser: false,
      domain: 'github.com',
      strategy: 'public',
      origin: 'builtin',
      args: [
        { name: 'language', type: 'str', help: 'Filter by programming language', choices: ['typescript', 'rust', 'python', 'go'] },
        { name: 'since', type: 'str', default: 'daily', choices: ['daily', 'weekly', 'monthly'], help: 'Time window' },
      ],
      commandTemplate: 'opencli github trending --since daily',
    },
    {
      site: 'twitter',
      name: 'post',
      description: 'Publish a new post to Twitter / X using your signed-in browser session.',
      access: 'write',
      browser: true,
      domain: 'x.com',
      strategy: 'cookie',
      origin: 'builtin',
      args: [
        { name: 'text', type: 'str', positional: true, required: true, help: 'Post text content' },
        { name: 'dry-run', type: 'boolean', default: false, help: 'Preview without posting' },
      ],
      commandTemplate: 'opencli twitter post {text}',
    },
    {
      site: 'wttr',
      name: 'current',
      description: 'Local override: detailed weather forecast with AQI.',
      access: 'read',
      browser: false,
      domain: 'wttr.in',
      strategy: 'public',
      origin: 'override',
      args: [{ name: 'city', type: 'str', positional: true, default: 'San Francisco', help: 'City name' }],
      commandTemplate: 'opencli wttr current "San Francisco"',
    },
    {
      site: 'private-crm',
      name: 'deals',
      description: 'Custom private adapter from ~/.opencli/clis/private-crm/deals.js.',
      access: 'read',
      browser: true,
      domain: 'crm.internal.example',
      strategy: 'cookie',
      origin: 'user',
      args: [{ name: 'limit', type: 'int', default: 20, help: 'Max deals to return' }],
      commandTemplate: 'opencli private-crm deals --limit 20',
    },
    {
      site: 'cursor',
      name: 'status',
      description: 'Inspect local Cursor workspace state.',
      access: 'read',
      browser: false,
      domain: 'cursor',
      strategy: 'local',
      origin: 'builtin',
      args: [],
      commandTemplate: 'opencli cursor status',
    },
  ],
};

export async function devMockInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  switch (cmd) {
    case 'app_status':
      return currentMockStatus() as T;
    case 'app_environment':
      return mockEnvironment as T;
    case 'copy_diagnostics': {
      const s = currentMockStatus();
      return (
        `OpenCLIApp version: ${s.appVersion}\n` +
        `Platform: ${s.environment.platform}\n` +
        `OpenCLI runtime version: ${s.runtime.opencliVersion}\n` +
        `Active browser: ${s.browserBridge.activeBrowserName} (${s.browserBridge.chromeVersion})\n` +
        `Browser window mode: ${mockPrefs.windowMode}\n` +
        `OpenCLI daemon running: ${s.browserBridge.daemonRunning} (v${s.browserBridge.daemonVersion})\n` +
        `Extension connected: ${s.browserBridge.extensionConnected} (v${s.browserBridge.extensionVersion}, ${s.browserBridge.profilesConnected} profiles)\n`
      ) as T;
    }
    case 'refresh_browser_bridge':
    case 'ensure_opencli_daemon':
      return currentMockStatus().browserBridge as T;
    case 'browser_preferences':
      return { ...mockPrefs } as T;
    case 'set_browser_preferences': {
      const next = (args?.preferences ?? {}) as Partial<BrowserPreferences>;
      mockPrefs = { ...mockPrefs, ...next };
      return { ...mockPrefs } as T;
    }
    case 'skills_status':
      return {
        availableSkills: ['opencli-browser', 'opencli-usage', 'opencli-adapter'],
        targets: [
          {
            target: 'claude',
            path: '/Users/dev/.claude/skills',
            installed: ['opencli-browser'],
            linked: ['opencli-usage', 'opencli-adapter'],
            unmanaged: [],
            missing: [],
          },
          {
            target: 'agents',
            path: '/Users/dev/.agents/skills',
            installed: ['opencli-browser', 'opencli-usage', 'opencli-adapter'],
            linked: [],
            unmanaged: [],
            missing: [],
          },
        ],
        anyInstalled: true,
        allInstalled: true,
      } satisfies SkillsStatus as T;
    case 'install_opencli_skills':
      return {
        status: 'installed',
        message: 'Installed 3 OpenCLI skill copies (2 already linked).',
        installed: ['Agents:opencli-browser', 'Agents:opencli-usage', 'Agents:opencli-adapter'],
        skipped: ['Claude:opencli-usage (linked)', 'Claude:opencli-adapter (linked)'],
      } as T;
    case 'keep_awake_status':
      return {
        schemaVersion: 1,
        config: { enabled: mockKeepAwake },
        state: {
          schemaVersion: 1,
          enabled: mockKeepAwake,
          since: mockKeepAwake ? `@${Math.floor(Date.now() / 1000) - 600}` : null,
          activeUsers: mockKeepAwake ? [501] : [],
          lastError: null,
          lastHelperWrite: `@${Math.floor(Date.now() / 1000) - 15}`,
        },
        helperInstalled: true,
      } satisfies KeepAwakeSnapshot as T;
    case 'keep_awake_set_enabled':
      mockKeepAwake = Boolean(args?.enabled);
      return { enabled: mockKeepAwake } as T;
    case 'autostart_status':
      return {
        enabled: mockAutostart,
        loaded: mockAutostart,
        label: 'com.opencli.browserbridge.login',
        plistPath: '/Users/dev/Library/LaunchAgents/com.opencli.browserbridge.login.plist',
        appPath: '/Applications/OpenCLIApp.app',
        status: mockAutostart ? 'enabled' : 'disabled',
        message: mockAutostart ? 'Loaded now' : 'Disabled',
      } satisfies AutostartStatus as T;
    case 'autostart_set_enabled':
      mockAutostart = Boolean(args?.enabled);
      return devMockInvoke('autostart_status');
    case 'auth_refresh_status':
      return mockAuthRefresh as T;
    case 'auth_logged_in_sites':
      return [
        { site: 'github', status: 'logged_in', identity: '@jackwener', checked: `@${Math.floor(Date.now() / 1000) - 3600}` },
        { site: 'twitter', status: 'logged_in', identity: '@jackwener', checked: `@${Math.floor(Date.now() / 1000) - 3600}` },
        { site: 'xiaohongshu', status: 'logged_in', identity: 'jackwener', checked: `@${Math.floor(Date.now() / 1000) - 7200}` },
      ] satisfies AuthLoggedInSite[] as T;
    case 'auth_refresh_set_enabled':
      mockAuthRefresh = {
        ...mockAuthRefresh,
        config: { ...mockAuthRefresh.config, enabled: Boolean(args?.enabled) },
      };
      return mockAuthRefresh.config as T;
    case 'auth_refresh_set_schedule_time':
      mockAuthRefresh = {
        ...mockAuthRefresh,
        config: { ...mockAuthRefresh.config, scheduleTime: String(args?.time ?? '12:00') },
      };
      return mockAuthRefresh.config as T;
    case 'auth_refresh_set_site_enabled': {
      const site = String(args?.site ?? '');
      mockAuthRefresh = {
        ...mockAuthRefresh,
        config: {
          ...mockAuthRefresh.config,
          perSiteEnabled: { ...mockAuthRefresh.config.perSiteEnabled, [site]: Boolean(args?.enabled) },
        },
      };
      return mockAuthRefresh.config as T;
    }
    case 'auth_refresh_run_site':
      return mockAuthRefresh.runState as T;
    case 'opencli_command_catalog':
      return mockCatalog as T;
    case 'account_archive_list':
      return { dbPath: '/Users/dev/Library/Application Support/BrowserBridge/account-archive.sqlite3', accounts: mockAccounts } as T;
    case 'account_archive_query': {
      const req = (args?.request ?? {}) as {
        account?: string;
        query?: string;
        limit?: number;
        offset?: number;
      };
      const account = req.account?.trim().replace(/^@/, '').toLowerCase();
      const q = req.query?.trim().toLowerCase();
      const offset = Math.max(0, req.offset ?? 0);
      const limit = Math.max(1, req.limit ?? 50);
      const filtered = mockPosts.filter((p) => {
        if (account && p.author.toLowerCase() !== account) return false;
        if (q && !`${p.author} ${p.text}`.toLowerCase().includes(q)) return false;
        return true;
      });
      return { posts: filtered.slice(offset, offset + limit) } as T;
    }
    case 'account_archive_sync_twitter': {
      const req = (args?.request ?? {}) as { handle?: string };
      const handle = String(req.handle ?? 'mock').replace(/^@/, '').toLowerCase();
      return {
        account: handle,
        fetched: 2,
        inserted: 0,
        updated: 2,
        totalPosts: mockPosts.length,
        latestPosts: mockPosts.slice(0, 2),
      } as T;
    }
    case 'account_archive_export': {
      const req = (args?.request ?? {}) as { format?: string };
      const format = req.format === 'jsonl' ? 'jsonl' : 'markdown';
      const content =
        format === 'jsonl'
          ? mockPosts.map((p) => JSON.stringify(p)).join('\n')
          : mockPosts.map((p) => `## @${p.author} · ${p.createdAt}\n\n${p.text}\n\n${p.url}\n`).join('\n');
      return { format, count: mockPosts.length, content } as T;
    }
    case 'account_archive_delete': {
      const platform = String(args?.platform ?? '').toLowerCase();
      const handle = String(args?.handle ?? '').toLowerCase();
      mockAccounts = mockAccounts.filter(
        (a) => !(a.platform.toLowerCase() === platform && a.handle.toLowerCase() === handle),
      );
      return 2 as T;
    }
    case 'account_archive_db_snapshot':
      return {
        path: '/Users/dev/Library/Application Support/BrowserBridge/account-archive-snapshots/snapshot.sqlite3',
        sourcePath: '/Users/dev/Library/Application Support/BrowserBridge/account-archive.sqlite3',
        readOnly: true,
      } as T;
    case 'update_status':
    case 'check_for_updates':
    case 'install_update':
      return {
        status: 'up_to_date',
        currentVersion: '0.1.38',
        targetVersion: null,
        message: 'OpenCLIApp is up to date.',
      } satisfies UpdateCheckResult as T;
    case 'install_cli_shim':
      return { kind: 'alreadyInstalled', message: 'Managed opencli shim is up to date.' } as T;
    case 'uninstall_npm_opencli':
      return { kind: 'notInstalled', message: 'No global npm @jackwener/opencli installation found.' } as T;
    case 'uninstall_browserbridge':
      return { kind: 'uninstalling', message: 'Mock uninstall invoked in browser preview.' } as T;
    case 'dump_state_snapshot':
      return currentMockStatus() as T;
    case 'opencli_command_start':
    case 'web_markdown_convert':
      throw new Error('Command execution requires the desktop Tauri runtime.');
    case 'opencli_command_cancel':
    case 'web_markdown_cancel':
      return false as T;
    case 'open_browser_bridge_target':
      return { status: 'opened', message: `Opened ${String(args?.target ?? 'target')}` } as T;
    case 'frontend_ready':
    case 'report_frontend_error':
    case 'show_settings_window':
    case 'open_external_url':
      return undefined as T;
    default:
      return undefined as T;
  }
}
