import { clearAllHooks, onBeforeExecute, onAfterExecute, type HookContext } from './hooks.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import yaml from 'js-yaml';
import { BasePage } from './browser/base-page.js';
import { assertBrowserDispatch, browserCommandScope } from './browser/command-scope.js';
import { buildEvaluateExpression } from './browser/utils.js';
import { cli, getRegistry, Strategy } from './registry.js';
import { BrowserCommandError } from './browser/daemon-client.js';
import type { BrowserCookie, BrowserDialogResult, BrowserEvaluateFunction, IPage, ScreenshotOptions } from './types.js';
import { TargetError } from './browser/target-errors.js';
import { PKG_VERSION } from './version.js';
import { getSessionLeaseKey } from './session-lease.js';

// Commands consult both the environment and the current user's profile on disk.
// Isolate the whole CLI surface, including commands that set a different HOME.
beforeEach(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-cli-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENCLI_CONFIG_DIR', undefined);
  const cache = path.join(home, 'cache');
  fs.mkdirSync(cache);
  vi.stubEnv('OPENCLI_CACHE_DIR', cache);
  vi.stubEnv('OPENCLI_PROFILE', undefined);
  vi.stubEnv('OPENCLI_CDP_ENDPOINT', undefined);
  vi.stubEnv('OPENCLI_WINDOW', undefined);
  return () => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  };
});

const {
  mockBrowserConnect,
  mockBrowserClose,
  mockBindTab,
  mockSendCommand,
  mockFetchDaemonStatus,
  actualFetchDaemonStatus,
  mockExecFileSync,
  browserState,
} = vi.hoisted(() => ({
  mockBrowserConnect: vi.fn(),
  mockBrowserClose: vi.fn(),
  mockBindTab: vi.fn(),
  mockSendCommand: vi.fn(),
  mockFetchDaemonStatus: vi.fn(),
  actualFetchDaemonStatus: { fn: null as null | ((...args: any[]) => Promise<any>) },
  mockExecFileSync: vi.fn(),
  browserState: { page: null as IPage | null },
}));

vi.mock('./browser/index.js', () => {
  mockBrowserConnect.mockImplementation(async () => browserState.page as IPage);
  return {
    BrowserBridge: class {
      connect = mockBrowserConnect;
      close = mockBrowserClose;
    },
  };
});

vi.mock('./browser/daemon-client.js', async () => {
  const actual = await vi.importActual<typeof import('./browser/daemon-client.js')>('./browser/daemon-client.js');
  return {
    ...actual,
    bindTab: mockBindTab,
    sendCommand: mockSendCommand,
  };
});

vi.mock('./browser/daemon-transport.js', async () => {
  const actual = await vi.importActual<typeof import('./browser/daemon-transport.js')>('./browser/daemon-transport.js');
  actualFetchDaemonStatus.fn = actual.fetchDaemonStatus;
  mockFetchDaemonStatus.mockImplementation(actual.fetchDaemonStatus);
  return {
    ...actual,
    fetchDaemonStatus: mockFetchDaemonStatus,
  };
});

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    execFileSync: mockExecFileSync,
  };
});

import { createProgram, findPackageRoot, normalizeVerifyRows, resolveBrowserVerifyInvocation, selectFreshByTimestamp } from './cli.js';

describe('createProgram root help descriptions', () => {
  function descriptionFor(program: ReturnType<typeof createProgram>, name: string): string | undefined {
    return program.commands.find(cmd => cmd.name() === name)?.description();
  }

  it('summarizes built-in command groups with their subcommands', () => {
    const program = createProgram('', '');

    expect(descriptionFor(program, 'browser')).toContain('open');
    expect(descriptionFor(program, 'browser')).toContain('type');
    expect(descriptionFor(program, 'browser')).not.toContain('verify');
    expect(descriptionFor(program, 'browser')).not.toContain('Browser control');
    expect(descriptionFor(program, 'auth')).toBe('refresh, status');
    expect(descriptionFor(program, 'plugin')).toBe('create, install, list, uninstall, update');
    expect(descriptionFor(program, 'adapter')).toBe('check, eject, init, reset, status, test');
    expect(descriptionFor(program, 'profile')).toBe('list, rename, use');
    expect(descriptionFor(program, 'daemon')).toBe('restart, status, stop');
    expect(descriptionFor(program, 'external')).toBeUndefined();
  });

  it('renders auth namespace structured help', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const auth = program.commands.find(cmd => cmd.name() === 'auth')!;
      expect(auth).toBeTruthy();

      process.argv = ['node', 'opencli', 'auth', '--help', '-f', 'yaml'];
      const data = yaml.load(auth.helpInformation()) as any;

      expect(data).toMatchObject({
        namespace: 'auth',
        description: 'Inspect website login status',
        command_count: 2,
      });
      expect(data.commands.map((cmd: any) => cmd.name)).toEqual(['refresh', 'status']);
      const status = auth.commands.find(cmd => cmd.name() === 'status')!;
      process.argv = ['node', 'opencli', 'auth', 'status', '--help', '-f', 'yaml'];
      const statusData = yaml.load(status.helpInformation()) as any;
      expect(statusData.command).toBe('opencli auth status');
      expect(statusData.command_options.map((option: any) => option.name)).toEqual(expect.arrayContaining([
        'site',
        'full',
        'concurrency',
        'timeout',
        'only',
        'format',
      ]));
    } finally {
      process.argv = argv;
    }
  });

  it('keeps leaf command descriptions unchanged', () => {
    const program = createProgram('', '');

    expect(descriptionFor(program, 'list')).toBe('Find available capabilities; inspect a command with --help -f json');
    expect(descriptionFor(program, 'doctor')).toBe('Diagnose opencli browser bridge connectivity');
  });

  it('keeps site adapters out of root commands and lists sites in the root help tail', () => {
    const registry = getRegistry();
    const snapshot = new Map(registry);
    registry.clear();
    try {
      cli({
        site: 'bilibili',
        name: 'hot',
        access: 'read',
        description: 'Bilibili hot videos',
        strategy: Strategy.PUBLIC,
        browser: false,
      });
      cli({
        site: 'youtube',
        name: 'search',
        access: 'read',
        description: 'Search YouTube',
        strategy: Strategy.PUBLIC,
        browser: false,
      });

      const program = createProgram('', '');
      const help = program.helpInformation();

      expect(help).toContain('Site adapters (2):');
      expect(help).toContain('bilibili, youtube');
      expect(help).toContain("opencli <site> --help -f json");
      expect(help).not.toMatch(/\n  bilibili\s+hot/);
      expect(help).not.toMatch(/\n  youtube\s+search/);
    } finally {
      registry.clear();
      for (const [key, value] of snapshot) registry.set(key, value);
    }
  });

  it('omits empty list table sections and leaves structured list rows unchanged', async () => {
    const registry = getRegistry();
    const snapshot = new Map(registry);
    const stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const restoreStdoutSpy = () => stdoutSpy.mockImplementation(() => {});
    registry.clear();
    try {
      cli({
        site: 'bilibili',
        name: 'hot',
        access: 'read',
        description: 'Bilibili hot videos',
        domain: 'www.bilibili.com',
        strategy: Strategy.PUBLIC,
        browser: false,
        columns: ['title', 'url'],
      });

      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'list', '--limit', '2']);
      const first = JSON.parse(stdoutSpy.mock.calls.flat().join('\n'));
      expect(first.ok).toBe(true);
      expect(first.data.commands).toHaveLength(2);
      expect(first.data.nextOffset).toBe(2);
      expect(first.data.total).toBeGreaterThan(2);
      stdoutSpy.mockClear();
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await createProgram('', '').parseAsync(['node', 'opencli', 'list', '--limit', '2', '-f', 'yaml']);
        expect(stderrSpy.mock.calls.flat().join('')).toContain(`Showing 1-2 of ${first.data.total} commands; rerun with --offset 2 for more.`);
        stderrSpy.mockClear();
        await createProgram('', '').parseAsync(['node', 'opencli', 'list', 'hot', '--site', 'bilibili', '-f', 'yaml']);
        expect(stderrSpy).not.toHaveBeenCalled();
      } finally {
        stderrSpy.mockRestore();
      }
      stdoutSpy.mockClear();
      await createProgram('', '').parseAsync(['node', 'opencli', 'list', 'hot', '--site', 'bilibili']);
      const result = JSON.parse(stdoutSpy.mock.calls.flat().join('\n'));
      expect(result).toEqual({ ok: true, data: { total: 1, commands: [
        { command: 'bilibili hot', description: 'Bilibili hot videos', access: 'read' },
      ] } });
    } finally {
      restoreStdoutSpy();
      stdoutSpy.mockClear();
      registry.clear();
      for (const [key, value] of snapshot) registry.set(key, value);
    }
  });

  it('exposes only site_adapters in structured help', () => {
    const registry = getRegistry();
    const snapshot = new Map(registry);
    const argv = process.argv;
    registry.clear();
    try {
      cli({
        site: 'bilibili',
        name: 'hot',
        access: 'read',
        description: 'Bilibili hot videos',
        domain: 'www.bilibili.com',
        strategy: Strategy.PUBLIC,
        browser: false,
      });

      const program = createProgram('', '');
      process.argv = ['node', 'opencli', '--help', '-f', 'yaml'];
      const data = yaml.load(program.helpInformation()) as any;

      expect(data).not.toHaveProperty('app_adapters');
      expect(data.site_adapters.count).toBe(1);
      expect(data.site_adapters.sites).toEqual(['bilibili']);
      expect(data).not.toHaveProperty('external_clis');
      // Adapters must NOT leak into the core commands list
      const commandNames = data.commands.map((cmd: any) => cmd.name);
      expect(commandNames).not.toContain('bilibili');
    } finally {
      process.argv = argv;
      registry.clear();
      for (const [key, value] of snapshot) registry.set(key, value);
    }
  });

  it('renders root structured help with built-ins and site adapter names', () => {
    const registry = getRegistry();
    const snapshot = new Map(registry);
    const argv = process.argv;
    registry.clear();
    try {
      cli({
        site: 'bilibili',
        name: 'hot',
        access: 'read',
        description: 'Bilibili hot videos',
        strategy: Strategy.PUBLIC,
        browser: false,
      });

      const program = createProgram('', '');
      process.argv = ['node', 'opencli', '--help', '-f', 'yaml'];
      const data = yaml.load(program.helpInformation()) as any;

      expect(data.site_adapters.count).toBe(1);
      expect(data.site_adapters.sites).toEqual(['bilibili']);
      expect(data.commands.map((cmd: any) => cmd.name)).toContain('list');
      expect(data.commands.map((cmd: any) => cmd.name)).not.toContain('bilibili');
    } finally {
      process.argv = argv;
      registry.clear();
      for (const [key, value] of snapshot) registry.set(key, value);
    }
  });

  it('renders per-site structured help with all commands, access, args, and examples', () => {
    const registry = getRegistry();
    const snapshot = new Map(registry);
    const argv = process.argv;
    registry.clear();
    try {
      cli({
        site: 'bilibili',
        name: 'hot',
        access: 'read',
        description: 'Bilibili hot videos',
        strategy: Strategy.PUBLIC,
        browser: false,
        args: [{ name: 'limit', type: 'int', default: 20, help: 'Number of videos' }],
        columns: ['title', 'url'],
      });

      const program = createProgram('', '');
      const site = program.commands.find(cmd => cmd.name() === 'bilibili');
      expect(site).toBeTruthy();
      process.argv = ['node', 'opencli', 'bilibili', '--help', '-f', 'yaml'];
      const data = yaml.load(site!.helpInformation()) as any;

      expect(data.site).toBe('bilibili');
      expect(data.commands).toMatchObject([
        {
          name: 'hot',
          access: 'read',
          description: 'Bilibili hot videos',
          browser: false,
          example: 'opencli bilibili hot',
          command_options: [{ name: 'limit', type: 'int', default: 20 }],
          columns: ['title', 'url'],
        },
      ]);
      expect(data.commands[0]).not.toHaveProperty('args');
    } finally {
      process.argv = argv;
      registry.clear();
      for (const [key, value] of snapshot) registry.set(key, value);
    }
  });

  it('renders per-site text help without per-command common option noise', () => {
    const registry = getRegistry();
    const snapshot = new Map(registry);
    registry.clear();
    try {
      cli({
        site: 'bilibili',
        name: 'hot',
        access: 'read',
        description: 'Bilibili hot videos',
        strategy: Strategy.PUBLIC,
        browser: false,
        args: [{ name: 'limit', type: 'int', default: 20, help: 'Number of videos' }],
      });
      cli({
        site: 'bilibili',
        name: 'video',
        access: 'read',
        description: 'Read one video',
        domain: 'www.bilibili.com',
        strategy: Strategy.PUBLIC,
        browser: true,
        args: [{ name: 'bvid', positional: true, required: true, help: 'Video id' }],
      });

      const program = createProgram('', '');
      const site = program.commands.find(cmd => cmd.name() === 'bilibili');
      expect(site).toBeTruthy();
      const help = site!.helpInformation();

      expect(help).toContain('hot [options]  [read] Bilibili hot videos');
      expect(help).toContain('video <bvid>   [read] Read one video');
      expect(help).toContain('hot [options]');
      expect(help).not.toContain('video <bvid> [options]');
      expect(help).not.toContain('\nOptions:');
      expect(help).toContain('Common options:');
      expect(help).toContain('-f, --format <fmt>');
      expect(help).toContain('--trace <mode>');
      expect(help).toContain('get all command args/options in one structured response');
    } finally {
      registry.clear();
      for (const [key, value] of snapshot) registry.set(key, value);
    }
  });

  it('separates command args from common options in structured help', async () => {
    const registry = getRegistry();
    const snapshot = new Map(registry);
    const argv = process.argv;
    registry.clear();
    try {
      cli({
        site: 'bilibili',
        name: 'video',
        access: 'read',
        description: 'Read one video',
        strategy: Strategy.PUBLIC,
        domain: 'www.bilibili.com',
        browser: true,
        args: [
          { name: 'bvid', positional: true, required: true, help: 'Video id' },
          { name: 'with-comments', type: 'boolean', default: false, help: 'Include comments' },
        ],
        columns: ['title', 'url'],
      });

      const program = createProgram('', '');
      process.argv = ['node', 'opencli', 'bilibili', 'video', '--help', '-f', 'yaml'];
      let output = '';
      program.commands.find(cmd => cmd.name() === 'bilibili')!.configureOutput({ writeOut: text => { output += text; } });
      await expect(program.parseAsync(process.argv)).rejects.toMatchObject({ code: 'commander.helpDisplayed' });
      const data = yaml.load(output) as any;

      expect(data.usage).toBe('opencli bilibili video <bvid> [options]');
      expect(data.browser).toBe(true);
      expect(data.domain).toBe('www.bilibili.com');
      expect(data.positionals).toMatchObject([{ name: 'bvid', positional: true, required: true }]);
      expect(data.command_options).toMatchObject([{ name: 'with-comments', default: false }]);
      expect(data.common_options.map((option: any) => option.name)).toEqual(['format', 'trace', 'verbose', 'help']);
      expect(data.columns).toEqual(['title', 'url']);
      expect(data).not.toHaveProperty('args');
    } finally {
      process.argv = argv;
      registry.clear();
      for (const [key, value] of snapshot) registry.set(key, value);
    }
  });

  it('renders browser namespace structured help from Commander metadata', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const browser = program.commands.find(cmd => cmd.name() === 'browser');
      expect(browser).toBeTruthy();

      process.argv = ['node', 'opencli', 'browser', '--session', 'test', '--help', '-f', 'yaml'];
      const data = yaml.load(browser!.helpInformation()) as any;

      expect(data.namespace).toBe('browser');
      expect(data.command).toBe('opencli browser');
      expect(data.description).toBe('Inspect pages, interact with elements, and manage Chrome resources');
      expect(data.command_count).toBeGreaterThan(20);
      // `--session` is now a hidden internal option; user-facing surface is the
      // <session> positional declared via `.usage()`. Structured help drops
      // hidden options, so namespace_options shouldn't expose it.
      expect(data.namespace_options).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'session' }),
      ]));
      expect(data.namespace_options).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: 'window',
          flags: '--window <mode>',
          takes_value: 'required',
        }),
      ]));
      expect(data.usage).toBe('opencli browser <command> [args] [options]');
      expect(data.global_options).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: 'version',
          flags: '-V, --version',
        }),
        expect.objectContaining({
          name: 'profile',
          flags: '--profile <name>',
          takes_value: 'required',
        }),
      ]));

      const click = data.commands.find((cmd: any) => cmd.name === 'click');
      // Structured help command/usage paths include the <session> positional so
      // agents construct the correct full invocation. `name` is the leaf
      // identifier (placeholder positionals are stripped).
      expect(click).toMatchObject({
        command: 'opencli browser click',
        usage: 'opencli browser click [target] [options]',
        positionals: [{ name: 'target' }],
      });
      expect(click.command_options.map((option: any) => option.name)).toEqual([
        'role',
        'name',
        'exact',
        'label',
        'text',
        'placeholder',
        'alt',
        'title',
        'testid',
        'nth',
        'tab',
        'session',
        'window',
        'profile',
      ]);
      expect(data.commands.find((cmd: any) => cmd.name === 'open')).toMatchObject({
        aliases: ['goto'],
      });
      expect(data.commands.map((cmd: any) => cmd.name)).toEqual(expect.arrayContaining([
        'run-code',
        'snapshot',
        'finish',
        'press',
        'clear',
        'scroll-to',
        'reload',
        'forward',
        'dialog',
      ]));

      const tabList = data.commands.find((cmd: any) => cmd.name === 'tab list');
      expect(tabList).toMatchObject({
        command: 'opencli browser tab list',
        usage: 'opencli browser tab list [options]',
        command_options: expect.any(Array),
      });

      const getText = data.commands.find((cmd: any) => cmd.name === 'get text');
      expect(getText).toMatchObject({
        command: 'opencli browser get text',
        positionals: [{ name: 'target' }],
        command_options: expect.arrayContaining([expect.objectContaining({ name: 'raw', flags: '--raw' })]),
      });
      expect(data.structured_help).toMatchObject({
        formats: ['yaml', 'json'],
        usage: 'opencli browser --help -f json',
      });
    } finally {
      process.argv = argv;
    }
  });

  it('renders nested browser parent structured help for a subtree', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const browser = program.commands.find(cmd => cmd.name() === 'browser')!;
      const tab = browser.commands.find(cmd => cmd.name() === 'tab');
      expect(tab).toBeTruthy();

      process.argv = ['node', 'opencli', 'browser', '--session', 'test', 'tab', '--help', '-f', 'yaml'];
      const data = yaml.load(tab!.helpInformation()) as any;

      expect(data).toMatchObject({
        namespace: 'browser',
        group: 'tab',
        command: 'opencli browser tab',
        usage: 'opencli browser tab <command> [args] [options]',
        command_count: 5,
      });
      expect(data.commands.map((cmd: any) => cmd.name)).toEqual([
        'tab close',
        'tab finish',
        'tab list',
        'tab new',
        'tab select',
      ]);
      expect(data.commands.find((cmd: any) => cmd.name === 'tab close')).toMatchObject({
        command: 'opencli browser tab close',
        usage: 'opencli browser tab close [targetId] [options]',
        positionals: [{ name: 'targetId', help: 'Target tab/page identity returned by "browser open", "browser tab new", or "browser tab list"' }],
      });
      // session is now a hidden internal option (consumed from the <session> positional).
      // namespace_options should only list user-facing options.
      expect(data.namespace_options.map((option: any) => option.name)).toEqual(['session', 'window']);
      expect(data.structured_help).toMatchObject({
        usage: 'opencli browser tab --help -f json',
      });
    } finally {
      process.argv = argv;
    }
  });

  it('renders browser command structured help without needing the full namespace dump', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const browser = program.commands.find(cmd => cmd.name() === 'browser')!;
      const click = browser.commands.find(cmd => cmd.name() === 'click');
      expect(click).toBeTruthy();

      process.argv = ['node', 'opencli', 'browser', '--session', 'test', 'click', '--help', '-f', 'yaml'];
      const data = yaml.load(click!.helpInformation()) as any;

      expect(data).toMatchObject({
        namespace: 'browser',
        name: 'click',
        command: 'opencli browser click',
        usage: 'opencli browser click [target] [options]',
        positionals: [{ name: 'target' }],
        structured_help: {
          usage: 'opencli browser click --help -f json',
        },
      });
      expect(data.command_options.map((option: any) => option.name)).toEqual([
        'role',
        'name',
        'exact',
        'label',
        'text',
        'placeholder',
        'alt',
        'title',
        'testid',
        'nth',
        'tab',
        'session',
        'window',
        'profile',
      ]);
      // session is hidden; only `window` surfaces as a namespace option.
      expect(data.namespace_options.map((option: any) => option.name)).toEqual(['session', 'window']);
      expect(data.global_options.map((option: any) => option.name)).toContain('profile');
    } finally {
      process.argv = argv;
    }
  });

  it('renders daemon namespace structured help with leaves and global options', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const daemon = program.commands.find(cmd => cmd.name() === 'daemon')!;
      expect(daemon).toBeTruthy();

      process.argv = ['node', 'opencli', 'daemon', '--help', '-f', 'yaml'];
      const data = yaml.load(daemon.helpInformation()) as any;

      expect(data).toMatchObject({
        namespace: 'daemon',
        command: 'opencli daemon',
        usage: 'opencli daemon <command> [args] [options]',
        description: 'Manage the opencli daemon',
        command_count: 3,
        namespace_options: [],
        structured_help: { usage: 'opencli daemon --help -f json' },
      });
      expect(data.commands.map((cmd: any) => cmd.name)).toEqual(['restart', 'status', 'stop']);
      expect(data.global_options.map((option: any) => option.name)).toEqual(expect.arrayContaining(['version', 'profile']));
    } finally {
      process.argv = argv;
    }
  });

  it('renders plugin namespace structured help with positional + option leaves', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const plugin = program.commands.find(cmd => cmd.name() === 'plugin')!;
      expect(plugin).toBeTruthy();

      process.argv = ['node', 'opencli', 'plugin', '--help', '-f', 'yaml'];
      const data = yaml.load(plugin.helpInformation()) as any;

      expect(data).toMatchObject({
        namespace: 'plugin',
        command: 'opencli plugin',
        description: 'Manage OpenCLI plugins',
        namespace_options: [],
      });
      expect(data.commands.map((cmd: any) => cmd.name)).toEqual(['create', 'install', 'list', 'uninstall', 'update']);
      const update = data.commands.find((cmd: any) => cmd.name === 'update');
      expect(update).toMatchObject({
        usage: 'opencli plugin update [name] [options]',
        positionals: [{ name: 'name' }],
      });
      expect(update.command_options.map((option: any) => option.name)).toEqual(['all']);
    } finally {
      process.argv = argv;
    }
  });

  it('renders adapter namespace structured help preserving original description after applyRootSubcommandSummaries', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const adapter = program.commands.find(cmd => cmd.name() === 'adapter')!;
      expect(adapter).toBeTruthy();

      process.argv = ['node', 'opencli', 'adapter', '--help', '-f', 'yaml'];
      const data = yaml.load(adapter.helpInformation()) as any;

      // applyRootSubcommandSummaries() rewrites .description() to a child-name listing;
      // structured help must surface the original product description via the snapshot.
      expect(data.description).toBe('Manage CLI adapters');
      expect(data.commands.map((cmd: any) => cmd.name)).toEqual(['check', 'eject', 'init', 'reset', 'status', 'test']);
      const reset = data.commands.find((cmd: any) => cmd.name === 'reset');
      expect(reset).toMatchObject({
        usage: 'opencli adapter reset [site] [options]',
        positionals: [{ name: 'site' }],
      });
      expect(reset.command_options.map((option: any) => option.name)).toEqual(['all']);
    } finally {
      process.argv = argv;
    }
  });

  it('renders profile namespace structured help including required positionals', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const profile = program.commands.find(cmd => cmd.name() === 'profile')!;
      expect(profile).toBeTruthy();

      process.argv = ['node', 'opencli', 'profile', '--help', '-f', 'yaml'];
      const data = yaml.load(profile.helpInformation()) as any;

      expect(data).toMatchObject({
        namespace: 'profile',
        description: 'Manage Chrome profiles',
        command_count: 3,
      });
      expect(data.commands.map((cmd: any) => cmd.name)).toEqual(['list', 'rename', 'use']);
      const rename = data.commands.find((cmd: any) => cmd.name === 'rename');
      expect(rename).toMatchObject({
        usage: 'opencli profile rename <contextId> <alias> [options]',
        positionals: [
          { name: 'contextId', required: true },
          { name: 'alias', required: true },
        ],
      });
    } finally {
      process.argv = argv;
    }
  });
});

describe('resolveBrowserVerifyInvocation', () => {
  it('prefers the built entry declared in package metadata', () => {
    const projectRoot = path.join('repo-root');
    const exists = new Set([
      path.join(projectRoot, 'dist', 'src', 'main.js'),
    ]);

    expect(resolveBrowserVerifyInvocation({
      projectRoot,
      readFile: () => JSON.stringify({ bin: { opencli: 'dist/src/main.js' } }),
      fileExists: (candidate) => exists.has(candidate),
    })).toEqual({
      binary: process.execPath,
      args: [path.join(projectRoot, 'dist', 'src', 'main.js')],
      cwd: projectRoot,
    });
  });

  it('falls back to compatibility built-entry candidates when package metadata is unavailable', () => {
    const projectRoot = path.join('repo-root');
    const exists = new Set([
      path.join(projectRoot, 'dist', 'src', 'main.js'),
    ]);

    expect(resolveBrowserVerifyInvocation({
      projectRoot,
      readFile: () => { throw new Error('no package json'); },
      fileExists: (candidate) => exists.has(candidate),
    })).toEqual({
      binary: process.execPath,
      args: [path.join(projectRoot, 'dist', 'src', 'main.js')],
      cwd: projectRoot,
    });
  });

  it('falls back to the local tsx binary in source checkouts on Windows', () => {
    const projectRoot = path.join('repo-root');
    const exists = new Set([
      path.join(projectRoot, 'src', 'main.ts'),
      path.join(projectRoot, 'node_modules', '.bin', 'tsx.cmd'),
    ]);

    expect(resolveBrowserVerifyInvocation({
      projectRoot,
      platform: 'win32',
      fileExists: (candidate) => exists.has(candidate),
    })).toEqual({
      binary: path.join(projectRoot, 'node_modules', '.bin', 'tsx.cmd'),
      args: [path.join(projectRoot, 'src', 'main.ts')],
      cwd: projectRoot,
      shell: true,
    });
  });

  it('falls back to npx tsx when local tsx is unavailable', () => {
    const projectRoot = path.join('repo-root');
    const exists = new Set([
      path.join(projectRoot, 'src', 'main.ts'),
    ]);

    expect(resolveBrowserVerifyInvocation({
      projectRoot,
      platform: 'linux',
      fileExists: (candidate) => exists.has(candidate),
    })).toEqual({
      binary: 'npx',
      args: ['tsx', path.join(projectRoot, 'src', 'main.ts')],
      cwd: projectRoot,
    });
  });
});

describe('selectFreshByTimestamp', () => {
  it('uses timestamp watermarks so rolled buffers still emit new messages', () => {
    const first = selectFreshByTimestamp([
      { timestamp: 1, text: 'a' },
      { timestamp: 2, text: 'b' },
    ], 0);
    expect(first.fresh.map((item) => item.text)).toEqual(['a', 'b']);
    expect(first.lastSeenTs).toBe(2);

    const rolled = selectFreshByTimestamp([
      { timestamp: 2, text: 'b' },
      { timestamp: 3, text: 'c' },
    ], first.lastSeenTs);
    expect(rolled.fresh.map((item) => item.text)).toEqual(['c']);
    expect(rolled.lastSeenTs).toBe(3);
  });
});

describe('adapter test', () => {
  beforeEach(() => {
    process.exitCode = undefined;
    mockExecFileSync.mockReset().mockReturnValue('{"ok":true,"data":[]}');
  });

  it('passes --trace through to the adapter subprocess', async () => {
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-browser-verify-trace-'));
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    try {
      const adapterDir = path.join(fakeHome, '.opencli', 'clis', 'hn');
      fs.mkdirSync(adapterDir, { recursive: true });
      fs.writeFileSync(path.join(adapterDir, 'top.js'), 'export default {};\n', 'utf-8');

      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'adapter', 'test', 'hn/top', '--no-fixture', '--trace', 'retain-on-failure']);

      expect(mockExecFileSync).toHaveBeenCalledTimes(1);
      const [, execArgs] = mockExecFileSync.mock.calls[0] as [string, string[]];
      expect(execArgs.slice(-6)).toEqual(['hn', 'top', '--format', 'json', '--trace', 'retain-on-failure']);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('uses --args when no fixture args exist', async () => {
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-browser-verify-seed-'));
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    try {
      const adapterDir = path.join(fakeHome, '.opencli', 'clis', 'hn');
      fs.mkdirSync(adapterDir, { recursive: true });
      fs.writeFileSync(path.join(adapterDir, 'top.js'), 'export default {};\n', 'utf-8');

      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'adapter', 'test', 'hn/top', '--no-fixture', '--args', 'opencli-verify']);

      expect(mockExecFileSync).toHaveBeenCalledTimes(1);
      const [, execArgs] = mockExecFileSync.mock.calls[0] as [string, string[]];
      expect(execArgs.slice(-5)).toEqual(['hn', 'top', 'opencli-verify', '--format', 'json']);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('writes --args into a starter fixture', async () => {
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-browser-verify-write-seed-'));
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    mockExecFileSync.mockReturnValue(JSON.stringify({ok:true,data:[{title:'ok'}]}));

    try {
      const adapterDir = path.join(fakeHome, '.opencli', 'clis', 'hn');
      fs.mkdirSync(adapterDir, { recursive: true });
      fs.writeFileSync(path.join(adapterDir, 'top.js'), 'export default {};\n', 'utf-8');

      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'adapter', 'test', 'hn/top', '--write-fixture', '--args', 'opencli-verify']);

      const fixtureFile = path.join(fakeHome, '.opencli', 'sites', 'hn', 'verify', 'top.json');
      const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf-8'));
      expect(fixture.args).toEqual(['opencli-verify']);
      expect(fixture.expect.columns).toEqual(['title']);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('accepts nested business data without imposing a row-shape workflow', async () => {
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-browser-verify-shape-'));
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    mockExecFileSync.mockReturnValue(JSON.stringify({ok:true,data:[{title:'ok',author:{user_id:'u1'}}]}));
    const consoleLogSpy = vi.mocked(console.log);
    consoleLogSpy.mockClear();

    try {
      const adapterDir = path.join(fakeHome, '.opencli', 'clis', 'hn');
      fs.mkdirSync(adapterDir, { recursive: true });
      fs.writeFileSync(path.join(adapterDir, 'top.js'), 'export default {};\n', 'utf-8');

      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'adapter', 'test', 'hn/top', '--no-fixture']);

      expect(process.exitCode).toBeUndefined();
      const output = consoleLogSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(JSON.parse(output).data.result[0].author.user_id).toBe('u1');
    } finally {
      consoleLogSpy.mockClear();
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe('adapter eject', () => {
  it('copies repo-level shared imports so an ejected adapter can load', async () => {
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-adapter-eject-home-'));
    const fakePackage = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-adapter-eject-package-'));
    const builtinClis = path.join(fakePackage, 'clis');
    const userClis = path.join(fakeHome, '.opencli', 'clis');
    vi.mocked(console.log).mockClear();
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    try {
      fs.mkdirSync(path.join(builtinClis, '_shared'), { recursive: true });
      fs.mkdirSync(path.join(builtinClis, 'demo'), { recursive: true });
      fs.writeFileSync(
        path.join(builtinClis, '_shared', 'helper.js'),
        "import { nestedValue } from './nested.js';\nexport const sharedValue = nestedValue;\n",
        'utf-8',
      );
      fs.writeFileSync(
        path.join(builtinClis, '_shared', 'nested.js'),
        'export const nestedValue = 42;\n',
        'utf-8',
      );
      fs.writeFileSync(
        path.join(builtinClis, '_shared', 'unused.js'),
        'export const unused = true;\n',
        'utf-8',
      );
      fs.writeFileSync(
        path.join(builtinClis, 'demo', 'command.js'),
        "export * as shared from '../_shared/helper.js';\n",
        'utf-8',
      );

      const program = createProgram(builtinClis, userClis);
      await program.parseAsync(['node', 'opencli', 'adapter', 'eject', 'demo']);

      const ejectedCommand = path.join(userClis, 'demo', 'command.js');
      const module = await import(`${pathToFileURL(ejectedCommand).href}?t=${Date.now()}`);
      expect(module.shared.sharedValue).toBe(42);
      expect(fs.existsSync(path.join(userClis, '_shared', 'helper.js'))).toBe(true);
      expect(fs.existsSync(path.join(userClis, '_shared', 'nested.js'))).toBe(true);
      expect(fs.existsSync(path.join(userClis, '_shared', 'unused.js'))).toBe(false);
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(fakePackage, { recursive: true, force: true });
    }
  });
});

describe('adapter status and reset with linked site directories', () => {
  beforeEach(() => {
    process.exitCode = undefined;
  });

  it('lists junction/symlink user sites in adapter status and resets them without deleting target files', async () => {
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-adapter-link-'));
    const fakeHome = path.join(tempRoot, 'home');
    const builtinClis = path.join(tempRoot, 'builtin-clis');
    const userClis = path.join(fakeHome, '.opencli', 'clis');
    const externalCustom = path.join(tempRoot, 'external', 'demo');
    const externalOverride = path.join(tempRoot, 'external', 'twitter');
    const dirLinkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir';
    const stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;

    try {
      fs.mkdirSync(path.join(builtinClis, 'twitter'), { recursive: true });
      fs.writeFileSync(path.join(builtinClis, 'twitter', 'search.js'), 'export const builtin = 1;\n', 'utf-8');
      fs.mkdirSync(userClis, { recursive: true });
      fs.writeFileSync(path.join(userClis, 'notes.txt'), 'keep regular file\n', 'utf-8');
      fs.mkdirSync(externalCustom, { recursive: true });
      fs.mkdirSync(externalOverride, { recursive: true });
      fs.writeFileSync(path.join(externalCustom, 'hello.js'), 'export const keep = 1;\n', 'utf-8');
      fs.writeFileSync(path.join(externalOverride, 'search.js'), 'export const keep = 2;\n', 'utf-8');

      fs.symlinkSync(externalCustom, path.join(userClis, 'demo'), dirLinkType);
      fs.symlinkSync(externalOverride, path.join(userClis, 'twitter'), dirLinkType);
      fs.symlinkSync(path.join(tempRoot, 'missing-target'), path.join(userClis, 'broken'), dirLinkType);

      stdoutSpy.mockClear();
      await createProgram(builtinClis, userClis).parseAsync(['node', 'opencli', 'adapter', 'status']);
      const statusOut = JSON.parse(stdoutSpy.mock.calls.flat().join('\n'));
      expect(process.exitCode).toBeUndefined();
      expect(statusOut).toEqual({
        ok: true,
        data: {
          overrides: [
            { site: 'demo', kind: 'custom' },
            { site: 'twitter', kind: 'override' },
          ],
          builtinSites: 1,
        },
      });

      // Eject refuses to overwrite an existing junction override.
      stdoutSpy.mockClear();
      await createProgram(builtinClis, userClis).parseAsync(['node', 'opencli', 'adapter', 'eject', 'twitter']);
      const ejectOut = JSON.parse(stdoutSpy.mock.calls.flat().join('\n'));
      expect(ejectOut.ok).toBe(false);
      expect(process.exitCode).toBe(2);
      process.exitCode = undefined;

      // reset --all unlinks valid and dangling site links without touching target files or regular files.
      stdoutSpy.mockClear();
      await createProgram(builtinClis, userClis).parseAsync(['node', 'opencli', 'adapter', 'reset', '--all']);
      const resetOut = JSON.parse(stdoutSpy.mock.calls.flat().join('\n'));
      expect(process.exitCode).toBeUndefined();
      expect(resetOut).toEqual({
        ok: true,
        data: {
          reset: ['broken', 'demo', 'twitter'],
        },
      });
      expect(fs.lstatSync(path.join(userClis, 'demo'), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.lstatSync(path.join(userClis, 'twitter'), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.lstatSync(path.join(userClis, 'broken'), { throwIfNoEntry: false })).toBeUndefined();
      expect(fs.readFileSync(path.join(userClis, 'notes.txt'), 'utf-8')).toBe('keep regular file\n');
      // Unlinking junctions/symlinks must never delete files in the target directories.
      expect(fs.readFileSync(path.join(externalCustom, 'hello.js'), 'utf-8')).toBe('export const keep = 1;\n');
      expect(fs.readFileSync(path.join(externalOverride, 'search.js'), 'utf-8')).toBe('export const keep = 2;\n');

      // Single-site reset also handles dangling/broken junctions without error.
      fs.symlinkSync(path.join(tempRoot, 'missing-target'), path.join(userClis, 'dangling'), dirLinkType);
      stdoutSpy.mockClear();
      await createProgram(builtinClis, userClis).parseAsync(['node', 'opencli', 'adapter', 'reset', 'dangling']);
      const singleResetOut = JSON.parse(stdoutSpy.mock.calls.flat().join('\n'));
      expect(process.exitCode).toBeUndefined();
      expect(singleResetOut).toEqual({
        ok: true,
        data: { site: 'dangling', reset: true, official: false },
      });
      expect(fs.lstatSync(path.join(userClis, 'dangling'), { throwIfNoEntry: false })).toBeUndefined();
    } finally {
      process.exitCode = undefined;
      stdoutSpy.mockClear();
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('profile list', () => {
  const stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

  beforeEach(() => {
    process.exitCode = undefined;
    stdoutSpy.mockClear();
    vi.stubGlobal('fetch', vi.fn());
  });

  it('reports stale daemon instead of no profiles when status lacks profile support', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        pid: 123,
        uptime: 1,
        daemonVersion: '1.7.6',
        extensionConnected: true,
        extensionVersion: '1.0.3',
        pending: 0,
        memoryMB: 20,
        port: 19825,
      }),
    } as Response);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'profile', 'list']);

    const output = stdoutSpy.mock.calls.flat().join('\n');
    expect(JSON.parse(output).data.daemonStale).toBe(true);
    expect(JSON.parse(output).data.daemonRunning).toBe(true);
    expect(output).not.toContain('No Browser Bridge profiles connected');
  });

  it('keeps the empty profile message for current daemon status with no profiles', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        ok: true,
        pid: 123,
        uptime: 1,
        daemonVersion: PKG_VERSION,
        extensionConnected: false,
        profiles: [],
        pending: 0,
        memoryMB: 20,
        port: 19825,
      }),
    } as Response);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'profile', 'list']);

    const output = stdoutSpy.mock.calls.flat().join('\n');
    expect(JSON.parse(output).data.profiles).toEqual([]);
    expect(output).not.toContain('opencli daemon restart');
  });
});

describe('browser tab targeting commands', () => {
  const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  function getBrowserStateFile(cacheDir: string, session: string = 'test'): string {
    return path.join(cacheDir, 'browser-state', `${session}.json`);
  }

  beforeEach(() => {
    process.exitCode = undefined;
    consoleLogSpy.mockClear();
    stderrSpy.mockClear();
    mockBrowserConnect.mockClear();
    mockBrowserClose.mockReset().mockResolvedValue(undefined);
    mockBindTab.mockReset().mockResolvedValue({
      session: 'test',
      page: 'tab-2',
      url: 'https://user.example/inbox',
      title: 'Inbox',
    });
    mockSendCommand.mockReset().mockResolvedValue({ closed: true });
    mockFetchDaemonStatus.mockReset();
    if (actualFetchDaemonStatus.fn) {
      mockFetchDaemonStatus.mockImplementation(actualFetchDaemonStatus.fn);
    }

    browserState.page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      getCurrentUrl: vi.fn().mockResolvedValue('https://one.example'),
      startNetworkCapture: vi.fn().mockResolvedValue(true),
      getCookies: vi.fn().mockResolvedValue([]),
      evaluate: vi.fn().mockResolvedValue({ ok: true }),
      evaluateWithoutDebugger: vi.fn().mockResolvedValue('no-debugger-result'),
      snapshot: vi.fn().mockResolvedValue('snapshot'),
      tabs: vi.fn().mockResolvedValue([
        { index: 0, page: 'tab-1', url: 'https://one.example', title: 'one', active: true },
        { index: 1, page: 'tab-2', url: 'https://two.example', title: 'two', active: false },
      ]),
      selectTab: vi.fn().mockResolvedValue(undefined),
      newTab: vi.fn().mockResolvedValue('tab-3'),
      closeTab: vi.fn().mockResolvedValue(undefined),
      handleJavaScriptDialog: vi.fn().mockResolvedValue(undefined),
      frames: vi.fn().mockResolvedValue([
        { index: 0, frameId: 'frame-1', url: 'https://x.example/embed', name: 'x-embed' },
      ]),
      evaluateInFrame: vi.fn().mockResolvedValue('inside frame'),
      screenshot: vi.fn().mockResolvedValue('base64-shot'),
      annotatedScreenshot: vi.fn().mockResolvedValue('annotated-base64-shot'),
      readNetworkCapture: vi.fn().mockResolvedValue([]),
      closeWindow: vi.fn().mockResolvedValue(undefined),
      waitForDownload: vi.fn().mockResolvedValue({
        downloaded: true,
        filename: '/tmp/receipt.pdf',
        url: 'https://app.example/receipt.pdf',
        state: 'complete',
        elapsedMs: 10,
      }),
      session: 'test',
    } as unknown as IPage;
  });

  function lastJsonLog(): any {
    const calls = consoleLogSpy.mock.calls;
    if (calls.length === 0) throw new Error('Expected at least one console.log call');
    const last = calls[calls.length - 1][0];
    if (typeof last !== 'string') throw new Error(`Expected string arg to console.log, got ${typeof last}`);
    const envelope = JSON.parse(last);
    expect(typeof envelope.ok).toBe('boolean');
    return envelope.ok ? envelope.data : envelope;
  }

  it('binds the current Chrome tab into a browser session', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'bind']);

    expect(mockBrowserConnect).toHaveBeenCalledWith({ timeout: 45, session: 'test', surface: 'browser' });
    expect(mockBindTab).toHaveBeenCalledWith('test', {});
    const out = lastJsonLog();
    expect(out.session).toBe('test');
    expect(out.url).toBe('https://user.example/inbox');
  });

  it('requires an explicit session for browser commands', async () => {
    const program = createProgram('', '');

    // --session is now a hidden internal flag; commander no longer guards it.
    // The action body throws via getBrowserSession(), surfacing the
    // <session> positional in the error message.
    await program.parseAsync(['node', 'opencli', 'browser', 'state']);

    expect(mockBrowserConnect).not.toHaveBeenCalled();
    expect(lastJsonLog().error).toMatchObject({ code: 'usage_error' });
  });

  it('runs browser commands against an explicit session', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'state']);

    expect(mockBrowserConnect).toHaveBeenCalledWith({ timeout: 45, session: 'test', surface: 'browser', windowMode: 'foreground' });
    expect(browserState.page?.snapshot).toHaveBeenCalled();
  });

  it('passes browser --window through Commander options without relying on env pre-processing', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', '--window', 'background', 'state']);

    expect(mockBrowserConnect).toHaveBeenCalledWith({ timeout: 45, session: 'test', surface: 'browser', windowMode: 'background' });
    expect(browserState.page?.snapshot).toHaveBeenCalled();
  });

  it('passes the opt-in AX source to browser state', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'state', '--source', 'ax']);

    expect(browserState.page?.snapshot).toHaveBeenCalledWith({ viewportExpand: 2000, source: 'ax' });
  });

  it('prints DOM vs AX snapshot metrics without changing default state output', async () => {
    browserState.page = {
      ...browserState.page,
      snapshot: vi.fn(async (opts?: { source?: string }) => {
        if (opts?.source === 'ax') {
          return 'source: ax\n---\n[1]button "Save"\nframe "https://app.example/embed":\n  [2]button "Frame Save"\n---\ninteractive: 2';
        }
        return 'URL: https://app.example\n[1] button "Save"';
      }),
    } as unknown as IPage;
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'state', '--compare-sources']);

    expect(browserState.page?.snapshot).toHaveBeenCalledWith({ viewportExpand: 2000, source: 'dom' });
    expect(browserState.page?.snapshot).toHaveBeenCalledWith({ viewportExpand: 2000, source: 'ax' });
    const out = lastJsonLog();
    expect(out.url).toBe('https://one.example');
    expect(out.sources.dom).toMatchObject({ ok: true, refs: 1, frame_sections: 0 });
    expect(out.sources.ax).toMatchObject({ ok: true, refs: 2, frame_sections: 1, interactive: 2 });
  });

  it('keeps compare-sources usable when one observation backend fails', async () => {
    browserState.page = {
      ...browserState.page,
      snapshot: vi.fn(async (opts?: { source?: string }) => {
        if (opts?.source === 'ax') throw new Error('AX unavailable');
        return '[1] button "Save"';
      }),
    } as unknown as IPage;
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'state', '--compare-sources']);

    const out = lastJsonLog();
    expect(out.sources.dom).toMatchObject({ ok: true, refs: 1 });
    expect(out.sources.ax).toMatchObject({
      ok: false,
      error: { message: 'AX unavailable' },
    });
  });

  it('rejects unknown browser state sources before touching the page', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'state', '--source', 'magic']);

    expect(browserState.page?.snapshot).not.toHaveBeenCalled();
    const out = lastJsonLog();
    expect(out.error.code).toBe('invalid_source');
    expect(process.exitCode).toBeDefined();
  });

  it('captures annotated screenshots through the visual ref overlay path', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'screenshot', '--annotate']);

    expect(browserState.page?.annotatedScreenshot).toHaveBeenCalledWith({
      fullPage: false,
      annotate: true,
      width: undefined,
      height: undefined,
      format: 'png',
    });
    expect(browserState.page?.screenshot).not.toHaveBeenCalled();
    expect(lastJsonLog()).toBe('annotated-base64-shot');
  });

  it('allows history navigation in a bound session', async () => {
    browserState.page = {
      ...browserState.page,
      evaluate: vi.fn(),
      wait: vi.fn(),
      session: 'test',
    } as unknown as IPage;
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'back']);

    expect(browserState.page?.evaluate).toHaveBeenCalledWith('history.back()');
  });

  it('unbinds a session through the daemon close-window command', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'unbind']);

    expect(mockBrowserConnect).toHaveBeenCalledWith({ timeout: 45, session: 'test', surface: 'browser' });
    expect(mockSendCommand).toHaveBeenCalledWith('close-window', { session: 'test', surface: 'browser' });
    const out = lastJsonLog();
    expect(out).toEqual({ unbound: true, session: 'test' });
  });

  it('does not print false success when unbind fails', async () => {
    mockSendCommand.mockRejectedValueOnce(new BrowserCommandError(
      'Session "test" is not attached to a tab.',
      'bound_session_missing',
      'Run bind again, then retry the browser command.',
    ));
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'unbind']);

    const out = lastJsonLog();
    expect(out.error.code).toBe('bound_session_missing');
    expect(process.exitCode).toBeDefined();
  });

  it('lists zero sessions cleanly when daemon is stopped without spawning it', async () => {
    mockFetchDaemonStatus.mockResolvedValueOnce(null);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', 'session', 'list']);

    expect(mockFetchDaemonStatus).toHaveBeenCalledTimes(1);
    expect(mockSendCommand).not.toHaveBeenCalled();
    expect(mockBrowserConnect).not.toHaveBeenCalled();
    expect(lastJsonLog()).toEqual({
      daemonRunning: false,
      extensionConnected: false,
      sessions: [],
    });
  });

  it('merges extension sessions with daemon leases and respects --surface filtering', async () => {
    mockFetchDaemonStatus.mockResolvedValueOnce({
      ok: true,
      pid: 4242,
      uptime: 120,
      extensionConnected: true,
      contextId: 'ctx-1',
      pending: 0,
      sessionLeases: [
        {
          key: 'ctx-1␟adapter␟site%3Achatgpt',
          runId: 'run_777_10_a',
          command: 'chatgpt ask',
          pid: 777,
          startedAt: 1_700_000_000_000,
          lastSeenAt: 1_700_000_005_000,
        },
      ],
      sessionActivity: [
        {
          key: 'ctx-1␟adapter␟site%3Achatgpt',
          pid: 777,
          command: 'chatgpt ask',
          lastActivityAt: 1_700_000_010_000,
          inFlight: true,
        },
        {
          key: 'ctx-1␟browser␟work',
          pid: 888,
          command: 'browser open',
          lastActivityAt: 1_700_000_002_000,
          inFlight: false,
        },
      ],
    });
    mockSendCommand.mockResolvedValueOnce({
      sessions: [
        {
          session: 'site:chatgpt',
          surface: 'adapter',
          kind: 'owned',
          ownership: 'owned',
          lifecycle: 'persistent',
          windowRole: 'automation',
          contextId: 'ctx-1',
          windowId: 10,
          tabs: [{ page: 'tab-a', url: 'https://chatgpt.com', title: 'ChatGPT', active: true }],
          lastActivityAt: 1_700_000_003_000,
          idleDeadlineAt: 1_700_000_600_000,
        },
        {
          session: 'work',
          surface: 'browser',
          kind: 'bound',
          ownership: 'borrowed',
          lifecycle: 'pinned',
          windowRole: 'borrowed-user',
          contextId: 'ctx-1',
          windowId: 20,
          tabs: [{ page: 'tab-b', url: 'https://example.com', title: 'Example', active: false }],
          lastActivityAt: 1_700_000_009_000,
          idleDeadlineAt: null,
        },
      ],
    });

    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', 'session', 'list']);

    expect(mockSendCommand).toHaveBeenCalledWith('sessions', {});
    const allOut = lastJsonLog();
    expect(allOut.daemonRunning).toBe(true);
    expect(allOut.extensionConnected).toBe(true);
    expect(allOut.sessions).toHaveLength(2);
    expect(allOut.sessions[0]).toMatchObject({
      session: 'site:chatgpt',
      surface: 'adapter',
      pid: 777,
      inFlight: true,
      lastCommand: 'chatgpt ask',
      lastActivityAt: '2023-11-14T22:13:30.000Z',
      activeLease: expect.objectContaining({ pid: 777, command: 'chatgpt ask' }),
    });
    expect(allOut.sessions[1]).toMatchObject({
      session: 'work',
      surface: 'browser',
      ownership: 'borrowed',
      pid: 888,
      inFlight: false,
      lastCommand: 'browser open',
      activeLease: null,
    });

    consoleLogSpy.mockClear();
    mockFetchDaemonStatus.mockResolvedValueOnce({
      ok: true,
      pid: 4242,
      uptime: 125,
      extensionConnected: true,
      contextId: 'ctx-1',
      pending: 0,
      sessionLeases: [],
      sessionActivity: [],
    });
    mockSendCommand.mockResolvedValueOnce({ sessions: allOut.sessions.map((s: any) => ({ ...s, lastActivityAt: 1_700_000_003_000, idleDeadlineAt: null })) });
    await program.parseAsync(['node', 'opencli', 'browser', 'session', 'list', '--surface', 'browser']);
    const filteredOut = lastJsonLog();
    expect(filteredOut.surface).toBe('browser');
    expect(filteredOut.sessions.map((s: any) => s.session)).toEqual(['work']);
  });

  it('degrades gracefully when an older extension rejects the sessions action and isolates leases by profile', async () => {
    mockFetchDaemonStatus.mockResolvedValueOnce({
      ok: true,
      pid: 4242,
      uptime: 125,
      extensionConnected: true,
      contextId: 'ctx-1',
      pending: 1,
      sessionLeases: [
        {
          key: getSessionLeaseKey('ctx-1', 'adapter', 'site:chatgpt'),
          runId: 'cmd-1700000000000-777-1',
          command: 'chatgpt ask',
          pid: 777,
          startedAt: 1_700_000_000_000,
          lastSeenAt: 1_700_000_010_000,
        },
        {
          key: getSessionLeaseKey('ctx-other', 'adapter', 'site:twitter'),
          runId: 'cmd-1700000000000-999-2',
          command: 'twitter post',
          pid: 999,
          startedAt: 1_700_000_000_000,
          lastSeenAt: 1_700_000_010_000,
        },
      ],
      sessionActivity: [],
    });
    mockSendCommand.mockRejectedValueOnce(new Error('Browser session is required.'));

    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', 'session', 'list']);

    const out = lastJsonLog();
    expect(out.daemonRunning).toBe(true);
    expect(out.extensionConnected).toBe(true);
    expect(out.extensionSessionsSupported).toBe(false);
    expect(out.hint).toMatch(/Update the extension/i);
    expect(out.sessions.map((s: any) => s.session)).toEqual(['site:chatgpt']);
  });

  it('rejects invalid --surface values on browser session list', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', 'session', 'list', '--surface', 'invalid']);

    expect(mockFetchDaemonStatus).not.toHaveBeenCalled();
    expect(lastJsonLog().error.code).toBe('invalid_surface');
    expect(process.exitCode).toBe(2);
  });

  describe('with OPENCLI_CDP_ENDPOINT set', () => {
    beforeEach(() => {
      vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'http://127.0.0.1:9333');
      mockFetchDaemonStatus.mockResolvedValue(null);
    });

    it.each([
      ['page commands', ['--session', 'test', 'state']],
      ['session commands', ['--session', 'test', 'unbind']],
      ['session listing', ['session', 'list']],
      ['native chrome commands', ['chrome', 'describe']],
    ])('refuses %s instead of driving the extension-connected Chrome', async (_label, argv) => {
      const program = createProgram('', '');

      await program.parseAsync(['node', 'opencli', 'browser', ...argv]);

      expect(mockBrowserConnect).not.toHaveBeenCalled();
      expect(mockSendCommand).not.toHaveBeenCalled();
      expect(mockFetchDaemonStatus).not.toHaveBeenCalled();
      expect(lastJsonLog().error).toMatchObject({ code: 'cdp_endpoint_unsupported', exitCode: 78 });
      expect(process.exitCode).toBe(78);
    });
  });

  it('accepts JavaScript dialogs through the browser dialog command', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'dialog', 'accept', '--text', 'ok']);

    expect(browserState.page?.handleJavaScriptDialog).toHaveBeenCalledWith(true, 'ok');
    const out = lastJsonLog();
    expect(out).toEqual({ handled: true, action: 'accept', text: 'ok' });
  });

  it('emits a structured error when a browser action is blocked by a JavaScript dialog', async () => {
    browserState.page = {
      ...browserState.page,
      evaluate: vi.fn().mockRejectedValue(new Error('JavaScript dialog showing')),
    } as unknown as IPage;
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', 'document.title']);

    const out = lastJsonLog();
    expect(out.error.code).toBe('javascript_dialog_open');
    expect(out.error.hint).toContain('browser dialog accept');
    expect(process.exitCode).toBeDefined();
  });

  it('binds browser commands to an explicit target tab via --tab', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', '--tab', 'tab-2', 'document.title']);

    expect(browserState.page?.setActivePage).toHaveBeenCalledWith('tab-2');
    expect(browserState.page?.evaluate).toHaveBeenCalledWith('document.title');
  });

  it('rejects an explicit --tab target that is no longer in the current session', async () => {
    browserState.page = {
      setActivePage: vi.fn(),
      getActivePage: vi.fn(),
      tabs: vi.fn().mockResolvedValue([]),
      evaluate: vi.fn(),
    } as unknown as IPage;

    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', '--tab', 'tab-stale', 'document.title']);

    expect(process.exitCode).toBeDefined();
    expect(browserState.page?.setActivePage).not.toHaveBeenCalled();
    expect(browserState.page?.evaluate).not.toHaveBeenCalled();
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('Target tab tab-stale is not part of the current browser session');
  });

  it('lists tabs with target IDs via browser tab list', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'list']);

    expect(browserState.page?.tabs).toHaveBeenCalledTimes(1);
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"page":"tab-1"');
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"page":"tab-2"');
  });

  it('creates a new tab and prints its target ID', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'new', 'https://three.example']);

    expect(browserState.page?.newTab).toHaveBeenCalledWith('https://three.example');
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"page":"tab-3"');
  });

  afterEach(() => clearAllHooks());

  it('awaits browser hooks before connecting and exposes positional URL and final output', async () => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let beforeContext: HookContext | undefined;
    onBeforeExecute(async context => { beforeContext = context; context.marker = 'shared'; entered(); await gate; });
    const after = vi.fn(); onAfterExecute(after);
    const running = createProgram('', '').parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com/path']);
    await ready;
    expect(mockBrowserConnect).not.toHaveBeenCalled();
    expect(beforeContext).toMatchObject({ command: 'browser/open', args: { url: 'https://example.com/path', session: 'test' } });
    release(); await running;
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0][0]).toBe(beforeContext);
    expect(after.mock.calls[0][0]).toMatchObject({ marker: 'shared', startedAt: expect.any(Number), finishedAt: expect.any(Number) });
    expect(after.mock.calls[0][1]).toEqual(lastJsonLog());
  });

  it.each(['bind', 'unbind'])('emits both lifecycle hooks for session command %s', async name => {
    const before = vi.fn((_context: HookContext) => { expect(mockBrowserConnect).not.toHaveBeenCalled(); });
    const after = vi.fn(); onBeforeExecute(before); onAfterExecute(after);
    await createProgram('', '').parseAsync(['node', 'opencli', 'browser', '--session', 'test', name]);
    expect(before).toHaveBeenCalledTimes(1);
    expect(before.mock.calls[0]?.[0]).toMatchObject({ command: `browser/${name}`, args: { session: 'test' } });
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0][1]).toEqual(lastJsonLog());
  });

  it('emits nested native Chrome command names and positional arguments', async () => {
    const before = vi.fn(); const after = vi.fn(); onBeforeExecute(before); onAfterExecute(after);
    await createProgram('', '').parseAsync(['node', 'opencli', 'browser', 'chrome', 'call', 'tabs.query', '[{}]']);
    expect(before.mock.calls[0][0]).toMatchObject({ command: 'browser/chrome/call', args: { method: 'tabs.query', args: '[{}]' } });
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0][1]).toEqual({ closed: true });
  });

  it('reports handled native validation failures to the after hook', async () => {
    const after = vi.fn(); onAfterExecute(after);
    await createProgram('', '').parseAsync(['node', 'opencli', 'browser', 'chrome', 'call', 'tabs.query', 'invalid-json']);
    expect(mockSendCommand).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0][0]).toMatchObject({ error: { code: 'invalid_args' }, finishedAt: expect.any(Number) });
  });

  it('reports browser connection failure to the after hook', async () => {
    mockBrowserConnect.mockRejectedValueOnce(new Error('offline browser'));
    const after = vi.fn(); onAfterExecute(after);
    await createProgram('', '').parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com']);
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0][0]).toMatchObject({ error: { message: 'offline browser' } });
    expect(browserState.page?.goto).not.toHaveBeenCalled();
  });

  it('preserves the non-blocking contract when a browser hook throws', async () => {
    onBeforeExecute(() => { throw new Error('plugin failed'); });
    const after = vi.fn(); onAfterExecute(after);
    await createProgram('', '').parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com']);
    expect(browserState.page?.goto).toHaveBeenCalledWith('https://example.com');
    expect(after).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0][0].error).toBeUndefined();
  });

  it('prints the resolved target ID when browser open creates or navigates a tab', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com']);

    expect(browserState.page?.newTab).not.toHaveBeenCalled();
    expect(browserState.page?.goto).toHaveBeenCalledWith('https://example.com');
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"url":"https://one.example"');
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"page":"tab-1"');
  });

  it('opens a fresh automation tab before capture and navigation when --fresh is set', async () => {
    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'select', 'tab-2']);
    consoleLogSpy.mockClear();

    const callOrder: string[] = [];
    let activePage: string | undefined;
    browserState.page = {
      ...browserState.page,
      newTab: vi.fn(async (url?: string, opts?: { fresh?: boolean }) => {
        callOrder.push(`newTab:${String(url)}:${Boolean(opts?.fresh)}`);
        return 'tab-fresh';
      }),
      setActivePage: vi.fn((target?: string) => {
        callOrder.push(`setActivePage:${String(target)}`);
        activePage = target;
      }),
      getActivePage: vi.fn(() => activePage),
      startNetworkCapture: vi.fn(async () => {
        callOrder.push(`capture:${String(activePage)}`);
        return true;
      }),
      goto: vi.fn(async (url: string, opts?: { allowStaleRetry?: boolean }) => {
        callOrder.push(`goto:${String(activePage)}:${url}:staleRetry=${String(opts?.allowStaleRetry)}`);
      }),
      wait: vi.fn(async () => {}),
      getCurrentUrl: vi.fn(async () => 'https://example.com/fresh'),
    } as unknown as IPage;

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com/fresh', '--fresh']);

    expect(callOrder).toEqual([
      'newTab:undefined:true',
      'setActivePage:tab-fresh',
      'capture:tab-fresh',
      'goto:tab-fresh:https://example.com/fresh:staleRetry=false',
    ]);
    expect(lastJsonLog()).toEqual({
      url: 'https://example.com/fresh',
      page: 'tab-fresh',
    });
  });

  it('injects the fallback JS network interceptor on --fresh when session capture is unavailable', async () => {
    let activePage: string | undefined;
    browserState.page = {
      ...browserState.page,
      newTab: vi.fn(async () => 'tab-fresh'),
      setActivePage: vi.fn((target?: string) => { activePage = target; }),
      getActivePage: vi.fn(() => activePage),
      startNetworkCapture: vi.fn(async () => false),
      goto: vi.fn(async () => {}),
      wait: vi.fn(async () => {}),
      evaluate: vi.fn(async () => {}),
      getCurrentUrl: vi.fn(async () => 'https://example.com/fallback'),
    } as unknown as IPage;

    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com/fallback', '--fresh']);

    expect(browserState.page?.evaluate).toHaveBeenCalledTimes(1);
    expect(lastJsonLog()).toEqual({
      url: 'https://example.com/fallback',
      page: 'tab-fresh',
    });
  });

  it('rejects combining --fresh with --tab before connecting to the browser bridge', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com', '--fresh', '--tab', 'tab-1']);

    expect(mockBrowserConnect).not.toHaveBeenCalled();
    expect(browserState.page?.newTab).not.toHaveBeenCalled();
    expect(browserState.page?.goto).not.toHaveBeenCalled();
    expect(lastJsonLog().error).toMatchObject({
      code: 'invalid_args',
      message: expect.stringContaining('--fresh'),
    });
    expect(process.exitCode).toBe(2);
  });

  it.each(['', '   '])('rejects combining --fresh with an empty/whitespace --tab option (%j) before connecting', async (tabArg) => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com', '--fresh', '--tab', tabArg]);

    expect(mockBrowserConnect).not.toHaveBeenCalled();
    expect(lastJsonLog().error.code).toBe('invalid_args');
    expect(process.exitCode).toBe(2);
  });

  it('exposes --fresh in structured browser open help', () => {
    const argv = process.argv;
    try {
      const program = createProgram('', '');
      const browser = program.commands.find(cmd => cmd.name() === 'browser')!;
      const openCmd = browser.commands.find(cmd => cmd.name() === 'open')!;
      process.argv = ['node', 'opencli', 'browser', '--session', 'test', 'open', '--help', '-f', 'json'];
      const data = JSON.parse(openCmd.helpInformation());
      expect(data.command_options.map((option: any) => option.name)).toContain('fresh');
    } finally {
      process.argv = argv;
    }
  });

  it.each(['file:///local', 'https://'])('rejects %s before allocating a fresh tab', async url => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', url, '--fresh']);

    expect(browserState.page?.newTab).not.toHaveBeenCalled();
    expect(browserState.page?.goto).not.toHaveBeenCalled();
    expect(lastJsonLog().error.code).toBe('invalid_args');
    expect(process.exitCode).toBe(2);
  });

  it('fails clearly when browser open --fresh runs on a page that cannot create tabs', async () => {
    browserState.page = {
      ...browserState.page,
      newTab: undefined,
    } as unknown as IPage;
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'open', 'https://example.com', '--fresh']);

    expect(browserState.page?.goto).not.toHaveBeenCalled();
    expect(lastJsonLog().error.message).toContain('does not support opening a fresh tab');
    expect(process.exitCode).toBe(1);
  });

  it('lists cross-origin frames via browser frames', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'frames']);

    expect(browserState.page?.frames).toHaveBeenCalledTimes(1);
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"frameId":"frame-1"');
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"url":"https://x.example/embed"');
  });

  it('routes browser eval --frame through frame-targeted evaluation', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', '--frame', '0', 'document.title']);

    expect(browserState.page?.evaluateInFrame).toHaveBeenCalledWith('document.title', 0);
    expect(browserState.page?.evaluate).not.toHaveBeenCalled();
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('inside frame');
  });

  it('routes browser eval --no-debugger through evaluateWithoutDebugger', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', '--no-debugger', 'document.title']);

    expect(browserState.page?.evaluateWithoutDebugger).toHaveBeenCalledWith('document.title');
    expect(browserState.page?.evaluate).not.toHaveBeenCalled();
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('no-debugger-result');
  });

  it('rejects combining browser eval --no-debugger with --frame', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', '--no-debugger', '--frame', '0', 'document.title']);

    expect(browserState.page?.evaluateWithoutDebugger).not.toHaveBeenCalled();
    expect(browserState.page?.evaluateInFrame).not.toHaveBeenCalled();
    expect(browserState.page?.evaluate).not.toHaveBeenCalled();
    expect(lastJsonLog().error).toMatchObject({ code: 'usage_error' });
    expect(process.exitCode).toBe(2);
  });

  it('does not promote a newly created tab to the persisted default target', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'new', 'https://three.example']);
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', 'document.title']);

    expect(browserState.page?.newTab).toHaveBeenCalledWith('https://three.example');
    expect(browserState.page?.setActivePage).not.toHaveBeenCalled();
    expect(browserState.page?.evaluate).toHaveBeenCalledWith('document.title');
  });

  it('persists an explicitly selected tab as the default target for later untargeted commands', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'select', 'tab-2']);
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', 'document.title']);

    expect(browserState.page?.selectTab).toHaveBeenCalledWith('tab-2');
    expect(browserState.page?.setActivePage).toHaveBeenCalledWith('tab-2');
    expect(browserState.page?.evaluate).toHaveBeenCalledWith('document.title');
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"selected":"tab-2"');
  });

  it('clears a saved default target when it is no longer present in the current session', async () => {
    const cacheDir = String(process.env.OPENCLI_CACHE_DIR);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'select', 'tab-2']);
    expect(fs.existsSync(getBrowserStateFile(cacheDir))).toBe(true);

    browserState.page = {
      setActivePage: vi.fn(),
      getActivePage: vi.fn(),
      tabs: vi.fn().mockResolvedValue([]),
      evaluate: vi.fn().mockResolvedValue({ ok: true }),
      readNetworkCapture: vi.fn().mockResolvedValue([]),
    } as unknown as IPage;

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', 'document.title']);

    expect(browserState.page?.setActivePage).not.toHaveBeenCalled();
    expect(browserState.page?.evaluate).toHaveBeenCalledWith('document.title');
    expect(fs.existsSync(getBrowserStateFile(cacheDir))).toBe(false);
  });

  it('clears the persisted default target when that tab is closed', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'select', 'tab-2']);
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'close', 'tab-2']);
    vi.mocked(browserState.page?.setActivePage as any).mockClear();
    vi.mocked(browserState.page?.evaluate as any).mockClear();

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'eval', 'document.title']);

    expect(browserState.page?.closeTab).toHaveBeenCalledWith('tab-2');
    expect(browserState.page?.setActivePage).not.toHaveBeenCalled();
    expect(browserState.page?.evaluate).toHaveBeenCalledWith('document.title');
  });

  it('closes a tab by target ID', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'close', 'tab-2']);

    expect(browserState.page?.closeTab).toHaveBeenCalledWith('tab-2');
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('"closed":"tab-2"');
  });

  it('rejects closing a stale tab target ID that is no longer in the current session', async () => {
    browserState.page = {
      session: 'test',
      tabs: vi.fn().mockResolvedValue([]),
      closeTab: vi.fn(),
    } as unknown as IPage;

    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'tab', 'close', 'tab-stale']);

    expect(process.exitCode).toBeDefined();
    expect(browserState.page?.closeTab).not.toHaveBeenCalled();
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toContain('Target tab tab-stale is not part of the current browser session');
  });

  it('state diagnostics reports page facts without navigating or probing endpoints', async () => {
    browserState.page!.evaluate = vi.fn().mockResolvedValue({title:'Fixture',url:'https://fixture.test',initialState:['__NEXT_DATA__']});
    await createProgram('', '').parseAsync(['node','opencli','browser','state','--session','test','--diagnostics']);
    expect(lastJsonLog()).toMatchObject({diagnostics:{title:'Fixture',initialState:['__NEXT_DATA__']}});
  });

  it('browser wait xhr starts capture, injects interceptor on fallback, and ignores stale ring entries', async () => {
    browserState.page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      getCurrentUrl: vi.fn().mockResolvedValue('https://target.example'),
      startNetworkCapture: vi.fn().mockResolvedValue(false),
      evaluate: vi.fn().mockResolvedValue(undefined),
      tabs: vi.fn().mockResolvedValue([{ index: 0, page: 'tab-1', url: 'https://target.example', title: 'Target', active: true }]),
      readNetworkCapture: vi.fn()
        .mockResolvedValueOnce([
          {
            url: 'https://stale.example/api/old',
            method: 'GET',
            responseStatus: 200,
            responseContentType: 'application/json',
            responsePreview: '{"stale":true}',
          },
        ])
        .mockResolvedValueOnce([
          {
            url: 'https://target.example/api/target',
            method: 'GET',
            responseStatus: 200,
            responseContentType: 'application/json',
            responsePreview: '{"ok":true}',
          },
        ]),
    } as unknown as IPage;

    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'wait', 'xhr', '/api/target', '--timeout', '900']);

    const out = lastJsonLog();
    expect(browserState.page?.startNetworkCapture).toHaveBeenCalledTimes(1);
    expect(browserState.page?.evaluate).toHaveBeenCalledWith(expect.stringContaining('window.__opencli_net'));
    expect(browserState.page?.readNetworkCapture).toHaveBeenCalledTimes(2);
    expect(out.matched.url).toBe('https://target.example/api/target');
  });

  it('browser wait xhr reads interceptor buffer when network capture is unsupported', async () => {
    let bufferReads = 0;
    browserState.page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      getCurrentUrl: vi.fn().mockResolvedValue('https://target.example'),
      startNetworkCapture: vi.fn().mockResolvedValue(false),
      evaluate: vi.fn().mockImplementation(async (arg: string) => {
        if (typeof arg === 'string' && arg.includes('window.__opencli_net = []')) {
          bufferReads += 1;
          if (bufferReads === 1) {
            return JSON.stringify([
              {
                url: 'https://stale.example/api/old',
                method: 'GET',
                status: 200,
                size: 12,
                ct: 'application/json',
                body: { stale: true },
              },
            ]);
          }
          return JSON.stringify([
            {
              url: 'https://target.example/api/target',
              method: 'GET',
              status: 200,
              size: 11,
              ct: 'application/json',
              body: { ok: true },
            },
          ]);
        }
        return undefined;
      }),
      tabs: vi.fn().mockResolvedValue([{ index: 0, page: 'tab-1', url: 'https://target.example', title: 'Target', active: true }]),
      readNetworkCapture: vi.fn().mockResolvedValue([]),
    } as unknown as IPage;

    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'wait', 'xhr', '/api/target', '--timeout', '900']);

    const out = lastJsonLog();
    expect(browserState.page?.startNetworkCapture).toHaveBeenCalledTimes(1);
    expect(browserState.page?.readNetworkCapture).toHaveBeenCalledTimes(2);
    expect(bufferReads).toBe(2);
    expect(out.matched.url).toBe('https://target.example/api/target');
  });

  it('browser wait download delegates to the Browser Bridge download observer', async () => {
    browserState.page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      waitForDownload: vi.fn().mockResolvedValue({
        downloaded: true,
        filename: '/tmp/receipt.pdf',
        url: 'https://app.example/receipt.pdf',
        state: 'complete',
        elapsedMs: 10,
      }),
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      getCurrentUrl: vi.fn().mockResolvedValue('https://target.example'),
      tabs: vi.fn().mockResolvedValue([{ index: 0, page: 'tab-1', url: 'https://target.example', title: 'Target', active: true }]),
    } as unknown as IPage;
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'wait', 'download', 'receipt', '--timeout', '900']);

    expect(browserState.page?.waitForDownload).toHaveBeenCalledWith('receipt', 900);
    expect(lastJsonLog()).toEqual({
      downloaded: true,
      filename: '/tmp/receipt.pdf',
      url: 'https://app.example/receipt.pdf',
      state: 'complete',
      elapsedMs: 10,
    });
  });

  it('browser wait download reports an error envelope when no matching download completes', async () => {
    browserState.page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      waitForDownload: vi.fn().mockResolvedValue({
        downloaded: false,
        state: 'interrupted',
        error: 'No download matched "receipt" within 900ms',
        elapsedMs: 900,
      }),
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      getCurrentUrl: vi.fn().mockResolvedValue('https://target.example'),
      tabs: vi.fn().mockResolvedValue([{ index: 0, page: 'tab-1', url: 'https://target.example', title: 'Target', active: true }]),
    } as unknown as IPage;
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'wait', 'download', 'receipt', '--timeout', '900']);

    const out = lastJsonLog();
    expect(out.error.code).toBe('download_not_seen');
    expect(out.error.download.elapsedMs).toBe(900);
    expect(process.exitCode).toBeDefined();
  });
});

describe('browser network command', () => {
  const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

  function getNetworkCachePath(cacheDir: string): string {
    return path.join(cacheDir, 'browser-network', 'test.json');
  }

  function getCustomNetworkCachePath(cacheDir: string): string {
    return path.join(cacheDir, 'browser-network', 'custom.json');
  }

  function lastJsonLog(): any {
    const calls = consoleLogSpy.mock.calls;
    if (calls.length === 0) throw new Error('Expected at least one console.log call');
    const last = calls[calls.length - 1][0];
    if (typeof last !== 'string') throw new Error(`Expected string arg to console.log, got ${typeof last}`);
    const envelope = JSON.parse(last);
    expect(typeof envelope.ok).toBe('boolean');
    return envelope.ok ? envelope.data : envelope;
  }

  beforeEach(() => {
    process.exitCode = undefined;
    consoleLogSpy.mockClear();
    mockBrowserConnect.mockClear();
    mockBrowserClose.mockReset().mockResolvedValue(undefined);

    browserState.page = {
      session: 'test',
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
      evaluate: vi.fn().mockResolvedValue(''),
      readNetworkCapture: vi.fn().mockResolvedValue([
        {
          url: 'https://x.com/i/api/graphql/qid/UserTweets?v=1',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'application/json',
          responsePreview: JSON.stringify({ data: { user: { rest_id: '42' } } }),
          timestamp: Date.now(),
        },
        {
          url: 'https://cdn.example.com/app.js',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'application/javascript',
          responsePreview: '// js',
        },
      ]),
    } as unknown as IPage;
  });

  it('emits JSON with shape previews and persists the capture to disk', async () => {
    const cacheDir = String(process.env.OPENCLI_CACHE_DIR);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);

    const out = lastJsonLog();
    expect(out.count).toBe(1);
    expect(out.filtered_out).toBe(1);
    expect(out.entries[0].key).toBe('UserTweets');
    expect(out.entries[0].shape['$.data.user.rest_id']).toBe('string');
    expect(out.entries[0]).not.toHaveProperty('body');
    expect(fs.existsSync(getNetworkCachePath(cacheDir))).toBe(true);
  });

  it('uses the selected browser session for network cache scope', async () => {
    const cacheDir = String(process.env.OPENCLI_CACHE_DIR);
    browserState.page = {
      ...browserState.page,
      session: 'custom',
    } as unknown as IPage;
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'custom', 'network']);

    const out = lastJsonLog();
    expect(out.session).toBe('custom');
    expect(fs.existsSync(getCustomNetworkCachePath(cacheDir))).toBe(true);
    expect(fs.existsSync(getNetworkCachePath(cacheDir))).toBe(false);
  });

  it('--all includes static resources that the default filter drops', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--all']);

    const out = lastJsonLog();
    expect(out.count).toBe(2);
    expect(out.entries.map((e: any) => e.key)).toContain('UserTweets');
    expect(out.entries.map((e: any) => e.key)).toContain('GET cdn.example.com/app.js');
  });

  it('--failed and --since filter captured entries by status and time window', async () => {
    const now = Date.now();
    browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
      {
        url: 'https://api.example.com/new-fail',
        method: 'GET',
        responseStatus: 500,
        responseContentType: 'application/json',
        responsePreview: JSON.stringify({ error: true }),
        timestamp: now,
      },
      {
        url: 'https://api.example.com/old-fail',
        method: 'GET',
        responseStatus: 500,
        responseContentType: 'application/json',
        responsePreview: JSON.stringify({ error: true }),
        timestamp: now - 180_000,
      },
      {
        url: 'https://api.example.com/new-ok',
        method: 'GET',
        responseStatus: 200,
        responseContentType: 'application/json',
        responsePreview: JSON.stringify({ ok: true }),
        timestamp: now,
      },
    ]);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--since', '120s', '--failed']);

    const out = lastJsonLog();
    expect(out.count).toBe(1);
    expect(out.entries[0].url).toBe('https://api.example.com/new-fail');
    expect(out.entries[0].timestamp).toMatch(/T/);
  });

  it('default output keeps text/javascript API responses while dropping static JS files', async () => {
    browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
      {
        url: 'https://hw.mail.163.com/js6/s?sid=abc&func=mbox:listMessages',
        method: 'POST',
        responseStatus: 200,
        responseContentType: 'text/javascript',
        responsePreview: JSON.stringify({ messages: [{ id: 'm1', subject: 'hello' }] }),
      },
      {
        url: 'https://cdn.example.com/app.js',
        method: 'GET',
        responseStatus: 200,
        responseContentType: 'application/javascript',
        responsePreview: '// js',
      },
    ]);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);

    const out = lastJsonLog();
    expect(out.count).toBe(1);
    expect(out.filtered_out).toBe(1);
    expect(out.entries[0].key).toBe('POST hw.mail.163.com/js6/s');
    expect(out.entries[0].ct).toBe('text/javascript');
    expect(out.entries[0].shape['$.messages']).toBe('array(1)');
  });

  it('treats React Server Component responses as API-like traffic', async () => {
    browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
      {
        url: 'https://www.linkedin.com/flagship-web/rsc-action/actions/pagination',
        method: 'POST',
        responseStatus: 200,
        responseContentType: 'text/x-component',
        responsePreview: '1:{"posts":[{"id":"p1"}]}',
      },
      {
        url: 'https://www.linkedin.com/flagship-web/rsc-action/actions/detail',
        method: 'POST',
        responseStatus: 200,
        responseContentType: 'text/html',
        responsePreview: '<rsc-stream>',
      },
    ]);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);

    const out = lastJsonLog();
    expect(out.count).toBe(2);
    expect(out.filtered_out).toBe(0);
    expect(out.entries.map((entry: any) => entry.key)).toEqual([
      'POST www.linkedin.com/flagship-web/rsc-action/actions/pagination',
      'POST www.linkedin.com/flagship-web/rsc-action/actions/detail',
    ]);
  });

  it('caches the raw drained batch before display filtering so a later --all can recover it', async () => {
    browserState.page!.readNetworkCapture = vi.fn()
      .mockResolvedValueOnce([
        {
          url: 'https://example.com/page-fragment',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'text/html',
          responsePreview: '<main>hidden from default output</main>',
        },
      ])
      .mockResolvedValueOnce([]);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);
    expect(lastJsonLog()).toMatchObject({ count: 0, filtered_out: 1 });

    consoleLogSpy.mockClear();
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--all']);

    const out = lastJsonLog();
    expect(out.count).toBe(1);
    expect(out.cache_reused).toBe(true);
    expect(out.entries[0].key).toBe('GET example.com/page-fragment');
  });

  it('--detail exposes sanitized request context without credential values', async () => {
    browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
      {
        url: 'https://www.linkedin.com/flagship-web/rsc-action/actions/pagination?csrf_token=url-secret',
        method: 'POST',
        requestHeaders: {
          'Content-Type': 'application/json',
          Cookie: 'li_at=cookie-secret',
          'X-CSRF-Token': 'header-secret',
          'X-Trace-Id': 'trace-1',
        },
        requestBodyKind: 'string',
        requestBodyPreview: JSON.stringify({ variables: { cursor: 'next', accessToken: 'body-secret' } }),
        requestBodyFullSize: 123,
        requestBodyTruncated: false,
        responseStatus: 200,
        responseContentType: 'text/x-component',
        responsePreview: '1:{"posts":[]}',
      },
    ]);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);
    consoleLogSpy.mockClear();
    await program.parseAsync([
      'node', 'opencli', 'browser', '--session', 'test', 'network',
      '--detail', 'POST www.linkedin.com/flagship-web/rsc-action/actions/pagination',
    ]);

    const out = lastJsonLog();
    expect(out.url).toContain('csrf_token=%3Credacted%3E');
    expect(out.request).toMatchObject({
      headers: {
        'Content-Type': 'application/json',
        Cookie: '<redacted>',
        'X-CSRF-Token': '<redacted>',
        'X-Trace-Id': 'trace-1',
      },
      body_kind: 'json',
      body: { variables: { cursor: 'next', accessToken: '<redacted>' } },
      body_full_size: 123,
      redacted: true,
    });
    expect(out.request.body_shape['$.variables.accessToken']).toBe('string');
    expect(JSON.stringify(out)).not.toContain('url-secret');
    expect(JSON.stringify(out)).not.toContain('cookie-secret');
    expect(JSON.stringify(out)).not.toContain('header-secret');
    expect(JSON.stringify(out)).not.toContain('body-secret');
  });

  it('--raw emits full bodies inline for every entry', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--raw']);

    const out = lastJsonLog();
    expect(out.entries[0].body).toEqual({ data: { user: { rest_id: '42' } } });
    expect(out.entries[0].timestamp).toMatch(/T/);
  });

  it('--detail <key> returns the full body for the requested entry', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);
    consoleLogSpy.mockClear();
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--detail', 'UserTweets']);

    const out = lastJsonLog();
    expect(out.key).toBe('UserTweets');
    expect(out.body).toEqual({ data: { user: { rest_id: '42' } } });
    expect(out.shape['$.data.user.rest_id']).toBe('string');
    expect(out.timestamp).toMatch(/T/);
  });

  it('--detail reports key_not_found with the list of available keys', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);
    consoleLogSpy.mockClear();
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--detail', 'NopeOp']);

    const out = lastJsonLog();
    expect(out.error.code).toBe('key_not_found');
    expect(out.error.available_keys).toContain('UserTweets');
    expect(process.exitCode).toBeDefined();
  });

  it('--detail reports cache_missing when no capture has been persisted yet', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--detail', 'UserTweets']);

    const out = lastJsonLog();
    expect(out.error.code).toBe('cache_missing');
    expect(process.exitCode).toBeDefined();
  });

  it('emits capture_failed when readNetworkCapture throws', async () => {
    (browserState.page!.readNetworkCapture as any) = vi.fn().mockRejectedValue(new Error('CDP disconnected'));
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);

    const out = lastJsonLog();
    expect(out.error.code).toBe('capture_failed');
    expect(out.error.message).toContain('CDP disconnected');
    expect(process.exitCode).toBeDefined();
  });

  it('surfaces cache_warning in the envelope when persistence fails', async () => {
    const cacheDir = String(process.env.OPENCLI_CACHE_DIR);
    // Pre-create the target path as a file where a directory is expected,
    // forcing the mkdir inside saveNetworkCache to throw.
    const clashDir = path.join(cacheDir, 'browser-network');
    fs.writeFileSync(clashDir, 'not-a-directory');

    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);

    const out = lastJsonLog();
    expect(out.cache_warning).toMatch(/Could not persist capture cache/);
    expect(out.count).toBe(1);
    expect(process.exitCode).toBeUndefined();
  });

  describe('--filter', () => {
    function apiResponse(url: string, body: unknown): Record<string, unknown> {
      return {
        url,
        method: 'GET',
        responseStatus: 200,
        responseContentType: 'application/json',
        responsePreview: JSON.stringify(body),
      };
    }

    beforeEach(() => {
      browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
        apiResponse(
          'https://x.com/i/api/graphql/qid/UserTweets?v=1',
          { data: { items: [{ author: 'a', text: 't', likes: 1 }] } },
        ),
        apiResponse(
          'https://x.com/i/api/graphql/qid/UserProfile?v=1',
          { data: { user: { id: 'u1', followers: 10 } } },
        ),
        apiResponse(
          'https://x.com/i/api/graphql/qid/Settings?v=1',
          { config: { theme: 'dark' } },
        ),
      ]);
    });

    it('narrows entries to those whose shape has ALL named fields', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', 'author,text,likes']);

      const out = lastJsonLog();
      expect(out.count).toBe(1);
      expect(out.filter).toEqual(['author', 'text', 'likes']);
      expect(out.filter_dropped).toBe(2);
      expect(out.entries[0].key).toBe('UserTweets');
    });

    it('matches container segments too, not just leaf names (any-segment rule)', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', 'data,items']);

      const out = lastJsonLog();
      expect(out.count).toBe(1);
      expect(out.entries[0].key).toBe('UserTweets');
    });

    it('drops entries that are missing any required field (AND semantics)', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', 'author,followers']);

      const out = lastJsonLog();
      expect(out.count).toBe(0);
      expect(out.entries).toEqual([]);
      expect(out.filter).toEqual(['author', 'followers']);
      expect(out.filter_dropped).toBe(3);
    });

    it('returns empty entries (not an error) when nothing matches', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', 'nonexistent_field']);

      const out = lastJsonLog();
      expect(out.count).toBe(0);
      expect(out.entries).toEqual([]);
      expect(out).not.toHaveProperty('error');
      expect(process.exitCode).toBeUndefined();
    });

    it('is case-sensitive so agents do not conflate `Id` with `id`', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', 'Data']);

      const out = lastJsonLog();
      expect(out.count).toBe(0);
    });

    it('persists the full (unfiltered) capture so --detail lookups still find filtered-out keys', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', 'author,text,likes']);
      consoleLogSpy.mockClear();
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--detail', 'UserProfile']);

      const out = lastJsonLog();
      expect(out.key).toBe('UserProfile');
      expect(out.body).toEqual({ data: { user: { id: 'u1', followers: 10 } } });
    });

    it('composes with --raw: entries keep full bodies, filter still narrows', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', 'author', '--raw']);

      const out = lastJsonLog();
      expect(out.count).toBe(1);
      expect(out.entries[0].body).toEqual({ data: { items: [{ author: 'a', text: 't', likes: 1 }] } });
    });

    it('reports invalid_filter for empty value', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', '']);

      const out = lastJsonLog();
      expect(out.error.code).toBe('invalid_filter');
      expect(process.exitCode).toBeDefined();
    });

    it('reports invalid_filter for commas-only value', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', ',,,']);

      const out = lastJsonLog();
      expect(out.error.code).toBe('invalid_filter');
      expect(process.exitCode).toBeDefined();
    });

    it('rejects --filter combined with --detail as invalid_args', async () => {
      const program = createProgram('', '');
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--filter', 'author', '--detail', 'UserTweets']);

      const out = lastJsonLog();
      expect(out.error.code).toBe('invalid_args');
      expect(out.error.message).toContain('--filter');
      expect(out.error.message).toContain('--detail');
      expect(process.exitCode).toBeDefined();
    });
  });

  describe('body truncation signals', () => {
    it('flags body_truncated in list view when the capture layer capped the body', async () => {
      browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
        {
          url: 'https://api.example.com/huge',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'application/json',
          responsePreview: '{"data":"x"}',
          responseBodyFullSize: 99_999_999,
          responseBodyTruncated: true,
        },
      ]);
      const program = createProgram('', '');

      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);

      const out = lastJsonLog();
      expect(out.body_truncated_count).toBe(1);
      expect(out.entries[0].body_truncated).toBe(true);
      expect(out.entries[0].size).toBe(99_999_999);
    });

    it('--detail surfaces body_truncated + body_full_size when capture had to cap the body', async () => {
      browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
        {
          url: 'https://api.example.com/huge',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'application/json',
          responsePreview: 'truncated-prefix-not-valid-json',
          responseBodyFullSize: 50_000_000,
          responseBodyTruncated: true,
        },
      ]);
      const program = createProgram('', '');

      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);
      consoleLogSpy.mockClear();
      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--detail', 'GET api.example.com/huge']);

      const out = lastJsonLog();
      expect(out.body_truncated).toBe(true);
      expect(out.body_full_size).toBe(50_000_000);
      expect(out.body_truncation_reason).toBe('capture-limit');
    });

    it('--max-body caps the emitted body and marks body_truncation_reason = max-body', async () => {
      const longString = 'x'.repeat(5000);
      browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
        {
          url: 'https://api.example.com/plain',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'text/plain',
          responsePreview: longString,
        },
      ]);
      const program = createProgram('', '');

      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);
      consoleLogSpy.mockClear();
      await program.parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'network',
        '--detail', 'GET api.example.com/plain',
        '--max-body', '100',
      ]);

      const out = lastJsonLog();
      expect(typeof out.body).toBe('string');
      expect(out.body).toHaveLength(100);
      expect(out.body_truncated).toBe(true);
      expect(out.body_truncation_reason).toBe('max-body');
      expect(out.body_full_size).toBe(5000);
    });

    it('--max-body leaves parsed JSON bodies untouched (no mid-object cut)', async () => {
      browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
        {
          url: 'https://api.example.com/json',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'application/json',
          responsePreview: JSON.stringify({ data: { user: { rest_id: 'u1' } } }),
        },
      ]);
      const program = createProgram('', '');

      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);
      consoleLogSpy.mockClear();
      await program.parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'network',
        '--detail', 'GET api.example.com/json',
        '--max-body', '10',
      ]);

      const out = lastJsonLog();
      // JSON body already parsed at capture time — --max-body only applies to
      // string bodies (which is where the agent-visible hazard lives).
      expect(out.body).toEqual({ data: { user: { rest_id: 'u1' } } });
      expect(out).not.toHaveProperty('body_truncated');
    });

    it('rejects non-numeric --max-body with invalid_max_body', async () => {
      browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
        {
          url: 'https://api.example.com/x',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'application/json',
          responsePreview: '{"a":1}',
        },
      ]);
      const program = createProgram('', '');

      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network']);
      consoleLogSpy.mockClear();
      await program.parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'network',
        '--detail', 'GET api.example.com/x',
        '--max-body', 'abc',
      ]);

      expect(lastJsonLog().error.code).toBe('invalid_max_body');
      expect(process.exitCode).toBeDefined();
    });

    it('--raw emits snake_case body_truncated / body_full_size, matching non-raw + detail', async () => {
      browserState.page!.readNetworkCapture = vi.fn().mockResolvedValue([
        {
          url: 'https://api.example.com/huge',
          method: 'GET',
          responseStatus: 200,
          responseContentType: 'application/json',
          responsePreview: 'truncated-prefix',
          responseBodyFullSize: 20_000_000,
          responseBodyTruncated: true,
        },
      ]);
      const program = createProgram('', '');

      await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'network', '--raw']);

      const out = lastJsonLog();
      expect(out.entries).toHaveLength(1);
      const entry = out.entries[0];
      expect(entry.body_truncated).toBe(true);
      expect(entry.body_full_size).toBe(20_000_000);
      // Internal camelCase must not leak into the agent-facing envelope.
      expect(entry).not.toHaveProperty('bodyTruncated');
      expect(entry).not.toHaveProperty('bodyFullSize');
    });
  });
});

describe('browser console command', () => {
  const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

  beforeEach(() => {
    process.exitCode = undefined;
    consoleLogSpy.mockClear();
    mockBrowserConnect.mockClear();
    mockBrowserClose.mockReset().mockResolvedValue(undefined);
    const now = Date.now();
    browserState.page = {
      session: 'test',
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
      consoleMessages: vi.fn().mockResolvedValue([
        { type: 'error', text: 'boom', timestamp: now },
        { type: 'log', text: 'ok', timestamp: now },
        { type: 'warning', text: 'old warning', timestamp: now - 180_000 },
      ]),
    } as unknown as IPage;
  });

  function lastJsonLog(): any {
    const calls = consoleLogSpy.mock.calls;
    if (calls.length === 0) throw new Error('Expected at least one console.log call');
    const last = calls[calls.length - 1][0];
    if (typeof last !== 'string') throw new Error(`Expected string arg to console.log, got ${typeof last}`);
    const envelope = JSON.parse(last);
    expect(typeof envelope.ok).toBe('boolean');
    return envelope.ok ? envelope.data : envelope;
  }

  it('filters console messages by level and time window', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'console', '--level', 'error', '--since', '120s']);

    const out = lastJsonLog();
    expect(out.count).toBe(1);
    expect(out.messages[0]).toMatchObject({ type: 'error', text: 'boom' });
  });
});

describe('browser get html command', () => {
  const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

  function lastLogArg(): unknown {
    const calls = consoleLogSpy.mock.calls;
    if (calls.length === 0) throw new Error('expected console.log call');
    return calls[calls.length - 1][0];
  }
  function lastJsonLog(): any {
    const arg = lastLogArg();
    if (typeof arg !== 'string') throw new Error(`expected string arg, got ${typeof arg}`);
    const envelope = JSON.parse(arg);
    expect(typeof envelope.ok).toBe('boolean');
    return envelope.ok ? envelope.data : envelope;
  }

  beforeEach(() => {
    process.exitCode = undefined;
    consoleLogSpy.mockClear();
    mockBrowserConnect.mockClear();
    mockBrowserClose.mockReset().mockResolvedValue(undefined);

    browserState.page = {
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
      evaluate: vi.fn(),
    } as unknown as IPage;
  });

  it('returns full outerHTML by default with no truncation', async () => {
    const big = '<div>' + 'x'.repeat(100_000) + '</div>';
    (browserState.page!.evaluate as any).mockResolvedValueOnce({ kind: 'ok', html: big });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html']);

    expect(lastJsonLog()).toBe(big);
  });

  it('caps output with --max and prepends a visible truncation marker', async () => {
    const big = '<div>' + 'x'.repeat(500) + '</div>';
    (browserState.page!.evaluate as any).mockResolvedValueOnce({ kind: 'ok', html: big });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--max', '100']);

    const out = String(lastJsonLog());
    expect(out.startsWith('<!-- opencli: truncated 100 of')).toBe(true);
    expect(out.length).toBeGreaterThan(100);
    expect(out.length).toBeLessThan(big.length);
  });

  it('rejects negative --max with invalid_max error', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--max', '-1']);

    expect(lastJsonLog().error.code).toBe('invalid_max');
    expect(process.exitCode).toBeDefined();
    expect(browserState.page!.evaluate).not.toHaveBeenCalled();
  });

  it('rejects fractional --max with invalid_max error', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--max', '1.5']);

    expect(lastJsonLog().error.code).toBe('invalid_max');
    expect(process.exitCode).toBeDefined();
    expect(browserState.page!.evaluate).not.toHaveBeenCalled();
  });

  it('rejects non-numeric --max (e.g. "10abc") with invalid_max error', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--max', '10abc']);

    expect(lastJsonLog().error.code).toBe('invalid_max');
    expect(process.exitCode).toBeDefined();
    expect(browserState.page!.evaluate).not.toHaveBeenCalled();
  });

  it('--as json returns structured tree envelope', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      selector: '.hero',
      matched: 1,
      tree: { tag: 'div', attrs: { class: 'hero' }, text: 'Hi', children: [] },
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--selector', '.hero', '--as', 'json']);

    const out = lastJsonLog();
    expect(out.matched).toBe(1);
    expect(out.tree.tag).toBe('div');
    expect(out.tree.attrs.class).toBe('hero');
  });

  it('--as json emits selector_not_found when matched is 0', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({ selector: '.missing', matched: 0, tree: null });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--selector', '.missing', '--as', 'json']);

    expect(lastJsonLog().error.code).toBe('selector_not_found');
    expect(process.exitCode).toBeDefined();
  });

  it('raw mode emits selector_not_found when the selector matches nothing', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({ kind: 'ok', html: null });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--selector', '.missing']);

    expect(lastJsonLog().error.code).toBe('selector_not_found');
    expect(process.exitCode).toBeDefined();
  });

  it('raw mode emits invalid_selector when the page rejects the selector syntax', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      kind: 'invalid_selector',
      reason: "'##$@@' is not a valid selector",
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--selector', '##$@@']);

    const err = lastJsonLog().error;
    expect(err.code).toBe('invalid_selector');
    expect(err.message).toContain('##$@@');
    expect(err.message).toContain('not a valid selector');
    expect(process.exitCode).toBeDefined();
  });

  it('--as json emits invalid_selector when the page rejects the selector syntax', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      selector: '##$@@',
      invalidSelector: true,
      reason: "'##$@@' is not a valid selector",
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--selector', '##$@@', '--as', 'json']);

    const err = lastJsonLog().error;
    expect(err.code).toBe('invalid_selector');
    expect(err.message).toContain('##$@@');
    expect(process.exitCode).toBeDefined();
  });

  it('rejects unknown --as format with invalid_format error', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '--as', 'yaml']);

    expect(lastJsonLog().error.code).toBe('invalid_format');
    expect(process.exitCode).toBeDefined();
  });
});

// Shared helper for the selector-first describe blocks below.
// Each block spies console.log, mocks the IPage surface it touches, and
// parses the last stringified call to inspect the JSON envelope — the
// canonical agent-facing contract for the selector-first commands.
function installSelectorFirstTestHarness(pageOverrides: () => Partial<IPage>) {
  const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

  function lastLogArg(): unknown {
    const calls = consoleLogSpy.mock.calls;
    if (calls.length === 0) throw new Error('expected console.log call');
    return calls[calls.length - 1][0];
  }
  function lastJsonLog(): any {
    const arg = lastLogArg();
    if (typeof arg !== 'string') throw new Error(`expected string arg, got ${typeof arg}`);
    const envelope = JSON.parse(arg);
    expect(typeof envelope.ok).toBe('boolean');
    return envelope.ok ? envelope.data : envelope;
  }

  beforeEach(() => {
    process.exitCode = undefined;
    consoleLogSpy.mockClear();
    mockBrowserConnect.mockClear();
    mockBrowserClose.mockReset().mockResolvedValue(undefined);

    browserState.page = {
      setActivePage: vi.fn(),
      getActivePage: vi.fn().mockReturnValue('tab-1'),
      tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
      session: 'test',
      ...pageOverrides(),
    } as unknown as IPage;
  });

  return { lastJsonLog };
}

describe('browser find command', () => {
  const { lastJsonLog } = installSelectorFirstTestHarness(() => ({
    evaluate: vi.fn(),
  }));

  it('returns a {matches_n, entries} envelope for a matching selector', async () => {
    // `find` always returns numeric refs (existing on snapshot-tagged elements,
    // allocated on the spot for fresh matches) — see reviewer contract in
    // #opencli-browser msg 52c51eb6.
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 2,
      entries: [
        { nth: 0, ref: 5, tag: 'button', role: '', text: 'OK', attrs: { class: 'btn' }, visible: true },
        { nth: 1, ref: 17, tag: 'button', role: '', text: 'Cancel', attrs: { class: 'btn' }, visible: true },
      ],
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'find', '--css', '.btn']);

    const out = lastJsonLog();
    expect(out.matches_n).toBe(2);
    expect(out.entries).toHaveLength(2);
    expect(out.entries[0].ref).toBe(5);
    expect(out.entries[1].ref).toBe(17);
    expect(process.exitCode).toBeUndefined();
  });

  it('finds elements by semantic role/name without requiring CSS', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 9, tag: 'button', role: 'button', text: 'Save', attrs: {}, visible: true },
      ],
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'find', '--role', 'button', '--name', 'Save']);

    const js = (browserState.page!.evaluate as any).mock.calls[0][0] as string;
    expect(js).toContain('CRITERIA');
    expect(js).toContain('function accessibleName');
    expect(lastJsonLog()).toEqual({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 9, tag: 'button', role: 'button', text: 'Save', attrs: {}, visible: true },
      ],
    });
  });

  it('forwards --limit / --text-max into the generated JS', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({ matches_n: 0, entries: [] });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'find', '--css', '.btn', '--limit', '3', '--text-max', '20']);

    const js = (browserState.page!.evaluate as any).mock.calls[0][0] as string;
    expect(js).toContain('LIMIT = 3');
    expect(js).toContain('TEXT_MAX = 20');
  });

  it('emits invalid_selector envelope when the page rejects selector syntax', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      error: { code: 'invalid_selector', message: 'Invalid CSS selector: ">>>"', hint: 'Check the selector syntax.' },
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'find', '--css', '>>>']);

    expect(lastJsonLog().error.code).toBe('invalid_selector');
    expect(process.exitCode).toBeDefined();
  });

  it('emits selector_not_found envelope when the selector matches nothing', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      error: { code: 'selector_not_found', message: 'CSS selector ".missing" matched 0 elements', hint: 'Use browser state to inspect the page.' },
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'find', '--css', '.missing']);

    expect(lastJsonLog().error.code).toBe('selector_not_found');
    expect(process.exitCode).toBeDefined();
  });

  it('rejects missing --css with usage_error (no evaluate call)', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'find']);

    expect(lastJsonLog().error.code).toBe('usage_error');
    expect(browserState.page!.evaluate).not.toHaveBeenCalled();
    expect(process.exitCode).toBeDefined();
  });

  it('rejects malformed --limit with usage_error (no evaluate call)', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'find', '--css', '.btn', '--limit', 'abc']);

    expect(lastJsonLog().error.code).toBe('usage_error');
    expect(browserState.page!.evaluate).not.toHaveBeenCalled();
    expect(process.exitCode).toBeDefined();
  });
});

describe('browser get text/value/attributes commands', () => {
  const { lastJsonLog } = installSelectorFirstTestHarness(() => ({
    evaluate: vi.fn(),
  }));

  it('emits {value, matches_n, match_level} envelope for a numeric ref', async () => {
    const evalMock = browserState.page!.evaluate as any;
    // 1st call: resolveTargetJs -> { ok: true, matches_n: 1, match_level: 'exact' }
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    // 2nd call: getTextResolvedJs -> the element's text
    evalMock.mockResolvedValueOnce('Hello world');
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'text', '7']);

    expect(lastJsonLog()).toEqual({ value: 'Hello world', matches_n: 1, match_level: 'exact' });
  });

  it.each([
    { flags: [], value: '' },
    { flags: ['--raw'], value: 'explicit raw data' },
  ])('returns "$value" through get text with $flags', async ({ flags, value }) => {
    const evaluate = vi.mocked(browserState.page!.evaluate);
    evaluate.mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    evaluate.mockImplementationOnce(async (js) => {
      const element = { innerText: '', textContent: 'explicit raw data' };
      return new Function('window', 'return (' + js + ')')({ __resolved: element });
    });
    const program = createProgram('', '');
    await program.parseAsync(['node', 'opencli', 'browser', 'get', 'text', '7', ...flags, '--session', 'test']);
    expect(lastJsonLog()).toEqual({ value, matches_n: 1, match_level: 'exact' });
  });

  it('resolves a semantic locator to a ref before get text', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock.mockResolvedValueOnce({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 12, tag: 'button', role: 'button', text: 'Save', attrs: {}, visible: true },
      ],
    });
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    evalMock.mockResolvedValueOnce('Save');
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'text', '--role', 'button', '--name', 'Save']);

    expect(evalMock.mock.calls[0][0]).toContain('function accessibleName');
    expect(evalMock.mock.calls[1][0]).toContain('const ref = "12"');
    expect(lastJsonLog()).toEqual({ value: 'Save', matches_n: 1, match_level: 'exact' });
  });

  it('reports total_matches when semantic get reads the first of multiple matches', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock.mockResolvedValueOnce({
      matches_n: 3,
      entries: [
        { nth: 0, ref: 12, tag: 'button', role: 'button', text: 'Save', attrs: {}, visible: true },
        { nth: 1, ref: 13, tag: 'button', role: 'button', text: 'Save draft', attrs: {}, visible: true },
        { nth: 2, ref: 14, tag: 'button', role: 'button', text: 'Save copy', attrs: {}, visible: true },
      ],
    });
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    evalMock.mockResolvedValueOnce('Save');
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'text', '--role', 'button', '--name', 'Save']);

    expect(evalMock.mock.calls[0][0]).toContain('const LIMIT = 6');
    expect(evalMock.mock.calls[1][0]).toContain('const ref = "12"');
    expect(lastJsonLog()).toEqual({ value: 'Save', matches_n: 1, match_level: 'exact', total_matches: 3 });
  });

  it('reports matches_n on multi-match CSS (read path: first match wins)', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 3, match_level: 'exact' });
    evalMock.mockResolvedValueOnce('first');
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'text', '.btn']);

    expect(lastJsonLog()).toEqual({ value: 'first', matches_n: 3, match_level: 'exact' });
  });

  it('parses the attributes payload back into a real object', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    // getAttributesResolvedJs returns a JSON-encoded string — the CLI must parse it
    evalMock.mockResolvedValueOnce(JSON.stringify({ id: 'nav', class: 'hero' }));
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'attributes', '#nav']);

    const out = lastJsonLog();
    expect(out.matches_n).toBe(1);
    expect(out.match_level).toBe('exact');
    expect(out.value).toEqual({ id: 'nav', class: 'hero' });
  });

  it('propagates selector_not_found from the resolver as an error envelope', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      ok: false,
      code: 'selector_not_found',
      message: 'CSS selector ".missing" matched 0 elements',
      hint: 'Try a less specific selector.',
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'text', '.missing']);

    expect(lastJsonLog().error.code).toBe('selector_not_found');
    expect(process.exitCode).toBeDefined();
  });

  it('forwards --nth into the resolver opts and reports matches_n', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 4, match_level: 'exact' });
    evalMock.mockResolvedValueOnce('second');
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'value', '.btn', '--nth', '1']);

    const resolveJs = evalMock.mock.calls[0][0] as string;
    // resolveTargetJs embeds nth as a raw number literal; look for the binding
    expect(resolveJs).toContain('const nth = 1');
    expect(lastJsonLog()).toEqual({ value: 'second', matches_n: 4, match_level: 'exact' });
  });

  it('rejects malformed --nth with usage_error before touching the page', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'get', 'text', '.btn', '--nth', 'abc']);

    expect(lastJsonLog().error.code).toBe('usage_error');
    expect(browserState.page!.evaluate).not.toHaveBeenCalled();
    expect(process.exitCode).toBeDefined();
  });
});

describe('browser click/type commands', () => {
  const { lastJsonLog } = installSelectorFirstTestHarness(() => ({
    evaluate: vi.fn().mockResolvedValue(false),
    click: vi.fn().mockResolvedValue({ matches_n: 1, match_level: 'exact' }),
    dblClick: vi.fn().mockResolvedValue({ matches_n: 1, match_level: 'exact' }),
    hover: vi.fn().mockResolvedValue({ matches_n: 1, match_level: 'exact' }),
    focus: vi.fn().mockResolvedValue({ focused: true, matches_n: 1, match_level: 'exact' }),
    setChecked: vi.fn().mockResolvedValue({ checked: true, changed: true, matches_n: 1, match_level: 'exact', kind: 'checkbox' }),
    uploadFiles: vi.fn().mockResolvedValue({
      uploaded: true,
      files: 1,
      file_names: ['receipt.pdf'],
      target: '#file',
      matches_n: 1,
      match_level: 'exact',
      multiple: false,
    }),
    pasteFiles: vi.fn().mockResolvedValue({
      pasted: true,
      files: 1,
      file_names: ['shot.png'],
      mime_types: ['image/png'],
      total_bytes: 4,
      target: 'activeElement',
      target_tag: 'textarea',
      focused: true,
      default_prevented: true,
    }),
    drag: vi.fn().mockResolvedValue({
      dragged: true,
      source: '#card',
      target: '#lane',
      source_matches_n: 1,
      target_matches_n: 1,
      source_match_level: 'exact',
      target_match_level: 'exact',
    }),
    typeText: vi.fn().mockResolvedValue({ matches_n: 1, match_level: 'exact' }),
    fillText: vi.fn().mockResolvedValue({
      filled: true,
      verified: true,
      expected: '',
      actual: '',
      length: 0,
      matches_n: 1,
      match_level: 'exact',
      mode: 'input',
    }),
    wait: vi.fn().mockResolvedValue(undefined),
  }));

  it('emits {clicked, target, matches_n, match_level} on success', async () => {
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'click', '#save']);

    expect(browserState.page!.click).toHaveBeenCalledWith('#save', {});
    expect(lastJsonLog()).toEqual({ clicked: true, target: '#save', matches_n: 1, match_level: 'exact' });
  });

  it('clicks a unique semantic locator without a prior state call', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 23, tag: 'button', role: 'button', text: 'Submit', attrs: {}, visible: true },
      ],
    });
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'click', '--role', 'button', '--name', 'Submit']);

    expect(browserState.page!.click).toHaveBeenCalledWith('23', {});
    expect(lastJsonLog()).toEqual({ clicked: true, target: '23', matches_n: 1, match_level: 'exact' });
  });

  it('rejects ambiguous semantic locators before write actions', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 2,
      entries: [
        { nth: 0, ref: 1, tag: 'button', role: 'button', text: 'Save', attrs: {}, visible: true },
        { nth: 1, ref: 2, tag: 'button', role: 'button', text: 'Save draft', attrs: {}, visible: true },
      ],
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'click', '--role', 'button', '--name', 'Save']);

    const err = lastJsonLog().error;
    expect(err.code).toBe('semantic_ambiguous');
    expect(err.matches_n).toBe(2);
    expect(browserState.page!.click).not.toHaveBeenCalled();
    expect(process.exitCode).toBeDefined();
  });

  it('hover: resolves a semantic locator before moving the mouse', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 31, tag: 'button', role: 'button', text: 'Settings', attrs: {}, visible: true },
      ],
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'hover', '--role', 'button', '--name', 'Settings']);

    expect(browserState.page!.hover).toHaveBeenCalledWith('31', {});
    expect(lastJsonLog()).toEqual({ hovered: true, target: '31', matches_n: 1, match_level: 'exact' });
  });

  it('check: resolves a semantic locator before setting checked state', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 32, tag: 'input', role: 'checkbox', text: 'Accept', attrs: {}, visible: true },
      ],
    });
    (browserState.page!.setChecked as any).mockResolvedValueOnce({ checked: true, changed: false, matches_n: 1, match_level: 'exact', kind: 'checkbox' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'check', '--role', 'checkbox', '--name', 'Accept']);

    expect(browserState.page!.setChecked).toHaveBeenCalledWith('32', true, {});
    expect(lastJsonLog()).toEqual({ checked: true, changed: false, target: '32', matches_n: 1, match_level: 'exact', kind: 'checkbox' });
  });

  it('upload: treats the first positional as a file when using semantic locator flags', async () => {
    const dir = os.homedir();
    const file = path.join(dir, 'receipt.pdf');
    fs.writeFileSync(file, 'pdf');
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 33, tag: 'input', role: 'button', text: 'Upload receipt', attrs: {}, visible: true },
      ],
    });
    (browserState.page!.uploadFiles as any).mockResolvedValueOnce({
      uploaded: true,
      files: 1,
      file_names: ['receipt.pdf'],
      target: '33',
      matches_n: 1,
      match_level: 'exact',
      multiple: false,
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'upload', '--role', 'button', '--name', 'Upload receipt', file]);

    expect(browserState.page!.uploadFiles).toHaveBeenCalledWith('33', [file], {});
    expect(lastJsonLog()).toMatchObject({ uploaded: true, target: '33', files: 1 });
  });

  it('type: treats the first positional as text when using semantic locator flags', async () => {
    (browserState.page!.evaluate as any)
      .mockResolvedValueOnce({
        matches_n: 1,
        entries: [
          { nth: 0, ref: 34, tag: 'input', role: 'textbox', text: '', attrs: {}, visible: true },
        ],
      })
      .mockResolvedValueOnce(false);
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    (browserState.page!.typeText as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'type', '--label', 'Email', 'me@example.com']);

    expect(browserState.page!.click).toHaveBeenCalledWith('34', {});
    expect(browserState.page!.typeText).toHaveBeenCalledWith('34', 'me@example.com', {});
    expect(lastJsonLog()).toMatchObject({ typed: true, target: '34', text: 'me@example.com' });
  });

  it('fill: treats the first positional as text when using semantic locator flags', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 35, tag: 'input', role: 'textbox', text: '', attrs: {}, visible: true },
      ],
    });
    (browserState.page!.fillText as any).mockResolvedValueOnce({
      filled: true,
      verified: true,
      expected: 'me@example.com',
      actual: 'me@example.com',
      length: 14,
      matches_n: 1,
      match_level: 'exact',
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'fill', '--label', 'Email', 'me@example.com']);

    expect(browserState.page!.fillText).toHaveBeenCalledWith('35', 'me@example.com', {});
    expect(lastJsonLog()).toMatchObject({ filled: true, verified: true, target: '35', text: 'me@example.com' });
  });

  it('drag: resolves source and target from prefixed semantic locators', async () => {
    (browserState.page!.evaluate as any)
      .mockResolvedValueOnce({
        matches_n: 1,
        entries: [
          { nth: 0, ref: 40, tag: 'div', role: 'button', text: 'Card A', attrs: {}, visible: true },
        ],
      })
      .mockResolvedValueOnce({
        matches_n: 1,
        entries: [
          { nth: 0, ref: 41, tag: 'div', role: 'region', text: 'Done', attrs: {}, visible: true },
        ],
      });
    (browserState.page!.drag as any).mockResolvedValueOnce({
      dragged: true,
      source: '40',
      target: '41',
      source_matches_n: 1,
      target_matches_n: 1,
      source_match_level: 'exact',
      target_match_level: 'exact',
    });
    const program = createProgram('', '');

    await program.parseAsync([
      'node',
      'opencli',
      'browser',
      '--session',
      'test',
      'drag',
      '--from-role',
      'button',
      '--from-name',
      'Card A',
      '--to-role',
      'region',
      '--to-name',
      'Done',
    ]);

    expect(browserState.page!.drag).toHaveBeenCalledWith('40', '41', { from: {}, to: {} });
    expect(lastJsonLog()).toMatchObject({ dragged: true, source: '40', target: '41' });
  });

  it('surfaces match_level=stable when resolver falls back to fingerprint match', async () => {
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'stable' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'click', '7']);

    expect(lastJsonLog()).toEqual({ clicked: true, target: '7', matches_n: 1, match_level: 'stable' });
  });

  it('forwards --nth as ResolveOptions.nth to page.click', async () => {
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 3, match_level: 'exact' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'click', '.btn', '--nth', '2']);

    expect(browserState.page!.click).toHaveBeenCalledWith('.btn', { nth: 2 });
    expect(lastJsonLog()).toEqual({ clicked: true, target: '.btn', matches_n: 3, match_level: 'exact' });
  });

  it('surfaces selector_ambiguous from page.click as an error envelope', async () => {
    (browserState.page!.click as any).mockRejectedValueOnce(new TargetError({
      code: 'selector_ambiguous',
      message: 'CSS selector ".btn" matched 3 elements; clicks require a unique target.',
      hint: 'Pass --nth <n> to pick one (0-based).',
      matches_n: 3,
    }));
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'click', '.btn']);

    const err = lastJsonLog().error;
    expect(err.code).toBe('selector_ambiguous');
    expect(err.matches_n).toBe(3);
    expect(process.exitCode).toBeDefined();
  });

  it('surfaces selector_nth_out_of_range from page.click as an error envelope', async () => {
    (browserState.page!.click as any).mockRejectedValueOnce(new TargetError({
      code: 'selector_nth_out_of_range',
      message: '--nth 99 is out of range for CSS selector ".btn" (matches_n=3).',
      hint: 'Pick an index in [0, 2].',
      matches_n: 3,
    }));
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'click', '.btn', '--nth', '99']);

    expect(lastJsonLog().error.code).toBe('selector_nth_out_of_range');
    expect(process.exitCode).toBeDefined();
  });

  it('rejects malformed --nth on click with usage_error before touching the page', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'click', '.btn', '--nth', 'abc']);

    expect(lastJsonLog().error.code).toBe('usage_error');
    expect(browserState.page!.click).not.toHaveBeenCalled();
    expect(process.exitCode).toBeDefined();
  });

  it('hover: delegates to page.hover and emits a structured envelope', async () => {
    (browserState.page!.hover as any).mockResolvedValueOnce({ matches_n: 2, match_level: 'exact' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'hover', '.menu', '--nth', '1']);

    expect(browserState.page!.hover).toHaveBeenCalledWith('.menu', { nth: 1 });
    expect(lastJsonLog()).toEqual({ hovered: true, target: '.menu', matches_n: 2, match_level: 'exact' });
  });

  it('focus: delegates to page.focus and reports whether the element took focus', async () => {
    (browserState.page!.focus as any).mockResolvedValueOnce({ focused: true, matches_n: 1, match_level: 'stable' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'focus', '7']);

    expect(browserState.page!.focus).toHaveBeenCalledWith('7', {});
    expect(lastJsonLog()).toEqual({ focused: true, target: '7', matches_n: 1, match_level: 'stable' });
  });

  it('dblclick: delegates to page.dblClick and emits a structured envelope', async () => {
    (browserState.page!.dblClick as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'dblclick', '#row']);

    expect(browserState.page!.dblClick).toHaveBeenCalledWith('#row', {});
    expect(lastJsonLog()).toEqual({ dblclicked: true, target: '#row', matches_n: 1, match_level: 'exact' });
  });

  it('check: ensures target is checked through page.setChecked', async () => {
    (browserState.page!.setChecked as any).mockResolvedValueOnce({
      checked: true,
      changed: true,
      matches_n: 2,
      match_level: 'exact',
      kind: 'checkbox',
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'check', '.todo', '--nth', '1']);

    expect(browserState.page!.setChecked).toHaveBeenCalledWith('.todo', true, { nth: 1 });
    expect(lastJsonLog()).toEqual({ checked: true, changed: true, target: '.todo', matches_n: 2, match_level: 'exact', kind: 'checkbox' });
  });

  it('uncheck: ensures target is unchecked through page.setChecked', async () => {
    (browserState.page!.setChecked as any).mockResolvedValueOnce({
      checked: false,
      changed: false,
      matches_n: 1,
      match_level: 'stable',
      kind: 'checkbox',
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'uncheck', '#subscribe']);

    expect(browserState.page!.setChecked).toHaveBeenCalledWith('#subscribe', false, {});
    expect(lastJsonLog()).toEqual({ checked: false, changed: false, target: '#subscribe', matches_n: 1, match_level: 'stable', kind: 'checkbox' });
  });

  it('upload: validates local files and delegates to page.uploadFiles', async () => {
    const dir = os.homedir();
    const file = path.join(dir, 'receipt.pdf');
    fs.writeFileSync(file, 'pdf');
    (browserState.page!.uploadFiles as any).mockResolvedValueOnce({
      uploaded: true,
      files: 1,
      file_names: ['receipt.pdf'],
      target: '#file',
      matches_n: 1,
      match_level: 'exact',
      multiple: false,
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'upload', '#file', file]);

    expect(browserState.page!.uploadFiles).toHaveBeenCalledWith('#file', [file], {});
    expect(lastJsonLog()).toEqual({
      uploaded: true,
      files: 1,
      file_names: ['receipt.pdf'],
      target: '#file',
      matches_n: 1,
      match_level: 'exact',
      multiple: false,
    });
  });

  it('upload: rejects missing files before touching the page', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'upload', '#file', '/tmp/opencli-missing-file']);

    expect(lastJsonLog().error.code).toBe('file_not_found');
    expect(browserState.page!.uploadFiles).not.toHaveBeenCalled();
    expect(process.exitCode).toBeDefined();
  });

  it('paste: pastes multiple local files into the currently focused element by default (#1843)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-paste-'));
    const f1 = path.join(dir, 'a.png');
    const f2 = path.join(dir, 'b.pdf');
    fs.writeFileSync(f1, 'png');
    fs.writeFileSync(f2, 'pdf');
    (browserState.page!.pasteFiles as any).mockResolvedValueOnce({
      pasted: true,
      files: 2,
      file_names: ['a.png', 'b.pdf'],
      mime_types: ['image/png', 'application/pdf'],
      total_bytes: 6,
      target: 'activeElement',
      target_tag: 'textarea',
      focused: true,
      default_prevented: true,
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'paste', f1, f2]);

    expect(browserState.page!.pasteFiles).toHaveBeenCalledWith([f1, f2], {});
    expect(lastJsonLog()).toMatchObject({ pasted: true, files: 2, target: 'activeElement' });
  });

  it('paste: resolves --target and semantic locators and forwards them to page.pasteFiles (#1843)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-paste-target-'));
    const f1 = path.join(dir, 'shot.png');
    fs.writeFileSync(f1, 'png');
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 44, tag: 'div', role: 'textbox', text: 'Message', attrs: {}, visible: true },
      ],
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'paste', '--role', 'textbox', '--name', 'Message', f1]);
    expect(browserState.page!.pasteFiles).toHaveBeenCalledWith([f1], { target: '44' });

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'paste', '--target', '#composer', '--nth', '1', f1]);
    expect(browserState.page!.pasteFiles).toHaveBeenCalledWith([f1], { target: '#composer', nth: 1 });
  });

  it('paste: rejects missing files, conflicting target flags, and --nth without target before touching the page (#1843)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-paste-err-'));
    const f1 = path.join(dir, 'ok.png');
    fs.writeFileSync(f1, 'png');
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'paste', '/tmp/opencli-missing-paste-file']);
    expect(lastJsonLog().error.code).toBe('file_not_found');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'paste', '--target', '#a', '--role', 'textbox', f1]);
    expect(lastJsonLog().error.code).toBe('usage_error');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'paste', '--nth', '1', f1]);
    expect(lastJsonLog().error.code).toBe('usage_error');

    expect(browserState.page!.pasteFiles).not.toHaveBeenCalled();
  });

  it('drag: delegates to page.drag and forwards source/target nth options', async () => {
    (browserState.page!.drag as any).mockResolvedValueOnce({
      dragged: true,
      source: '.card',
      target: '.lane',
      source_matches_n: 3,
      target_matches_n: 2,
      source_match_level: 'exact',
      target_match_level: 'stable',
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'drag', '.card', '.lane', '--from-nth', '2', '--to-nth', '1']);

    expect(browserState.page!.drag).toHaveBeenCalledWith('.card', '.lane', { from: { nth: 2 }, to: { nth: 1 } });
    expect(lastJsonLog()).toEqual({
      dragged: true,
      source: '.card',
      target: '.lane',
      source_matches_n: 3,
      target_matches_n: 2,
      source_match_level: 'exact',
      target_match_level: 'stable',
    });
  });

  it('drag: rejects malformed --from-nth before touching the page', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'drag', '.card', '.lane', '--from-nth', 'abc']);

    expect(lastJsonLog().error.code).toBe('usage_error');
    expect(browserState.page!.drag).not.toHaveBeenCalled();
    expect(process.exitCode).toBeDefined();
  });

  it('type: clicks, waits, then typeText — emits {typed, text, target, matches_n, match_level, autocomplete}', async () => {
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    (browserState.page!.typeText as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    (browserState.page!.evaluate as any).mockResolvedValueOnce(false); // isAutocomplete
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'type', '#q', 'hello']);

    expect(browserState.page!.click).toHaveBeenCalledWith('#q', {});
    expect(browserState.page!.wait).toHaveBeenCalledWith(0.3);
    expect(browserState.page!.typeText).toHaveBeenCalledWith('#q', 'hello', {});
    expect(lastJsonLog()).toEqual({
      typed: true, text: 'hello', target: '#q', matches_n: 1, match_level: 'exact', autocomplete: false,
    });
  });

  it('type: waits an extra 0.4s when the input reports autocomplete=true', async () => {
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    (browserState.page!.typeText as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'exact' });
    (browserState.page!.evaluate as any).mockResolvedValueOnce(true);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'type', '#q', 'hi']);

    const waitCalls = (browserState.page!.wait as any).mock.calls;
    expect(waitCalls).toContainEqual([0.3]);
    expect(waitCalls).toContainEqual([0.4]);
    expect(lastJsonLog().autocomplete).toBe(true);
    expect(lastJsonLog().match_level).toBe('exact');
  });

  it('type: surfaces match_level=reidentified when ref had to be reidentified by fingerprint', async () => {
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'reidentified' });
    (browserState.page!.typeText as any).mockResolvedValueOnce({ matches_n: 1, match_level: 'reidentified' });
    (browserState.page!.evaluate as any).mockResolvedValueOnce(false);
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'type', '9', 'hi']);

    // The typeText call is the authoritative match_level source for the `type` envelope.
    expect(lastJsonLog().match_level).toBe('reidentified');
  });

  it('type: forwards --nth to both click and typeText', async () => {
    (browserState.page!.click as any).mockResolvedValueOnce({ matches_n: 5, match_level: 'exact' });
    (browserState.page!.typeText as any).mockResolvedValueOnce({ matches_n: 5, match_level: 'exact' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'type', '.field', 'x', '--nth', '3']);

    expect(browserState.page!.click).toHaveBeenCalledWith('.field', { nth: 3 });
    expect(browserState.page!.typeText).toHaveBeenCalledWith('.field', 'x', { nth: 3 });
  });

  it('fill: delegates exact raw text to page.fillText and emits verification details', async () => {
    (browserState.page!.fillText as any).mockResolvedValueOnce({
      filled: true,
      verified: true,
      expected: 'line1\\n/ / raw',
      actual: 'line1\\n/ / raw',
      length: 14,
      matches_n: 1,
      match_level: 'exact',
      mode: 'textarea',
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'fill', '#msg', 'line1\\n/ / raw']);

    expect(browserState.page!.fillText).toHaveBeenCalledWith('#msg', 'line1\\n/ / raw', {});
    expect(lastJsonLog()).toEqual({
      filled: true,
      verified: true,
      target: '#msg',
      text: 'line1\\n/ / raw',
      actual: 'line1\\n/ / raw',
      length: 14,
      matches_n: 1,
      match_level: 'exact',
      mode: 'textarea',
    });
    expect(process.exitCode).toBeUndefined();
  });

  it('fill: sets a non-zero exit code when verification fails', async () => {
    (browserState.page!.fillText as any).mockResolvedValueOnce({
      filled: true,
      verified: false,
      expected: 'expected',
      actual: 'actual',
      length: 6,
      matches_n: 1,
      match_level: 'exact',
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'fill', '#msg', 'expected']);

    expect(lastJsonLog()).toMatchObject({ ok: false, error: { code: 'value_mismatch', expected: 'expected', actual: 'actual' } });
    expect(process.exitCode).toBeDefined();
  });

  it('fill: forwards --nth to page.fillText', async () => {
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'fill', '.field', 'x', '--nth', '2']);

    expect(browserState.page!.fillText).toHaveBeenCalledWith('.field', 'x', { nth: 2 });
  });
});

describe('browser select command', () => {
  const { lastJsonLog } = installSelectorFirstTestHarness(() => ({
    evaluate: vi.fn(),
  }));

  it('emits {selected, target, matches_n, match_level} on success', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    evalMock.mockResolvedValueOnce({ selected: 'US' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'select', '#country', 'US']);

    expect(lastJsonLog()).toEqual({ selected: 'US', target: '#country', matches_n: 1, match_level: 'exact' });
  });

  it('maps "Not a <select>" to a not_a_select error envelope', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    evalMock.mockResolvedValueOnce({ error: 'Not a <select>' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'select', '#not-select', 'US']);

    const err = lastJsonLog().error;
    expect(err.code).toBe('not_a_select');
    expect(err.matches_n).toBe(1);
    expect(process.exitCode).toBeDefined();
  });

  it('maps missing-option failures to an option_not_found envelope with available list', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock.mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    evalMock.mockResolvedValueOnce({ error: 'Option "XX" not found', available: ['US', 'CA'] });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'select', '#country', 'XX']);

    const err = lastJsonLog().error;
    expect(err.code).toBe('option_not_found');
    expect(err.available).toEqual(['US', 'CA']);
    expect(process.exitCode).toBeDefined();
  });

  it('select: treats the first positional as option when using semantic locator flags', async () => {
    const evalMock = browserState.page!.evaluate as any;
    evalMock
      .mockResolvedValueOnce({
        matches_n: 1,
        entries: [
          { nth: 0, ref: 36, tag: 'select', role: 'combobox', text: 'Country', attrs: {}, visible: true },
        ],
      })
      .mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' })
      .mockResolvedValueOnce({ selected: 'Uruguay' });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'select', '--label', 'Country', 'Uruguay']);

    expect(lastJsonLog()).toEqual({ selected: 'Uruguay', target: '36', matches_n: 1, match_level: 'exact' });
  });

  it('surfaces selector_ambiguous from the resolver before calling selectResolvedJs', async () => {
    (browserState.page!.evaluate as any).mockResolvedValueOnce({
      ok: false,
      code: 'selector_ambiguous',
      message: 'CSS selector ".dropdown" matched 2 elements.',
      hint: 'Pass --nth <n>.',
      matches_n: 2,
    });
    const program = createProgram('', '');

    await program.parseAsync(['node', 'opencli', 'browser', '--session', 'test', 'select', '.dropdown', 'US']);

    expect(lastJsonLog().error.code).toBe('selector_ambiguous');
    // The select payload JS must not fire when resolution fails
    expect((browserState.page!.evaluate as any).mock.calls).toHaveLength(1);
    expect(process.exitCode).toBeDefined();
  });
});

describe('findPackageRoot', () => {
  it('walks up from dist/src to the package root', () => {
    const packageRoot = path.join('repo-root');
    const cliFile = path.join(packageRoot, 'dist', 'src', 'cli.js');
    const exists = new Set([
      path.join(packageRoot, 'package.json'),
    ]);

    expect(findPackageRoot(cliFile, (candidate) => exists.has(candidate))).toBe(packageRoot);
  });

  it('walks up from src to the package root', () => {
    const packageRoot = path.join('repo-root');
    const cliFile = path.join(packageRoot, 'src', 'cli.ts');
    const exists = new Set([
      path.join(packageRoot, 'package.json'),
    ]);

    expect(findPackageRoot(cliFile, (candidate) => exists.has(candidate))).toBe(packageRoot);
  });
});

describe('normalizeVerifyRows', () => {
  it('returns an empty array for null / primitives', () => {
    expect(normalizeVerifyRows(null)).toEqual([]);
    expect(normalizeVerifyRows(undefined)).toEqual([]);
    expect(normalizeVerifyRows('hello')).toEqual([]);
  });

  it('passes through array-of-objects', () => {
    const rows = [{ a: 1 }, { a: 2 }];
    expect(normalizeVerifyRows(rows)).toEqual(rows);
  });

  it('wraps array-of-primitives as { value } rows', () => {
    expect(normalizeVerifyRows([1, 'two', null])).toEqual([
      { value: 1 }, { value: 'two' }, { value: null },
    ]);
  });

  it('unwraps common envelope shapes', () => {
    expect(normalizeVerifyRows({ rows: [{ a: 1 }] })).toEqual([{ a: 1 }]);
    expect(normalizeVerifyRows({ items: [{ b: 2 }] })).toEqual([{ b: 2 }]);
    expect(normalizeVerifyRows({ data: [{ c: 3 }] })).toEqual([{ c: 3 }]);
    expect(normalizeVerifyRows({ results: [{ d: 4 }] })).toEqual([{ d: 4 }]);
  });

  it('wraps a single object as a one-row array', () => {
    expect(normalizeVerifyRows({ ok: true })).toEqual([{ ok: true }]);
  });
});

class JsdomCliTestPage extends BasePage {
  readonly dom: JSDOM;
  readonly session = 'test';
  dialogState: BrowserDialogResult = { open: false, dialog: null };

  constructor(html: string, initialUrl = 'https://app.example/start') {
    super();
    this.dom = new JSDOM(html, { url: initialUrl, runScripts: 'dangerously' });
    this._lastUrl = initialUrl;
    this.dom.window.Element.prototype.getBoundingClientRect = function () {
      return new this.ownerDocument.defaultView!.DOMRect(10, 10, 120, 32);
    };
    this.dom.window.Element.prototype.scrollIntoView = function () {};
  }

  async goto(url: string): Promise<void> {
    this._lastUrl = url;
    this.dom.reconfigure({ url });
  }

  async evaluate<T = unknown>(js: string): Promise<T>;
  async evaluate<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;
  async evaluate(input: string | BrowserEvaluateFunction<unknown[], unknown>, ...args: unknown[]): Promise<unknown> {
    if (this.dialogState.open) {
      throw Object.assign(new Error('JavaScript dialog is open'), { code: 'javascript_dialog_open' });
    }
    return await this.dom.window.eval(buildEvaluateExpression(input, args));
  }

  async handleDialog(action: 'status' | 'accept' | 'dismiss' = 'status'): Promise<BrowserDialogResult> {
    if (action === 'status') return this.dialogState;
    const prev = this.dialogState.dialog;
    this.dialogState = { open: false, dialog: null };
    return { open: false, handled: action, dialog: prev };
  }

  async getCookies(): Promise<BrowserCookie[]> { return []; }
  async screenshot(_opts?: ScreenshotOptions): Promise<string> { return ''; }
  async tabs(): Promise<unknown[]> { return [{ page: 'tab-1', active: true }]; }
  async selectTab(): Promise<void> {}
}

describe('Playwright-aligned browser CLI commands (Wave 2B)', () => {
  const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const openDoms: JSDOM[] = [];

  function lastEnvelope(): any {
    const calls = consoleLogSpy.mock.calls;
    if (calls.length === 0) throw new Error('expected console.log output');
    return JSON.parse(String(calls[calls.length - 1][0]));
  }

  function lastData(): any {
    const env = lastEnvelope();
    return env.ok ? env.data : env;
  }

  beforeEach(() => {
    process.exitCode = undefined;
    consoleLogSpy.mockClear();
    mockBrowserConnect.mockClear();
    mockBindTab.mockReset().mockResolvedValue({
      page: 'tab-9',
      url: 'https://mail.example/inbox',
      title: 'Mail',
    });
  });

  afterEach(() => {
    for (const d of openDoms.splice(0)) d.window.close();
  });

  describe('browser run-code', () => {
    it('executes async (page, arg) => ... with --arg, console capture, post-run changes, and snake_case truncation metadata', async () => {
      const page = new JsdomCliTestPage(`
        <!doctype html>
        <html>
          <head><title>Search</title></head>
          <body>
            <input placeholder="Search docs" value="" />
            <button type="button">Go</button>
            <button type="button">Go faster</button>
          </body>
        </html>
      `);
      openDoms.push(page.dom);
      page.dom.window.document.querySelectorAll('button')[0]!.addEventListener('click', () => {
        const q = (page.dom.window.document.querySelector('input') as HTMLInputElement).value;
        page.dom.window.document.title = `Results: ${q}`;
        page.dom.reconfigure({ url: `https://app.example/search?q=${encodeURIComponent(q)}` });
      });
      browserState.page = page;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'run-code',
        `async (page, arg) => {
          console.log('query', arg.q);
          await page.getByPlaceholder('Search docs').fill(arg.q);
          await page.getByRole('button', { name: 'Go', exact: true }).click();
          return 'item:'.repeat(40);
        }`,
        '--arg', '{"q":"opencli"}',
        '--max-chars', '30',
      ]);

      expect(process.exitCode).toBeUndefined();
      const out = lastData();
      expect(out).toEqual({
        result: 'item:'.repeat(40).slice(0, 30),
        truncated: true,
        total_chars: 200,
        logs: [{ level: 'log', text: 'query opencli' }],
        changes: {
          url: 'https://app.example/search?q=opencli',
          title: 'Results: opencli',
          navigated: true,
          dialog: null,
        },
      });
      expect(out).not.toHaveProperty('totalChars');
    });

    it('reads snippets from --file, explicit "-" stdin, and piped stdin when [code] is omitted', async () => {
      const page = new JsdomCliTestPage('<html><head><title>File & Stdin</title></head><body></body></html>');
      openDoms.push(page.dom);
      browserState.page = page;

      const scriptFile = path.join(os.homedir(), 'snippet.js');
      fs.writeFileSync(scriptFile, 'return await page.title();', 'utf-8');

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'run-code', '--file', scriptFile,
      ]);
      expect(lastData().result).toBe('File & Stdin');

      const origStdin = process.stdin;
      try {
        consoleLogSpy.mockClear();
        Object.defineProperty(process, 'stdin', {
          value: Readable.from(['return (await page.title()) + " (dash)";']),
          configurable: true,
        });
        await createProgram('', '').parseAsync([
          'node', 'opencli', 'browser', '--session', 'test', 'run-code', '-',
        ]);
        expect(lastData().result).toBe('File & Stdin (dash)');

        consoleLogSpy.mockClear();
        Object.defineProperty(process, 'stdin', {
          value: Readable.from(['return (await page.title()) + " (piped)";']),
          configurable: true,
        });
        await createProgram('', '').parseAsync([
          'node', 'opencli', 'browser', '--session', 'test', 'run-code',
        ]);
        expect(lastData().result).toBe('File & Stdin (piped)');
      } finally {
        Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true });
      }
    });

    it('fails with usage_error (exit 2) on invalid --arg JSON, missing code, or [code] + --file conflict', async () => {
      const page = new JsdomCliTestPage('<html><body></body></html>');
      openDoms.push(page.dom);
      browserState.page = page;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'run-code', 'return 1;', '--arg', '{bad-json',
      ]);
      expect(lastEnvelope()).toMatchObject({ ok: false, error: { code: 'usage_error', exitCode: 2 } });
      expect(process.exitCode).toBe(2);

      process.exitCode = undefined;
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'run-code',
      ]);
      expect(lastEnvelope()).toMatchObject({ ok: false, error: { code: 'usage_error', exitCode: 2 } });
      expect(process.exitCode).toBe(2);

      process.exitCode = undefined;
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'run-code', 'return 1;', '--file', '/tmp/x.js',
      ]);
      expect(lastEnvelope()).toMatchObject({ ok: false, error: { code: 'usage_error', exitCode: 2 } });
      expect(process.exitCode).toBe(2);

      process.exitCode = undefined;
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'run-code', '--file', path.join(os.homedir(), 'missing-snippet.js'),
      ]);
      expect(lastEnvelope()).toMatchObject({
        ok: false,
        error: { code: 'file_not_found', hint: expect.any(String), exitCode: 2 },
      });
      expect(process.exitCode).toBe(2);
    });

    it('fails fast on an unclosed empty non-TTY stdin pipe without VITEST env, while explicit "-" waits for delayed chunks until EOF', async () => {
      const page = new JsdomCliTestPage('<html><head><title>Pipe Test</title></head><body></body></html>');
      openDoms.push(page.dom);
      browserState.page = page;

      const origStdin = process.stdin;
      vi.stubEnv('VITEST', '');
      const unclosedEmptyPipe = new PassThrough();
      const delayedDashPipe = new PassThrough();
      try {
        Object.defineProperty(process, 'stdin', {
          value: unclosedEmptyPipe,
          configurable: true,
        });
        await createProgram('', '').parseAsync([
          'node', 'opencli', 'browser', '--session', 'test', 'run-code',
        ]);
        expect(lastEnvelope()).toMatchObject({ ok: false, error: { code: 'usage_error', exitCode: 2 } });
        expect(process.exitCode).toBe(2);

        process.exitCode = undefined;
        consoleLogSpy.mockClear();
        Object.defineProperty(process, 'stdin', {
          value: delayedDashPipe,
          configurable: true,
        });
        setTimeout(() => {
          delayedDashPipe.write('return (await page.title())');
          setTimeout(() => {
            delayedDashPipe.end(' + " (delayed)";');
          }, 20);
        }, 80);

        await createProgram('', '').parseAsync([
          'node', 'opencli', 'browser', '--session', 'test', 'run-code', '-',
        ]);
        expect(process.exitCode).toBeUndefined();
        expect(lastData().result).toBe('Pipe Test (delayed)');
      } finally {
        unclosedEmptyPipe.destroy();
        delayedDashPipe.destroy();
        Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true });
      }
    });

    it('isolates browserLifecycle in withBrowserCommand so late dispatches after run-code --timeout hit command_expired', async () => {
      const dispatchedInputs: string[] = [];
      let expiredErrorCode: string | null = null;
      let notifyLateAttempt!: () => void;
      const lateAttempted = new Promise<void>((resolve) => {
        notifyLateAttempt = resolve;
      });

      const page = new JsdomCliTestPage('<html><head><title>Scope</title></head><body></body></html>');
      openDoms.push(page.dom);
      const origEvaluate = page.evaluate.bind(page);
      page.evaluate = (async (input: any, ...args: any[]) => {
        try {
          assertBrowserDispatch();
        } catch (err) {
          expiredErrorCode = (err as { code?: string })?.code ?? null;
          notifyLateAttempt();
          throw err;
        }
        dispatchedInputs.push(String(input));
        return await origEvaluate(input, ...args);
      }) as typeof page.evaluate;
      browserState.page = page;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'run-code',
        `async (page) => {
          await new Promise((r) => setTimeout(r, 75));
          await page.evaluate('"late-dispatch"');
        }`,
        '--timeout', '25ms',
      ]);

      // Outer standalone scope was never polluted and CLI returned TEMPFAIL (75)
      const countAtTimeout = dispatchedInputs.length;
      expect(browserCommandScope().timeout).toBeNull();
      expect(browserCommandScope().expired).toBe(false);
      expect(lastEnvelope()).toMatchObject({ ok: false, error: { exitCode: 75 } });
      expect(process.exitCode).toBe(75);

      // Late dispatch inside the timed-out snippet hits assertBrowserDispatch() -> command_expired
      await lateAttempted;
      expect(expiredErrorCode).toBe('command_expired');
      expect(dispatchedInputs).toHaveLength(countAtTimeout);
      expect(dispatchedInputs).not.toContain('"late-dispatch"');
    });
  });

  describe('browser snapshot & upgraded state', () => {
    it('forwards scoping and budget options ([target], --selector, --css, -i, --depth, --max-chars, semantic flags) and surfaces truncation metadata', async () => {
      const snapshotMock = vi.fn().mockResolvedValue({
        text: '[1] button "Save"\n… [truncated to 40 of 500 chars]',
        truncated: true,
        totalChars: 500,
      });
      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        getCurrentUrl: vi.fn().mockResolvedValue('https://app.example/form'),
        snapshot: snapshotMock,
      } as unknown as IPage;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'snapshot',
        'role=main', '-i', '--depth', '4', '--max-chars', '40', '--compact',
      ]);

      expect(snapshotMock).toHaveBeenCalledWith({
        viewportExpand: 2000,
        source: 'dom',
        target: 'role=main',
        maxDepth: 4,
        maxChars: 40,
        returnMeta: true,
        interactiveOnly: true,
        compact: true,
      });
      expect(lastData()).toMatchObject({
        url: 'https://app.example/form',
        truncated: true,
        total_chars: 500,
        hint: expect.stringContaining('--max-chars'),
      });

      snapshotMock.mockClear().mockResolvedValue('source: ax\n---\n[1] button "Confirm"');
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'snapshot',
        '--role', 'dialog', '--name', 'Confirm', '--exact', '--nth', '0', '--source', 'ax',
      ]);
      expect(snapshotMock).toHaveBeenCalledWith({
        viewportExpand: 2000,
        source: 'ax',
        target: 'role=dialog[name="Confirm"][exact] >> nth=0',
      });
    });

    it('rejects conflicting target selectors and semantic flags on snapshot before touching the page', async () => {
      const snapshotMock = vi.fn();
      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        snapshot: snapshotMock,
      } as unknown as IPage;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'snapshot', 'main', '--selector', 'article',
      ]);
      expect(snapshotMock).not.toHaveBeenCalled();
      expect(lastEnvelope().error.code).toBe('usage_error');
      expect(process.exitCode).toBe(2);
    });
  });

  describe('extended semantic flags, fixed --nth (0-based & -1), and atomic locatorInteract + changes', () => {
    it('honors --nth 0 and --nth -1 with semantic locators across write and read commands instead of failing semantic_ambiguous', async () => {
      const page = new JsdomCliTestPage(`
        <!doctype html>
        <html>
          <body>
            <button type="button" onclick="this.dataset.clicked='first'">Delete</button>
            <button type="button" onclick="this.dataset.clicked='second'">Delete</button>
            <button type="button" onclick="this.dataset.clicked='last'">Delete</button>
            <input placeholder="Tag" value="" />
            <input placeholder="Tag" value="" />
          </body>
        </html>
      `);
      openDoms.push(page.dom);
      browserState.page = page;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'click', '--role', 'button', '--name', 'Delete', '--nth', '0',
      ]);
      expect(process.exitCode).toBeUndefined();
      expect(lastData()).toMatchObject({ clicked: true, matches_n: 1 });
      const buttons = page.dom.window.document.querySelectorAll('button');
      expect((buttons[0] as HTMLElement).dataset.clicked).toBe('first');
      expect((buttons[2] as HTMLElement).dataset.clicked).toBeUndefined();

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'click', '--role', 'button', '--name', 'Delete', '--nth', '-1',
      ]);
      expect(process.exitCode).toBeUndefined();
      expect((buttons[2] as HTMLElement).dataset.clicked).toBe('last');

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'fill', '--placeholder', 'Tag', '--nth', '-1', 'release-v2',
      ]);
      expect(process.exitCode).toBeUndefined();
      const inputs = page.dom.window.document.querySelectorAll('input');
      expect(inputs[0]!.value).toBe('');
      expect(inputs[1]!.value).toBe('release-v2');

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'get', 'value', '--placeholder', 'Tag', '--nth', '-1',
      ]);
      expect(lastData()).toMatchObject({ value: 'release-v2', matches_n: 1 });
    });

    it('validates malformed --nth BEFORE touching the page even when semantic flags are present', async () => {
      const evaluate = vi.fn();
      const locatorInteract = vi.fn();
      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        evaluate,
        locatorInteract,
        click: vi.fn(),
      } as unknown as IPage;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'click', '--role', 'button', '--name', 'Delete', '--nth', 'bad',
      ]);
      expect(evaluate).not.toHaveBeenCalled();
      expect(locatorInteract).not.toHaveBeenCalled();
      expect(lastEnvelope()).toMatchObject({ ok: false, error: { code: 'usage_error', exitCode: 2 } });
    });

    it('honors --from-nth and --to-nth with prefixed semantic locators on drag', async () => {
      const evaluate = vi.fn()
        .mockResolvedValueOnce({
          matches_n: 2,
          entries: [
            { nth: 0, ref: 10, tag: 'div', role: 'button', text: 'Card', attrs: {}, visible: true },
            { nth: 1, ref: 11, tag: 'div', role: 'button', text: 'Card', attrs: {}, visible: true },
          ],
        })
        .mockResolvedValueOnce({
          matches_n: 2,
          entries: [
            { nth: 0, ref: 20, tag: 'div', role: 'region', text: 'Lane', attrs: {}, visible: true },
            { nth: 1, ref: 21, tag: 'div', role: 'region', text: 'Lane', attrs: {}, visible: true },
          ],
        });
      const drag = vi.fn().mockResolvedValue({
        dragged: true,
        source: '11',
        target: '21',
        source_matches_n: 1,
        target_matches_n: 1,
        source_match_level: 'exact',
        target_match_level: 'exact',
      });
      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        evaluate,
        drag,
      } as unknown as IPage;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'drag',
        '--from-role', 'button', '--from-title', 'Card', '--from-exact', '--from-nth', '1',
        '--to-role', 'region', '--to-placeholder', 'Lane', '--to-nth', '-1',
      ]);

      expect(process.exitCode).toBeUndefined();
      expect(drag).toHaveBeenCalledWith('11', '21', { from: {}, to: {} });
    });

    it('routes semantic, Playwright-selector, and ref actions through atomic page.locatorInteract with compact changes, and falls back on legacy extensions', async () => {
      const locatorInteract = vi.fn()
        .mockResolvedValueOnce({
          data: { clicked: true, matches_n: 1, match_level: 'exact', click_method: 'cdp' },
          pageMeta: { url: 'https://app.example/saved', title: 'Saved', dialog: null },
        })
        .mockResolvedValueOnce({
          data: { filled: true, verified: true, actual: 'hello', length: 5, mode: 'input', matches_n: 1, match_level: 'exact' },
          pageMeta: {
            url: 'https://app.example/saved',
            title: 'Saved',
            dialog: { type: 'confirm', open: true, message: 'Keep changes?' },
          },
        })
        .mockResolvedValueOnce({
          data: { selected: ['CA'], values: ['CA'], value: 'CA', matches_n: 1, match_level: 'exact' },
          pageMeta: { url: 'https://app.example/saved', title: 'Saved', dialog: null },
        })
        .mockRejectedValueOnce(new Error('Unknown action: interact'));

      const fallbackClick = vi.fn().mockResolvedValue({ matches_n: 1, match_level: 'exact', click_method: 'cdp' });
      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        url: () => 'https://app.example/edit',
        locatorInteract,
        click: fallbackClick,
      } as unknown as IPage;

      // 1. Playwright selector string -> atomic click + navigated=true
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'click', 'role=button[name="Save"][exact]',
      ]);
      expect(locatorInteract).toHaveBeenNthCalledWith(
        1,
        'click',
        { role: 'button', name: 'Save', exact: true },
        {},
      );
      expect(lastData()).toEqual({
        clicked: true,
        target: 'role=button[name="Save"][exact]',
        matches_n: 1,
        match_level: 'exact',
        click_method: 'cdp',
        changes: {
          url: 'https://app.example/saved',
          title: 'Saved',
          navigated: true,
          dialog: null,
        },
      });

      // 2. Snapshot ref e12 -> atomic fill + changes.dialog
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'fill', 'e12', 'hello',
      ]);
      expect(locatorInteract).toHaveBeenNthCalledWith(2, 'fill', { ref: '12' }, { value: 'hello' });
      expect(lastData()).toMatchObject({
        filled: true,
        verified: true,
        target: 'e12',
        actual: 'hello',
        changes: {
          dialog: { type: 'confirm', open: true, message: 'Keep changes?' },
        },
      });

      // 3. Semantic flags + --nth -> atomic select-option
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'select', '--label', 'Country', '--nth', '0', 'CA',
      ]);
      expect(locatorInteract).toHaveBeenNthCalledWith(
        3,
        'select-option',
        { label: 'Country', nth: 0 },
        { values: ['CA'] },
      );
      expect(lastData()).toMatchObject({ selected: 'CA', matches_n: 1 });

      // 4. Legacy extension returning "Unknown action: interact" -> seamless fallback to page.click
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'click', 'e7',
      ]);
      expect(fallbackClick).toHaveBeenCalledWith('e7', {});
      expect(lastData()).toMatchObject({ clicked: true, target: 'e7', matches_n: 1 });
    });
  });

  describe('unified selector inputs across find, extract, and get html', () => {
    it('supports positional [target], --selector, and --css consistently on find, extract, and get html', async () => {
      const page = new JsdomCliTestPage(`
        <!doctype html>
        <html>
          <head><title>Doc Guide</title></head>
          <body>
            <nav><a href="/home">Nav</a></nav>
            <main><h1>Main Heading</h1><p>Guide paragraph content.</p></main>
            <section class="card"><p>First card</p></section>
            <section class="card"><p>Second card</p></section>
          </body>
        </html>
      `);
      openDoms.push(page.dom);
      browserState.page = page;

      // `browser extract "main"` (from docs/guide/browser-bridge.md)
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'extract', 'main',
      ]);
      expect(process.exitCode).toBeUndefined();
      expect(lastData()).toMatchObject({
        selector: 'main',
        title: 'Doc Guide',
        content: expect.stringContaining('Main Heading'),
      });
      expect(lastData().content).not.toContain('Nav');

      // `browser find ".card"` (positional) and `browser find --selector ".card"`
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'find', '.card',
      ]);
      expect(lastData().matches_n).toBe(2);

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'find', '--selector', '.card',
      ]);
      expect(lastData().matches_n).toBe(2);

      // `browser get html ".card" --nth 1` (positional + --nth)
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'get', 'html', '.card', '--nth', '1',
      ]);
      expect(lastData()).toContain('Second card');
    });
  });

  describe('lifecycle, dialogs, navigation aliases, primitives, and wait upgrades', () => {
    it('handles dialog status|accept|dismiss [--prompt] via page.handleDialog without leaking defaultPrompt', async () => {
      const handleDialog = vi.fn()
        .mockResolvedValueOnce({
          open: true,
          dialog: {
            type: 'prompt',
            message: 'Enter token',
            url: 'https://app.example',
            openedAt: 123,
            defaultPrompt: 'TOP_SECRET_VALUE',
          },
        })
        .mockResolvedValueOnce({
          open: false,
          handled: 'accept',
          dialog: {
            type: 'prompt',
            message: 'Enter token',
            url: 'https://app.example',
            openedAt: 123,
          },
        });
      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        handleDialog,
      } as unknown as IPage;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'dialog',
      ]);
      expect(handleDialog).toHaveBeenNthCalledWith(1, 'status', undefined);
      expect(lastData()).toEqual({
        open: true,
        dialog: { type: 'prompt', message: 'Enter token', url: 'https://app.example', openedAt: 123 },
      });
      expect(JSON.stringify(lastData())).not.toContain('TOP_SECRET_VALUE');

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'dialog', 'accept', '--prompt', 'confirmed',
      ]);
      expect(handleDialog).toHaveBeenNthCalledWith(2, 'accept', 'confirmed');
      expect(lastData()).toMatchObject({ open: false, handled: 'accept' });
    });

    it('supports finish (--close default, --handoff, --keep) and tab finish, and rejects conflicting flags', async () => {
      const finishSession = vi.fn().mockImplementation(async (opts?: { mode?: 'close' | 'handoff'; keepPages?: string[] }) => ({
        finished: true,
        session: 'test',
        mode: opts?.mode ?? 'close',
        ownership: 'owned',
        handedOffPages: opts?.mode === 'handoff' ? ['tab-1'] : (opts?.keepPages ?? []),
        closedPages: opts?.mode === 'handoff' ? [] : ['tab-2'],
      }));
      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        finishSession,
      } as unknown as IPage;

      // Default mode is --close
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'finish',
      ]);
      expect(finishSession).toHaveBeenNthCalledWith(1, { mode: 'close' });
      expect(lastData()).toMatchObject({ finished: true, mode: 'close', closedPages: ['tab-2'] });

      // --close --keep tab-1
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'finish', '--close', '--keep', 'tab-1',
      ]);
      expect(finishSession).toHaveBeenNthCalledWith(2, { mode: 'close', keepPages: ['tab-1'] });

      // tab finish --handoff
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'tab', 'finish', '--handoff',
      ]);
      expect(finishSession).toHaveBeenNthCalledWith(3, { mode: 'handoff' });
      expect(lastData()).toMatchObject({ finished: true, mode: 'handoff', handedOffPages: ['tab-1'] });

      // Conflicting --handoff --close
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'finish', '--handoff', '--close',
      ]);
      expect(finishSession).toHaveBeenCalledTimes(3);
      expect(lastEnvelope().error.code).toBe('usage_error');
      expect(process.exitCode).toBe(2);
    });

    it('forwards --page / --tab-id and --url into bindTab and rejects invalid or conflicting flags before connecting', async () => {
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'bind', '--page', 'target-4', '--url', 'https://mail.example',
      ]);
      expect(mockBindTab).toHaveBeenCalledWith('test', {
        page: 'target-4',
        url: 'https://mail.example',
      });

      mockBindTab.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'bind', '--tab-id', '42', '--url', 'https://mail.example',
      ]);
      expect(mockBindTab).toHaveBeenCalledWith('test', {
        bindTabId: 42,
        url: 'https://mail.example',
      });

      mockBrowserConnect.mockClear();
      mockBindTab.mockClear();
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'bind', '--page', 'target-4', '--tab-id', '4',
      ]);
      expect(mockBrowserConnect).not.toHaveBeenCalled();
      expect(mockBindTab).not.toHaveBeenCalled();
      expect(lastEnvelope().error.code).toBe('usage_error');
      expect(process.exitCode).toBe(2);

      mockBrowserConnect.mockClear();
      mockBindTab.mockClear();
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'bind', '--tab-id', 'not-a-number',
      ]);
      expect(mockBrowserConnect).not.toHaveBeenCalled();
      expect(mockBindTab).not.toHaveBeenCalled();
      expect(lastEnvelope().error.code).toBe('usage_error');
      expect(process.exitCode).toBe(2);
    });

    it('supports goto, reload, forward, clear, scroll-to, and press (untargeted, selector-targeted, and semantic-targeted) while keeping keys working', async () => {
      const goto = vi.fn().mockResolvedValue(undefined);
      const evaluate = vi.fn().mockResolvedValue(undefined);
      const wait = vi.fn().mockResolvedValue(undefined);
      const fillText = vi.fn().mockResolvedValue({
        filled: true,
        verified: true,
        expected: '',
        actual: '',
        length: 0,
        matches_n: 1,
        match_level: 'exact',
      });
      const scrollTo = vi.fn().mockResolvedValue({ scrolledTo: true, matches_n: 1, match_level: 'exact' });
      const focus = vi.fn().mockResolvedValue({ focused: true, matches_n: 1, match_level: 'exact' });
      const pressKey = vi.fn().mockResolvedValue(undefined);

      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        getActivePage: vi.fn().mockReturnValue('tab-1'),
        getCurrentUrl: vi.fn().mockResolvedValue('https://app.example/next'),
        startNetworkCapture: vi.fn().mockResolvedValue(true),
        goto,
        evaluate,
        wait,
        fillText,
        scrollTo,
        focus,
        pressKey,
      } as unknown as IPage;

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'goto', 'https://app.example/next',
      ]);
      expect(goto).toHaveBeenCalledWith('https://app.example/next');

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'forward',
      ]);
      expect(evaluate).toHaveBeenCalledWith('history.forward()');

      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'reload',
      ]);
      expect(evaluate).toHaveBeenCalledWith('location.reload()');

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'clear', '#q',
      ]);
      expect(fillText).toHaveBeenCalledWith('#q', '', {});
      expect(lastData()).toMatchObject({ cleared: true, filled: true, verified: true, actual: '' });

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'scroll-to', '#footer',
      ]);
      expect(scrollTo).toHaveBeenCalledWith('#footer', {});
      expect(lastData()).toMatchObject({ scrolled: true, target: '#footer', matches_n: 1 });

      // Untargeted press, selector-targeted press, semantic-targeted press, and legacy keys
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'press', 'Enter',
      ]);
      expect(pressKey).toHaveBeenLastCalledWith('Enter');
      expect(lastData()).toEqual({ pressed: true, key: 'Enter' });

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'press', '#q', 'Escape',
      ]);
      expect(focus).toHaveBeenCalledWith('#q', {});
      expect(pressKey).toHaveBeenLastCalledWith('Escape');
      expect(lastData()).toMatchObject({ pressed: true, key: 'Escape', target: '#q' });

      evaluate.mockResolvedValueOnce({
        matches_n: 1,
        entries: [{ nth: 0, ref: 15, tag: 'input', role: 'textbox', text: '', attrs: {}, visible: true }],
      });
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'press', '--role', 'textbox', '--name', 'Search', 'Enter',
      ]);
      expect(focus).toHaveBeenLastCalledWith('15', {});
      expect(pressKey).toHaveBeenLastCalledWith('Enter');

      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'keys', 'Tab',
      ]);
      expect(pressKey).toHaveBeenLastCalledWith('Tab');
      expect(lastData()).toBe('Pressed: Tab');
    });

    it('parses wait --timeout durations with units (5s -> 5000ms) and supports --state, semantic locators, and wait url', async () => {
      const wait = vi.fn().mockResolvedValue(undefined);
      const waitForURL = vi.fn().mockResolvedValue(undefined);
      const locatorInteract = vi.fn().mockResolvedValue({
        data: { waited: true, state: 'hidden', matches_n: 0 },
      });
      browserState.page = {
        session: 'test',
        tabs: vi.fn().mockResolvedValue([{ page: 'tab-1', active: true }]),
        getCurrentUrl: vi.fn().mockResolvedValue('https://app.example/dashboard'),
        wait,
        waitForURL,
        locatorInteract,
      } as unknown as IPage;

      // Regression: `--timeout 5s` must parse to 5000ms (5s on page.wait), NOT 5ms (0.005s)!
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'wait', 'selector', '.loaded', '--timeout', '5s',
      ]);
      expect(wait).toHaveBeenCalledWith({ selector: '.loaded', timeout: 5 });

      // Semantic locator wait with `--state hidden` and `--timeout 5s` -> timeoutMs: 5000
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'wait', '--role', 'dialog', '--state', 'hidden', '--timeout', '5s',
      ]);
      expect(locatorInteract).toHaveBeenCalledWith(
        'wait',
        { role: 'dialog' },
        { state: 'hidden', timeoutMs: 5000 },
      );
      expect(lastData()).toMatchObject({ waited: true, state: 'hidden', locator: { role: 'dialog' } });

      // `wait url <pattern>` via page.waitForURL
      consoleLogSpy.mockClear();
      await createProgram('', '').parseAsync([
        'node', 'opencli', 'browser', '--session', 'test', 'wait', 'url', '**/dashboard*', '--timeout', '4s',
      ]);
      expect(waitForURL).toHaveBeenCalledWith('**/dashboard*', { timeout: 4000 });
      expect(lastData()).toEqual({
        waited: true,
        type: 'url',
        pattern: '**/dashboard*',
        url: 'https://app.example/dashboard',
      });
    });
  });
});
