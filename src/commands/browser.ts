import { createHash } from 'node:crypto';
import { Command, InvalidArgumentError } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getOpenCliCacheDir } from '../config-paths.js';
import { runResolve } from '../browser/base-page.js';
import { withBrowserCommand } from '../browser/command-scope.js';
import { DEFAULT_BROWSER_CONNECT_TIMEOUT } from '../browser/config.js';
import { bindTab, BrowserCommandError, sendCommand, setDaemonCommandTimeoutSeconds, type DaemonLocatorSpec, type PageMeta } from '../browser/daemon-client.js';
import { fetchDaemonStatus, type DaemonSessionActivity } from '../browser/daemon-transport.js';
import { applySnapshotBudget } from '../browser/dom-snapshot.js';
import { COMPOUND_INFO_JS } from '../browser/compound.js';
import { buildExtractHtmlJs, runExtractFromHtml } from '../browser/extract.js';
import { buildFindJs, buildSemanticFindJs, buildSemanticLocatorWaitJs, isFindError, type FindError, type FindResult, type SemanticFindOptions } from '../browser/find.js';
import { buildHtmlTreeJs, type HtmlTreeResult } from '../browser/html-tree.js';
import {
  buildLocatorWaitAndResolveJs,
  type InternalLocatorHost,
  type LocatorInteractOp,
  type LocatorInteractPayload,
  type LocatorStep,
  type LocatorWaitState,
} from '../browser/locator.js';
import { DEFAULT_TTL_MS, findEntry, loadNetworkCache, saveNetworkCache, type CachedNetworkEntry } from '../browser/network-cache.js';
import { NETWORK_INTERCEPTOR_JS } from '../browser/network-interceptor.js';
import { assignKeys } from '../browser/network-key.js';
import { sanitizeCapturedRequest, sanitizeCapturedUrl, type SafeNetworkRequest } from '../browser/network-request.js';
import { profileRouteParams, resolveProfileSelection, type ProfileSelection } from '../browser/profile.js';
import { validatePasteFilePaths } from '../browser/paste-files.js';
import { DEFAULT_RUN_CODE_MAX_CHARS, runBrowserCode } from '../browser/run-code.js';
import { parseFilter, shapeMatchesFilter } from '../browser/shape-filter.js';
import { inferShape } from '../browser/shape.js';
import { TargetError, type TargetErrorCode } from '../browser/target-errors.js';
import { getAttributesResolvedJs, getTextResolvedJs, getValueResolvedJs, isAutocompleteResolvedJs, selectResolvedJs, type ResolveOptions, type TargetMatchLevel } from '../browser/target-resolver.js';
import { parseTargetInput, type LocatorSpec } from '../browser/target-syntax.js';
import { isUnsupportedBrowserAction } from '../browser/utils.js';
import { CliError, EXIT_CODES, getErrorMessage, TimeoutError } from '../errors.js';
import { installCommanderNamespaceStructuredHelp } from '../help.js';
import { log } from '../logger.js';
import { backendModule, checkBackendConflict, requireBrowserBridge } from '../browser/backend.js';
import type { BrowserWindowMode, IBrowserFactory } from '../runtime.js';
import type { BrowserDialogInfo, BrowserDownloadWaitResult, IPage, ScreenshotOptions, SnapshotOptions } from '../types.js';


import { emitHook, type HookContext } from '../hooks.js';
import { getSessionLeaseKey, parseSessionLeaseKey, type SessionLeaseHolder } from '../session-lease.js';
import { captureCommandOutput, type CommandOutputCapture, emitFailure, emitResult } from '../command-output.js';
const BROWSER_TAB_OPTION_DESCRIPTION = 'Target tab/page identity returned by "browser open", "browser tab new", or "browser tab list"';
const FOLLOW_POLL_MS = 1_000;

type BrowserNetworkItem = {
  url: string;
  method: string;
  status: number;
  size: number;
  ct: string;
  body: unknown;
  /** Full body size in chars before any capture-layer truncation. */
  bodyFullSize?: number;
  /** True when the capture layer had to cap the stored body to protect memory. */
  bodyTruncated?: boolean;
  /** Epoch milliseconds when the request was observed. */
  timestamp?: number;
  /** Sanitized request context captured by CDP. */
  request?: SafeNetworkRequest;
};

function parseDurationMs(raw: unknown, flagName: string): number | null | { error: string } {
  if (raw === undefined || raw === null || raw === '') return null;
  const str = String(raw).trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(str);
  if (!match) return { error: `--${flagName} must be a duration like 500ms, 30s, 2m, got "${str}"` };
  const value = Number.parseFloat(match[1]);
  const unit = match[2] ?? 'ms';
  const multiplier = unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1_000 : 1;
  return Math.round(value * multiplier);
}

function timestampFromRaw(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : Date.now();
}

function toIsoTimestamp(timestamp: unknown): string | undefined {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  return new Date(timestamp).toISOString();
}

interface ExtensionSessionEntry {
  session: string;
  surface: string;
  kind: string;
  ownership: string;
  lifecycle: string;
  windowRole: string | null;
  contextId: string;
  windowId: number;
  tabs: Array<{ page?: string; url?: string; title?: string; active: boolean }>;
  lastActivityAt: number | null;
  idleDeadlineAt: number | null;
}

function formatLeaseSummary(lease: SessionLeaseHolder | undefined) {
  if (!lease) return null;
  return {
    runId: lease.runId,
    command: lease.command,
    pid: lease.pid,
    startedAt: toIsoTimestamp(lease.startedAt) ?? null,
    lastSeenAt: toIsoTimestamp(lease.lastSeenAt) ?? null,
  };
}

function buildSessionList(opts: {
  extensionSessions: ExtensionSessionEntry[];
  sessionLeases?: Array<{ key: string } & SessionLeaseHolder>;
  sessionActivity?: DaemonSessionActivity[];
  fallbackContextId?: string;
  contextFilter?: string;
  surfaceFilter?: 'browser' | 'adapter';
}) {
  const leasesByKey = new Map((opts.sessionLeases ?? []).map((entry) => [entry.key, entry]));
  const activityByKey = new Map((opts.sessionActivity ?? []).map((entry) => [entry.key, entry]));
  const seenKeys = new Set<string>();

  const lookupByKeys = <T>(map: Map<string, T>, contextId: string, surface: string, session: string): { key: string; value?: T } => {
    const primary = getSessionLeaseKey(contextId, surface, session);
    if (map.has(primary)) return { key: primary, value: map.get(primary) };
    if (opts.fallbackContextId && opts.fallbackContextId !== contextId) {
      const secondary = getSessionLeaseKey(opts.fallbackContextId, surface, session);
      if (map.has(secondary)) return { key: secondary, value: map.get(secondary) };
    }
    return { key: primary, value: undefined };
  };

  const rows = opts.extensionSessions
    .filter((entry) => !opts.surfaceFilter || entry.surface === opts.surfaceFilter)
    .map((entry) => {
      const ctx = entry.contextId || opts.fallbackContextId || 'default';
      const leaseMatch = lookupByKeys(leasesByKey, ctx, entry.surface, entry.session);
      const activityMatch = lookupByKeys(activityByKey, ctx, entry.surface, entry.session);
      seenKeys.add(leaseMatch.key);
      seenKeys.add(activityMatch.key);
      const lease = leaseMatch.value;
      const activity = activityMatch.value;
      const latestActivityMs = Math.max(
        entry.lastActivityAt ?? 0,
        activity?.lastActivityAt ?? 0,
        lease?.lastSeenAt ?? 0,
      );
      return {
        session: entry.session,
        surface: entry.surface,
        kind: entry.kind,
        ownership: entry.ownership,
        lifecycle: entry.lifecycle,
        windowRole: entry.windowRole,
        contextId: entry.contextId,
        windowId: entry.windowId,
        tabs: entry.tabs,
        pid: lease?.pid ?? activity?.pid ?? null,
        inFlight: activity?.inFlight ?? false,
        lastCommand: activity?.command ?? lease?.command ?? null,
        lastActivityAt: latestActivityMs > 0 ? (toIsoTimestamp(latestActivityMs) ?? null) : null,
        idleDeadlineAt: toIsoTimestamp(entry.idleDeadlineAt) ?? null,
        activeLease: formatLeaseSummary(lease),
      };
    });

  for (const lease of opts.sessionLeases ?? []) {
    if (seenKeys.has(lease.key)) continue;
    const parsed = parseSessionLeaseKey(lease.key);
    if (!parsed) continue;
    if (opts.contextFilter && parsed.contextId !== opts.contextFilter) continue;
    if (opts.surfaceFilter && parsed.surface !== opts.surfaceFilter) continue;
    const activity = activityByKey.get(lease.key);
    const latestActivityMs = Math.max(activity?.lastActivityAt ?? 0, lease.lastSeenAt ?? 0);
    rows.push({
      session: parsed.session,
      surface: parsed.surface,
      kind: 'lease',
      ownership: 'unknown',
      lifecycle: 'daemon-lease',
      windowRole: null,
      contextId: parsed.contextId,
      windowId: -1,
      tabs: [],
      pid: lease.pid ?? activity?.pid ?? null,
      inFlight: activity?.inFlight ?? false,
      lastCommand: activity?.command ?? lease.command,
      lastActivityAt: latestActivityMs > 0 ? (toIsoTimestamp(latestActivityMs) ?? null) : null,
      idleDeadlineAt: null,
      activeLease: formatLeaseSummary(lease),
    });
  }

  rows.sort((a, b) => a.surface.localeCompare(b.surface) || a.session.localeCompare(b.session));
  return rows;
}

function filterByTimeWindow<T extends { timestamp?: number }>(items: T[], opts: { sinceMs?: number | null; untilMs?: number | null }, now: number = Date.now()): T[] {
  const sinceTs = opts.sinceMs != null ? now - opts.sinceMs : undefined;
  const untilTs = opts.untilMs != null ? now - opts.untilMs : undefined;
  return items.filter((item) => {
    const ts = item.timestamp ?? now;
    if (sinceTs !== undefined && ts < sinceTs) return false;
    if (untilTs !== undefined && ts > untilTs) return false;
    return true;
  });
}

export function selectFreshByTimestamp<T extends { timestamp?: unknown }>(
  items: T[],
  lastSeenTs: number,
): { fresh: T[]; lastSeenTs: number } {
  const fresh = items.filter((item) => Number(item.timestamp ?? 0) > lastSeenTs);
  const nextSeenTs = fresh.length > 0
    ? Math.max(lastSeenTs, ...fresh.map((item) => Number(item.timestamp ?? 0)).filter(Number.isFinite))
    : lastSeenTs;
  return { fresh, lastSeenTs: nextSeenTs };
}

async function captureNetworkItems(page: import('../types.js').IPage): Promise<BrowserNetworkItem[]> {
  if (page.readNetworkCapture) {
    const raw = await page.readNetworkCapture();
    if (Array.isArray(raw) && raw.length > 0) {
      return (raw as Array<Record<string, unknown>>).map((e) => {
        const preview = (e.responsePreview as string) ?? null;
        let body: unknown = null;
        if (preview) {
          try { body = JSON.parse(preview); } catch { body = preview; }
        }
        const fullSize = typeof e.responseBodyFullSize === 'number'
          ? (e.responseBodyFullSize as number)
          : (preview ? preview.length : 0);
        const truncated = e.responseBodyTruncated === true;
        const request = sanitizeCapturedRequest({
          headers: e.requestHeaders,
          bodyKind: e.requestBodyKind,
          bodyPreview: e.requestBodyPreview,
          bodyFullSize: e.requestBodyFullSize,
          bodyTruncated: e.requestBodyTruncated,
        });
        return {
          url: sanitizeCapturedUrl((e.url as string) || ''),
          method: (e.method as string) || 'GET',
          status: (e.responseStatus as number) || 0,
          size: fullSize,
          ct: (e.responseContentType as string) || '',
          body,
          bodyFullSize: fullSize,
          bodyTruncated: truncated,
          timestamp: timestampFromRaw(e.timestamp),
          ...(request ? { request } : {}),
        };
      });
    }
  }
  const raw = await page.evaluate(`(function(){ var out = window.__opencli_net || []; window.__opencli_net = []; return JSON.stringify(out); })()`) as string;
  try {
    const parsed = JSON.parse(raw) as BrowserNetworkItem[];
    return parsed.map((item) => ({
      ...item,
      url: sanitizeCapturedUrl(item.url),
      timestamp: timestampFromRaw(item.timestamp),
    }));
  } catch {
    if (process.env.OPENCLI_VERBOSE) log.warn(`[network] Failed to parse interceptor buffer: ${typeof raw === 'string' ? raw.slice(0, 200) : String(raw)}`);
    return [];
  }
}

/** Drop static-resource / telemetry noise so agents see only API-shaped traffic. */
function filterNetworkItems<T extends Pick<BrowserNetworkItem, 'url' | 'ct'>>(items: T[]): T[] {
  return items.filter((r) => {
    const ct = r.ct?.toLowerCase() ?? '';
    return (
      (ct.includes('json') || ct.includes('xml') || ct.includes('text/plain') || ct.includes('javascript') || ct.includes('text/x-component') || /\/rsc-action(?:\/|\?|$)/i.test(r.url)) &&
      !/\.(js|css|png|jpg|gif|svg|woff|ico|map)(\?|$)/i.test(r.url) &&
      !/analytics|tracking|telemetry|beacon|pixel|gtag|fbevents/i.test(r.url)
    );
  });
}

/** Exit codes by network error code — usage errors vs runtime failures. */
const NETWORK_ERROR_EXIT: Record<string, number> = {
  invalid_args: EXIT_CODES.USAGE_ERROR,
  invalid_filter: EXIT_CODES.USAGE_ERROR,
  invalid_max_body: EXIT_CODES.USAGE_ERROR,
};

/** Emit a structured error JSON so agents can branch on `error.code` without regex. */
function emitNetworkError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  emitFailure({ code, message, ...extra }, NETWORK_ERROR_EXIT[code] ?? EXIT_CODES.GENERIC_ERROR);
}

type BrowserTargetState = {
  defaultPage?: string;
  updatedAt: string;
};

type BrowserTabSummary = {
  page?: string;
};

function getBrowserCacheDir(): string {
  return getOpenCliCacheDir();
}

function getBrowserTargetStatePath(scope: string): string {
  const safeSession = scope.replace(/[^a-zA-Z0-9_-]+/g, '_');
  return path.join(getBrowserCacheDir(), 'browser-state', `${safeSession}.json`);
}

function loadBrowserTargetState(scope: string): BrowserTargetState | null {
  try {
    const raw = fs.readFileSync(getBrowserTargetStatePath(scope), 'utf-8');
    const parsed = JSON.parse(raw) as BrowserTargetState | null;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function saveBrowserTargetState(defaultPage: string | undefined, scope: string): void {
  const target = getBrowserTargetStatePath(scope);
  if (!defaultPage) {
    fs.rmSync(target, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ defaultPage, updatedAt: new Date().toISOString() }), 'utf-8');
}

function hasBrowserTabTarget(tabs: unknown[], targetPage: string): boolean {
  return tabs.some((tab) => {
    return typeof tab === 'object'
      && tab !== null
      && 'page' in tab
      && typeof (tab as BrowserTabSummary).page === 'string'
      && (tab as BrowserTabSummary).page === targetPage;
  });
}

async function resolveBrowserTargetInSession(
  page: import('../types.js').IPage,
  targetPage: string,
  opts: { scope: string; source: 'explicit' | 'saved' },
): Promise<string | undefined> {
  const candidate = targetPage.trim();
  if (!candidate) return undefined;

  let tabs: unknown[];
  try {
    tabs = await page.tabs();
  } catch (err) {
    if (opts.source === 'saved') {
      saveBrowserTargetState(undefined, opts.scope);
      return undefined;
    }
    throw new Error(
      `Target tab ${candidate} could not be validated in the current browser session. ` +
      'The Browser Bridge session may have restarted; re-run "opencli browser tab list" and choose a current target.',
      { cause: err },
    );
  }

  if (Array.isArray(tabs) && hasBrowserTabTarget(tabs, candidate)) {
    return candidate;
  }

  if (opts.source === 'saved') {
    saveBrowserTargetState(undefined, opts.scope);
    return undefined;
  }

  throw new Error(
    `Target tab ${candidate} is not part of the current browser session. ` +
    'The Browser Bridge session may have restarted; re-run "opencli browser tab list" and choose a current target.',
  );
}

function getBrowserScope(session: string, contextId?: string): string {
  const scope = contextId ? `${contextId}:${session}` : session;
  const backend = backendModule();
  return backend ? `external-${createHash('sha256').update(JSON.stringify([backend, scope])).digest('hex')}` : scope;
}

async function resolveStoredBrowserTarget(page: import('../types.js').IPage, scope: string): Promise<string | undefined> {
  const defaultPage = loadBrowserTargetState(scope)?.defaultPage?.trim();
  if (!defaultPage) return undefined;
  return resolveBrowserTargetInSession(page, defaultPage, { scope, source: 'saved' });
}

/** Create a browser page for browser commands. Uses a named browser session for continuity. */
async function getBrowserPage(
  bridge: IBrowserFactory,
  session: string,
  targetPage?: string,
  profileSelection?: ProfileSelection,
  opts: { windowMode?: BrowserWindowMode; skipStoredTarget?: boolean } = {},
): Promise<import('../types.js').IPage> {
  // Internal GC timeout for browser sessions. Not the per-command runtime timeout.
  const envTimeout = process.env.OPENCLI_BROWSER_IDLE_TIMEOUT;
  const idleTimeout = envTimeout ? parseInt(envTimeout, 10) : undefined;
  const page = await bridge.connect({
    timeout: DEFAULT_BROWSER_CONNECT_TIMEOUT,
    session,
    surface: 'browser',
    ...profileRouteParams(profileSelection),
    ...(idleTimeout && idleTimeout > 0 && { idleTimeout }),
    windowMode: opts.windowMode ?? getBrowserWindowMode(undefined, 'foreground'),
  });
  const targetScope = getBrowserScope(session, profileSelection?.contextId);
  if (opts.skipStoredTarget) return page;
  const resolvedTargetPage = targetPage
    ? await resolveBrowserTargetInSession(page, targetPage, { scope: targetScope, source: 'explicit' })
    : await resolveStoredBrowserTarget(page, targetScope);
  if (resolvedTargetPage) {
    if (!page.setActivePage) {
      throw new Error('This browser session does not support explicit tab targeting');
    }
    page.setActivePage(resolvedTargetPage);
  }
  return page;
}

function getBrowserWindowMode(command: Command | undefined, defaultMode: BrowserWindowMode): BrowserWindowMode {
  const optionRaw = getCommandOption(command, 'window');
  if (optionRaw !== undefined && optionRaw !== '') {
    if (optionRaw === 'foreground' || optionRaw === 'background') return optionRaw;
    throw new Error(`--window must be one of: foreground, background. Received: "${String(optionRaw)}"`);
  }
  const envRaw = process.env.OPENCLI_WINDOW;
  if (envRaw !== undefined && envRaw !== '') {
    if (envRaw === 'foreground' || envRaw === 'background') return envRaw;
    throw new Error(`OPENCLI_WINDOW must be one of: foreground, background. Received: "${envRaw}"`);
  }
  return defaultMode;
}

function addBrowserTabOption(command: Command): Command {
  return command.option('--tab <targetId>', BROWSER_TAB_OPTION_DESCRIPTION);
}

function getBrowserTargetId(command?: Command): string | undefined {
  if (!command) return undefined;
  const opts = command.optsWithGlobals ? command.optsWithGlobals() : command.opts();
  return typeof opts.tab === 'string' && opts.tab.trim() ? opts.tab.trim() : undefined;
}

function getCommandOption(command: Command | undefined, option: string): unknown {
  let current: Command | undefined = command;
  while (current) {
    const opts = current.opts();
    if (Object.prototype.hasOwnProperty.call(opts, option) && opts[option] !== undefined) return opts[option];
    current = current.parent as Command | undefined;
  }
  return undefined;
}

function getBrowserSession(command?: Command): string {
  const raw = getCommandOption(command, 'session');
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  throw Object.assign(new Error('Page commands require --session <name>.'), { code: 'usage_error' });
}

function getBrowserProfileSelection(command?: Command): ProfileSelection | undefined {
  const raw = getCommandOption(command, 'profile');
  return resolveProfileSelection(typeof raw === 'string' && raw.trim() ? raw.trim() : undefined);
}

function getPageSession(page: import('../types.js').IPage): string {
  const session = (page as unknown as { session?: unknown }).session;
  if (typeof session === 'string' && session.trim()) return session.trim();
  throw new Error('Browser page is missing a session');
}

function getPageScope(page: import('../types.js').IPage): string {
  // Scope is keyed by the SELECTED profile (explicit or preferred), matching
  // getBrowserPage's targetScope — reading only the explicit contextId would
  // save and look up the remembered tab under different keys whenever the
  // profile came from the config default.
  const { contextId, preferredContextId } = page as unknown as { contextId?: unknown; preferredContextId?: unknown };
  const selected = typeof contextId === 'string' && contextId.trim()
    ? contextId.trim()
    : (typeof preferredContextId === 'string' && preferredContextId.trim() ? preferredContextId.trim() : undefined);
  return getBrowserScope(getPageSession(page), selected);
}

type SnapshotSource = 'dom' | 'ax';

function snapshotMetricText(snapshot: unknown): string {
  return typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot, null, 2);
}

function snapshotMetrics(snapshot: unknown, elapsedMs: number): Record<string, unknown> {
  const text = snapshotMetricText(snapshot);
  const interactiveMatch = text.match(/^interactive:\s*(\d+)\s*$/m);
  return {
    ok: true,
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    lines: text ? text.split(/\r?\n/).length : 0,
    approx_tokens: Math.ceil(text.length / 4),
    refs: (text.match(/(^|\n)\s*\[\d+\]/g) ?? []).length,
    frame_sections: (text.match(/(^|\n)frame /g) ?? []).length,
    ...(interactiveMatch ? { interactive: Number(interactiveMatch[1]) } : {}),
    elapsed_ms: elapsedMs,
  };
}

async function snapshotSourceMetrics(page: IPage, source: SnapshotSource): Promise<Record<string, unknown>> {
  const started = Date.now();
  try {
    const snapshot = await page.snapshot({ viewportExpand: 2000, source });
    return snapshotMetrics(snapshot, Date.now() - started);
  } catch (err) {
    return {
      ok: false,
      elapsed_ms: Date.now() - started,
      error: {
        ...(err instanceof Error && 'code' in err ? { code: String((err as { code?: unknown }).code) } : {}),
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function resolveBrowserTabTarget(targetId?: string, opts?: { tab?: string } | Command): string | undefined {
  if (typeof targetId === 'string' && targetId.trim()) return targetId.trim();
  const tab = opts instanceof Command ? opts.opts().tab : opts?.tab;
  if (typeof tab === 'string' && tab.trim()) return tab.trim();
  return undefined;
}

function parsePositiveIntOption(val: string | undefined, label: string, fallback: number): number {
  if (val === undefined) return fallback;
  const parsed = parseInt(val, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    emitFailure(`[cli] Invalid ${label}="${val}", using default ${fallback}`);
    return fallback;
  }
  return parsed;
}

function parseScreenshotDim(val: string, label: string): number {
  if (!/^\d+$/.test(val)) {
    throw new InvalidArgumentError(`--${label} must be a positive integer (got "${val}")`);
  }
  const parsed = parseInt(val, 10);
  if (parsed <= 0) {
    throw new InvalidArgumentError(`--${label} must be a positive integer (got "${val}")`);
  }
  return parsed;
}


export function registerBrowserCommands(program: Command): Command {
  const browser = program.command('browser')
    .option('--session <name>', 'Page session (required for page commands)')
    .option('--window <mode>', 'Browser window mode: foreground or background')
    .description('Inspect pages, interact with elements, and manage Chrome resources');
  const originalBrowserDescription = browser.description();

  /**
   * Resolve a `<target>` (snapshot ref, Playwright selector, or CSS selector) via
   * the unified resolver (including cross-process `--source ax` ref recovery).
   */
  async function resolveRef(
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    ref: string,
    opts: ResolveOptions = {},
  ): Promise<{ matches_n: number; match_level: TargetMatchLevel }> {
    return runResolve(page, ref, opts);
  }

  /**
   * Parse `--nth <n>` flag, returning a 0-based index (or `-1` for last) or a usage error.
   */
  function parseNthFlag(raw: unknown, flag = '--nth'): number | null | { error: string } {
    if (raw === undefined || raw === null || raw === '') return null;
    const str = String(raw).trim();
    if (str === '-1') return -1;
    if (!/^\d+$/.test(str)) {
      return { error: `${flag} must be a non-negative integer (or -1 for last), got "${String(raw)}"` };
    }
    return Number.parseInt(str, 10);
  }

  function parseNonNegativeIntFlag(raw: unknown, flag: string): number | null | { error: string } {
    if (raw === undefined || raw === null || raw === '') return null;
    const str = String(raw).trim();
    if (!/^\d+$/.test(str)) {
      return { error: `${flag} must be a non-negative integer, got "${String(raw)}"` };
    }
    return Number.parseInt(str, 10);
  }

  function parsePositiveIntFlag(raw: unknown, flag: string): number | null | { error: string } {
    if (raw === undefined || raw === null || raw === '') return null;
    const str = String(raw).trim();
    if (!/^\d+$/.test(str) || Number.parseInt(str, 10) <= 0) {
      return { error: `${flag} must be a positive integer, got "${String(raw)}"` };
    }
    return Number.parseInt(str, 10);
  }

  function isJavaScriptDialogMessage(message: string): boolean {
    const normalized = message.toLowerCase();
    return normalized.includes('javascript dialog');
  }

  function emitJavaScriptDialogError(message: string): void {
    emitFailure({
      code: 'javascript_dialog_open',
      message,
      hint: 'Handle the modal first: opencli browser dialog accept (or dismiss). Use --prompt <text> for prompt dialogs.',
    });
  }

  function browserLifecycle<Args extends unknown[]>(action: (...args: Args) => Promise<unknown>) {
    return async (...args: Args) => {
      const command = args.at(-1) instanceof Command ? args.at(-1) as Command : undefined;
      const names: string[] = [];
      for (let node = command; node && node !== browser; node = node.parent ?? undefined) names.unshift(node.name());
      const hookArgs: Record<string, unknown> = { ...command?.optsWithGlobals() };
      command?.registeredArguments.forEach((argument, index) => {
        hookArgs[argument.name()] = command.processedArgs[index];
      });
      const context: HookContext = { command: ['browser', ...names].join('/'), args: hookArgs, startedAt: Date.now() };
      const output: CommandOutputCapture = {};
      await emitHook('onBeforeExecute', context);
      try {
        await captureCommandOutput(output, async () => {
          try {
            checkBackendConflict();
          } catch (error) {
            return emitFailure(error);
          }
          if (process.env.OPENCLI_CDP_ENDPOINT) {
            return emitFailure(new CliError(
              'cdp_endpoint_unsupported',
              'The browser command group requires Browser Bridge and cannot target OPENCLI_CDP_ENDPOINT.',
              'Use a site command for direct CDP, or unset OPENCLI_CDP_ENDPOINT to explicitly use the extension browser.',
              EXIT_CODES.CONFIG_ERROR,
            ));
          }
          return withBrowserCommand(() => action(...args));
        });
      } catch (error) {
        context.error = error;
        throw error;
      } finally {
        context.error ??= output.error;
        context.finishedAt = Date.now();
        await emitHook('onAfterExecute', context, output.result);
      }
    };
  }

  /** Wrap browser actions with error handling and optional --json output */
  function browserAction<Args extends unknown[]>(fn: (page: Awaited<ReturnType<typeof getBrowserPage>>, ...args: Args) => Promise<unknown>) {
    return browserLifecycle(async (...args: Args) => {
      let bridge: IBrowserFactory | undefined;
      try {
        const command = args.at(-1) instanceof Command ? args.at(-1) as Command : undefined;
        const fresh = command?.getOptionValue('fresh') === true;
        if (fresh && getCommandOption(command, 'tab') !== undefined) {
          return emitFailure({ code: 'invalid_args', message: 'Cannot combine --fresh with --tab.' }, EXIT_CODES.USAGE_ERROR);
        }
        const targetPage = getBrowserTargetId(command);
        const session = getBrowserSession(command);
        for (const [optKey, flagLabel] of [['nth', '--nth'], ['fromNth', '--from-nth'], ['toNth', '--to-nth']] as const) {
          const rawNth = command?.getOptionValue(optKey);
          if (rawNth !== undefined) {
            const parsedNth = parseNthFlag(rawNth, flagLabel);
            if (parsedNth && typeof parsedNth === 'object' && 'error' in parsedNth) {
              return emitFailure({ code: 'usage_error', message: parsedNth.error }, EXIT_CODES.USAGE_ERROR);
            }
          }
        }
        const profileSelection = getBrowserProfileSelection(command);
        const windowMode = getBrowserWindowMode(command, 'foreground');
        const { resolveBrowserFactory } = await import('../runtime.js');
        const Factory = await resolveBrowserFactory();
        bridge = new Factory();
        const skipStoredTarget = fresh || command?.name() === 'finish';
        const page = await getBrowserPage(bridge, session, targetPage, profileSelection, { windowMode, skipStoredTarget });
        await fn(page, ...args);
      } catch (err) {
        if (isJavaScriptDialogMessage(getErrorMessage(err))) emitJavaScriptDialogError(getErrorMessage(err));
        else emitFailure(err);
      } finally {
        // Disconnect this client without releasing the named session.
        await bridge?.close().catch(() => {});
      }
    });
  }

  type BrowserSessionCommandContext = {
    session: string;
    contextId?: string;
    command?: Command;
    opts: Record<string, unknown>;
  };

  function browserSessionCommandAction(
    fn: (ctx: BrowserSessionCommandContext) => Promise<void>,
    validate?: (command?: Command) => boolean,
  ) {
    return browserLifecycle(async (optsOrCommand: unknown, maybeCommand?: Command) => {
      const command = optsOrCommand instanceof Command ? optsOrCommand : maybeCommand;
      const opts = (optsOrCommand instanceof Command || !optsOrCommand || typeof optsOrCommand !== 'object')
        ? {}
        : optsOrCommand as Record<string, unknown>;
      try {
        const session = getBrowserSession(command);
        if (validate && !validate(command)) return;
        const profileSelection = getBrowserProfileSelection(command);
        const contextId = profileSelection?.contextId;
        requireBrowserBridge('Tab binding');
        const { BrowserBridge } = await import('../browser/index.js');
        const bridge = new BrowserBridge();
        await bridge.connect({ timeout: DEFAULT_BROWSER_CONNECT_TIMEOUT, session, surface: 'browser', ...profileRouteParams(profileSelection) });
        await fn({ session, contextId, command, opts });
      } catch (err) { emitFailure(err); }
    });
  }

  browser.command('bind')
    .description('Bind the current Chrome tab/window (or a named tab by --page / --tab-id / --url without focusing it) to the browser session named by <session>')
    .option('--page <targetId>', 'Bind a specific tab by targetId without focusing it')
    .option('--tab-id <id>', 'Bind a specific tab by numeric Chrome tab ID without focusing it')
    .option('--url <url>', 'Bind the unique debuggable tab at this exact URL without focusing it')
    .action(browserSessionCommandAction(
      async ({ session, contextId, opts }) => {
        const page = typeof opts.page === 'string' && opts.page.trim() ? opts.page.trim() : undefined;
        const bindTabId = opts.tabId !== undefined ? Number.parseInt(String(opts.tabId).trim(), 10) : undefined;
        const url = typeof opts.url === 'string' && opts.url.trim() ? opts.url.trim() : undefined;
        const data = await bindTab(session, {
          ...(contextId && { contextId }),
          ...(page && { page }),
          ...(bindTabId !== undefined && { bindTabId }),
          ...(url && { url }),
        });
        saveBrowserTargetState(undefined, getBrowserScope(session, contextId));
        emitResult({ session, ...((data && typeof data === 'object') ? data as Record<string, unknown> : { data }) });
      },
      (command) => {
        const opts = command?.opts() as { page?: string; tabId?: string; url?: string } | undefined;
        if (opts?.page !== undefined && opts?.tabId !== undefined) {
          emitFailure({
            code: 'usage_error',
            message: 'Pass either --page <targetId> or --tab-id <chromeTabId>, not both.',
          }, EXIT_CODES.USAGE_ERROR);
          return false;
        }
        if (opts?.page !== undefined && !String(opts.page).trim()) {
          emitFailure({
            code: 'usage_error',
            message: '--page must be a non-empty targetId.',
          }, EXIT_CODES.USAGE_ERROR);
          return false;
        }
        if (opts?.tabId !== undefined) {
          const parsed = parsePositiveIntFlag(opts.tabId, '--tab-id');
          if (parsed && typeof parsed === 'object' && 'error' in parsed) {
            emitFailure({
              code: 'usage_error',
              message: parsed.error,
              hint: 'Pass a numeric Chrome tab ID from `opencli browser chrome call tabs.query \'[{}]\'`, or use `--page <targetId>`.',
            }, EXIT_CODES.USAGE_ERROR);
            return false;
          }
        }
        if (opts?.url !== undefined && !String(opts.url).trim()) {
          emitFailure({
            code: 'usage_error',
            message: '--url must be a non-empty URL.',
          }, EXIT_CODES.USAGE_ERROR);
          return false;
        }
        return true;
      },
    ));

  browser.command('unbind')
    .description('Detach the bound browser session named by <session> without closing the user tab/window')
    .action(browserSessionCommandAction(async ({ session, contextId }) => {
      await sendCommand('close-window', { session, surface: 'browser', ...(contextId && { contextId }) });
      saveBrowserTargetState(undefined, getBrowserScope(session, contextId));
      emitResult({ unbound: true, session });
    }));

  const browserSession = browser
    .command('session')
    .description('Inspect active automation sessions, bound tabs, and process holders');

  browserSession.command('list')
    .description('List active automation sessions, bound tabs, and active daemon leases')
    .option('--surface <surface>', 'Filter by surface: browser or adapter')
    .action(browserLifecycle(async (opts: { surface?: string }, command: Command) => {
      try {
        requireBrowserBridge('Session listing');
        const rawSurface = opts.surface?.trim();
        if (rawSurface && rawSurface !== 'browser' && rawSurface !== 'adapter') {
          emitFailure({
            code: 'invalid_surface',
            message: `--surface must be "browser" or "adapter", got "${rawSurface}"`,
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const surfaceFilter = rawSurface as ('browser' | 'adapter') | undefined;
        const profileSelection = getBrowserProfileSelection(command);
        const route = profileRouteParams(profileSelection);
        const status = await fetchDaemonStatus(route);
        if (!status) {
          emitResult({
            daemonRunning: false,
            extensionConnected: false,
            ...(profileSelection?.contextId ? { contextId: profileSelection.contextId } : {}),
            ...(surfaceFilter ? { surface: surfaceFilter } : {}),
            sessions: [],
          });
          return;
        }

        let extensionSessions: ExtensionSessionEntry[] = [];
        let extensionSessionsSupported = true;
        let extensionHint: string | undefined;
        if (status.extensionConnected && !status.profileRequired && !status.profileDisconnected) {
          try {
            const data = await sendCommand('sessions', route) as { sessions?: ExtensionSessionEntry[] } | undefined;
            if (Array.isArray(data?.sessions)) extensionSessions = data.sessions;
          } catch (err) {
            const code = err instanceof BrowserCommandError ? err.code : undefined;
            const message = err instanceof Error ? err.message : String(err);
            if (code === 'session_required' || /session is required|unknown action/i.test(message)) {
              extensionSessionsSupported = false;
              extensionHint = 'Browser Bridge extension does not support live session listing yet; showing daemon-tracked leases only. Update the extension for tab-level session details.';
            } else {
              throw err;
            }
          }
        }

        const sessions = buildSessionList({
          extensionSessions,
          sessionLeases: status.sessionLeases,
          sessionActivity: status.sessionActivity,
          fallbackContextId: status.contextId,
          contextFilter: route.contextId ?? status.contextId,
          surfaceFilter,
        });

        emitResult({
          daemonRunning: true,
          extensionConnected: status.extensionConnected,
          ...(!extensionSessionsSupported ? { extensionSessionsSupported: false, hint: extensionHint } : {}),
          ...(status.contextId ?? profileSelection?.contextId ? { contextId: status.contextId ?? profileSelection?.contextId } : {}),
          ...(status.profileRequired ? { profileRequired: true } : {}),
          ...(status.profileDisconnected ? { profileDisconnected: true } : {}),
          ...(surfaceFilter ? { surface: surfaceFilter } : {}),
          sessions,
        });
      } catch (err) {
        emitFailure(err);
      }
    }));

  // ── Semantic locator, selector unification, & atomic `locatorInteract` helpers ──

  const SEMANTIC_STRING_KEYS = ['role', 'name', 'label', 'text', 'placeholder', 'alt', 'title', 'testid'] as const;

  const addSemanticLocatorOptions = (cmd: Command): Command => cmd
    .option('--role <role>', 'Semantic role (button, link, textbox, option, dialog, etc.)')
    .option('--name <text>', 'Accessible name (aria-label, label, alt, placeholder, or visible text)')
    .option('--exact', 'Require exact match for semantic text/name/label/placeholder/alt/title')
    .option('--label <text>', 'Associated label text')
    .option('--text <text>', 'Visible text')
    .option('--placeholder <text>', 'Input placeholder text')
    .option('--alt <text>', 'Image/element alt text')
    .option('--title <text>', 'Element title attribute')
    .option('--testid <id>', 'data-testid / data-test / test-id');

  const addPrefixedSemanticLocatorOptions = (cmd: Command, prefix: string): Command => cmd
    .option(`--${prefix}-role <role>`, `${prefix} semantic role`)
    .option(`--${prefix}-name <text>`, `${prefix} accessible name`)
    .option(`--${prefix}-exact`, `${prefix} require exact match`)
    .option(`--${prefix}-label <text>`, `${prefix} associated label`)
    .option(`--${prefix}-text <text>`, `${prefix} visible text`)
    .option(`--${prefix}-placeholder <text>`, `${prefix} input placeholder`)
    .option(`--${prefix}-alt <text>`, `${prefix} image/element alt text`)
    .option(`--${prefix}-title <text>`, `${prefix} element title attribute`)
    .option(`--${prefix}-testid <id>`, `${prefix} data-testid / data-test / test-id`);

  const hasLoneExactOption = (opts: Record<string, unknown>, prefix?: string): boolean => {
    const exactVal = prefix ? opts[`${prefix}Exact`] : opts.exact;
    if (exactVal !== true) return false;
    for (const key of SEMANTIC_STRING_KEYS) {
      const optKey = prefix ? `${prefix}${key[0].toUpperCase()}${key.slice(1)}` : key;
      const value = opts[optKey];
      if (typeof value === 'string' && value.trim()) return false;
    }
    return true;
  };

  const semanticLocatorFromOptions = (opts: Record<string, unknown>): SemanticFindOptions | null => {
    const locator: SemanticFindOptions = {};
    for (const key of SEMANTIC_STRING_KEYS) {
      const value = opts[key];
      if (typeof value === 'string' && value.trim()) locator[key] = value.trim();
    }
    if (Object.keys(locator).length === 0) return null;
    if (opts.exact === true) locator.exact = true;
    return locator;
  };

  const prefixedSemanticLocatorFromOptions = (opts: Record<string, unknown>, prefix: string): SemanticFindOptions | null => {
    const locator: SemanticFindOptions = {};
    for (const key of SEMANTIC_STRING_KEYS) {
      const optKey = `${prefix}${key[0].toUpperCase()}${key.slice(1)}`;
      const value = opts[optKey];
      if (typeof value === 'string' && value.trim()) locator[key] = value.trim();
    }
    if (Object.keys(locator).length === 0) return null;
    if (opts[`${prefix}Exact`] === true) locator.exact = true;
    return locator;
  };

  function resolveSelectorInput(
    positionalTarget: unknown,
    opts: { selector?: unknown; css?: unknown },
  ): { selector: string | null } | { error: { code: string; message: string } } {
    const pos = typeof positionalTarget === 'string' && positionalTarget.trim() ? positionalTarget.trim() : null;
    const sel = typeof opts.selector === 'string' && opts.selector.trim() ? opts.selector.trim() : null;
    const css = typeof opts.css === 'string' && opts.css.trim() ? opts.css.trim() : null;

    if (opts.selector !== undefined && String(opts.selector).trim() === '') {
      return { error: { code: 'usage_error', message: '--selector must be a non-empty selector string.' } };
    }
    if (opts.css !== undefined && String(opts.css).trim() === '') {
      return { error: { code: 'usage_error', message: '--css must be a non-empty selector string.' } };
    }

    const provided = [pos, sel, css].filter((v): v is string => v !== null);
    if (provided.length > 1) {
      return {
        error: {
          code: 'usage_error',
          message: 'Pass only one of positional [target], --selector <sel>, or --css <sel>.',
        },
      };
    }
    return { selector: provided[0] ?? null };
  }

  /**
   * Convert single-engine semantic flags into a canonical Playwright selector string
   * (used by `state`/`snapshot` so both `--source dom` and `--source ax` scope subtrees
   * without an extra evaluation round-trip). Returns `null` for multi-field combinations
   * that require `semanticTargetFromLocator` DOM evaluation.
   */
  function trySerializeSemanticToPlaywrightSelector(locator: SemanticFindOptions): string | null {
    const keys = SEMANTIC_STRING_KEYS.filter((k) => locator[k] !== undefined);
    let base: string | null = null;
    if (locator.role && keys.every((k) => k === 'role' || k === 'name')) {
      base = `role=${locator.role}`;
      if (locator.name !== undefined) base += `[name=${JSON.stringify(locator.name)}]`;
      if (locator.exact) base += '[exact]';
    } else if (keys.length === 1) {
      const k = keys[0];
      const val = locator[k]!;
      if (k === 'text') {
        base = locator.exact ? `text=${JSON.stringify(val)}` : `internal:text=${JSON.stringify(val)}i`;
      } else if (k === 'testid') {
        base = locator.exact ? `testid=${JSON.stringify(val)}` : `testid=${JSON.stringify(val)}i`;
      } else if (k === 'label' || k === 'placeholder' || k === 'alt' || k === 'title') {
        base = locator.exact ? `${k}=${JSON.stringify(val)}s` : `${k}=${JSON.stringify(val)}`;
      }
    }
    if (!base) return null;
    if (locator.nth !== undefined) return `${base} >> nth=${locator.nth}`;
    return base;
  }

  interface BrowserActionChanges {
    url: string;
    title: string;
    navigated: boolean;
    dialog: { type: string; open: boolean; message?: string } | null;
  }

  async function captureBeforeUrl(page: IPage): Promise<string | undefined> {
    if (typeof page.url === 'function') {
      const sync = page.url();
      if (sync) return sync;
    }
    const hasRichLifecycle = typeof (page as IPage & InternalLocatorHost).locatorInteract === 'function'
      || typeof page.handleDialog === 'function'
      || typeof page.title === 'function';
    if (hasRichLifecycle && typeof page.getCurrentUrl === 'function') {
      if (typeof page.handleDialog === 'function') {
        const dlg = await page.handleDialog('status').catch(() => null);
        if (dlg?.open) return dlg.dialog?.url || undefined;
      }
      const live = await page.getCurrentUrl().catch(() => null);
      if (typeof live === 'string' && live) return live;
    }
    return undefined;
  }

  async function resolveActionChanges(
    page: IPage,
    beforeUrl: string | undefined,
    pageMeta?: PageMeta,
  ): Promise<BrowserActionChanges | undefined> {
    if (pageMeta && typeof pageMeta === 'object') {
      const afterUrl = typeof pageMeta.url === 'string' ? pageMeta.url : (page.url?.() || beforeUrl || '');
      const afterTitle = typeof pageMeta.title === 'string' ? pageMeta.title : '';
      const dialog = pageMeta.dialog
        ? {
            type: pageMeta.dialog.type,
            open: true,
            ...(pageMeta.dialog.message ? { message: pageMeta.dialog.message } : {}),
          }
        : null;
      return {
        url: afterUrl,
        title: afterTitle,
        navigated: Boolean(beforeUrl && afterUrl && afterUrl !== beforeUrl),
        dialog,
      };
    }

    const hasLiveMeta = typeof page.getCurrentUrl === 'function'
      && (typeof page.title === 'function' || typeof page.handleDialog === 'function');
    if (!hasLiveMeta) return undefined;

    let dialog: BrowserActionChanges['dialog'] = null;
    if (typeof page.handleDialog === 'function') {
      const dlg = await page.handleDialog('status').catch(() => null);
      if (dlg?.open && dlg.dialog) {
        dialog = {
          type: dlg.dialog.type,
          open: true,
          ...(dlg.dialog.message ? { message: dlg.dialog.message } : {}),
        };
      }
    }
    if (dialog?.open) {
      const afterUrl = page.url?.() || beforeUrl || '';
      return {
        url: afterUrl,
        title: '',
        navigated: Boolean(beforeUrl && afterUrl && afterUrl !== beforeUrl),
        dialog,
      };
    }
    const liveUrl = await page.getCurrentUrl!().catch(() => null);
    const afterUrl = typeof liveUrl === 'string' ? liveUrl : (page.url?.() || beforeUrl || '');
    const afterTitle = typeof page.title === 'function' ? await page.title().catch(() => '') : '';
    return {
      url: afterUrl,
      title: afterTitle,
      navigated: Boolean(beforeUrl && afterUrl && afterUrl !== beforeUrl),
      dialog,
    };
  }

  const INTERACT_TARGET_ERROR_CODES = new Set<string>([
    'not_found',
    'stale_ref',
    'invalid_selector',
    'selector_not_found',
    'selector_ambiguous',
    'selector_nth_out_of_range',
    'semantic_not_found',
    'semantic_ambiguous',
    'locator_timeout',
    'not_editable',
    'not_checkable',
    'not_file_input',
  ]);

  function normalizeInteractError(err: unknown, forSelect = false): unknown {
    if (err instanceof TargetError || err instanceof CliError) return err;
    if (err instanceof BrowserCommandError && err.code) {
      if (err.code === 'native_input_hidden') {
        return new CliError(
          'COMMAND_EXEC',
          err.message || 'Native input requires a visible browser page; input was not dispatched.',
          err.hint ?? 'Select the target tab and restore/uncover its browser window, then retry.',
        );
      }
      if (forSelect && err.code === 'not_selectable' && /not a <select>/i.test(err.message)) {
        return new CliError('not_a_select', err.message, err.hint);
      }
      if (INTERACT_TARGET_ERROR_CODES.has(err.code)) {
        return new TargetError({
          code: err.code as TargetErrorCode,
          message: err.message,
          hint: err.hint ?? 'Inspect the page with `opencli browser snapshot` or adjust the locator.',
        });
      }
      return new CliError(err.code, err.message, err.hint);
    }
    return err;
  }

  function unconfirmedCliInteract(verb: string): CliError {
    return new CliError(
      'command_result_unknown',
      `The browser did not confirm the locator ${verb}.`,
      'Inspect the page before retrying.',
    );
  }

  function stepCanUseExtensionInteract(step: LocatorSpec, page: IPage, isFirst: boolean): boolean {
    const host = page as IPage & InternalLocatorHost;
    if (
      step.level !== undefined
      || step.checked !== undefined
      || step.disabled !== undefined
      || step.expanded !== undefined
      || step.selected !== undefined
      || step.pressed !== undefined
    ) {
      return false;
    }
    if (
      step.labelRegex
      || step.placeholderRegex
      || step.altRegex
      || step.titleRegex
      || step.testidRegex
      || step.hasTextRegex
      || step.hasNotTextRegex
    ) {
      return false;
    }
    if ((step.caseSensitive === true && !step.exact) || (step.caseSensitive === false && step.exact === true)) {
      return false;
    }
    if (step.refSource === 'ax') return false;
    if (step.ref && host.hasInMemoryAxRef?.(step.ref)) return false;
    if (
      isFirst
      && !step.css
      && !step.role
      && !step.name
      && !step.nameRegex
      && !step.label
      && !step.text
      && !step.textRegex
      && !step.testid
      && !step.placeholder
      && !step.alt
      && !step.title
      && !step.ref
    ) {
      return false;
    }
    return true;
  }

  function locatorStepToDaemonRecord(step: LocatorSpec): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (step.css !== undefined) out.css = step.css;
    if (step.role !== undefined) out.role = step.role;
    if (step.name !== undefined) out.name = step.name;
    if (step.nameRegex !== undefined) out.nameRegex = step.nameRegex;
    if (step.label !== undefined) out.label = step.label;
    if (step.text !== undefined) out.text = step.text;
    if (step.textRegex !== undefined) out.textRegex = step.textRegex;
    if (step.placeholder !== undefined) out.placeholder = step.placeholder;
    if (step.alt !== undefined) out.alt = step.alt;
    if (step.title !== undefined) out.title = step.title;
    if (step.testid !== undefined) out.testid = step.testid;
    if (step.exact !== undefined) out.exact = step.exact;
    if (step.nth !== undefined) out.nth = step.nth;
    if (step.ref !== undefined) out.ref = step.ref;
    if (step.hasText !== undefined) out.hasText = step.hasText;
    if (step.hasNotText !== undefined) out.hasNotText = step.hasNotText;
    return out;
  }

  function buildDaemonLocatorForCliTarget(
    page: IPage,
    explicitTarget: string,
    semantic: SemanticFindOptions | null,
    nth: number | null,
    allowPlainCss = false,
  ): { spec: DaemonLocatorSpec; maybeAxRef?: string } | null {
    const host = page as IPage & InternalLocatorHost;
    if (typeof host.locatorInteract !== 'function') return null;

    if (semantic) {
      const merged: SemanticFindOptions = nth !== null ? { ...semantic, nth } : semantic;
      const clean = Object.fromEntries(
        Object.entries(merged).filter(([, v]) => v !== undefined && v !== ''),
      ) as DaemonLocatorSpec;
      return { spec: clean };
    }

    if (!explicitTarget) return null;
    const parsed = parseTargetInput(explicitTarget);
    if (parsed.kind === 'ref') {
      if (parsed.source === 'ax' || host.hasInMemoryAxRef?.(parsed.ref)) return null;
      return {
        spec: { ref: parsed.ref, ...(nth !== null ? { nth } : {}) },
        maybeAxRef: parsed.ref,
      };
    }
    if (parsed.kind === 'locator') {
      const rawChain = Array.isArray(parsed.locator.chain) && parsed.locator.chain.length > 0
        ? parsed.locator.chain.map((s) => ({ ...s }))
        : [{ ...parsed.locator }];
      for (let i = 0; i < rawChain.length; i++) {
        if (!stepCanUseExtensionInteract(rawChain[i], page, i === 0)) return null;
      }
      if (nth !== null) {
        const last = rawChain[rawChain.length - 1];
        if (last.nth === undefined) last.nth = nth;
        else rawChain.push({ nth });
      }
      if (rawChain.length === 1) {
        return { spec: locatorStepToDaemonRecord(rawChain[0]) as DaemonLocatorSpec };
      }
      return { spec: { chain: rawChain.map(locatorStepToDaemonRecord) } };
    }
    if (allowPlainCss && parsed.kind === 'css') {
      return { spec: { css: parsed.selector, ...(nth !== null ? { nth } : {}) } };
    }
    return null;
  }

  async function tryAtomicLocatorInteract(
    page: IPage,
    op: LocatorInteractOp,
    targetCandidate: { spec: DaemonLocatorSpec; maybeAxRef?: string } | null,
    payload: LocatorInteractPayload = {},
    opts: { forSelect?: boolean } = {},
  ): Promise<{ handled: true; data: Record<string, unknown>; pageMeta?: PageMeta } | { handled: false }> {
    if (!targetCandidate) return { handled: false };
    const host = page as IPage & InternalLocatorHost;
    if (typeof host.locatorInteract !== 'function') return { handled: false };
    try {
      const res = await host.locatorInteract(op, targetCandidate.spec, payload);
      return {
        handled: true,
        data: (res.data && typeof res.data === 'object' ? res.data : {}) as Record<string, unknown>,
        ...(res.pageMeta !== undefined ? { pageMeta: res.pageMeta } : {}),
      };
    } catch (err) {
      if (isUnsupportedBrowserAction(err, 'interact')) return { handled: false };
      if (
        targetCandidate.maybeAxRef
        && err instanceof BrowserCommandError
        && err.code === 'not_found'
        && await host.hasOrLoadAxRef?.(targetCandidate.maybeAxRef)
      ) {
        return { handled: false };
      }
      throw normalizeInteractError(err, opts.forSelect === true);
    }
  }

  const registerFinishCommand = (parent: Command, description: string): Command =>
    parent.command('finish')
      .option('--handoff', 'Detach debugger, ungroup from OpenCLI Browser, and leave deliverable tabs open for the user')
      .option('--close', 'Close owned automation tabs (default when --handoff is not set)')
      .option('--keep <page...>', 'Target page IDs (from browser tab list) to hand off and keep open when closing owned tabs')
      .description(description)
      .action(browserAction(async (page, opts: { handoff?: boolean; close?: boolean; keep?: string[] } = {}) => {
        if (opts.handoff && opts.close) {
          emitFailure({
            code: 'usage_error',
            message: 'Cannot combine --handoff with --close.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const keepPages = Array.isArray(opts.keep)
          ? opts.keep.flatMap((entry) => String(entry).split(',').map((s) => s.trim()).filter(Boolean))
          : [];
        if (opts.handoff && keepPages.length > 0) {
          emitFailure({
            code: 'usage_error',
            message: '--keep can only be combined with --close (--handoff already keeps all session tabs open).',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        if (typeof page.finishSession !== 'function') {
          throw new CliError(
            'unsupported_operation',
            'This browser session does not support session finish/handoff.',
            'Update Browser Bridge and retry.',
          );
        }
        const mode: 'close' | 'handoff' = opts.handoff ? 'handoff' : 'close';
        const result = await page.finishSession({
          mode,
          ...(keepPages.length > 0 ? { keepPages } : {}),
        });
        try {
          saveBrowserTargetState(undefined, getPageScope(page));
        } catch {
          // Page mock without session string does not persist target state.
        }
        emitResult(result);
      }));

  const browserTab = browser
    .command('tab')
    .description('Tab management — list, create, and close tabs in the browser session');

  browserTab.command('list')
    .description('List tabs in the browser session with target IDs')
    .action(browserAction(async (page) => {
      const tabs = await page.tabs();
      emitResult(tabs);
    }));

  browserTab.command('new')
    .argument('[url]', 'Optional URL to open in the new tab')
    .description('Create a new tab and print its target ID')
    .action(browserAction(async (page, url?: string) => {
      if (!page.newTab) {
        throw new Error('This browser session does not support creating tabs');
      }
      const createdPage = await page.newTab(url);
      emitResult({
        page: createdPage,
        url: url ?? null,
      });
    }));

  addBrowserTabOption(browserTab.command('select')
    .argument('[targetId]', 'Target tab/page identity returned by "browser open", "browser tab new", or "browser tab list"')
    .description('Select a tab by target ID and make it the default browser tab'))
    .action(browserAction(async (page, targetId?: string, opts?: { tab?: string } | Command) => {
      const resolvedTarget = resolveBrowserTabTarget(targetId, opts);
      if (!resolvedTarget) {
        throw new Error('Target tab required. Pass it as an argument or --tab <targetId>.');
      }
      await page.selectTab(resolvedTarget);
      saveBrowserTargetState(resolvedTarget, getPageScope(page));
      emitResult({ selected: resolvedTarget });
    }));

  addBrowserTabOption(browserTab.command('close')
    .argument('[targetId]', 'Target tab/page identity returned by "browser open", "browser tab new", or "browser tab list"')
    .description('Close a tab by target ID'))
    .action(browserAction(async (page, targetId?: string, opts?: { tab?: string } | Command) => {
      const resolvedTarget = resolveBrowserTabTarget(targetId, opts);
      if (!page.closeTab) {
        throw new Error('This browser session does not support closing tabs');
      }
      if (!resolvedTarget) {
        throw new Error('Target tab required. Pass it as an argument or --tab <targetId>.');
      }
      const validatedTarget = await resolveBrowserTargetInSession(page, resolvedTarget, {
        scope: getPageScope(page),
        source: 'explicit',
      });
      if (!validatedTarget) {
        throw new Error(`Target tab ${resolvedTarget} is not part of the current browser session.`);
      }
      await page.closeTab(validatedTarget);
      const scope = getPageScope(page);
      if (loadBrowserTargetState(scope)?.defaultPage === validatedTarget) {
        saveBrowserTargetState(undefined, scope);
      }
      emitResult({ closed: validatedTarget });
    }));

  registerFinishCommand(browserTab, 'Complete the browser session: close scratch tabs or --handoff deliverable tabs');

  // ── Navigation ──

  addBrowserTabOption(
    browser.command('open')
      .alias('goto')
      .argument('<url>')
      .option('--fresh', 'Create a new automation tab instead of reusing an existing one')
      .description('Open URL in the browser session'),
  )
    .action(browserAction(async (page, url, opts: { fresh?: boolean } = {}) => {
      if (opts.fresh) {
        if (!/^https?:\/\//.test(url) || !URL.canParse(url)) {
          return emitFailure({ code: 'invalid_args', message: 'Expected an absolute HTTP or HTTPS URL for --fresh.' }, EXIT_CODES.USAGE_ERROR);
        }
        if (!page.newTab || !page.setActivePage) {
          throw new CliError('unsupported_operation', 'This browser session does not support opening a fresh tab.', 'Update Browser Bridge and retry.');
        }
        const freshPage = await page.newTab(undefined, { fresh: true });
        if (!freshPage) {
          throw new CliError('missing_page_id', 'The new tab has no page identity.', 'Inspect browser tab list before opening another tab.');
        }
        page.setActivePage(freshPage);
      }
      // Start session-level capture before navigation (catches initial requests)
      const hasSessionCapture = await page.startNetworkCapture?.() ?? false;
      await (opts.fresh ? page.goto(url, { allowStaleRetry: false }) : page.goto(url));
      await page.wait(2);
      // Fallback: inject JS interceptor when session capture is unavailable
      if (!hasSessionCapture) {
        try { await page.evaluate(NETWORK_INTERCEPTOR_JS); } catch { /* non-fatal */ }
      }
      const currentUrl = await page.getCurrentUrl?.() ?? url;
      emitResult({
        url: currentUrl,
        ...(page.getActivePage?.() ? { page: page.getActivePage?.() } : {}),
      });
    }));

  addBrowserTabOption(browser.command('back').description('Go back in browser history'))
    .action(browserAction(async (page) => {
      await page.evaluate('history.back()');
      await page.wait(2);
      emitResult('Navigated back');
    }));

  addBrowserTabOption(browser.command('forward').description('Go forward in browser history'))
    .action(browserAction(async (page) => {
      await page.evaluate('history.forward()');
      await page.wait(2);
      emitResult('Navigated forward');
    }));

  addBrowserTabOption(browser.command('reload').description('Reload the current page'))
    .action(browserAction(async (page) => {
      await page.evaluate('location.reload()');
      await page.wait(2);
      emitResult('Reloaded page');
    }));

  addBrowserTabOption(browser.command('scroll').argument('<direction>', 'up or down').option('--amount <pixels>', 'Pixels to scroll', '500'))
    .description('Scroll page')
    .action(browserAction(async (page, direction, opts) => {
      if (direction !== 'up' && direction !== 'down') {
        emitFailure(`Invalid direction "${direction}". Use "up" or "down".`, EXIT_CODES.USAGE_ERROR);
        return;
      }
      await page.scroll(direction, parseInt(opts.amount, 10));
      emitResult(`Scrolled ${direction}`);
    }));

  // ── Inspect ──

  const registerSnapshotCommand = (name: 'state' | 'snapshot', description: string): Command =>
    addBrowserTabOption(
      addSemanticLocatorOptions(browser.command(name))
        .argument('[target]', 'Optional subtree scope (snapshot ref e12/12, Playwright selector, or CSS selector)')
        .option('--selector <sel>', 'Subtree selector scope')
        .option('--css <sel>', 'Alias for --selector <sel>')
        .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last) when scoping to a multi-match locator')
        .option('--depth <n>', 'Maximum DOM / AX tree depth to traverse')
        .option('--max-chars <n>', 'Maximum snapshot characters before deterministic truncation')
        .option('-i, --interactive', 'Only emit interactive controls and their landmark ancestors', false)
        .option('--compact', 'Compact whitespace and redundant annotations', false)
        .option('--source <source>', 'Snapshot backend: dom (default) or ax', 'dom')
        .option('--diagnostics', 'Include page facts: title, URL and initial-state globals')
        .option('--compare-sources', 'Print DOM vs AX snapshot metrics for observation promotion decisions', false)
        .description(description),
    )
      .action(browserAction(async (page, positionalTarget: string | undefined, opts: Record<string, unknown> = {}) => {
        if (opts.compareSources === true) {
          const [dom, ax] = await Promise.all([
            snapshotSourceMetrics(page, 'dom'),
            snapshotSourceMetrics(page, 'ax'),
          ]);
          emitResult({
            url: await page.getCurrentUrl?.() ?? '',
            sources: { dom, ax },
          });
          return;
        }

        const source = String(opts.source ?? 'dom').toLowerCase();
        if (source !== 'dom' && source !== 'ax') {
          emitFailure({
            code: 'invalid_source',
            message: `--source must be "dom" or "ax", got "${String(opts.source)}"`,
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }

        const parsedDepth = parsePositiveIntFlag(opts.depth, '--depth');
        if (parsedDepth && typeof parsedDepth === 'object' && 'error' in parsedDepth) {
          emitFailure({ code: 'usage_error', message: parsedDepth.error }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const parsedMaxChars = parsePositiveIntFlag(opts.maxChars, '--max-chars');
        if (parsedMaxChars && typeof parsedMaxChars === 'object' && 'error' in parsedMaxChars) {
          emitFailure({ code: 'usage_error', message: parsedMaxChars.error }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const parsedNth = parseNthFlag(opts.nth);
        if (parsedNth && typeof parsedNth === 'object' && 'error' in parsedNth) {
          emitFailure({ code: 'usage_error', message: parsedNth.error }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        if (hasLoneExactOption(opts)) {
          emitFailure({
            code: 'usage_error',
            message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }

        const selInput = resolveSelectorInput(positionalTarget, { selector: opts.selector, css: opts.css });
        if ('error' in selInput) {
          emitFailure(selInput.error, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const semantic = semanticLocatorFromOptions(opts);
        if (selInput.selector && semantic) {
          emitFailure({
            code: 'usage_error',
            message: 'Pass either a target selector ([target] / --selector / --css) or semantic locator flags, not both.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        if (!selInput.selector && !semantic && parsedNth !== null) {
          emitFailure({
            code: 'usage_error',
            message: '--nth requires a target selector or semantic locator flags.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }

        let resolvedTargetScope: string | undefined;
        if (selInput.selector) {
          if (parsedNth !== null) {
            const parsed = parseTargetInput(selInput.selector);
            resolvedTargetScope = parsed.kind === 'ref'
              ? selInput.selector
              : `${selInput.selector} >> nth=${parsedNth}`;
          } else {
            resolvedTargetScope = selInput.selector;
          }
        } else if (semantic) {
          const withNth: SemanticFindOptions = parsedNth !== null ? { ...semantic, nth: parsedNth } : semantic;
          const serialized = trySerializeSemanticToPlaywrightSelector(withNth);
          if (serialized) {
            resolvedTargetScope = serialized;
          } else {
            const domResolved = await semanticTargetFromLocator(page, semantic, 'read', parsedNth);
            if (typeof domResolved !== 'string' && 'error' in domResolved) {
              printTargetResolutionError(domResolved);
              return;
            }
            resolvedTargetScope = typeof domResolved === 'string' ? domResolved : domResolved.target;
          }
        }

        const snapshotOpts: SnapshotOptions = {
          viewportExpand: 2000,
          source: source as 'dom' | 'ax',
          ...(resolvedTargetScope ? { target: resolvedTargetScope } : {}),
          ...(typeof parsedDepth === 'number' ? { maxDepth: parsedDepth } : {}),
          ...(typeof parsedMaxChars === 'number' ? { maxChars: parsedMaxChars, returnMeta: true } : {}),
          ...(opts.interactive === true ? { interactiveOnly: true } : {}),
          ...(opts.compact === true ? { compact: true } : {}),
        };

        const rawSnapshot = typeof page.snapshot === 'function'
          ? await page.snapshot(snapshotOpts)
          : (source === 'ax' && typeof page.ariaSnapshot === 'function'
            ? await page.ariaSnapshot({
                target: resolvedTargetScope,
                maxDepth: typeof parsedDepth === 'number' ? parsedDepth : undefined,
                maxChars: typeof parsedMaxChars === 'number' ? parsedMaxChars : undefined,
                interactiveOnly: opts.interactive === true ? true : undefined,
              })
            : '');

        let snapshotOut: unknown = rawSnapshot;
        let truncated = false;
        let totalChars: number | undefined;

        if (
          rawSnapshot
          && typeof rawSnapshot === 'object'
          && 'text' in rawSnapshot
          && typeof (rawSnapshot as { text?: unknown }).text === 'string'
        ) {
          const meta = rawSnapshot as { text: string; truncated?: boolean; totalChars?: number };
          snapshotOut = meta.text;
          truncated = Boolean(meta.truncated);
          totalChars = typeof meta.totalChars === 'number' ? meta.totalChars : meta.text.length;
        } else if (
          typeof rawSnapshot === 'string'
          && typeof parsedMaxChars === 'number'
          && rawSnapshot.length > parsedMaxChars
        ) {
          const budgeted = applySnapshotBudget(rawSnapshot, parsedMaxChars);
          snapshotOut = budgeted.text;
          truncated = budgeted.truncated;
          totalChars = budgeted.totalChars;
        }

        if (opts.compact === true && typeof snapshotOut === 'string') {
          snapshotOut = snapshotOut.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        }

        const url = await page.getCurrentUrl?.() ?? '';
        const diagnostics = opts.diagnostics ? await page.evaluate(`(() => ({
          title: document.title, url: location.href,
          initialState: ['__INITIAL_STATE__','__NUXT__','__NEXT_DATA__','__APOLLO_STATE__'].filter(key => typeof window[key] !== 'undefined')
        }))()`) : undefined;

        emitResult({
          url,
          snapshot: snapshotOut,
          ...(truncated ? {
            truncated: true,
            total_chars: totalChars ?? (typeof snapshotOut === 'string' ? snapshotOut.length : 0),
            hint: 'Snapshot exceeded --max-chars budget; narrow with [target]/--selector, -i/--interactive, or --depth <n>, or increase --max-chars.',
          } : {}),
          ...(diagnostics ? { diagnostics } : {}),
        });
      }));

  registerSnapshotCommand('state', 'Page state: URL, title, interactive elements with [N] indices');
  registerSnapshotCommand('snapshot', 'Scoped Playwright-aligned DOM / AX page snapshot (alias of state)');

  addBrowserTabOption(browser.command('frames').description('List cross-origin iframe targets in snapshot order'))
    .action(browserAction(async (page) => {
      const frames = await page.frames?.() ?? [];
      emitResult(frames);
    }));

  addBrowserTabOption(browser.command('screenshot').argument('[path]', 'Save to file (base64 if omitted)'))
    .option('--full-page', 'Capture the full scrollable page, not just the viewport', false)
    .option('--annotate', 'Overlay visible browser state ref labels on the screenshot', false)
    .option('--width <n>', 'Override viewport width in CSS pixels for this screenshot only', (v: string) => parseScreenshotDim(v, 'width'))
    .option('--height <n>', 'Override viewport height in CSS pixels for this screenshot only (ignored with --full-page)', (v: string) => parseScreenshotDim(v, 'height'))
    .description('Take screenshot')
    .action(browserAction(async (page, path, opts) => {
      const shotOpts: ScreenshotOptions = {
        fullPage: opts.fullPage === true,
        annotate: opts.annotate === true,
        width: opts.width,
        height: opts.height,
      };
      const capture = opts.annotate === true
        ? (page.annotatedScreenshot ?? page.screenshot).bind(page)
        : page.screenshot.bind(page);
      if (path) {
        await capture({ ...shotOpts, path });
        emitResult(`Screenshot saved to: ${path}`);
      } else {
        emitResult(await capture({ ...shotOpts, format: 'png' }));
      }
    }));

  addBrowserTabOption(browser.command('console'))
    .option('--level <level>', 'Console level: all, error, warning, log, info, debug', 'all')
    .option('--since <duration>', 'Only include messages from the last duration (for example: 30s, 2m)')
    .option('--until <duration>', 'Only include messages older than the duration from now')
    .option('--follow', 'Continuously print new console messages as JSON lines', false)
    .description('Read recent browser console messages')
    .action(browserAction(async (page, opts) => {
      const sinceMs = parseDurationMs(opts.since, 'since');
      const untilMs = parseDurationMs(opts.until, 'until');
      if (sinceMs && typeof sinceMs === 'object') {
        emitFailure({ code: 'invalid_since', message: sinceMs.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (untilMs && typeof untilMs === 'object') {
        emitFailure({ code: 'invalid_until', message: untilMs.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const normalize = (messages: unknown[]): Array<Record<string, unknown>> => messages.map((message) => {
        if (message && typeof message === 'object') {
          const record = message as Record<string, unknown>;
          return {
            ...record,
            timestamp: timestampFromRaw(record.timestamp),
          };
        }
        return { type: 'log', text: String(message), timestamp: Date.now() };
      });
      const filter = (messages: Array<Record<string, unknown>>) =>
        filterByTimeWindow(messages, { sinceMs, untilMs }).filter((message) => {
          if (opts.level === 'all') return true;
          const type = String(message.type ?? message.level ?? '').toLowerCase();
          return opts.level === 'error'
            ? type === 'error' || type === 'warning'
            : type === String(opts.level).toLowerCase();
        });

      if (opts.follow) {
        let lastSeenTs = 0;
        while (true) {
          const messages = filter(normalize(await page.consoleMessages('all')));
          const next = selectFreshByTimestamp(messages, lastSeenTs);
          for (const message of next.fresh) {
            emitResult({
              ...message,
              timestamp: toIsoTimestamp(message.timestamp),
            });
          }
          lastSeenTs = next.lastSeenTs;
          await new Promise((resolve) => setTimeout(resolve, FOLLOW_POLL_MS));
        }
      }

      const messages = filter(normalize(await page.consoleMessages(opts.level)));
      emitResult({
        session: getPageSession(page),
        captured_at: new Date().toISOString(),
        count: messages.length,
        messages: messages.map((message) => ({
          ...message,
          timestamp: toIsoTimestamp(message.timestamp),
        })),
      });
    }));

  // ── Native Chrome management ──
  const nativeChrome = browser.command('chrome').description('Manage native Chrome tabs, groups and windows without attaching a page');
  const nativeAction = (mode: 'chrome-call' | 'chrome-describe') => browserLifecycle(async (...args: any[]) => {
    try {
      const command = args.at(-1) as Command;
      const method = args[0] as string | undefined;
      requireBrowserBridge('Native Chrome commands');
      const chromeArgs = mode === 'chrome-call' ? JSON.parse(args[1]) : [];
      if (!Array.isArray(chromeArgs)) throw Object.assign(new Error('Chrome arguments must be a JSON array.'), { code: 'invalid_args' });
      const result = await sendCommand(mode, {
        surface: 'browser',
        ...profileRouteParams(getBrowserProfileSelection(command)), chromeMethod: method, chromeArgs
      });
      emitResult(result);
    } catch (error) {
      const err = error as Error & { code?: string };
      emitFailure(err instanceof SyntaxError ? { code: 'invalid_args', message: err.message, exitCode: 2 } : err);
    }
  });
  nativeChrome.command('describe').argument('[method]').description('List supported methods or inspect signature and live permissions').action(nativeAction('chrome-describe'));
  nativeChrome.command('call').argument('<method>').argument('[args]', 'JSON array of native positional arguments', '[]')
    .description('Call a Chrome browser-management method; created resources persist').action(nativeAction('chrome-call'));

  // ── Find (structured CSS / Playwright / semantic query, agent-native) ──

  type TargetResolutionError = {
    error: {
      code: string;
      message: string;
      hint?: string;
      candidates?: string[];
      matches_n?: number;
      entries?: FindResult['entries'];
    };
  };

  const semanticTargetFromLocator = async (
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    locator: SemanticFindOptions,
    mode: 'read' | 'write',
    nth: number | null = null,
  ): Promise<string | { target: string; total_matches?: number } | TargetResolutionError> => {
    const hasExplicitNth = typeof nth === 'number';
    const limit = hasExplicitNth
      ? (nth >= 0 ? Math.max(50, nth + 1) : 50)
      : 6;
    const result = await page.evaluate(buildSemanticLocatorWaitJs({
      ...locator,
      ...(hasExplicitNth ? { nth } : {}),
      limit,
      timeoutMs: 8_000,
      requireUnique: mode === 'write' && !hasExplicitNth,
    })) as FindResult | FindError;
    if (isFindError(result)) {
      return {
        error: {
          ...result.error,
          ...(result.candidates ? { candidates: result.candidates } : {}),
          ...(result.matches_n !== undefined ? { matches_n: result.matches_n } : {}),
          ...(result.entries ? { entries: result.entries } : {}),
        },
      };
    }
    if (hasExplicitNth) {
      if (result.entries.length === 0) {
        return {
          error: {
            code: 'semantic_not_found',
            message: 'Semantic locator matched 0 elements',
            hint: 'Try browser snapshot, --source ax, or relax the semantic locator.',
          },
        };
      }
      // Real `evaluateLocatorSpec` applies `CRITERIA.nth` and returns the single
      // picked entry (`entries.length === 1`). Mock `page.evaluate` tests may
      // return the full entry list, so index into `result.entries` when length > 1.
      const chosen = result.entries.length === 1
        ? result.entries[0]
        : result.entries[nth < 0 ? result.entries.length + nth : nth];
      if (!chosen) {
        return {
          error: {
            code: 'selector_nth_out_of_range',
            message: `--nth ${nth} is out of range for semantic locator (matches_n=${result.matches_n}).`,
            hint: `Pick an index in [0, ${Math.max(0, result.matches_n - 1)}] or -1.`,
            matches_n: result.matches_n,
          },
        };
      }
      const target = String(chosen.ref);
      return mode === 'read' ? { target } : target;
    }
    if (mode === 'write' && result.matches_n !== 1) {
      return {
        error: {
          code: 'semantic_ambiguous',
          message: `Semantic locator matched ${result.matches_n} elements; write actions require a unique target.`,
          hint: 'Pass --exact, --nth <n> (0-based, or -1 for last), or narrow with --name/--label/--text/--testid.',
          matches_n: result.matches_n,
          entries: result.entries,
        },
      };
    }
    const first = result.entries[0];
    if (!first) {
      return {
        error: {
          code: 'semantic_not_found',
          message: 'Semantic locator matched 0 elements',
          hint: 'Try browser snapshot, --source ax, or relax the semantic locator.',
        },
      };
    }
    const target = String(first.ref);
    if (mode === 'read') {
      return {
        target,
        ...(result.matches_n > 1 ? { total_matches: result.matches_n } : {}),
      };
    }
    return target;
  };

  const semanticTargetFromOptions = async (
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    opts: Record<string, unknown>,
    mode: 'read' | 'write',
    nth: number | null = null,
  ): Promise<string | { target: string; total_matches?: number } | TargetResolutionError | null> => {
    const locator = semanticLocatorFromOptions(opts);
    if (!locator) return null;
    return semanticTargetFromLocator(page, locator, mode, nth);
  };

  const resolveExplicitOrSemanticTarget = async (
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    target: unknown,
    opts: Record<string, unknown>,
    mode: 'read' | 'write',
    nth: number | null = null,
  ): Promise<{ target: string; fromSemantic: boolean; total_matches?: number } | TargetResolutionError> => {
    if (hasLoneExactOption(opts)) {
      return {
        error: {
          code: 'usage_error',
          message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
        },
      };
    }
    const explicit = typeof target === 'string' && target.trim() ? target.trim() : '';
    const hasSemantic = !!semanticLocatorFromOptions(opts);
    if (explicit && hasSemantic) {
      return {
        error: {
          code: 'usage_error',
          message: 'Pass either <target> or semantic locator flags, not both.',
        },
      };
    }
    if (explicit) return { target: explicit, fromSemantic: false };
    const semantic = await semanticTargetFromOptions(page, opts, mode, nth);
    if (semantic) {
      if (typeof semantic === 'string') return { target: semantic, fromSemantic: true };
      if ('error' in semantic) return semantic;
      return { target: semantic.target, fromSemantic: true, ...(semantic.total_matches ? { total_matches: semantic.total_matches } : {}) };
    }
    return {
      error: {
        code: 'usage_error',
        message: 'Missing target. Pass a snapshot ref/Playwright/CSS selector, or semantic flags like --role button --name Submit.',
      },
    };
  };

  const printTargetResolutionError = (resolved: TargetResolutionError): void => {
    emitFailure(
      resolved.error,
      resolved.error.code === 'usage_error' ? EXIT_CODES.USAGE_ERROR : EXIT_CODES.GENERIC_ERROR,
    );
  };

  const resolveWriteTargetOrPrint = async (
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    target: unknown,
    opts: Record<string, unknown>,
    nth: number | null = null,
  ): Promise<{ target: string; resolveOpts: ResolveOptions } | null> => {
    const resolved = await resolveExplicitOrSemanticTarget(page, target, opts, 'write', nth);
    if ('error' in resolved) {
      printTargetResolutionError(resolved);
      return null;
    }
    // When semantic locator flags resolved directly to a unique numeric ref, `nth`
    // has already been applied; only forward `nth` into `ResolveOptions` for explicit targets.
    const resolveOpts: ResolveOptions = !resolved.fromSemantic && nth !== null ? { nth } : {};
    return { target: resolved.target, resolveOpts };
  };

  const extractWriteTargetAndValueInputs = (
    targetOrValue: unknown,
    value: unknown,
    opts: Record<string, unknown>,
    valueLabel: string,
  ): { explicitTarget: string; semantic: SemanticFindOptions | null; value: string } | null => {
    if (hasLoneExactOption(opts)) {
      printTargetResolutionError({
        error: {
          code: 'usage_error',
          message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
        },
      });
      return null;
    }
    const semantic = semanticLocatorFromOptions(opts);
    const hasSemantic = !!semantic;
    if (hasSemantic && value !== undefined) {
      printTargetResolutionError({
        error: {
          code: 'usage_error',
          message: `When using semantic locator flags, pass only <${valueLabel}> as the positional argument.`,
        },
      });
      return null;
    }
    const resolvedValue = hasSemantic ? targetOrValue : value;
    if (resolvedValue === undefined) {
      printTargetResolutionError({
        error: {
          code: 'usage_error',
          message: `Missing ${valueLabel}.`,
          hint: hasSemantic
            ? `With semantic locator flags, pass the ${valueLabel} as the only positional argument.`
            : `Pass both a target and ${valueLabel}.`,
        },
      });
      return null;
    }
    const explicitTarget = !hasSemantic && typeof targetOrValue === 'string' && targetOrValue.trim()
      ? targetOrValue.trim()
      : '';
    if (!hasSemantic && !explicitTarget) {
      printTargetResolutionError({
        error: {
          code: 'usage_error',
          message: 'Missing target. Pass a snapshot ref/Playwright/CSS selector, or semantic flags like --role textbox --name Search.',
        },
      });
      return null;
    }
    return { explicitTarget, semantic, value: String(resolvedValue) };
  };

  const resolvePrefixedWriteTargetOrPrint = async (
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    target: unknown,
    opts: Record<string, unknown>,
    prefix: string,
    label: string,
    nth: number | null,
  ): Promise<{ target: string; resolveOpts: ResolveOptions } | null> => {
    if (hasLoneExactOption(opts, prefix)) {
      printTargetResolutionError({
        error: {
          code: 'usage_error',
          message: `--${prefix}-exact requires a --${prefix}-* semantic locator flag.`,
        },
      });
      return null;
    }
    const explicit = typeof target === 'string' && target.trim() ? target.trim() : '';
    const locator = prefixedSemanticLocatorFromOptions(opts, prefix);
    if (explicit && locator) {
      printTargetResolutionError({
        error: {
          code: 'usage_error',
          message: `Pass either <${label}> or --${prefix}-* semantic locator flags, not both.`,
        },
      });
      return null;
    }
    if (explicit) {
      return { target: explicit, resolveOpts: nth !== null ? { nth } : {} };
    }
    if (locator) {
      const resolved = await semanticTargetFromLocator(page, locator, 'write', nth);
      if (typeof resolved === 'string') return { target: resolved, resolveOpts: {} };
      if ('error' in resolved) printTargetResolutionError(resolved);
      return null;
    }
    printTargetResolutionError({
      error: {
        code: 'usage_error',
        message: `Missing ${label}. Pass a snapshot ref/Playwright/CSS selector, or --${prefix}-role/--${prefix}-name semantic flags.`,
      },
    });
    return null;
  };

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('find'))
      .argument('[target]', 'CSS selector, Playwright selector, or snapshot ref')
      .option('--css <selector>', 'CSS or Playwright selector')
      .option('--selector <selector>', 'Alias for --css <selector>')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .option('--limit <n>', 'Max entries returned', '50')
      .option('--text-max <n>', 'Max chars of trimmed text per entry', '120')
      .description('Find DOM elements by CSS, Playwright selector, or semantic locator — returns JSON {matches_n, entries[]}'),
  )
    .action(browserAction(async (page, positionalTarget: string | undefined, opts: Record<string, unknown> = {}) => {
      if (hasLoneExactOption(opts)) {
        emitFailure({
          code: 'usage_error',
          message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const selInput = resolveSelectorInput(positionalTarget, { selector: opts.selector, css: opts.css });
      if ('error' in selInput) {
        emitFailure(selInput.error, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const locator = semanticLocatorFromOptions(opts);
      if (!selInput.selector && !locator) {
        emitFailure({
          code: 'usage_error',
          message: '[target], --css/--selector <selector>, or a semantic locator flag is required',
          hint: 'Examples: opencli browser find ".btn.primary"; opencli browser find --role button --name Save',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (selInput.selector && locator) {
        emitFailure({
          code: 'usage_error',
          message: 'Pass either a target selector ([target] / --selector / --css) or semantic locator flags, not both.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const limit = parseNonNegativeIntFlag(opts.limit, '--limit');
      if (limit && typeof limit === 'object' && 'error' in limit) {
        emitFailure({ code: 'usage_error', message: limit.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const textMax = parseNonNegativeIntFlag(opts.textMax, '--text-max');
      if (textMax && typeof textMax === 'object' && 'error' in textMax) {
        emitFailure({ code: 'usage_error', message: textMax.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const selectorForFind = selInput.selector && nth !== null
        ? `${selInput.selector} >> nth=${nth}`
        : selInput.selector;
      const result = await page.evaluate(
        locator
          ? buildSemanticFindJs({
            ...locator,
            ...(nth !== null ? { nth } : {}),
            limit: limit as number | null ?? undefined,
            textMax: textMax as number | null ?? undefined,
          })
          : buildFindJs(selectorForFind!, {
            limit: limit as number | null ?? undefined,
            textMax: textMax as number | null ?? undefined,
          }),
      ) as FindResult | FindError;
      if (isFindError(result)) {
        emitFailure(result.error, EXIT_CODES.GENERIC_ERROR);
        return;
      }
      emitResult(result);
    }));

  // ── Get commands (structured data extraction) ──

  const get = browser.command('get').description('Get page properties');

  addBrowserTabOption(get.command('title').description('Page title'))
    .action(browserAction(async (page) => {
      emitResult(await page.evaluate('document.title'));
    }));

  addBrowserTabOption(get.command('url').description('Current page URL'))
    .action(browserAction(async (page) => {
      emitResult(await page.getCurrentUrl?.() ?? await page.evaluate('location.href'));
    }));

  const runGetCommand = async (
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    target: string | undefined,
    opts: Record<string, unknown> & { nth?: string },
    evalJs: string,
    field: 'text' | 'value' | 'attributes',
  ): Promise<void> => {
    const nth = parseNthFlag(opts.nth);
    if (nth && typeof nth === 'object' && 'error' in nth) {
      emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
      return;
    }
    const resolvedTarget = await resolveExplicitOrSemanticTarget(page, target, opts, 'read', nth);
    if ('error' in resolvedTarget) {
      printTargetResolutionError(resolvedTarget);
      return;
    }
    const targetRef = resolvedTarget.target;
    const totalMatches = resolvedTarget.total_matches;
    const resolveOpts: ResolveOptions = resolvedTarget.fromSemantic
      ? { firstOnMulti: true }
      : {
          firstOnMulti: nth === null,
          ...(typeof nth === 'number' ? { nth } : {}),
        };
    const { matches_n, match_level } = await resolveRef(page, targetRef, resolveOpts);
    const raw = await page.evaluate(evalJs);
    let value: unknown;
    if (field === 'attributes') {
      try { value = raw == null ? {} : JSON.parse(String(raw)); }
      catch { value = raw; }
    } else {
      value = raw ?? null;
    }
    emitResult({
      value,
      matches_n,
      match_level,
      ...(totalMatches && totalMatches > 1 ? { total_matches: totalMatches } : {}),
    });
  };

  addBrowserTabOption(
    addSemanticLocatorOptions(get.command('text'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .option('--raw', 'Read DOM textContent, including hidden text and potentially sensitive script data')
      .description('Read rendered element text — JSON envelope {value, matches_n, match_level}'),
  )
    .action(browserAction(async (page, target, opts) =>
      runGetCommand(page, target, opts ?? {}, getTextResolvedJs({ raw: Boolean(opts?.raw) }), 'text')));

  addBrowserTabOption(
    addSemanticLocatorOptions(get.command('value'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Input/textarea value — JSON envelope {value, matches_n}'),
  )
    .action(browserAction(async (page, target, opts) =>
      runGetCommand(page, target, opts ?? {}, getValueResolvedJs(), 'value')));

  function buildResolvedHtmlTreeJs(
    selectorLabel: string | null,
    matchedCount: number,
    budgets: { depth: number | null; childrenMax: number | null; textMax: number | null },
  ): string {
    const selectorLiteral = selectorLabel ? JSON.stringify(selectorLabel) : 'null';
    const depthLiteral = budgets.depth !== null ? String(budgets.depth) : 'null';
    const childrenMaxLiteral = budgets.childrenMax !== null ? String(budgets.childrenMax) : 'null';
    const textMaxLiteral = budgets.textMax !== null ? String(budgets.textMax) : 'null';
    return `(() => {
      ${COMPOUND_INFO_JS}
      const selector = ${selectorLiteral};
      const maxDepth = ${depthLiteral};
      const maxChildren = ${childrenMaxLiteral};
      const maxText = ${textMaxLiteral};
      const root = window.__resolved && window.__resolved.nodeType === 1 ? window.__resolved : null;
      const matched = root ? ${matchedCount} : 0;
      const trunc = { depth: false, children_dropped: 0, text_truncated: 0 };
      function serialize(el, depth) {
        if (!el || el.nodeType !== 1) return null;
        const attrs = {};
        for (const a of el.attributes) attrs[a.name] = a.value;
        let text = '';
        for (const n of el.childNodes) {
          if (n.nodeType === 3) text += n.nodeValue;
        }
        text = text.replace(/\\s+/g, ' ').trim();
        if (maxText !== null && text.length > maxText) {
          text = text.slice(0, maxText);
          trunc.text_truncated++;
        }
        const children = [];
        if (maxDepth === null || depth < maxDepth) {
          const childEls = [];
          for (const n of el.childNodes) if (n.nodeType === 1) childEls.push(n);
          const keep = maxChildren === null ? childEls.length : Math.min(childEls.length, maxChildren);
          for (let i = 0; i < keep; i++) {
            const child = serialize(childEls[i], depth + 1);
            if (child) children.push(child);
          }
          if (maxChildren !== null && childEls.length > maxChildren) {
            trunc.children_dropped += childEls.length - maxChildren;
          }
        } else {
          for (const n of el.childNodes) if (n.nodeType === 1) { trunc.depth = true; break; }
        }
        const node = { tag: el.tagName.toLowerCase(), attrs, text, children };
        const compound = compoundInfoOf(el);
        if (compound) node.compound = compound;
        return node;
      }
      const tree = root ? serialize(root, 0) : null;
      const truncatedOut = {};
      if (trunc.depth) truncatedOut.depth = true;
      if (trunc.children_dropped > 0) truncatedOut.children_dropped = trunc.children_dropped;
      if (trunc.text_truncated > 0) truncatedOut.text_truncated = trunc.text_truncated;
      return {
        selector,
        matched,
        tree,
        ...(Object.keys(truncatedOut).length > 0 ? { truncated: truncatedOut } : {}),
      };
    })()`;
  }

  addBrowserTabOption(
    addSemanticLocatorOptions(get.command('html'))
      .argument('[target]', 'Optional snapshot ref, Playwright selector, or CSS selector scope')
      .option('--selector <css>', 'Selector scope (first match unless --nth is set)')
      .option('--css <css>', 'Alias for --selector <css>')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .option('--as <format>', 'Output format: "html" (default) or "json" for structured tree', 'html')
      .option('--max <n>', 'Max characters of raw HTML to return (0 = unlimited)', '0')
      .option('--depth <n>', '(--as json) Max tree depth below root (0 = root only, empty = unlimited)', '')
      .option('--children-max <n>', '(--as json) Max element children kept per node (empty = unlimited)', '')
      .option('--text-max <n>', '(--as json) Max chars of direct text kept per node (empty = unlimited)', '')
      .description('Page HTML (or scoped); use --as json for a {tag, attrs, text, children} tree'),
  )
    .action(browserAction(async (page, positionalTarget: string | undefined, opts: Record<string, unknown> = {}) => {
      const format = String(opts.as || 'html').toLowerCase();
      if (format !== 'html' && format !== 'json') {
        emitFailure({ code: 'invalid_format', message: `--as must be "html" or "json", got "${String(opts.as)}"` }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const rawMax = String(opts.max ?? '0');
      if (!/^\d+$/.test(rawMax)) {
        emitFailure({ code: 'invalid_max', message: `--max must be a non-negative integer, got "${String(opts.max)}"` }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const max = Number.parseInt(rawMax, 10);

      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (hasLoneExactOption(opts)) {
        emitFailure({
          code: 'usage_error',
          message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const selInput = resolveSelectorInput(positionalTarget, { selector: opts.selector, css: opts.css });
      if ('error' in selInput) {
        emitFailure(selInput.error, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const semantic = semanticLocatorFromOptions(opts);
      if (selInput.selector && semantic) {
        emitFailure({
          code: 'usage_error',
          message: 'Pass either a target selector ([target] / --selector / --css) or semantic locator flags, not both.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (!selInput.selector && !semantic && nth !== null) {
        emitFailure({
          code: 'usage_error',
          message: '--nth requires a target selector or semantic locator flags.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const parseBudget = (flag: string, value: unknown): number | null | { error: string } => {
        const raw = value === undefined || value === null ? '' : String(value);
        if (raw === '') return null;
        if (!/^\d+$/.test(raw)) return { error: `${flag} must be a non-negative integer, got "${raw}"` };
        return Number.parseInt(raw, 10);
      };

      let depth: number | null = null;
      let childrenMax: number | null = null;
      let textMax: number | null = null;
      if (format === 'json') {
        const d = parseBudget('--depth', opts.depth);
        const c = parseBudget('--children-max', opts.childrenMax);
        const t = parseBudget('--text-max', opts.textMax);
        for (const budget of [d, c, t]) {
          if (budget && typeof budget === 'object' && 'error' in budget) {
            emitFailure({ code: 'invalid_budget', message: budget.error }, EXIT_CODES.USAGE_ERROR);
            return;
          }
        }
        depth = d as number | null;
        childrenMax = c as number | null;
        textMax = t as number | null;
      }

      const selector = selInput.selector;
      const parsedSelectorKind = selector ? parseTargetInput(selector).kind : null;
      const needsUnifiedResolver = Boolean(semantic) || nth !== null || parsedSelectorKind === 'ref' || parsedSelectorKind === 'locator';

      if (needsUnifiedResolver) {
        const resolvedTarget = await resolveExplicitOrSemanticTarget(page, selector ?? undefined, opts, 'read', nth);
        if ('error' in resolvedTarget) {
          printTargetResolutionError(resolvedTarget);
          return;
        }
        const resolveOpts: ResolveOptions = resolvedTarget.fromSemantic
          ? { firstOnMulti: true }
          : { firstOnMulti: nth === null, ...(nth !== null ? { nth } : {}) };
        const { matches_n } = await resolveRef(page, resolvedTarget.target, resolveOpts);
        const label = selector ?? trySerializeSemanticToPlaywrightSelector(semantic!) ?? resolvedTarget.target;

        if (format === 'json') {
          const treeRes = await page.evaluate(
            buildResolvedHtmlTreeJs(label, resolvedTarget.total_matches ?? matches_n, { depth, childrenMax, textMax }),
          ) as HtmlTreeResult;
          emitResult(treeRes);
          return;
        }

        const htmlRes = await page.evaluate(
          `(() => { const el = window.__resolved; return el && el.nodeType === 1 ? el.outerHTML : null; })()`,
        ) as string | null;
        if (htmlRes === null) {
          emitFailure({ code: 'selector_not_found', message: `Target "${label}" matched 0 elements.` }, EXIT_CODES.GENERIC_ERROR);
          return;
        }
        if (max > 0 && htmlRes.length > max) {
          emitResult(`<!-- opencli: truncated ${max} of ${htmlRes.length} chars; re-run without --max (or --max 0) for full -->\n${htmlRes.slice(0, max)}`);
          return;
        }
        emitResult(htmlRes);
        return;
      }

      if (format === 'json') {
        const js = buildHtmlTreeJs({
          selector,
          depth,
          childrenMax,
          textMax,
        });
        const result = await page.evaluate(js) as HtmlTreeResult | { selector: string; invalidSelector: true; reason: string } | null;
        if (result && typeof result === 'object' && 'invalidSelector' in result && result.invalidSelector) {
          emitFailure({ code: 'invalid_selector', message: `Selector "${selector}" is not a valid CSS selector: ${result.reason}` }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const ok = result as HtmlTreeResult | null;
        if (!ok || ok.matched === 0) {
          emitFailure({
            code: 'selector_not_found',
            message: selector
              ? `Selector "${selector}" matched 0 elements.`
              : 'Page has no documentElement.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        emitResult(ok);
        return;
      }

      const sel = selector ? JSON.stringify(selector) : 'null';
      const rawResult = await page.evaluate(
        `(() => {
          const s = ${sel};
          if (s) {
            try {
              const el = document.querySelector(s);
              return { kind: 'ok', html: el ? el.outerHTML : null };
            } catch (e) {
              return { kind: 'invalid_selector', reason: (e && e.message) || String(e) };
            }
          }
          return { kind: 'ok', html: document.documentElement ? document.documentElement.outerHTML : null };
        })()`,
      ) as { kind: 'ok'; html: string | null } | { kind: 'invalid_selector'; reason: string };

      if (rawResult.kind === 'invalid_selector') {
        emitFailure({ code: 'invalid_selector', message: `Selector "${selector}" is not a valid CSS selector: ${rawResult.reason}` }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const html = rawResult.html;

      if (html === null) {
        if (selector) {
          emitFailure({ code: 'selector_not_found', message: `Selector "${selector}" matched 0 elements.` }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        emitResult('(empty)');
        return;
      }
      if (max > 0 && html.length > max) {
        emitResult(`<!-- opencli: truncated ${max} of ${html.length} chars; re-run without --max (or --max 0) for full -->\n${html.slice(0, max)}`);
        return;
      }
      emitResult(html);
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(get.command('attributes'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Element attributes — JSON envelope {value, matches_n}'),
  )
    .action(browserAction(async (page, target, opts) =>
      runGetCommand(page, target, opts ?? {}, getAttributesResolvedJs(), 'attributes')));

  // ── Interact ──

  function resolveUploadFilePaths(rawFiles: unknown): { files: string[] } | { error: { code: string; message: string; hint?: string } } {
    const inputs = Array.isArray(rawFiles) ? rawFiles : [];
    if (inputs.length === 0) {
      return {
        error: {
          code: 'usage_error',
          message: 'At least one file path is required.',
          hint: 'Example: opencli browser upload "input[type=file]" ./receipt.pdf',
        },
      };
    }
    const files: string[] = [];
    for (const input of inputs) {
      const raw = String(input);
      const expanded = raw === '~' || raw.startsWith(`~${path.sep}`)
        ? path.join(os.homedir(), raw.slice(2))
        : raw;
      const resolved = path.resolve(expanded);
      if (!fs.existsSync(resolved)) {
        return { error: { code: 'file_not_found', message: `File not found: ${resolved}` } };
      }
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) {
        return { error: { code: 'not_a_file', message: `Not a regular file: ${resolved}` } };
      }
      files.push(resolved);
    }
    return { files };
  }

  function validateSingleTargetInput(
    target: unknown,
    opts: Record<string, unknown>,
  ): { explicitTarget: string; semantic: SemanticFindOptions | null; nth: number | null } | null {
    const nth = parseNthFlag(opts.nth);
    if (nth && typeof nth === 'object' && 'error' in nth) {
      emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
      return null;
    }
    if (hasLoneExactOption(opts)) {
      emitFailure({
        code: 'usage_error',
        message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
      }, EXIT_CODES.USAGE_ERROR);
      return null;
    }
    const explicitTarget = typeof target === 'string' && target.trim() ? target.trim() : '';
    const semantic = semanticLocatorFromOptions(opts);
    if (explicitTarget && semantic) {
      emitFailure({
        code: 'usage_error',
        message: 'Pass either <target> or semantic locator flags, not both.',
      }, EXIT_CODES.USAGE_ERROR);
      return null;
    }
    if (!explicitTarget && !semantic) {
      emitFailure({
        code: 'usage_error',
        message: 'Missing target. Pass a snapshot ref/Playwright/CSS selector, or semantic flags like --role button --name Submit.',
      }, EXIT_CODES.USAGE_ERROR);
      return null;
    }
    return { explicitTarget, semantic, nth };
  }

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('click'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Click element — JSON envelope {clicked, target, matches_n}'),
  )
    .action(browserAction(async (page, target, opts = {}) => {
      const validated = validateSingleTargetInput(target, opts);
      if (!validated) return;
      const { explicitTarget, semantic, nth } = validated;
      const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
      const beforeUrl = await captureBeforeUrl(page);

      const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth);
      const atomic = await tryAtomicLocatorInteract(page, 'click', candidate);
      if (atomic.handled) {
        if (atomic.data.clicked !== true || typeof atomic.data.matches_n !== 'number') {
          throw unconfirmedCliInteract('click');
        }
        const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
        emitResult({
          clicked: true,
          ...(explicitTarget ? { target: explicitTarget } : {}),
          ...(semanticWithNth ? { locator: semanticWithNth } : {}),
          matches_n: atomic.data.matches_n,
          match_level: atomic.data.match_level ?? 'exact',
          ...(atomic.data.click_method ? { click_method: atomic.data.click_method } : {}),
          ...(changes ? { changes } : {}),
        });
        return;
      }

      if (semanticWithNth && !explicitTarget && typeof page.locatorClick === 'function') {
        const { matches_n, match_level, click_method } = await page.locatorClick(semanticWithNth);
        const changes = await resolveActionChanges(page, beforeUrl);
        emitResult({
          clicked: true,
          locator: semanticWithNth,
          matches_n,
          match_level,
          ...(click_method && { click_method }),
          ...(changes ? { changes } : {}),
        });
        return;
      }

      const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
      if (!resolved) return;
      const { matches_n, match_level, click_method, hit, retargeted } = await page.click(resolved.target, resolved.resolveOpts);
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({
        clicked: true,
        target: resolved.target,
        matches_n,
        match_level,
        ...(click_method && { click_method }),
        ...(hit && { hit }),
        ...(retargeted && { retargeted }),
        ...(changes ? { changes } : {}),
      });
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('type'))
      .argument('[targetOrText]', 'Snapshot ref/Playwright/CSS target, or text when using --role/--name/etc.')
      .argument('[text]', 'Text to type')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .option('--delay <ms>', 'Optional inter-keystroke delay in milliseconds')
      .description('Click/focus element, then type text — JSON envelope {typed, text, target, matches_n}'),
  )
    .action(browserAction(async (page, targetOrText, text, opts = {}) => {
      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const delayMs = parseNonNegativeIntFlag(opts.delay, '--delay');
      if (delayMs && typeof delayMs === 'object' && 'error' in delayMs) {
        emitFailure({ code: 'usage_error', message: delayMs.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const extracted = extractWriteTargetAndValueInputs(targetOrText, text, opts, 'text');
      if (!extracted) return;
      const { explicitTarget, semantic, value } = extracted;
      const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
      const beforeUrl = await captureBeforeUrl(page);

      const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth);
      const atomic = await tryAtomicLocatorInteract(page, 'type', candidate, {
        value,
        ...(typeof delayMs === 'number' && delayMs > 0 ? { delayMs } : {}),
      });
      if (atomic.handled) {
        if (atomic.data.typed !== true || typeof atomic.data.matches_n !== 'number') {
          throw unconfirmedCliInteract('type');
        }
        const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
        emitResult({
          typed: true,
          text: value,
          ...(explicitTarget ? { target: explicitTarget } : {}),
          ...(semanticWithNth ? { locator: semanticWithNth } : {}),
          matches_n: atomic.data.matches_n,
          match_level: atomic.data.match_level ?? 'exact',
          ...(changes ? { changes } : {}),
        });
        return;
      }

      const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
      if (!resolved) return;
      await page.click(resolved.target, resolved.resolveOpts);
      await page.wait(0.3);
      const { matches_n, match_level } = await page.typeText(resolved.target, value, resolved.resolveOpts);
      const isAutocomplete = await page.evaluate(isAutocompleteResolvedJs()) as boolean;
      if (isAutocomplete) await page.wait(0.4);
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({
        typed: true,
        text: value,
        target: resolved.target,
        matches_n,
        match_level,
        autocomplete: !!isAutocomplete,
        ...(changes ? { changes } : {}),
      });
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('hover'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Move the mouse over an element — JSON envelope {hovered, target, matches_n}'),
  )
    .action(browserAction(async (page, target, opts = {}) => {
      const validated = validateSingleTargetInput(target, opts);
      if (!validated) return;
      const { explicitTarget, semantic, nth } = validated;
      const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
      const beforeUrl = await captureBeforeUrl(page);

      const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth);
      const atomic = await tryAtomicLocatorInteract(page, 'hover', candidate);
      if (atomic.handled) {
        if (atomic.data.hovered !== true || typeof atomic.data.matches_n !== 'number') {
          throw unconfirmedCliInteract('hover');
        }
        const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
        emitResult({
          hovered: true,
          ...(explicitTarget ? { target: explicitTarget } : {}),
          ...(semanticWithNth ? { locator: semanticWithNth } : {}),
          matches_n: atomic.data.matches_n,
          match_level: atomic.data.match_level ?? 'exact',
          ...(changes ? { changes } : {}),
        });
        return;
      }

      if (typeof page.hover !== 'function') throw new Error('browser hover is not supported by this browser backend');
      const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
      if (!resolved) return;
      const { matches_n, match_level } = await page.hover(resolved.target, resolved.resolveOpts);
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({ hovered: true, target: resolved.target, matches_n, match_level, ...(changes ? { changes } : {}) });
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('focus'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Focus an element — JSON envelope {focused, target, matches_n}'),
  )
    .action(browserAction(async (page, target, opts = {}) => {
      const validated = validateSingleTargetInput(target, opts);
      if (!validated) return;
      const { explicitTarget, semantic, nth } = validated;
      const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
      const beforeUrl = await captureBeforeUrl(page);

      const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth);
      const atomic = await tryAtomicLocatorInteract(page, 'focus', candidate);
      if (atomic.handled) {
        if (atomic.data.focused !== true || typeof atomic.data.matches_n !== 'number') {
          throw unconfirmedCliInteract('focus');
        }
        const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
        emitResult({
          focused: Boolean(atomic.data.active ?? atomic.data.focused),
          ...(explicitTarget ? { target: explicitTarget } : {}),
          ...(semanticWithNth ? { locator: semanticWithNth } : {}),
          matches_n: atomic.data.matches_n,
          match_level: atomic.data.match_level ?? 'exact',
          ...(changes ? { changes } : {}),
        });
        return;
      }

      if (typeof page.focus !== 'function') throw new Error('browser focus is not supported by this browser backend');
      const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
      if (!resolved) return;
      const { focused, matches_n, match_level } = await page.focus(resolved.target, resolved.resolveOpts);
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({ focused, target: resolved.target, matches_n, match_level, ...(changes ? { changes } : {}) });
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('dblclick'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Double-click element — JSON envelope {dblclicked, target, matches_n}'),
  )
    .action(browserAction(async (page, target, opts = {}) => {
      const validated = validateSingleTargetInput(target, opts);
      if (!validated) return;
      const { explicitTarget, semantic, nth } = validated;
      const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
      const beforeUrl = await captureBeforeUrl(page);

      const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth);
      const atomic = await tryAtomicLocatorInteract(page, 'dblclick', candidate);
      if (atomic.handled) {
        if (atomic.data.clicked !== true || typeof atomic.data.matches_n !== 'number') {
          throw unconfirmedCliInteract('double-click');
        }
        const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
        emitResult({
          dblclicked: true,
          ...(explicitTarget ? { target: explicitTarget } : {}),
          ...(semanticWithNth ? { locator: semanticWithNth } : {}),
          matches_n: atomic.data.matches_n,
          match_level: atomic.data.match_level ?? 'exact',
          ...(atomic.data.click_method ? { click_method: atomic.data.click_method } : {}),
          ...(changes ? { changes } : {}),
        });
        return;
      }

      if (typeof page.dblClick !== 'function') throw new Error('browser dblclick is not supported by this browser backend');
      const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
      if (!resolved) return;
      const { matches_n, match_level } = await page.dblClick(resolved.target, resolved.resolveOpts);
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({ dblclicked: true, target: resolved.target, matches_n, match_level, ...(changes ? { changes } : {}) });
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('scroll-to'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Scroll an element into view — JSON envelope {scrolled, target, matches_n}'),
  )
    .action(browserAction(async (page, target, opts = {}) => {
      if (typeof page.scrollTo !== 'function') throw new Error('browser scroll-to is not supported by this browser backend');
      const validated = validateSingleTargetInput(target, opts);
      if (!validated) return;
      const { explicitTarget, nth } = validated;
      const beforeUrl = await captureBeforeUrl(page);
      const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
      if (!resolved) return;
      const res = await page.scrollTo(resolved.target, resolved.resolveOpts);
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({
        scrolled: true,
        target: resolved.target,
        ...((res && typeof res === 'object') ? res as Record<string, unknown> : {}),
        ...(changes ? { changes } : {}),
      });
    }));

  const runCheckCommand = async (
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    target: unknown,
    opts: Record<string, unknown>,
    checked: boolean,
  ): Promise<void> => {
    const validated = validateSingleTargetInput(target, opts);
    if (!validated) return;
    const { explicitTarget, semantic, nth } = validated;
    const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
    const beforeUrl = await captureBeforeUrl(page);

    const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth);
    const atomic = await tryAtomicLocatorInteract(page, checked ? 'check' : 'uncheck', candidate);
    if (atomic.handled) {
      if (atomic.data.checked !== checked || typeof atomic.data.matches_n !== 'number') {
        throw unconfirmedCliInteract(checked ? 'check' : 'uncheck');
      }
      const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
      emitResult({
        checked: atomic.data.checked,
        changed: Boolean(atomic.data.changed),
        ...(explicitTarget ? { target: explicitTarget } : {}),
        ...(semanticWithNth ? { locator: semanticWithNth } : {}),
        matches_n: atomic.data.matches_n,
        match_level: atomic.data.match_level ?? 'exact',
        ...(atomic.data.kind ? { kind: atomic.data.kind } : {}),
        ...(changes ? { changes } : {}),
      });
      return;
    }

    if (typeof page.setChecked !== 'function') throw new Error(`browser ${checked ? 'check' : 'uncheck'} is not supported by this browser backend`);
    const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
    if (!resolved) return;
    const result = await page.setChecked(resolved.target, checked, resolved.resolveOpts);
    const changes = await resolveActionChanges(page, beforeUrl);
    emitResult({
      checked: result.checked,
      changed: result.changed,
      target: resolved.target,
      matches_n: result.matches_n,
      match_level: result.match_level,
      ...(result.kind ? { kind: result.kind } : {}),
      ...(changes ? { changes } : {}),
    });
  };

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('check'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Ensure a checkbox/radio/aria-checked control is checked — JSON envelope {checked, changed, target, matches_n}'),
  )
    .action(browserAction(async (page, target, opts) => {
      await runCheckCommand(page, target, opts ?? {}, true);
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('uncheck'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Ensure a checkbox/aria-checked control is unchecked — JSON envelope {checked, changed, target, matches_n}'),
  )
    .action(browserAction(async (page, target, opts) => {
      await runCheckCommand(page, target, opts ?? {}, false);
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('upload'))
      .argument('[targetOrFile]', 'Snapshot ref/Playwright/CSS target, or first file when using --role/--name/etc.')
      .argument('[files...]', 'Local file path(s) to attach')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Attach local files to a file input — JSON envelope {uploaded, files, file_names, target, matches_n}'),
  )
    .action(browserAction(async (page, targetOrFile, files, opts = {}) => {
      if (typeof page.uploadFiles !== 'function') throw new Error('browser upload is not supported by this browser backend');
      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (hasLoneExactOption(opts)) {
        emitFailure({
          code: 'usage_error',
          message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const hasSemantic = !!semanticLocatorFromOptions(opts);
      const rawFiles = hasSemantic
        ? [targetOrFile, ...(Array.isArray(files) ? files : [])].filter((value) => value !== undefined)
        : files;
      if (!hasSemantic && (targetOrFile === undefined || !String(targetOrFile).trim())) {
        emitFailure({
          code: 'usage_error',
          message: 'Missing target. Pass a snapshot ref/Playwright/CSS selector, or semantic flags like --role button --name Upload.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const resolvedFiles = resolveUploadFilePaths(rawFiles);
      if ('error' in resolvedFiles) {
        emitFailure(resolvedFiles.error, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const beforeUrl = await captureBeforeUrl(page);
      const target = hasSemantic ? undefined : targetOrFile;
      const resolved = await resolveWriteTargetOrPrint(page, target, opts, nth);
      if (!resolved) return;
      const result = await page.uploadFiles(resolved.target, resolvedFiles.files, resolved.resolveOpts);
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({ ...result, ...(changes ? { changes } : {}) });
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('paste'))
      .argument('[files...]', 'Local file path(s) to paste')
      .option('--target <target>', 'Snapshot ref, Playwright/CSS selector to focus and paste into (defaults to the currently focused element)')
      .option('--nth <n>', 'When --target is a multi-match selector, pick the nth match (0-based, or -1 for last)')
      .description('Paste local file(s) into the focused or targeted element via a ClipboardEvent — JSON envelope {pasted, files, file_names, target, default_prevented}'),
  )
    .action(browserAction(async (page, files, opts = {}) => {
      if (typeof page.pasteFiles !== 'function') throw new Error('browser paste is not supported by this browser backend');
      const explicitTarget = typeof opts?.target === 'string' && opts.target.trim() ? opts.target.trim() : undefined;
      const hasSemantic = !!semanticLocatorFromOptions(opts ?? {});
      if (explicitTarget && hasSemantic) {
        emitFailure({
          code: 'usage_error',
          message: 'Pass either --target or semantic locator flags (--role/--name/--label/etc.), not both.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const nth = parseNthFlag(opts?.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (!explicitTarget && !hasSemantic && nth !== null) {
        emitFailure({
          code: 'usage_error',
          message: '--nth requires --target or semantic locator flags.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const validatedFiles = validatePasteFilePaths(files);
      if ('error' in validatedFiles) {
        emitFailure(validatedFiles.error, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const beforeUrl = await captureBeforeUrl(page);
      let resolved: { target: string; resolveOpts: ResolveOptions } | null = null;
      if (explicitTarget || hasSemantic || hasLoneExactOption(opts ?? {})) {
        resolved = await resolveWriteTargetOrPrint(page, explicitTarget, opts ?? {}, nth);
        if (!resolved) return;
      }
      const result = await page.pasteFiles(validatedFiles.files, {
        ...(resolved ? { target: resolved.target, ...resolved.resolveOpts } : {}),
      });
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({ ...result, ...(changes ? { changes } : {}) });
    }));

  addBrowserTabOption(
    addPrefixedSemanticLocatorOptions(
      addPrefixedSemanticLocatorOptions(browser.command('drag'), 'from'),
      'to',
    )
      .argument('[source]', 'Snapshot ref/Playwright/CSS selector to drag from, or omit with --from-role/--from-name/etc.')
      .argument('[target]', 'Snapshot ref/Playwright/CSS selector to drop onto, or omit with --to-role/--to-name/etc.')
      .option('--from-nth <n>', 'Pick the nth match for <source> (0-based, or -1 for last)')
      .option('--to-nth <n>', 'Pick the nth match for <target> (0-based, or -1 for last)')
      .description('Drag one element to another — JSON envelope {dragged, source, target, source_matches_n, target_matches_n}'),
  )
    .action(browserAction(async (page, source, target, opts = {}) => {
      if (typeof page.drag !== 'function') throw new Error('browser drag is not supported by this browser backend');
      const fromNth = parseNthFlag(opts.fromNth, '--from-nth');
      if (fromNth && typeof fromNth === 'object' && 'error' in fromNth) {
        emitFailure({ code: 'usage_error', message: fromNth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const toNth = parseNthFlag(opts.toNth, '--to-nth');
      if (toNth && typeof toNth === 'object' && 'error' in toNth) {
        emitFailure({ code: 'usage_error', message: toNth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const beforeUrl = await captureBeforeUrl(page);
      const resolvedSource = await resolvePrefixedWriteTargetOrPrint(page, source, opts, 'from', 'source', fromNth);
      if (!resolvedSource) return;
      const resolvedTarget = await resolvePrefixedWriteTargetOrPrint(page, target, opts, 'to', 'target', toNth);
      if (!resolvedTarget) return;
      const result = await page.drag(resolvedSource.target, resolvedTarget.target, {
        from: resolvedSource.resolveOpts,
        to: resolvedTarget.resolveOpts,
      });
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({ ...result, ...(changes ? { changes } : {}) });
    }));

  const runFillOrClearCommand = async (
    page: Awaited<ReturnType<typeof getBrowserPage>>,
    explicitTarget: string,
    semantic: SemanticFindOptions | null,
    value: string,
    opts: Record<string, unknown>,
    nth: number | null,
    isClear: boolean,
  ): Promise<void> => {
    const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
    const beforeUrl = await captureBeforeUrl(page);

    const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth);
    const atomic = await tryAtomicLocatorInteract(page, 'fill', candidate, { value });
    if (atomic.handled) {
      if (atomic.data.filled !== true || typeof atomic.data.matches_n !== 'number') {
        throw unconfirmedCliInteract(isClear ? 'clear' : 'fill');
      }
      if (atomic.data.verified === false) {
        emitFailure({
          code: 'value_mismatch',
          message: 'The input did not retain the requested value.',
          expected: value,
          actual: atomic.data.actual,
        });
        return;
      }
      const actual = typeof atomic.data.actual === 'string' ? atomic.data.actual : value;
      const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
      emitResult({
        ...(isClear ? { cleared: true } : {}),
        filled: true,
        verified: true,
        ...(explicitTarget ? { target: explicitTarget } : {}),
        ...(semanticWithNth ? { locator: semanticWithNth } : {}),
        text: value,
        actual,
        length: typeof atomic.data.length === 'number' ? atomic.data.length : actual.length,
        matches_n: atomic.data.matches_n,
        match_level: atomic.data.match_level ?? 'exact',
        ...(atomic.data.mode ? { mode: atomic.data.mode } : {}),
        ...(changes ? { changes } : {}),
      });
      return;
    }

    const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
    if (!resolved) return;
    const result = await page.fillText(resolved.target, value, resolved.resolveOpts);
    if (!result.verified) {
      emitFailure({
        code: 'value_mismatch',
        message: 'The input did not retain the requested value.',
        expected: value,
        actual: result.actual,
      });
      return;
    }
    const changes = await resolveActionChanges(page, beforeUrl);
    emitResult({
      ...(isClear ? { cleared: true } : {}),
      filled: result.filled,
      verified: result.verified,
      target: resolved.target,
      text: value,
      actual: result.actual,
      length: result.length,
      matches_n: result.matches_n,
      match_level: result.match_level,
      ...(result.mode ? { mode: result.mode } : {}),
      ...(changes ? { changes } : {}),
    });
  };

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('fill'))
      .argument('[targetOrText]', 'Snapshot ref/Playwright/CSS target, or text when using --role/--name/etc.')
      .argument('[text]', 'Text to set exactly')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Set input/textarea/contenteditable text exactly and verify the value — JSON envelope {filled, verified, text, actual}'),
  )
    .action(browserAction(async (page, targetOrText, text, opts = {}) => {
      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const extracted = extractWriteTargetAndValueInputs(targetOrText, text, opts, 'text');
      if (!extracted) return;
      await runFillOrClearCommand(page, extracted.explicitTarget, extracted.semantic, extracted.value, opts, nth, false);
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('clear'))
      .argument('[target]', 'Snapshot ref, Playwright/CSS selector, or omit when using --role/--name/etc.')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Clear an input/textarea/contenteditable field and verify it is empty'),
  )
    .action(browserAction(async (page, target, opts = {}) => {
      const validated = validateSingleTargetInput(target, opts);
      if (!validated) return;
      await runFillOrClearCommand(page, validated.explicitTarget, validated.semantic, '', opts, validated.nth, true);
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('select'))
      .argument('[targetOrOption]', 'Snapshot ref/Playwright/CSS target, or option text when using --role/--name/etc.')
      .argument('[option]', 'Option text (or value) to select')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last)')
      .description('Select dropdown option — JSON envelope {selected, target, matches_n}'),
  )
    .action(browserAction(async (page, targetOrOption, option, opts = {}) => {
      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const extracted = extractWriteTargetAndValueInputs(targetOrOption, option, opts, 'option');
      if (!extracted) return;
      const { explicitTarget, semantic, value } = extracted;
      const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
      const beforeUrl = await captureBeforeUrl(page);

      const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth);
      const atomic = await tryAtomicLocatorInteract(
        page,
        'select-option',
        candidate,
        { values: [value] },
        { forSelect: true },
      );
      if (atomic.handled) {
        const chosenList = Array.isArray(atomic.data.values)
          ? atomic.data.values
          : (Array.isArray(atomic.data.selected) ? atomic.data.selected : null);
        if (chosenList === null || typeof atomic.data.matches_n !== 'number') {
          throw unconfirmedCliInteract('select');
        }
        const selectedVal = typeof atomic.data.value === 'string' && atomic.data.value
          ? atomic.data.value
          : (chosenList[0] !== undefined ? String(chosenList[0]) : value);
        const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
        emitResult({
          selected: selectedVal,
          ...(explicitTarget ? { target: explicitTarget } : {}),
          ...(semanticWithNth ? { locator: semanticWithNth } : {}),
          matches_n: atomic.data.matches_n,
          match_level: atomic.data.match_level ?? 'exact',
          ...(changes ? { changes } : {}),
        });
        return;
      }

      const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
      if (!resolved) return;
      const { matches_n, match_level } = await resolveRef(page, resolved.target, resolved.resolveOpts);
      const result = await page.evaluate(selectResolvedJs(value)) as
        | { error?: string; selected?: string; available?: string[] }
        | null;
      if (result?.error) {
        emitFailure({
          code: result.error === 'Not a <select>' ? 'not_a_select' : 'option_not_found',
          message: result.error,
          ...(result.available && { available: result.available }),
          matches_n,
        }, EXIT_CODES.GENERIC_ERROR);
        return;
      }
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({
        selected: result?.selected ?? value,
        target: resolved.target,
        matches_n,
        match_level,
        ...(changes ? { changes } : {}),
      });
    }));

  addBrowserTabOption(browser.command('keys').argument('<key>', 'Key to press (Enter, Escape, Tab, Control+a)'))
    .description('Press keyboard key')
    .action(browserAction(async (page, key) => {
      await page.pressKey(key);
      emitResult(`Pressed: ${key}`);
    }));

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('press'))
      .argument('[targetOrKey]', 'Key to press (e.g. Enter, Control+a), or target ref/selector when [key] is also given')
      .argument('[key]', 'Key to press when a target ref/selector is given first')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last) when targeting an element')
      .description('Press a keyboard key or chord (optionally focusing a target element first)'),
  )
    .action(browserAction(async (page, targetOrKey: string | undefined, key: string | undefined, opts = {}) => {
      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (hasLoneExactOption(opts)) {
        emitFailure({
          code: 'usage_error',
          message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const semantic = semanticLocatorFromOptions(opts);
      if (semantic) {
        if (key !== undefined) {
          emitFailure({
            code: 'usage_error',
            message: 'When using semantic locator flags, pass only <key> as the positional argument.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        if (targetOrKey === undefined || (!String(targetOrKey).trim() && targetOrKey !== ' ')) {
          emitFailure({
            code: 'usage_error',
            message: 'Missing key to press.',
            hint: 'With semantic locator flags, pass the key as the positional argument (e.g. opencli browser press --role textbox --name Search Enter).',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
      } else if (targetOrKey === undefined || (!String(targetOrKey).trim() && targetOrKey !== ' ')) {
        emitFailure({
          code: 'usage_error',
          message: 'Missing key to press.',
          hint: 'Examples: opencli browser press Enter; opencli browser press "#q" Enter',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const isTargeted = Boolean(semantic) || key !== undefined;
      if (!isTargeted && nth !== null) {
        emitFailure({
          code: 'usage_error',
          message: '--nth requires a target selector or semantic locator flags.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const beforeUrl = await captureBeforeUrl(page);

      if (!isTargeted) {
        const keyName = String(targetOrKey);
        const host = page as IPage & InternalLocatorHost;
        if (typeof host.locatorInteract === 'function') {
          try {
            const res = await host.locatorInteract('press', undefined, { key: keyName });
            const data = (res.data && typeof res.data === 'object' ? res.data : {}) as Record<string, unknown>;
            if (data.pressed !== true) throw unconfirmedCliInteract('key press');
            const changes = await resolveActionChanges(page, beforeUrl, res.pageMeta);
            emitResult({
              pressed: true,
              key: keyName,
              ...(changes ? { changes } : {}),
            });
            return;
          } catch (err) {
            if (!isUnsupportedBrowserAction(err, 'interact')) {
              throw normalizeInteractError(err);
            }
          }
        }
        if (typeof page.press === 'function' && typeof page.pressKey !== 'function') {
          await page.press(keyName);
        } else {
          await page.pressKey(keyName);
        }
        const changes = await resolveActionChanges(page, beforeUrl);
        emitResult({
          pressed: true,
          key: keyName,
          ...(changes ? { changes } : {}),
        });
        return;
      }

      const explicitTarget = semantic ? '' : String(targetOrKey).trim();
      const keyName = semantic ? String(targetOrKey) : String(key);
      if (!keyName.trim() && keyName !== ' ') {
        emitFailure({ code: 'usage_error', message: 'Missing key to press.' }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;

      // For targeted `press`, allow plain CSS (`#q`) on atomic `locatorInteract` as well when available.
      const candidate = buildDaemonLocatorForCliTarget(page, explicitTarget, semantic, nth, true);
      const atomic = await tryAtomicLocatorInteract(page, 'press', candidate, { key: keyName });
      if (atomic.handled) {
        if (atomic.data.pressed !== true) throw unconfirmedCliInteract('key press');
        const changes = await resolveActionChanges(page, beforeUrl, atomic.pageMeta);
        emitResult({
          pressed: true,
          key: keyName,
          ...(explicitTarget ? { target: explicitTarget } : {}),
          ...(semanticWithNth ? { locator: semanticWithNth } : {}),
          ...(typeof atomic.data.matches_n === 'number' ? { matches_n: atomic.data.matches_n } : {}),
          ...(atomic.data.match_level ? { match_level: atomic.data.match_level } : {}),
          ...(changes ? { changes } : {}),
        });
        return;
      }

      const resolved = await resolveWriteTargetOrPrint(page, explicitTarget || undefined, opts, nth);
      if (!resolved) return;
      let matches_n: number | undefined;
      let match_level: TargetMatchLevel | undefined;
      if (typeof page.focus === 'function') {
        const focusRes = await page.focus(resolved.target, resolved.resolveOpts);
        matches_n = focusRes.matches_n;
        match_level = focusRes.match_level;
      } else {
        const clickRes = await page.click(resolved.target, resolved.resolveOpts);
        matches_n = clickRes.matches_n;
        match_level = clickRes.match_level;
      }
      await page.pressKey(keyName);
      const changes = await resolveActionChanges(page, beforeUrl);
      emitResult({
        pressed: true,
        key: keyName,
        target: resolved.target,
        ...(matches_n !== undefined ? { matches_n } : {}),
        ...(match_level ? { match_level } : {}),
        ...(changes ? { changes } : {}),
      });
    }));

  addBrowserTabOption(
    browser.command('dialog')
      .argument('[action]', 'Dialog action: status, accept, or dismiss', 'status')
      .option('--prompt <text>', 'Prompt input text when accepting a prompt() dialog')
      .option('--text <text>', 'Alias for --prompt <text>')
      .description('Inspect, accept, or dismiss a blocking JavaScript alert/confirm/prompt dialog'),
  )
    .action(browserAction(async (page, rawAction?: string, opts?: { prompt?: string; text?: string }) => {
      const dialogAction = String(rawAction ?? 'status').trim().toLowerCase();
      if (dialogAction !== 'status' && dialogAction !== 'accept' && dialogAction !== 'dismiss') {
        emitFailure({
          code: 'usage_error',
          message: `Dialog action must be "status", "accept", or "dismiss", got "${String(rawAction)}"`,
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (opts?.prompt !== undefined && opts?.text !== undefined && opts.prompt !== opts.text) {
        emitFailure({
          code: 'usage_error',
          message: 'Pass either --prompt <text> or --text <text>, not conflicting values.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const promptText = opts?.prompt ?? opts?.text;
      if (promptText !== undefined && dialogAction !== 'accept') {
        emitFailure({
          code: 'usage_error',
          message: '--prompt can only be used with "browser dialog accept".',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      if (typeof page.handleDialog === 'function') {
        try {
          const res = await page.handleDialog(dialogAction, promptText);
          const sanitizedDialog: BrowserDialogInfo | null = res.dialog
            ? {
                type: res.dialog.type,
                message: res.dialog.message,
                url: res.dialog.url,
                openedAt: res.dialog.openedAt,
              }
            : null;
          emitResult({
            open: Boolean(res.open),
            ...(res.handled ? { handled: res.handled } : {}),
            dialog: sanitizedDialog,
          });
          return;
        } catch (err) {
          const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
          const message = getErrorMessage(err);
          if (code === 'no_javascript_dialog' || message.toLowerCase().includes('no dialog')) {
            emitFailure({
              code: 'no_javascript_dialog',
              message: 'No JavaScript dialog is currently open.',
            }, EXIT_CODES.USAGE_ERROR);
            return;
          }
          throw err;
        }
      }

      if (dialogAction === 'status') {
        throw new CliError(
          'unsupported_operation',
          'This browser session does not support JavaScript dialog status inspection.',
          'Update Browser Bridge and retry.',
        );
      }
      if (typeof page.handleJavaScriptDialog !== 'function') {
        throw new Error('This browser session does not support JavaScript dialog handling');
      }
      try {
        await page.handleJavaScriptDialog(dialogAction === 'accept', promptText);
      } catch (err) {
        const message = getErrorMessage(err);
        if (message.toLowerCase().includes('no dialog')) {
          emitFailure({
            code: 'no_javascript_dialog',
            message: 'No JavaScript dialog is currently open.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        throw err;
      }
      emitResult({
        handled: true,
        action: dialogAction,
        ...(promptText !== undefined ? { text: promptText } : {}),
      });
    }));

  // ── Wait commands ──

  const VALID_WAIT_STATES = new Set<LocatorWaitState>(['visible', 'hidden', 'attached', 'detached']);

  function parseUrlWaitMatcher(rawPattern: string): string | RegExp {
    const trimmed = rawPattern.trim();
    const flaggedRegex = /^\/(.+)\/([gimsuvy]+)$/.exec(trimmed);
    if (flaggedRegex) {
      try {
        return new RegExp(flaggedRegex[1], flaggedRegex[2]);
      } catch {
        return trimmed;
      }
    }
    if ((trimmed.startsWith('/^') || trimmed.endsWith('$/')) && trimmed.length > 2 && trimmed.startsWith('/') && trimmed.endsWith('/')) {
      try {
        return new RegExp(trimmed.slice(1, -1));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('wait'))
      .argument('[type]', 'selector, text, url, time, xhr, download (or omit when using semantic/--selector flags)')
      .argument('[value]', 'CSS/Playwright selector, text, URL pattern, seconds, XHR regex, or download pattern')
      .option('--selector <sel>', 'Element selector to wait for (alternative to `wait selector <sel>`)')
      .option('--css <sel>', 'Alias for --selector <sel>')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last) when waiting on a locator')
      .option('--state <state>', 'Element wait state: visible, hidden, attached, or detached')
      .option('--timeout <duration>', 'Timeout duration (ms by default, or with suffix like 500ms, 5s, 2m)', '10000')
      .description('Wait for selector/locator state, text, URL, time, matching XHR, or browser download'),
  )
    .action(browserAction(async (page, type: string | undefined, value: string | undefined, opts: Record<string, unknown> = {}) => {
      const parsedTimeout = parseDurationMs(opts.timeout ?? '10000', 'timeout');
      if (parsedTimeout === null || (typeof parsedTimeout === 'object' && 'error' in parsedTimeout) || parsedTimeout <= 0) {
        emitFailure({
          code: 'usage_error',
          message: parsedTimeout && typeof parsedTimeout === 'object' && 'error' in parsedTimeout
            ? parsedTimeout.error
            : `--timeout must be a positive duration (e.g. 5000, 5s), got "${String(opts.timeout)}"`,
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const timeout = parsedTimeout;
      setDaemonCommandTimeoutSeconds(Math.ceil(timeout / 1000));
      try {

      let explicitState: LocatorWaitState | undefined;
      if (opts.state !== undefined) {
        const normalizedState = String(opts.state).trim().toLowerCase() as LocatorWaitState;
        if (!VALID_WAIT_STATES.has(normalizedState)) {
          emitFailure({
            code: 'usage_error',
            message: `--state must be one of: visible, hidden, attached, detached (got "${String(opts.state)}")`,
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        explicitState = normalizedState;
      }

      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (hasLoneExactOption(opts)) {
        emitFailure({
          code: 'usage_error',
          message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const selInput = resolveSelectorInput(undefined, { selector: opts.selector, css: opts.css });
      if ('error' in selInput) {
        emitFailure(selInput.error, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const flagSelector = selInput.selector;
      const semantic = semanticLocatorFromOptions(opts);
      if (flagSelector && semantic) {
        emitFailure({
          code: 'usage_error',
          message: 'Pass either --selector/--css or semantic locator flags, not both.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      // Flag-driven element wait: `browser wait --role dialog --state hidden` or `browser wait --selector .modal`
      if (semantic || flagSelector) {
        if (type !== undefined && type !== 'selector') {
          emitFailure({
            code: 'usage_error',
            message: `Cannot combine wait type "${type}" with element locator flags.`,
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        if (type === 'selector' && value !== undefined) {
          emitFailure({
            code: 'usage_error',
            message: 'Pass either a positional selector or locator flags, not both.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const waitState: LocatorWaitState = explicitState ?? 'visible';
        const semanticWithNth = semantic ? (nth !== null ? { ...semantic, nth } : semantic) : null;
        const candidate = buildDaemonLocatorForCliTarget(page, flagSelector ?? '', semantic, nth, true);
        const atomic = await tryAtomicLocatorInteract(page, 'wait', candidate, { state: waitState, timeoutMs: timeout });
        if (atomic.handled) {
          emitResult({
            waited: true,
            state: waitState,
            ...(flagSelector ? { target: flagSelector } : {}),
            ...(semanticWithNth ? { locator: semanticWithNth } : {}),
            ...(typeof atomic.data.matches_n === 'number' ? { matches_n: atomic.data.matches_n } : {}),
          });
          return;
        }

        if (flagSelector) {
          const selectorWithNth = nth !== null ? `${flagSelector} >> nth=${nth}` : flagSelector;
          if (typeof page.waitForSelector === 'function') {
            await page.waitForSelector(selectorWithNth, { state: waitState, timeout });
          } else {
            await page.wait({
              selector: flagSelector,
              ...(explicitState ? { state: explicitState } : {}),
              timeout: timeout / 1000,
            });
          }
          emitResult({ waited: true, state: waitState, target: flagSelector });
          return;
        }

        const serialized = trySerializeSemanticToPlaywrightSelector(semanticWithNth!);
        if (serialized && typeof page.waitForSelector === 'function') {
          await page.waitForSelector(serialized, { state: waitState, timeout });
          emitResult({ waited: true, state: waitState, locator: semanticWithNth });
          return;
        }

        const step: LocatorStep = { ...semanticWithNth! };
        const evalRes = await page.evaluate(
          buildLocatorWaitAndResolveJs([step], [], {
            timeoutMs: timeout,
            state: waitState,
            requireUnique: false,
          }),
        ) as { ok?: boolean; code?: string; message?: string; hint?: string; matches_n?: number } | null;
        if (!evalRes || evalRes.ok !== true) {
          emitFailure({
            code: evalRes?.code ?? 'locator_timeout',
            message: evalRes?.message ?? `Locator did not reach state "${waitState}" within ${timeout}ms`,
            ...(evalRes?.hint ? { hint: evalRes.hint } : {}),
          }, EXIT_CODES.GENERIC_ERROR);
          return;
        }
        emitResult({
          waited: true,
          state: waitState,
          locator: semanticWithNth,
          ...(typeof evalRes.matches_n === 'number' ? { matches_n: evalRes.matches_n } : {}),
        });
        return;
      }

      if (!type) {
        emitFailure({
          code: 'usage_error',
          message: 'Missing wait type or locator flags. Use: selector, text, url, time, xhr, download, or --role/--name/--selector.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      if (explicitState && type !== 'selector') {
        emitFailure({
          code: 'usage_error',
          message: `--state can only be used with element/selector waits, not "wait ${type}".`,
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      if (type === 'time') {
        const rawTime = value ?? '2';
        let seconds: number;
        if (/[a-z]/i.test(rawTime)) {
          const ms = parseDurationMs(rawTime, 'time');
          if (ms === null || (typeof ms === 'object' && 'error' in ms) || ms < 0) {
            emitFailure({ code: 'usage_error', message: `Invalid wait duration "${rawTime}".` }, EXIT_CODES.USAGE_ERROR);
            return;
          }
          seconds = ms / 1000;
        } else {
          seconds = Number.parseFloat(rawTime);
          if (!Number.isFinite(seconds) || seconds < 0) {
            emitFailure({ code: 'usage_error', message: `Invalid wait seconds "${rawTime}".` }, EXIT_CODES.USAGE_ERROR);
            return;
          }
        }
        await page.wait(seconds);
        emitResult(`Waited ${seconds}s`);
      } else if (type === 'selector') {
        if (!value) { emitFailure('Missing CSS selector', EXIT_CODES.USAGE_ERROR); return; }
        const waitState: LocatorWaitState = explicitState ?? 'visible';
        const parsed = parseTargetInput(value);
        if (parsed.kind === 'locator' || parsed.kind === 'ref' || explicitState !== undefined || nth !== null) {
          const candidate = buildDaemonLocatorForCliTarget(page, value, null, nth, true);
          const atomic = await tryAtomicLocatorInteract(page, 'wait', candidate, { state: waitState, timeoutMs: timeout });
          if (atomic.handled) {
            emitResult(explicitState ? `Element "${value}" reached state "${waitState}"` : `Element "${value}" appeared`);
            return;
          }
          const selectorForWait = nth !== null && parsed.kind !== 'ref' ? `${value} >> nth=${nth}` : value;
          if (typeof page.waitForSelector === 'function') {
            await page.waitForSelector(selectorForWait, { state: waitState, timeout });
            emitResult(explicitState ? `Element "${value}" reached state "${waitState}"` : `Element "${value}" appeared`);
            return;
          }
        }
        if (typeof page.waitForSelector === 'function') {
          await page.waitForSelector(value, { state: explicitState ?? 'attached', timeout });
        } else {
          await page.wait({
            selector: value,
            ...(explicitState ? { state: explicitState } : {}),
            timeout: timeout / 1000,
          });
        }
        emitResult(explicitState ? `Element "${value}" reached state "${explicitState}"` : `Element "${value}" appeared`);
      } else if (type === 'url') {
        if (!value || !value.trim()) {
          emitFailure({
            code: 'usage_error',
            message: 'Missing URL pattern for "browser wait url <pattern>".',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const matcher = parseUrlWaitMatcher(value);
        if (typeof page.waitForURL === 'function') {
          await page.waitForURL(matcher, { timeout });
        } else if (typeof page.getCurrentUrl === 'function') {
          const deadline = Date.now() + timeout;
          let matchedUrl: string | null = null;
          while (Date.now() <= deadline) {
            const cur = await page.getCurrentUrl();
            if (cur) {
              const ok = matcher instanceof RegExp
                ? matcher.test(cur)
                : (matcher.includes('*')
                  ? new RegExp('^' + matcher.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/(?<!\.)\*/g, '[^/]*') + '$').test(cur)
                  : cur === matcher || cur.includes(matcher));
              if (ok) { matchedUrl = cur; break; }
            }
            if (Date.now() >= deadline) break;
            await new Promise((r) => setTimeout(r, 50));
          }
          if (!matchedUrl) {
            throw new TimeoutError(
              'waitForURL',
              Math.max(1, Math.ceil(timeout / 1000)),
              `Current URL did not match "${value}" within ${timeout}ms.`,
            );
          }
        } else {
          throw new CliError('unsupported_operation', 'This browser session does not support waitForURL.', 'Update Browser Bridge and retry.');
        }
        const finalUrl = await page.getCurrentUrl?.() ?? page.url?.() ?? value;
        emitResult({ waited: true, type: 'url', pattern: value, url: finalUrl });
      } else if (type === 'text') {
        if (!value) { emitFailure('Missing text', EXIT_CODES.USAGE_ERROR); return; }
        await page.wait({ text: value, timeout: timeout / 1000 });
        emitResult(`Text "${value}" appeared`);
      } else if (type === 'xhr') {
        if (!value) { emitFailure('Missing XHR URL regex', EXIT_CODES.USAGE_ERROR); return; }
        let re: RegExp;
        try { re = new RegExp(value); } catch (err) {
          emitFailure(`Invalid regex "${value}": ${err instanceof Error ? err.message : String(err)}`, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const hasSessionCapture = await page.startNetworkCapture?.() ?? false;
        if (!hasSessionCapture) {
          try { await page.evaluate(NETWORK_INTERCEPTOR_JS); } catch { /* non-fatal */ }
        }
        await captureNetworkItems(page);
        const deadline = Date.now() + timeout;
        const pollMs = 400;
        let matched: BrowserNetworkItem | null = null;
        while (Date.now() < deadline && !matched) {
          const items = await captureNetworkItems(page);
          matched = items.find((e) => re.test(e.url)) ?? null;
          if (!matched) await new Promise((r) => setTimeout(r, pollMs));
        }
        if (!matched) {
          emitFailure({
            code: 'xhr_not_seen',
            message: `No captured XHR matched /${value}/ within ${timeout}ms`,
            hint: 'Check the pattern against `browser network` output; the endpoint may not have fired yet, or capture is disabled.',
          }, EXIT_CODES.GENERIC_ERROR);
          return;
        }
        emitResult({
          matched: { url: matched.url, status: matched.status, contentType: matched.ct },
        });
      } else if (type === 'download') {
        if (typeof page.waitForDownload !== 'function') {
          emitFailure({
            code: 'download_wait_unavailable',
            message: 'The active browser backend does not support download lifecycle waits.',
            hint: 'Use the Browser Bridge extension version 1.0.8 or newer, then retry the command.',
          }, EXIT_CODES.GENERIC_ERROR);
          return;
        }
        const result = await page.waitForDownload(String(value ?? ''), timeout) as BrowserDownloadWaitResult;
        if (!result.downloaded) {
          const code = result.state === 'interrupted' && result.id !== undefined ? 'download_failed' : 'download_not_seen';
          emitFailure({
            code,
            download: result,
            message: result.error ?? `No download matched "${value ?? '*'}" within ${timeout}ms`,
            hint: 'Check the pattern against the expected filename or URL; use a longer --timeout if the download starts slowly.',
          }, EXIT_CODES.GENERIC_ERROR);
          return;
        }
        emitResult(result);
      } else {
        emitFailure(`Unknown wait type "${type}". Use: selector, text, url, time, xhr, or download`, EXIT_CODES.USAGE_ERROR);
      }
      } finally {
        setDaemonCommandTimeoutSeconds(null);
      }
    }));

  // ── Multi-step Playwright `run-code` & in-page `eval` ──

  async function readStdinCode(explicitDash: boolean): Promise<string | null> {
    const stdin = process.stdin;
    if (!stdin) return null;
    if (!explicitDash && stdin.isTTY) return null;
    if (stdin.readableEnded) return '';

    return await new Promise<string | null>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let receivedAny = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        stdin.removeListener('data', onData);
        stdin.removeListener('end', onEnd);
        stdin.removeListener('error', onError);
      };

      const onData = (chunk: Buffer | string) => {
        receivedAny = true;
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : chunk);
      };

      const onEnd = () => {
        cleanup();
        resolve(Buffer.concat(chunks).toString('utf-8'));
      };

      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };

      // When no explicit "-" was passed and `stdin.isTTY` is falsy (e.g. a parent
      // process spawned with an unclosed default `stdio: 'pipe'`), avoid hanging
      // forever when no bytes are buffered and none arrive within a short first-byte
      // window. Explicit `browser run-code -` waits indefinitely for EOF.
      if (!explicitDash && stdin.readableLength === 0) {
        idleTimer = setTimeout(() => {
          if (!receivedAny) {
            cleanup();
            stdin.pause?.();
            resolve(null);
          }
        }, 50);
        idleTimer.unref?.();
      }

      stdin.on('data', onData);
      stdin.on('end', onEnd);
      stdin.on('error', onError);
      stdin.resume?.();
    });
  }

  addBrowserTabOption(
    browser.command('run-code')
      .argument('[code]', 'Async Playwright snippet (`async (page, arg) => { ... }` or top-level `await`), or "-" for stdin')
      .option('--file <path>', 'Read JavaScript snippet from a local file')
      .option('--arg <json>', 'JSON argument passed as the second parameter `arg`')
      .option('--max-chars <n>', 'Max serialized result characters before truncation', String(DEFAULT_RUN_CODE_MAX_CHARS))
      .option('--timeout <duration>', 'Execution timeout (e.g. 30000, 30s)')
      .description('Execute a multi-step Playwright snippet against the browser session page'),
  )
    .action(browserAction(async (
      page,
      inlineCode: string | undefined,
      opts: { file?: string; arg?: string; maxChars?: string; timeout?: string } = {},
    ) => {
      if (inlineCode !== undefined && opts.file !== undefined) {
        emitFailure({
          code: 'usage_error',
          message: 'Pass either [code] or --file <path>, not both.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const parsedMaxChars = parsePositiveIntFlag(opts.maxChars ?? String(DEFAULT_RUN_CODE_MAX_CHARS), '--max-chars');
      if (parsedMaxChars === null || (typeof parsedMaxChars === 'object' && 'error' in parsedMaxChars)) {
        emitFailure({
          code: 'usage_error',
          message: parsedMaxChars && typeof parsedMaxChars === 'object' ? parsedMaxChars.error : '--max-chars must be a positive integer.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      let timeoutMs: number | undefined;
      if (opts.timeout !== undefined) {
        const parsedTimeout = parseDurationMs(opts.timeout, 'timeout');
        if (parsedTimeout === null || (typeof parsedTimeout === 'object' && 'error' in parsedTimeout) || parsedTimeout <= 0) {
          emitFailure({
            code: 'usage_error',
            message: parsedTimeout && typeof parsedTimeout === 'object' && 'error' in parsedTimeout
              ? parsedTimeout.error
              : `--timeout must be a positive duration, got "${String(opts.timeout)}"`,
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        timeoutMs = parsedTimeout;
      }

      let parsedArg: unknown;
      if (opts.arg !== undefined) {
        try {
          parsedArg = JSON.parse(opts.arg);
        } catch (err) {
          emitFailure({
            code: 'usage_error',
            message: `Invalid JSON for --arg: ${err instanceof Error ? err.message : String(err)}`,
            hint: 'Pass valid JSON, e.g. --arg \'{"query":"opencli"}\'.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
      }

      let sourceCode: string | null = null;
      if (opts.file !== undefined) {
        const rawPath = String(opts.file).trim();
        if (!rawPath) {
          emitFailure({ code: 'usage_error', message: '--file requires a non-empty file path.' }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        const expanded = rawPath === '~' || rawPath.startsWith(`~${path.sep}`)
          ? path.join(os.homedir(), rawPath.slice(2))
          : rawPath;
        const resolvedPath = path.resolve(expanded);
        if (!fs.existsSync(resolvedPath)) {
          emitFailure({
            code: 'file_not_found',
            message: `File not found: ${resolvedPath}`,
            hint: 'Check the --file path or pass an inline snippet / "-" for stdin.',
          }, EXIT_CODES.USAGE_ERROR);
          return;
        }
        try {
          if (!fs.statSync(resolvedPath).isFile()) {
            emitFailure({
              code: 'not_a_file',
              message: `Not a regular file: ${resolvedPath}`,
              hint: 'Pass a readable JavaScript file path to --file.',
            }, EXIT_CODES.USAGE_ERROR);
            return;
          }
          sourceCode = fs.readFileSync(resolvedPath, 'utf-8');
        } catch (err) {
          emitFailure({
            code: 'file_read_error',
            message: `Could not read --file "${resolvedPath}": ${err instanceof Error ? err.message : String(err)}`,
            hint: 'Check that the file exists and has read permissions.',
          }, EXIT_CODES.EMPTY_RESULT);
          return;
        }
      } else if (inlineCode === '-') {
        try {
          sourceCode = await readStdinCode(true);
        } catch (err) {
          emitFailure({
            code: 'stdin_read_error',
            message: `Could not read code from stdin: ${err instanceof Error ? err.message : String(err)}`,
            hint: 'Pipe a valid UTF-8 snippet to stdin or pass --file <path>.',
          }, EXIT_CODES.EMPTY_RESULT);
          return;
        }
      } else if (inlineCode !== undefined) {
        sourceCode = inlineCode;
      } else {
        try {
          sourceCode = await readStdinCode(false);
        } catch (err) {
          emitFailure({
            code: 'stdin_read_error',
            message: `Could not read code from stdin: ${err instanceof Error ? err.message : String(err)}`,
            hint: 'Pipe a valid UTF-8 snippet to stdin or pass an inline snippet.',
          }, EXIT_CODES.EMPTY_RESULT);
          return;
        }
      }

      if (!sourceCode || !sourceCode.trim()) {
        emitFailure({
          code: 'usage_error',
          message: 'Missing JavaScript code for "browser run-code".',
          hint: 'Pass an inline snippet, --file <path>, or pipe via stdin / "-".',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      if (timeoutMs !== undefined) {
        setDaemonCommandTimeoutSeconds(Math.ceil(timeoutMs / 1000));
      }
      let out;
      try {
        out = await runBrowserCode(page, sourceCode, {
          ...(opts.arg !== undefined ? { arg: parsedArg } : {}),
          maxChars: parsedMaxChars,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
      } finally {
        if (timeoutMs !== undefined) {
          setDaemonCommandTimeoutSeconds(null);
        }
      }

      emitResult({
        result: out.result === undefined ? null : out.result,
        ...(out.truncated ? { truncated: true, total_chars: out.totalChars } : {}),
        logs: out.logs,
        changes: out.changes,
      });
    }));

  addBrowserTabOption(
    browser.command('eval')
      .argument('<js>', 'JavaScript code')
      .option('--frame <index>', 'Cross-origin iframe index from "browser frames"')
      .description('Execute JS in page context, return result'),
  )
    .action(browserAction(async (page, js, opts) => {
      let result: unknown;
      if (opts.frame !== undefined) {
        const frameIndex = Number.parseInt(opts.frame, 10);
        if (!Number.isInteger(frameIndex) || frameIndex < 0) {
          emitFailure(`Invalid frame index "${opts.frame}". Use a 0-based index from "browser frames".`, EXIT_CODES.USAGE_ERROR);
          return;
        }
        if (!page.evaluateInFrame) {
          throw new Error('This browser session does not support frame-targeted evaluation');
        }
        result = await page.evaluateInFrame(js, frameIndex);
      } else {
        result = await page.evaluate(js);
      }
      emitResult(result);
    }));

  // ── Extract (content reading) ──

  const EXTRACT_RESOLVED_ROOT_JS = `(() => {
    const root = window.__resolved;
    if (!root || root.nodeType !== 1) return { notFound: true };
    const clone = root.cloneNode(true);
    const drop = [
      'script', 'style', 'noscript', 'template',
      'nav', 'header', 'footer', 'aside',
      'iframe', 'svg', 'canvas',
      'form', 'button', 'input', 'select', 'textarea',
      '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[role="complementary"]',
      '[aria-hidden="true"]',
    ];
    for (const q of drop) {
      for (const n of clone.querySelectorAll(q)) n.remove();
    }
    const walker = document.createTreeWalker(clone, NodeFilter.SHOW_ELEMENT);
    let n = walker.currentNode;
    while (n) {
      if (n.nodeType === 1) {
        const el = n;
        for (const a of [...el.attributes]) {
          if (a.name.startsWith('on') || a.name === 'style' || a.name.startsWith('data-')) el.removeAttribute(a.name);
        }
      }
      n = walker.nextNode();
    }
    return { ok: true, url: location.href, title: document.title || '', html: clone.outerHTML || '' };
  })()`;

  addBrowserTabOption(
    addSemanticLocatorOptions(browser.command('extract'))
      .argument('[target]', 'Optional CSS selector, Playwright selector, or snapshot ref scope; defaults to <main>/<article>/<body>')
      .option('--selector <css>', 'Selector scope; defaults to <main>/<article>/<body>')
      .option('--css <css>', 'Alias for --selector <css>')
      .option('--nth <n>', 'Pick the nth match (0-based, or -1 for last) when scoping to a multi-match locator')
      .option('--chunk-size <chars>', 'Target chunk size in chars', '20000')
      .option('--start <char>', 'Start offset (use next_start_char from a previous extract)', '0')
      .description('Extract page content as markdown, paragraph-aware chunks for long pages'),
  )
    .action(browserAction(async (page, positionalTarget: string | undefined, opts: Record<string, unknown> = {}) => {
      const rawChunk = String(opts.chunkSize ?? '20000');
      if (!/^\d+$/.test(rawChunk) || Number.parseInt(rawChunk, 10) <= 0) {
        emitFailure({ code: 'invalid_chunk_size', message: `--chunk-size must be a positive integer, got "${String(opts.chunkSize)}"` }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const rawStart = String(opts.start ?? '0');
      if (!/^\d+$/.test(rawStart)) {
        emitFailure({ code: 'invalid_start', message: `--start must be a non-negative integer, got "${String(opts.start)}"` }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const nth = parseNthFlag(opts.nth);
      if (nth && typeof nth === 'object' && 'error' in nth) {
        emitFailure({ code: 'usage_error', message: nth.error }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (hasLoneExactOption(opts)) {
        emitFailure({
          code: 'usage_error',
          message: '--exact requires a semantic locator flag such as --name, --text, --label, --placeholder, --alt, --title, or --testid.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const selInput = resolveSelectorInput(positionalTarget, { selector: opts.selector, css: opts.css });
      if ('error' in selInput) {
        emitFailure(selInput.error, EXIT_CODES.USAGE_ERROR);
        return;
      }
      const semantic = semanticLocatorFromOptions(opts);
      if (selInput.selector && semantic) {
        emitFailure({
          code: 'usage_error',
          message: 'Pass either a target selector ([target] / --selector / --css) or semantic locator flags, not both.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if (!selInput.selector && !semantic && nth !== null) {
        emitFailure({
          code: 'usage_error',
          message: '--nth requires a target selector or semantic locator flags.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const chunkSize = Number.parseInt(rawChunk, 10);
      const start = Number.parseInt(rawStart, 10);
      const selector = selInput.selector;
      const parsedKind = selector ? parseTargetInput(selector).kind : null;
      const needsUnifiedResolver = Boolean(semantic) || nth !== null || parsedKind === 'ref' || parsedKind === 'locator';

      let res:
        | { ok: true; url: string; title: string; html: string }
        | { invalidSelector: true; reason: string }
        | { notFound: true }
        | null;
      let effectiveSelectorLabel: string | null = selector;

      if (needsUnifiedResolver) {
        const resolvedTarget = await resolveExplicitOrSemanticTarget(page, selector ?? undefined, opts, 'read', nth);
        if ('error' in resolvedTarget) {
          printTargetResolutionError(resolvedTarget);
          return;
        }
        const resolveOpts: ResolveOptions = resolvedTarget.fromSemantic
          ? { firstOnMulti: true }
          : { firstOnMulti: nth === null, ...(nth !== null ? { nth } : {}) };
        await resolveRef(page, resolvedTarget.target, resolveOpts);
        effectiveSelectorLabel = selector ?? trySerializeSemanticToPlaywrightSelector(semantic!) ?? resolvedTarget.target;
        res = await page.evaluate(EXTRACT_RESOLVED_ROOT_JS) as typeof res;
      } else {
        const js = buildExtractHtmlJs(selector);
        res = await page.evaluate(js) as typeof res;
      }

      if (!res) {
        emitFailure({ code: 'extract_failed', message: 'Page returned no root element.' }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if ('invalidSelector' in res) {
        emitFailure({ code: 'invalid_selector', message: `Selector "${effectiveSelectorLabel}" is not a valid CSS selector: ${res.reason}` }, EXIT_CODES.USAGE_ERROR);
        return;
      }
      if ('notFound' in res) {
        emitFailure({
          code: 'selector_not_found',
          message: effectiveSelectorLabel ? `Selector "${effectiveSelectorLabel}" matched 0 elements.` : 'Page has no body/main/article element.',
        }, EXIT_CODES.USAGE_ERROR);
        return;
      }

      const envelope = runExtractFromHtml({
        html: res.html,
        url: res.url,
        title: res.title,
        selector: effectiveSelectorLabel,
        start,
        chunkSize,
      });
      emitResult(envelope);
    }));

  // ── Network (API discovery) ──
  //
  // Default output is JSON (agent-native). Each entry carries a stable `key`
  // (GraphQL operationName or `METHOD host+pathname`) so agents can fetch
  // full bodies with `--detail <key>` even after subsequent commands.
  // Captures are persisted per browser session under ~/.opencli/cache/browser-network/.

  addBrowserTabOption(browser.command('network'))
    .option('--static', 'Include AST endpoint candidates from loaded scripts')
    .option('--detail <key>', 'Emit full body for the entry with this key')
    .option('--all', 'Include static resources (js/css/images/telemetry)')
    .option('--raw', 'Emit full bodies for every entry (skip shape preview)')
    .option('--filter <fields>', 'Comma-separated field names; keep only entries whose body shape has ALL names as path segments')
    .option('--since <duration>', 'Only include entries from the last duration (for example: 30s, 2m)')
    .option('--until <duration>', 'Only include entries older than the duration from now')
    .option('--follow', 'Continuously print new matching entries as JSON lines', false)
    .option('--failed', 'Only include failed HTTP requests (status 0 or >= 400)', false)
    .option('--max-body <chars>', 'With --detail: cap the emitted body at N chars (0 = unlimited, default)', '0')
    .option('--ttl <ms>', 'Cache TTL in ms for --detail lookups', String(DEFAULT_TTL_MS))
    .description('Capture network requests as shape previews; retrieve full bodies by key')
    .action(browserAction(async (page, opts) => {
      if (opts.static && (opts.follow || opts.detail || opts.raw || opts.filter)) {
        emitFailure({ code: 'usage_error', message: '--static cannot be combined with --follow, --detail, --raw or --filter.' });
        return;
      }
      const ttlMs = parsePositiveIntOption(opts.ttl, 'ttl', DEFAULT_TTL_MS);
      const session = getPageSession(page);
      const cacheScope = getPageScope(page);
      const hasDetail = typeof opts.detail === 'string' && opts.detail.length > 0;
      const hasFilter = typeof opts.filter === 'string';
      const sinceMs = parseDurationMs(opts.since, 'since');
      const untilMs = parseDurationMs(opts.until, 'until');
      if (sinceMs && typeof sinceMs === 'object') {
        emitNetworkError('invalid_since', sinceMs.error);
        return;
      }
      if (untilMs && typeof untilMs === 'object') {
        emitNetworkError('invalid_until', untilMs.error);
        return;
      }

      // --detail and --filter do different things (one request by key vs. narrow
      // the list by shape), don't compose, and combining them has no sensible
      // semantic. Reject up front with a structured error instead of silently
      // dropping one.
      if (hasDetail && hasFilter) {
        emitNetworkError('invalid_args', '--filter and --detail cannot be used together (one narrows a list, the other fetches a specific entry).');
        return;
      }

      let filterFields: string[] | null = null;
      if (hasFilter) {
        const parsed = parseFilter(opts.filter as string);
        if ('reason' in parsed) {
          emitNetworkError('invalid_filter', parsed.reason);
          return;
        }
        filterFields = parsed.fields;
      }

      if (hasDetail && opts.follow) {
        emitNetworkError('invalid_args', '--follow cannot be used with --detail.');
        return;
      }

      // --detail short-circuits: read from cache only, no live capture needed.
      if (hasDetail) {
        const res = loadNetworkCache(cacheScope, { ttlMs });
        if (res.status === 'missing') {
          emitNetworkError('cache_missing', `No cached capture. Run "browser network" first (in session "${session}").`);
          return;
        }
        if (res.status === 'expired') {
          emitNetworkError('cache_expired', `Cache is stale (age ${res.ageMs}ms > ttl ${ttlMs}ms). Re-run "browser network" to refresh.`);
          return;
        }
        if (res.status === 'corrupt' || !res.file) {
          emitNetworkError('cache_corrupt', 'Cache file is malformed; re-run "browser network" to regenerate.');
          return;
        }
        const entry = findEntry(res.file, opts.detail);
        if (!entry) {
          emitNetworkError('key_not_found', `Key "${opts.detail}" not in cache.`, {
            available_keys: res.file.entries.map((e) => e.key),
          });
          return;
        }
        const rawMaxBody = String(opts.maxBody ?? '0');
        if (!/^\d+$/.test(rawMaxBody)) {
          emitNetworkError('invalid_max_body', `--max-body must be a non-negative integer, got "${opts.maxBody}"`);
          return;
        }
        const maxBody = Number.parseInt(rawMaxBody, 10);

        // Body shape/source:
        // - If capture already truncated it (entry.body_truncated), the body is a string.
        // - If the adapter stored a JSON value, it parsed cleanly at capture time; leave it.
        // - --max-body applies a transport-level cap when the caller wants to keep output small.
        let outputBody: unknown = entry.body;
        let transportTruncated = false;
        if (maxBody > 0 && typeof entry.body === 'string' && entry.body.length > maxBody) {
          outputBody = entry.body.slice(0, maxBody);
          transportTruncated = true;
        }
        const captureTruncated = entry.body_truncated === true;

        const detailEnvelope: Record<string, unknown> = {
          key: entry.key,
          url: entry.url,
          method: entry.method,
          status: entry.status,
          ct: entry.ct,
          size: entry.size,
          ...(typeof entry.timestamp === 'number' ? { timestamp: toIsoTimestamp(entry.timestamp) } : {}),
          shape: inferShape(entry.body),
          body: outputBody,
          ...(entry.request ? { request: entry.request } : {}),
        };
        if (captureTruncated || transportTruncated) {
          detailEnvelope.body_truncated = true;
          detailEnvelope.body_full_size = entry.body_full_size ?? entry.size;
          detailEnvelope.body_truncation_reason = captureTruncated
            ? 'capture-limit'
            : 'max-body';
        }
        emitResult(detailEnvelope);
        return;
      }

      if (opts.follow) {
        if (!await page.startNetworkCapture?.()) {
          try { await page.evaluate(NETWORK_INTERCEPTOR_JS); } catch { /* non-fatal */ }
        }
        while (true) {
          const rawItems = await captureNetworkItems(page).catch((err) => {
            emitNetworkError('capture_failed', `Could not read network capture: ${(err as Error).message}`);
            return [];
          });
          let items = opts.all ? rawItems : filterNetworkItems(rawItems);
          items = filterByTimeWindow(items, { sinceMs, untilMs });
          if (opts.failed) items = items.filter((item) => item.status === 0 || item.status >= 400);
          const keyed = assignKeys(items);
          for (const item of keyed) {
            emitResult({
              key: item.key,
              timestamp: toIsoTimestamp(item.timestamp),
              method: item.method,
              status: item.status,
              url: item.url,
              ct: item.ct,
              size: item.size,
              ...(item.bodyTruncated ? { body_truncated: true } : {}),
            });
          }
          await new Promise((resolve) => setTimeout(resolve, FOLLOW_POLL_MS));
        }
      }

      // Fresh capture path.
      let rawItems: BrowserNetworkItem[];
      try {
        rawItems = await captureNetworkItems(page);
      } catch (err) {
        emitNetworkError('capture_failed', `Could not read network capture: ${(err as Error).message}`);
        return;
      }

      let selectedRaw = filterByTimeWindow(rawItems, { sinceMs, untilMs });
      if (opts.failed) selectedRaw = selectedRaw.filter((item) => item.status === 0 || item.status >= 400);

      // The live CDP buffer is a destructive drain. Assign keys and persist
      // the selected raw batch before applying display-only MIME/static/shape
      // filters, otherwise a default call permanently destroys RSC and other
      // non-standard responses before a later --all / --detail can inspect it.
      const keyed = assignKeys(selectedRaw);
      let cacheEntries: CachedNetworkEntry[] = keyed.map((it) => ({
        key: it.key,
        url: it.url,
        method: it.method,
        status: it.status,
        size: it.size,
        ct: it.ct,
        body: it.body,
        ...(typeof it.timestamp === 'number' ? { timestamp: it.timestamp } : {}),
        ...(it.bodyTruncated ? { body_truncated: true } : {}),
        ...(it.bodyTruncated && typeof it.bodyFullSize === 'number'
          ? { body_full_size: it.bodyFullSize }
          : {}),
        ...(it.request ? { request: it.request } : {}),
      }));

      // A repeated call commonly sees an empty live batch because the first
      // call drained it. Reuse the still-fresh raw cache instead of replacing
      // it with an empty file, so `network` followed by `network --all` works.
      let reusedCache = false;
      if (rawItems.length === 0) {
        const cached = loadNetworkCache(cacheScope, { ttlMs });
        if (cached.status === 'ok' && cached.file) {
          cacheEntries = filterByTimeWindow(cached.file.entries, { sinceMs, untilMs });
          if (opts.failed) cacheEntries = cacheEntries.filter((item) => item.status === 0 || item.status >= 400);
          reusedCache = true;
        }
      }

      const displayEntries = opts.all ? cacheEntries : filterNetworkItems(cacheEntries);
      const filteredOut = (reusedCache ? cacheEntries.length : rawItems.length) - displayEntries.length;
      // Soft failure: the caller already has the data, so surface a warning
      // via the output envelope rather than erroring out the whole command.
      let cacheWarning: string | null = null;
      if (!reusedCache && rawItems.length > 0) {
        try {
          saveNetworkCache(cacheScope, cacheEntries);
        } catch (err) {
          cacheWarning = `Could not persist capture cache: ${(err as Error).message}. --detail lookups may miss this capture.`;
        }
      }

      if (opts.static) {
        const { discoverEndpoints } = await import('../browser/discover.js');
        emitResult({
          ...await discoverEndpoints(page, displayEntries, true),
          networkSource: reusedCache ? 'cache' : rawItems.length ? 'live' : 'empty',
          ...(reusedCache ? { networkSavedAt: loadNetworkCache(cacheScope, { ttlMs }).file?.savedAt } : {}),
          ...(cacheWarning ? { cacheWarning } : {}),
        });
        return;
      }

      // Pair each cache entry with its shape up front so --filter can read
      // segments without recomputing, and the --raw view can keep the full
      // body. Cache persistence above stored the unfiltered set on purpose:
      // later `--detail <key>` lookups must still see requests that the
      // current --filter narrowed out.
      const shaped = displayEntries.map((e) => ({ entry: e, shape: inferShape(e.body) }));
      const visible = filterFields
        ? shaped.filter((s) => shapeMatchesFilter(s.shape, filterFields))
        : shaped;
      const filterDropped = filterFields ? shaped.length - visible.length : 0;

      const envelope: Record<string, unknown> = {
        session,
        captured_at: new Date().toISOString(),
        count: visible.length,
        filtered_out: filteredOut,
      };
      if (reusedCache) envelope.cache_reused = true;
      if (filterFields) {
        envelope.filter = filterFields;
        envelope.filter_dropped = filterDropped;
      }
      if (cacheWarning) envelope.cache_warning = cacheWarning;

      const truncatedCount = visible.filter((s) => s.entry.body_truncated).length;
      if (truncatedCount > 0) {
        envelope.body_truncated_count = truncatedCount;
        envelope.body_truncated_hint = 'Some bodies exceeded the capture limit; their `shape` reflects only the captured prefix.';
      }

      if (opts.raw) {
        envelope.entries = visible.map((s) => ({
          ...s.entry,
          ...(typeof s.entry.timestamp === 'number' ? { timestamp: toIsoTimestamp(s.entry.timestamp) } : {}),
        }));
      } else {
        envelope.entries = visible.map((s) => ({
          key: s.entry.key,
          method: s.entry.method,
          ...(typeof s.entry.timestamp === 'number' ? { timestamp: toIsoTimestamp(s.entry.timestamp) } : {}),
          status: s.entry.status,
          url: s.entry.url,
          ct: s.entry.ct,
          size: s.entry.size,
          shape: s.shape,
          ...(s.entry.body_truncated ? { body_truncated: true } : {}),
        }));
        envelope.detail_hint = `Run opencli browser network --detail <key> --session ${JSON.stringify(session)} for full body.`;
      }
      emitResult(envelope);
    }));

  // ── Session ──

  registerFinishCommand(browser, 'Complete the browser session: close owned scratch tabs (default) or --handoff deliverable tabs');

  browser.command('close').description('Release the current browser session tab lease')
    .action(browserAction(async (page) => {
      await page.closeWindow?.();
      emitResult('Browser session tab lease released');
    }));


  function addScopeOptions(command: Command, native = false): void {
    native ||= command.name() === 'chrome' || command.name() === 'session';
    if (!command.commands.length) {
      if (!native) {
        command.option('--session <name>', 'Required page session');
        command.option('--window <mode>', 'Browser window mode: foreground or background');
      }
      command.option('--profile <name>', 'Chrome profile/context');
    }
    for (const child of command.commands) addScopeOptions(child, native);
  }
  addScopeOptions(browser);
  installCommanderNamespaceStructuredHelp(browser, { globalCommand: program, description: originalBrowserDescription });
  return browser;
}
