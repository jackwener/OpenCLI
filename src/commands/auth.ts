import { normalizeOutputFormat, OUTPUT_FORMAT_HELP } from '../output-format.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadLazyCommand } from '../adapter-loader.js';
import { Command, InvalidArgumentError, Option } from 'commander';
import { getOpenCliConfigDir } from '../config-paths.js';
import { AuthRequiredError, CommandExecutionError, CliError, getErrorMessage } from '../errors.js';
import {
  type BrowserCliCommand,
  type BrowserCommandFunc,
  type CliCommand,
  type SiteSessionMode,
  fullName,
  getRegistry,
} from '../registry.js';
import { render as renderOutput } from '../output.js';
import type { BrowserCookie, IPage } from '../types.js';

type AuthStatus = 'logged_in' | 'not_logged_in' | 'unknown' | 'error';
type AuthStatusMode = 'quick' | 'full';
type AuthRefreshStatus = 'refreshed' | 'touched' | 'not_logged_in' | 'skipped' | 'unsupported' | 'error';

const AUTH_REFRESH_STATE_VERSION = 1;
const AUTH_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface AuthStatusRow {
  site: string;
  status: AuthStatus;
  logged_in: boolean | '';
  identity: string;
  checked: AuthStatusMode | 'skipped';
  error: string;
  /** Command that recovers a not_logged_in row, when the site registers a login command. */
  recovery?: string;
}

interface AuthStatusOptions {
  sites?: string;
  only?: string;
  full?: boolean;
  concurrency?: string | number;
  timeout?: string | number;
  profile?: string;
}

export interface AuthRefreshRow {
  site: string;
  status: AuthRefreshStatus;
  last_touched_at: string;
  next_refresh_at: string;
  error: string;
  /** Command that recovers a not_logged_in row, when the site registers a login command. */
  recovery?: string;
  /** Latest session cookie expiry before the refresh, when the site declares its session cookies. */
  cookie_expiry_before?: string;
  /** Latest session cookie expiry after the refresh, when the site declares its session cookies. */
  cookie_expiry_after?: string;
}

type CookieExpiryFields = Pick<AuthRefreshRow, 'cookie_expiry_before' | 'cookie_expiry_after'>;

interface AuthRefreshOptions {
  sites?: string;
  all?: boolean;
  concurrency?: string | number;
  timeout?: string | number;
  profile?: string;
  statePath?: string;
  now?: Date;
}

interface AuthRefreshSiteState {
  last_touched_at?: string;
  last_attempt_at?: string;
  last_status?: AuthRefreshStatus;
}

interface AuthRefreshState {
  version: number;
  sites: Record<string, AuthRefreshSiteState>;
}

function parsePositiveInt(raw: string | number | undefined, label: string, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`${label} must be a positive integer. Received: "${String(raw)}"`);
  }
  return parsed;
}

function parseSiteFilter(raw: string | undefined): Set<string> | null {
  if (!raw || !raw.trim()) return null;
  const sites = raw.split(',').map(site => site.trim()).filter(Boolean);
  return sites.length > 0 ? new Set(sites) : null;
}

function defaultAuthRefreshStatePath(): string {
  return join(getOpenCliConfigDir(), 'auth-refresh.json');
}

function emptyAuthRefreshState(): AuthRefreshState {
  return { version: AUTH_REFRESH_STATE_VERSION, sites: {} };
}

async function loadAuthRefreshState(statePath: string): Promise<AuthRefreshState> {
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8')) as Partial<AuthRefreshState>;
    if (parsed && parsed.version === AUTH_REFRESH_STATE_VERSION && parsed.sites && typeof parsed.sites === 'object') {
      return { version: AUTH_REFRESH_STATE_VERSION, sites: parsed.sites as Record<string, AuthRefreshSiteState> };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return emptyAuthRefreshState();
}

async function saveAuthRefreshState(statePath: string, state: AuthRefreshState): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function lastTouchedMs(entry: AuthRefreshSiteState | undefined): number | null {
  if (!entry?.last_touched_at) return null;
  const parsed = Date.parse(entry.last_touched_at);
  return Number.isFinite(parsed) ? parsed : null;
}

function isRefreshThrottled(entry: AuthRefreshSiteState | undefined, now: Date): boolean {
  const touched = lastTouchedMs(entry);
  return touched !== null && now.getTime() - touched < AUTH_REFRESH_INTERVAL_MS;
}

function nextRefreshAt(entry: AuthRefreshSiteState | undefined): string {
  const touched = lastTouchedMs(entry);
  return touched === null ? '' : new Date(touched + AUTH_REFRESH_INTERVAL_MS).toISOString();
}

function authWhoamiCommands(): CliCommand[] {
  const seen = new Set<CliCommand>();
  return [...getRegistry().values()]
    .filter((cmd) => {
      if (seen.has(cmd)) return false;
      seen.add(cmd);
      return cmd.name === 'whoami' && cmd.browser === true && cmd.access === 'read';
    })
    .sort((a, b) => a.site.localeCompare(b.site));
}

function withTimeoutArg(cmd: CliCommand, timeoutSeconds: number): CliCommand {
  const hasTimeout = cmd.args.some(arg => arg.name === 'timeout');
  return {
    ...cmd,
    args: hasTimeout
      ? cmd.args
      : [...cmd.args, { name: 'timeout', type: 'int', default: timeoutSeconds, help: 'Per-site auth command timeout in seconds' }],
  };
}

function quickCheckCommand(cmd: CliCommand, timeoutSeconds: number): BrowserCliCommand | null {
  if (cmd.browser !== true || typeof cmd.authStatus?.quickCheck !== 'function') return null;
  return withTimeoutArg({
    ...cmd,
    func: cmd.authStatus.quickCheck,
    navigateBefore: false,
    siteSession: 'ephemeral',
    defaultWindowMode: 'background',
  }, timeoutSeconds) as BrowserCliCommand;
}

function normalizeQuickResult(result: unknown): boolean | null {
  if (typeof result === 'boolean') return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const value = (result as Record<string, unknown>).logged_in;
    if (typeof value === 'boolean') return value;
  }
  return null;
}

function safeIdentityValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function identitySummary(result: unknown): string {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return '';
  const row = result as Record<string, unknown>;
  const blocked = /(?:email|phone|real.?name|first.?name|last.?name|cookie|token|session|secret|password|csrf|jwt|bearer|wt2)/i;
  for (const key of ['username', 'handle', 'user_id', 'id', 'name', 'nickname', 'user_type', 'url']) {
    if (blocked.test(key)) continue;
    const value = safeIdentityValue(row[key]);
    if (value) return value;
  }
  for (const [key, raw] of Object.entries(row)) {
    if (key === 'site' || key === 'logged_in' || blocked.test(key)) continue;
    const value = safeIdentityValue(raw);
    if (value) return value;
  }
  return '';
}

function shellArg(value: string): string {
  return /^[A-Za-z0-9._@%+=:,/-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Suggest the site's own login command for a not_logged_in row. Only emitted
 * when `<site> login` is registered, and scoped to the same --profile the
 * check ran against so the hint targets the same browser session.
 */
function loginRecovery(site: string, profile?: string): { recovery?: string } {
  const login = getRegistry().get(fullName({ site, name: 'login' }));
  if (!login || login.browser !== true) return {};
  const profileArg = profile ? `--profile ${shellArg(profile)} ` : '';
  return { recovery: `opencli ${profileArg}${site} login` };
}

function rowForError(site: string, checked: AuthStatusMode, error: unknown, profile?: string): AuthStatusRow {
  if (error instanceof AuthRequiredError) {
    return { site, status: 'not_logged_in', logged_in: false, identity: '', checked, error: '', ...loginRecovery(site, profile) };
  }
  const code = error instanceof CliError ? error.code : '';
  const message = getErrorMessage(error);
  return {
    site,
    status: 'error',
    logged_in: '',
    identity: '',
    checked,
    error: code ? `${code}: ${message}` : message,
  };
}

function siteUrl(domain: string): string {
  return domain.startsWith('http://') || domain.startsWith('https://') ? domain : `https://${domain}`;
}

function declaredSessionCookies(cmd: CliCommand): Set<string> | null {
  const names = cmd.authStatus?.sessionCookies;
  if (!Array.isArray(names)) return null;
  const valid = names.filter((name): name is string => typeof name === 'string' && name.length > 0);
  return valid.length > 0 ? new Set(valid) : null;
}

/** Latest positive expiry (epoch seconds) per named session cookie. */
async function sessionCookieExpiry(page: IPage, url: string, names: Set<string>): Promise<Map<string, number>> {
  let cookies: unknown;
  try {
    cookies = await page.getCookies({ url });
  } catch {
    // Expiry is a diagnostic. Not being able to read it must not turn a
    // successful touch into an error; the row stays `touched` without fields.
    return new Map();
  }
  if (!Array.isArray(cookies)) return new Map();
  const expiries = new Map<string, number>();
  for (const cookie of cookies as BrowserCookie[]) {
    if (!cookie || typeof cookie !== 'object' || !names.has(cookie.name)) continue;
    const expiry = cookie.expirationDate;
    // CDP reports -1 for session-only cookies; ignore non-positive or unrepresentable values.
    if (typeof expiry !== 'number' || !Number.isFinite(expiry) || expiry <= 0) continue;
    if (Number.isNaN(new Date(expiry * 1000).getTime())) continue;
    const current = expiries.get(cookie.name);
    if (current === undefined || expiry > current) expiries.set(cookie.name, expiry);
  }
  return expiries;
}

function latestExpiry(expiries: ReadonlyMap<string, number>): number | null {
  let latest: number | null = null;
  for (const expiry of expiries.values()) {
    if (latest === null || expiry > latest) latest = expiry;
  }
  return latest;
}

function hasExtendedCookieExpiry(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
): boolean {
  for (const [name, afterExpiry] of after) {
    const beforeExpiry = before.get(name);
    if (beforeExpiry !== undefined && afterExpiry > beforeExpiry) return true;
  }
  return false;
}

function expiryIso(epochSeconds: number | null): string | undefined {
  if (epochSeconds === null) return undefined;
  const date = new Date(epochSeconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Reads the declared session cookies' expiry around the refresh so the result
 * can show whether the session was actually extended. Only cookie names and
 * expiry timestamps are read; values never leave the browser.
 */
function withSessionCookieExpiry(refreshFunc: BrowserCommandFunc, url: string, names: Set<string>): BrowserCommandFunc {
  return async (page, kwargs, debug) => {
    const beforeExpiries = await sessionCookieExpiry(page, url, names);
    const result = await refreshFunc(page, kwargs, debug);
    const afterExpiries = await sessionCookieExpiry(page, url, names);
    const before = expiryIso(latestExpiry(beforeExpiries));
    const after = expiryIso(latestExpiry(afterExpiries));
    if (before === undefined && after === undefined) return result;
    const base = result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, unknown> : {};
    return {
      ...base,
      cookie_expiry_extended: hasExtendedCookieExpiry(beforeExpiries, afterExpiries),
      ...(before !== undefined ? { cookie_expiry_before: before } : {}),
      ...(after !== undefined ? { cookie_expiry_after: after } : {}),
    };
  };
}

function refreshCommand(cmd: CliCommand, timeoutSeconds: number): BrowserCliCommand | null {
  if (cmd.browser !== true) return null;
  let refreshFunc = cmd.authStatus?.refresh;
  if (typeof refreshFunc !== 'function') {
    const quickCheck = cmd.authStatus?.quickCheck;
    if (typeof quickCheck !== 'function' || !cmd.domain) return null;
    const refreshUrl = siteUrl(cmd.domain);
    refreshFunc = async (page, kwargs, debug) => {
      await page.goto(refreshUrl);
      await page.wait(1);
      const loggedIn = normalizeQuickResult(await quickCheck(page, kwargs, debug));
      if (loggedIn === false) {
        throw new AuthRequiredError(cmd.domain ?? cmd.site, `Auth refresh quickCheck failed for ${cmd.site}`);
      }
      if (loggedIn === null) throw new CommandExecutionError(`Auth refresh could not determine login status for ${cmd.site}; run whoami`);
      return { status: 'touched' };
    };
  }
  const sessionCookies = declaredSessionCookies(cmd);
  if (sessionCookies && cmd.domain) {
    refreshFunc = withSessionCookieExpiry(refreshFunc, siteUrl(cmd.domain), sessionCookies);
  }
  return withTimeoutArg({
    ...cmd,
    func: refreshFunc,
    navigateBefore: false,
    siteSession: 'persistent',
    defaultWindowMode: 'background',
  }, timeoutSeconds) as BrowserCliCommand;
}

function cookieExpiryFields(result: unknown): CookieExpiryFields {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return {};
  const row = result as Record<string, unknown>;
  const fields: CookieExpiryFields = {};
  // Re-serialize so only well-formed timestamps reach the output.
  for (const key of ['cookie_expiry_before', 'cookie_expiry_after'] as const) {
    const value = row[key];
    const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(parsed)) fields[key] = new Date(parsed).toISOString();
  }
  return fields;
}

function normalizeRefreshStatus(result: unknown, expiry: CookieExpiryFields): 'refreshed' | 'touched' {
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const row = result as Record<string, unknown>;
    if (row.status === 'refreshed' || row.refreshed === true) return 'refreshed';
    if (typeof row.cookie_expiry_extended === 'boolean') {
      return row.cookie_expiry_extended ? 'refreshed' : 'touched';
    }
  }
  // A later session expiry after the touch is visible evidence of a refresh.
  // Unknown or unchanged expiry stays the best-effort `touched`.
  if (expiry.cookie_expiry_before && expiry.cookie_expiry_after
    && Date.parse(expiry.cookie_expiry_after) > Date.parse(expiry.cookie_expiry_before)) {
    return 'refreshed';
  }
  return 'touched';
}

function refreshRowForError(
  site: string,
  entry: AuthRefreshSiteState | undefined,
  error: unknown,
  profile?: string,
): AuthRefreshRow {
  if (error instanceof AuthRequiredError) {
    return {
      site,
      status: 'not_logged_in',
      last_touched_at: entry?.last_touched_at ?? '',
      next_refresh_at: nextRefreshAt(entry),
      error: '',
      ...loginRecovery(site, profile),
    };
  }
  const code = error instanceof CliError ? error.code : '';
  const message = getErrorMessage(error);
  return {
    site,
    status: 'error',
    last_touched_at: entry?.last_touched_at ?? '',
    next_refresh_at: nextRefreshAt(entry),
    error: code ? `${code}: ${message}` : message,
  };
}

// Resolve the executor once for each batch, before starting concurrent probes.
async function createProbe(timeoutSeconds: number, profile: string | undefined, siteSession: SiteSessionMode) {
  const { executeCommand } = await import('../execution.js');
  return {
    timeoutSeconds,
    profile,
    execute: (cmd: CliCommand) => executeCommand(cmd, { timeout: timeoutSeconds }, false, {
      siteSession,
      keepTab: String(siteSession === 'persistent'),
      windowMode: 'background',
      ...(profile ? { profile } : {}),
    }),
  };
}

type ProbeOptions = Awaited<ReturnType<typeof createProbe>>;

async function runQuick(cmd: CliCommand, opts: ProbeOptions): Promise<AuthStatusRow> {
  try {
    const loaded = await loadLazyCommand(cmd);
    const quickCmd = quickCheckCommand(loaded, opts.timeoutSeconds);
    if (!quickCmd) {
      return {
        site: cmd.site,
        status: 'unknown',
        logged_in: '',
        identity: '',
        checked: 'skipped',
        error: 'quickCheck not implemented; use --full to run whoami',
      };
    }

    const result = await opts.execute(quickCmd);
    const loggedIn = normalizeQuickResult(result);
    if (loggedIn === true) {
      return { site: cmd.site, status: 'logged_in', logged_in: true, identity: '', checked: 'quick', error: '' };
    }
    if (loggedIn === false) {
      return {
        site: cmd.site,
        status: 'not_logged_in',
        logged_in: false,
        identity: '',
        checked: 'quick',
        error: '',
        ...loginRecovery(cmd.site, opts.profile),
      };
    }
    return {
      site: cmd.site,
      status: 'unknown',
      logged_in: '',
      identity: '',
      checked: 'quick',
      error: 'quickCheck returned no boolean logged_in signal',
    };
  } catch (error) {
    return rowForError(cmd.site, 'quick', error, opts.profile);
  }
}

async function runFull(cmd: CliCommand, opts: ProbeOptions): Promise<AuthStatusRow> {
  try {
    const loaded = await loadLazyCommand(cmd);
    const fullCmd = withTimeoutArg(loaded, opts.timeoutSeconds);
    const result = await opts.execute(fullCmd);
    const signal = normalizeQuickResult(result);
    if (signal === false) throw new AuthRequiredError(cmd.domain ?? cmd.site);
    const rows = Array.isArray(result) ? result : [result];
    if (!rows.length || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).length === 0 || ('logged_in' in row && typeof row.logged_in !== 'boolean'))) {
      throw new CommandExecutionError(`${cmd.site} whoami returned an invalid account result`);
    }
    if (rows.some(row => row.logged_in === false)) throw new AuthRequiredError(cmd.domain ?? cmd.site);
    return {
      site: cmd.site,
      status: 'logged_in',
      logged_in: true,
      identity: identitySummary(result),
      checked: 'full',
      error: '',
    };
  } catch (error) {
    return rowForError(cmd.site, 'full', error, opts.profile);
  }
}

async function runRefresh(cmd: CliCommand, opts: ProbeOptions & {
  now: Date;
  state: AuthRefreshState;
  force: boolean;
}): Promise<AuthRefreshRow> {
  // Keep legacy unprofiled state separate from every explicit browser profile.
  const stateKey = opts.profile ? JSON.stringify([opts.profile, cmd.site]) : cmd.site;
  const existing = opts.state.sites[stateKey];
  if (!opts.force && isRefreshThrottled(existing, opts.now)) {
    return {
      site: cmd.site,
      status: 'skipped',
      last_touched_at: existing?.last_touched_at ?? '',
      next_refresh_at: nextRefreshAt(existing),
      error: '',
    };
  }

  const attemptAt = opts.now.toISOString();
  try {
    const loaded = await loadLazyCommand(cmd);
    const refreshCmd = refreshCommand(loaded, opts.timeoutSeconds);
    if (!refreshCmd) {
      opts.state.sites[stateKey] = { ...existing, last_attempt_at: attemptAt, last_status: 'unsupported' };
      return {
        site: cmd.site,
        status: 'unsupported',
        last_touched_at: existing?.last_touched_at ?? '',
        next_refresh_at: nextRefreshAt(existing),
        error: 'refresh probe is not available for this site',
      };
    }

    const result = await opts.execute(refreshCmd);
    const expiry = cookieExpiryFields(result);
    const status = normalizeRefreshStatus(result, expiry);
    opts.state.sites[stateKey] = {
      ...existing,
      last_attempt_at: attemptAt,
      last_touched_at: attemptAt,
      last_status: status,
    };
    return {
      site: cmd.site,
      status,
      last_touched_at: attemptAt,
      next_refresh_at: new Date(opts.now.getTime() + AUTH_REFRESH_INTERVAL_MS).toISOString(),
      error: '',
      ...expiry,
    };
  } catch (error) {
    const status: AuthRefreshStatus = error instanceof AuthRequiredError ? 'not_logged_in' : 'error';
    opts.state.sites[stateKey] = { ...existing, last_attempt_at: attemptAt, last_status: status };
    return refreshRowForError(cmd.site, existing, error, opts.profile);
  }
}

async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

export async function collectAuthStatus(options: AuthStatusOptions): Promise<AuthStatusRow[]> {
  const selectedSites = parseSiteFilter(options.sites);
  const mode: AuthStatusMode = options.full ? 'full' : 'quick';
  const concurrency = parsePositiveInt(options.concurrency, '--concurrency', mode === 'full' ? 3 : 8);
  const timeoutSeconds = parsePositiveInt(options.timeout, '--timeout', mode === 'full' ? 20 : 8);
  const only = String(options.only ?? 'all');
  if (!['all', 'logged-in', 'not-logged-in', 'unknown', 'error'].includes(only)) {
    throw new InvalidArgumentError('--only must be one of: all, logged-in, not-logged-in, unknown, error');
  }

  const commands = authWhoamiCommands().filter(cmd => !selectedSites || selectedSites.has(cmd.site));
  const probe = await createProbe(timeoutSeconds, options.profile, 'ephemeral');
  const run = mode === 'full' ? runFull : runQuick;
  const rows = await mapConcurrent(commands, concurrency, cmd => run(cmd, probe));

  const normalizedOnly = only.replace(/-/g, '_');
  return normalizedOnly === 'all'
    ? rows
    : rows.filter(row => row.status === normalizedOnly);
}

export async function collectAuthRefresh(options: AuthRefreshOptions): Promise<AuthRefreshRow[]> {
  const selectedSites = parseSiteFilter(options.sites);
  const concurrency = parsePositiveInt(options.concurrency, '--concurrency', 3);
  const timeoutSeconds = parsePositiveInt(options.timeout, '--timeout', 20);
  const statePath = options.statePath ?? defaultAuthRefreshStatePath();
  const now = options.now ?? new Date();
  const state = await loadAuthRefreshState(statePath);

  const commands = authWhoamiCommands().filter(cmd => !selectedSites || selectedSites.has(cmd.site));
  const probe = await createProbe(timeoutSeconds, options.profile, 'persistent');
  const opts = { ...probe, now, state, force: options.all === true };
  const rows = await mapConcurrent(commands, concurrency, cmd => runRefresh(cmd, opts));
  await saveAuthRefreshState(statePath, state);
  return rows;
}

export function registerAuthCommands(program: Command): Command {
  const auth = program
    .command('auth')
    .description('Inspect website login status');

  const status = auth
    .command('status')
    .description('Show login status for sites with auth adapters')
    .option('--site <sites>', 'Comma-separated site names to check, e.g. github,chatgpt')
    .option('--full', 'Run full per-site whoami probes instead of quick no-navigation checks', false)
    .option('--concurrency <n>', 'Maximum sites to check at once')
    .option('--timeout <seconds>', 'Per-site timeout in seconds')
    .addOption(new Option('--only <status>', 'Filter rows by status').choices(['all', 'logged-in', 'not-logged-in', 'unknown', 'error']).default('all'))
    .option('-f, --format <fmt>', OUTPUT_FORMAT_HELP, normalizeOutputFormat, 'json')
    .action(async (opts) => {
      const globals = typeof status.optsWithGlobals === 'function' ? status.optsWithGlobals() as Record<string, unknown> : {};
      const rows = await collectAuthStatus({
        sites: opts.site,
        full: opts.full === true,
        concurrency: opts.concurrency,
        timeout: opts.timeout,
        only: opts.only,
        profile: typeof globals.profile === 'string' && globals.profile.trim() ? globals.profile.trim() : undefined,
      });
      const fmt = typeof opts.format === 'string' ? opts.format : 'json';
      renderOutput(rows, {
        fmt,
        fmtExplicit: status.getOptionValueSource('format') === 'cli',
        columns: ['site', 'status', 'identity', 'checked', 'error'],
        title: 'opencli/auth status',
        source: opts.full ? 'full whoami probe' : 'quick auth check',
      });
    });

  const refresh = auth
    .command('refresh')
    .description('Touch logged-in site sessions to keep browser auth fresh')
    .option('--site <sites>', 'Comma-separated site names to refresh, e.g. github,claude')
    .option('--all', 'Ignore the 24h refresh throttle and force every selected site', false)
    .option('--concurrency <n>', 'Maximum sites to refresh at once')
    .option('--timeout <seconds>', 'Per-site timeout in seconds')
    .option('-f, --format <fmt>', OUTPUT_FORMAT_HELP, normalizeOutputFormat, 'json')
    .action(async (opts) => {
      const globals = typeof refresh.optsWithGlobals === 'function' ? refresh.optsWithGlobals() as Record<string, unknown> : {};
      const rows = await collectAuthRefresh({
        sites: opts.site,
        all: opts.all === true,
        concurrency: opts.concurrency,
        timeout: opts.timeout,
        profile: typeof globals.profile === 'string' && globals.profile.trim() ? globals.profile.trim() : undefined,
      });
      const fmt = typeof opts.format === 'string' ? opts.format : 'json';
      renderOutput(rows, {
        fmt,
        fmtExplicit: refresh.getOptionValueSource('format') === 'cli',
        columns: ['site', 'status', 'last_touched_at', 'next_refresh_at', 'error'],
        title: 'opencli/auth refresh',
        source: opts.all ? 'forced persistent touch' : 'persistent touch with 24h throttle',
      });
    });

  return auth;
}
