/**
 * Page abstraction — implements IPage by sending commands to the daemon.
 *
 * All browser operations are ultimately 'exec' / 'interact' (CDP via Extension
 * Bridge) plus native Chrome Extension APIs (tabs, cookies, navigate, dialog,
 * console, finish).
 *
 * IMPORTANT: After goto(), we remember the page identity (targetId) returned
 * by the navigate action and pass it to all subsequent commands. This ensures
 * page-scoped operations target the correct page without guessing.
 */

import type { CookieScope } from './cookies.js';
import type {
  BrowserDialogResult,
  BrowserDownloadWaitResult,
  BrowserEvaluateFunction,
  BrowserFinishResult,
  ScreenshotOptions,
} from '../types.js';
import {
  sendCommand,
  sendCommandFull,
  type DaemonLocatorSpec,
  type PageMeta,
} from './daemon-client.js';
import { buildEvaluateExpression, isUnsupportedBrowserAction } from './utils.js';
import { isRecord, saveBase64ToFile } from '../utils.js';
import { generateStealthJs } from './stealth.js';
import { waitForDomStableJs } from './dom-helpers.js';
import { CDPBasePage, unconfirmedInput } from './base-page.js';
import { classifyBrowserError, HIDDEN_PAGE_HINT, recoverProbe, SELECT_TAB } from './errors.js';
import { ArgumentError, CommandExecutionError } from '../errors.js';
import { log } from '../logger.js';
import {
  FrameLocator,
  Locator,
  type LocatorInteractOp,
  type LocatorInteractPayload,
} from './locator.js';

export { FrameLocator, Locator };

// Message matching is for old extensions that did not return an error code.
function legacyErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && err.code != null) return '';
  return err instanceof Error ? err.message : String(err);
}

function isLegacyUnsupportedAction(err: unknown, action: string): boolean {
  return legacyErrorMessage(err).toLowerCase() === `unknown action: ${action.toLowerCase()}`;
}

function isUnsupportedNetworkCaptureError(err: unknown): boolean {
  const message = legacyErrorMessage(err);
  const normalized = message.toLowerCase();
  return (normalized.includes('unknown action') && normalized.includes('network-capture'))
    || (normalized.includes('network capture') && normalized.includes('not supported'));
}

// The extension throws "Page not found: <id> — stale page identity" when our cached
// `_page` targetId no longer maps to a live tab — e.g. the user closed the automation
// window, or a long-running script left the cache pointing at an evicted target.
// Detect that signature so goto() can drop the stale id and let resolveTab fall back
// to the session lease (or create a fresh tab).
function isStalePageIdentityError(err: unknown): boolean {
  const message = legacyErrorMessage(err);
  return /^Page not found:\s*\S+(?: — stale page identity)?\s*$/.test(message);
}

/**
 * Page — implements IPage by talking to the daemon via HTTP.
 */
export class Page extends CDPBasePage {
  private readonly _idleTimeout: number | undefined;

  constructor(
    private readonly session: string,
    idleTimeout?: number,
    public readonly contextId?: string,
    private readonly windowMode?: 'foreground' | 'background',
    private readonly surface: 'browser' | 'adapter' = 'browser',
    private readonly siteSession?: 'ephemeral' | 'persistent',
    /** Soft profile preference (config default) — daemon arbitrates; see profileRouteParams. */
    public readonly preferredContextId?: string,
  ) {
    super();
    this._idleTimeout = idleTimeout;
  }

  /** Active page identity (targetId), set after navigate and used in all subsequent commands */
  private _page: string | undefined;
  private _networkCaptureUnsupported = false;
  private _networkCaptureWarned = false;

  /** Helper: spread session into command params */
  private _sessionOpts(): { session: string; surface: 'browser' | 'adapter'; idleTimeout?: number; contextId?: string; preferredContextId?: string; windowMode?: 'foreground' | 'background'; siteSession?: 'ephemeral' | 'persistent' } {
    return {
      session: this.session,
      surface: this.surface,
      ...(this.contextId && { contextId: this.contextId }),
      ...(this.preferredContextId && { preferredContextId: this.preferredContextId }),
      ...(this._idleTimeout != null && { idleTimeout: this._idleTimeout }),
      ...(this.windowMode && { windowMode: this.windowMode }),
      ...(this.siteSession && { siteSession: this.siteSession }),
    };
  }

  /** Helper: spread session + page identity into command params */
  private _cmdOpts(): Record<string, unknown> {
    return {
      session: this.session,
      surface: this.surface,
      ...(this.contextId && { contextId: this.contextId }),
      ...(this.preferredContextId && { preferredContextId: this.preferredContextId }),
      ...(this._page !== undefined && { page: this._page }),
      ...(this._idleTimeout != null && { idleTimeout: this._idleTimeout }),
      ...(this.windowMode && { windowMode: this.windowMode }),
      ...(this.siteSession && { siteSession: this.siteSession }),
    };
  }

  async goto(url: string, options?: { waitUntil?: 'load' | 'none'; settleMs?: number; allowStaleRetry?: boolean }): Promise<void> {
    let result: { data: unknown; page?: string };
    try {
      result = await sendCommandFull('navigate', {
        url,
        ...this._cmdOpts(),
      });
    } catch (err) {
      if (options?.allowStaleRetry === false || !isStalePageIdentityError(err) || this._page === undefined) throw err;
      this._page = undefined;
      result = await sendCommandFull('navigate', {
        url,
        ...this._cmdOpts(),
      });
    }
    if (result.page) {
      this._page = result.page;
    }
    const navData = isRecord(result.data) ? result.data : undefined;
    this._lastUrl = typeof navData?.url === 'string' && navData.url ? navData.url : url;

    if (options?.waitUntil !== 'none') {
      const maxMs = options?.settleMs ?? 1000;
      const combinedCode = `${generateStealthJs()};\n${waitForDomStableJs(maxMs, Math.min(500, maxMs))}`;
      const combinedOpts = {
        code: combinedCode,
        ...this._cmdOpts(),
      };
      try {
        const confirmed = Number.isFinite(maxMs) && result.page && result.data && typeof result.data === 'object'
          && 'timedOut' in result.data && result.data.timedOut === false;
        await sendCommand('exec', confirmed ? { ...combinedOpts, navigationSettle: true } : combinedOpts);
      } catch (err) {
        const advice = classifyBrowserError(err);
        if (advice.kind !== 'target-navigation') throw err;
        try {
          await new Promise((r) => setTimeout(r, advice.delayMs));
          await sendCommand('exec', combinedOpts);
        } catch (retryErr) {
          if (classifyBrowserError(retryErr).kind !== 'target-navigation') throw retryErr;
        }
      }
    } else {
      try {
        await sendCommand('exec', {
          code: generateStealthJs(),
          ...this._cmdOpts(),
        });
      } catch (err) {
        recoverProbe(err);
      }
    }
  }

  /** Get the active page identity (targetId) */
  getActivePage(): string | undefined {
    return this._page;
  }

  /** Bind this Page instance to a specific page identity (targetId). */
  setActivePage(page?: string): void {
    this._page = page;
    this._lastUrl = null;
  }

  private _markUnsupportedNetworkCapture(): void {
    this._networkCaptureUnsupported = true;
    if (this._networkCaptureWarned) return;
    this._networkCaptureWarned = true;
    log.warn(
      'Browser Bridge extension does not support network capture; continuing without it. ' +
      'Explore output may miss API endpoints until you reload or reinstall the extension.',
    );
  }

  async evaluate<T = unknown>(js: string): Promise<T>;
  async evaluate<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;
  async evaluate(input: string | BrowserEvaluateFunction<unknown[], unknown>, ...args: unknown[]): Promise<unknown> {
    const code = buildEvaluateExpression(input, args);
    try {
      return await sendCommand('exec', { code, ...this._cmdOpts() });
    } catch (err) {
      const advice = classifyBrowserError(err);
      if (advice.kind !== 'target-navigation') throw err;
      await new Promise((resolve) => setTimeout(resolve, advice.delayMs));
      return sendCommand('exec', { code, ...this._cmdOpts() });
    }
  }

  /** Non-idempotent writes must not use evaluate's navigation retry. */
  async evaluateOnce<T = unknown>(js: string): Promise<T> {
    return await sendCommand('exec', { code: buildEvaluateExpression(js, []), ...this._cmdOpts() }) as T;
  }

  protected readCookies(opts: CookieScope): Promise<unknown> {
    return sendCommand('cookies', { ...this._sessionOpts(), ...opts });
  }

  /** Release the current browser session lease in the extension */
  async closeWindow(): Promise<void> {
    const closeOwnedTab = process.env.OPENCLI_CLOSE_OWNED_TAB === '1';
    try {
      const result = await sendCommand(closeOwnedTab ? 'close-owned-tab' : 'close-window', {
        ...this._sessionOpts(),
      });
      const cleanup = result && typeof result === 'object' && 'tabCleanup' in result ? result.tabCleanup : undefined;
      if (closeOwnedTab && cleanup !== 'closed-owned-tab' && cleanup !== 'no-owned-tab') {
        throw new CommandExecutionError('Browser Bridge did not acknowledge owned-tab cleanup; update the extension.');
      }
    } catch (err) {
      if (closeOwnedTab) {
        log.warn(`Owned-tab cleanup failed (session=${this.session}, surface=${this.surface}): ${err instanceof Error ? err.message : String(err)}. Retry cleanup separately or close the remaining tab manually; do not repeat the site action.`);
        throw err;
      }
      // Window may already be closed or daemon may be down
    }
    this._page = undefined;
    this._lastUrl = null;
    this._networkCaptureUnsupported = false;
    this._networkCaptureWarned = false;
  }

  async finishSession(opts?: { mode?: 'close' | 'handoff'; keepPages?: string[] }): Promise<BrowserFinishResult> {
    const finishMode = opts?.mode ?? 'handoff';
    if (finishMode !== 'close' && finishMode !== 'handoff') {
      throw new ArgumentError(`Invalid finishSession mode "${String(finishMode)}". Expected "close" or "handoff".`);
    }
    let raw: unknown;
    try {
      raw = await sendCommand('finish', {
        finishMode,
        ...(Array.isArray(opts?.keepPages) && opts.keepPages.length > 0 ? { keepPages: opts.keepPages } : {}),
        ...this._sessionOpts(),
      });
    } catch (err) {
      if (isLegacyUnsupportedAction(err, 'finish')) {
        throw new CommandExecutionError(
          'Browser Bridge extension does not support session finish/handoff.',
          'Update or reload the Browser Bridge extension, then retry.',
        );
      }
      throw err;
    }
    this._page = undefined;
    this._lastUrl = null;
    this._networkCaptureUnsupported = false;
    this._networkCaptureWarned = false;

    const record = isRecord(raw) ? raw : {};
    return {
      finished: record.finished !== false,
      session: typeof record.session === 'string' ? record.session : this.session,
      mode: record.mode === 'close' ? 'close' : finishMode,
      ...(record.ownership === 'owned' || record.ownership === 'borrowed' ? { ownership: record.ownership } : {}),
      handedOffPages: Array.isArray(record.handedOffPages) ? record.handedOffPages.map(String) : [],
      closedPages: Array.isArray(record.closedPages) ? record.closedPages.map(String) : [],
    };
  }

  async tabs(): Promise<unknown[]> {
    const result = await sendCommand('tabs', { op: 'list', ...this._sessionOpts() });
    return Array.isArray(result) ? result : [];
  }

  protected override async nativeInputVisibilityHint(): Promise<string | undefined> {
    if (this.surface !== 'browser') return undefined;
    // Only probe after a refusal. Never guess the target from the window's active tab.
    const tabs = await this.tabs().catch(recoverProbe);
    const tab = this._page
      ? tabs?.find(t => isRecord(t) && t.page === this._page)
      : tabs?.length === 1 ? tabs[0] : undefined;
    if (!isRecord(tab) || typeof tab.active !== 'boolean') return HIDDEN_PAGE_HINT;
    return tab.active
      ? 'The tab is already selected. Check whether its window is minimized or covered before retrying.'
      : `Run ${SELECT_TAB} in the same session. For a bound tab, select it in the browser instead.`;
  }

  async newTab(url?: string, options?: { fresh?: boolean }): Promise<string | undefined> {
    let result: { data: unknown; page?: string };
    try {
      result = await sendCommandFull('tabs', {
        op: options?.fresh ? 'new-fresh' : 'new',
        ...(url !== undefined && { url }),
        ...this._sessionOpts(),
      });
    } catch (err) {
      if (options?.fresh && /^Unknown tabs op:\s*new-fresh$/i.test(legacyErrorMessage(err))) {
        throw new CommandExecutionError(
          'Browser Bridge extension does not support --fresh tabs.',
          'Update or reload the Browser Bridge extension, then retry.',
        );
      }
      throw err;
    }
    this._lastUrl = null;
    return result.page;
  }

  async closeTab(target?: number | string): Promise<void> {
    const params: Record<string, unknown> = { op: 'close', ...this._sessionOpts() };
    if (typeof target === 'number') params.index = target;
    else if (typeof target === 'string') params.page = target;
    else if (this._page !== undefined) params.page = this._page;

    const result = await sendCommand('tabs', params) as { closed?: string } | null;
    const closedPage = typeof result?.closed === 'string' ? result.closed : undefined;

    if ((closedPage && closedPage === this._page) || (!closedPage && (target === undefined || target === this._page))) {
      this._page = undefined;
      this._lastUrl = null;
    }
  }

  async selectTab(target: number | string): Promise<void> {
    const result = await sendCommandFull('tabs', {
      op: 'select',
      ...(typeof target === 'number' ? { index: target } : { page: target }),
      ...this._sessionOpts(),
    });
    if (result.page) this._page = result.page;
    this._lastUrl = null;
  }

  /**
   * Capture a screenshot via CDP Page.captureScreenshot.
   */
  async screenshot(options: ScreenshotOptions = {}): Promise<string> {
    const base64 = await sendCommand('screenshot', {
      ...this._cmdOpts(),
      format: options.format,
      quality: options.quality,
      fullPage: options.fullPage,
      width: options.width,
      height: options.height,
    }) as string;

    if (options.path) {
      await saveBase64ToFile(base64, options.path);
    }

    return base64;
  }

  async startNetworkCapture(pattern: string = ''): Promise<boolean> {
    if (this._networkCaptureUnsupported) return false;
    try {
      await sendCommand('network-capture-start', {
        pattern,
        ...this._cmdOpts(),
      });
      return true;
    } catch (err) {
      if (!isUnsupportedNetworkCaptureError(err)) throw err;
      this._markUnsupportedNetworkCapture();
      return false;
    }
  }

  async readNetworkCapture(options: { retainIncomplete?: boolean } = {}): Promise<unknown[]> {
    if (this._networkCaptureUnsupported) return [];
    try {
      const result = await sendCommand('network-capture-read', {
        ...options,
        ...this._cmdOpts(),
      });
      return Array.isArray(result) ? result : [];
    } catch (err) {
      if (!isUnsupportedNetworkCaptureError(err)) throw err;
      this._markUnsupportedNetworkCapture();
      return [];
    }
  }

  override async consoleMessages(level?: string): Promise<unknown[]> {
    const normalized = typeof level === 'string' && level.trim() && level.trim().toLowerCase() !== 'all'
      ? level.trim()
      : undefined;
    try {
      const result = await sendCommand('console', {
        ...(normalized ? { level: normalized } : {}),
        ...this._cmdOpts(),
      });
      if (Array.isArray(result)) return result;
      if (isRecord(result) && Array.isArray(result.messages)) return result.messages;
      return [];
    } catch (err) {
      if (isLegacyUnsupportedAction(err, 'console')) {
        throw new CommandExecutionError(
          'Browser Bridge extension does not support console message capture.',
          'Update or reload the Browser Bridge extension, then retry.',
        );
      }
      throw err;
    }
  }

  async handleDialog(
    dialogAction: 'status' | 'accept' | 'dismiss' = 'status',
    promptText?: string,
  ): Promise<BrowserDialogResult> {
    if (dialogAction !== 'status' && dialogAction !== 'accept' && dialogAction !== 'dismiss') {
      throw new ArgumentError(`Invalid dialog action "${String(dialogAction)}". Expected "status", "accept", or "dismiss".`);
    }
    let raw: unknown;
    try {
      raw = await sendCommand('dialog', {
        dialogAction,
        ...(promptText !== undefined ? { promptText } : {}),
        ...this._cmdOpts(),
      });
    } catch (err) {
      if (isLegacyUnsupportedAction(err, 'dialog')) {
        throw new CommandExecutionError(
          'Browser Bridge extension does not support JavaScript dialog handling.',
          'Update or reload the Browser Bridge extension, then retry.',
        );
      }
      throw err;
    }
    const record = isRecord(raw) ? raw : {};
    const dialogRec = isRecord(record.dialog) ? record.dialog : null;
    return {
      open: record.open === true,
      ...(record.handled === 'accept' || record.handled === 'dismiss' ? { handled: record.handled } : {}),
      dialog: dialogRec
        ? {
            type: typeof dialogRec.type === 'string' ? dialogRec.type : 'alert',
            message: typeof dialogRec.message === 'string' ? dialogRec.message : '',
            url: typeof dialogRec.url === 'string' ? dialogRec.url : '',
            openedAt: typeof dialogRec.openedAt === 'number' ? dialogRec.openedAt : Date.now(),
          }
        : null,
    };
  }

  async waitForDownload(pattern: string = '', timeoutMs: number = 30_000): Promise<BrowserDownloadWaitResult> {
    const result = await sendCommand('wait-download', {
      pattern,
      timeoutMs,
      ...this._cmdOpts(),
    });
    return result as BrowserDownloadWaitResult;
  }

  /**
   * Set local file paths on a file input element via CDP DOM.setFileInputFiles.
   */
  async setFileInput(files: string[], selector?: string): Promise<void> {
    const result = await sendCommand('set-file-input', {
      files,
      selector,
      ...this._cmdOpts(),
    }) as { count?: number };
    if (!files.length || result?.count !== files.length) throw unconfirmedInput('file selection');
  }

  async insertText(text: string): Promise<void> {
    const result = await sendCommand('insert-text', {
      text,
      ...this._cmdOpts(),
    }) as { inserted?: boolean };
    if (result?.inserted !== true) throw unconfirmedInput('text insertion');
  }

  async frames(): Promise<Array<{ index: number; frameId: string; url: string; name: string }>> {
    const result = await sendCommand('frames', { ...this._cmdOpts() });
    return Array.isArray(result) ? result : [];
  }

  async evaluateInFrame<T = unknown>(js: string, frameIndex: number): Promise<T>;
  async evaluateInFrame<Args extends unknown[], T>(
    fn: BrowserEvaluateFunction<Args, T>,
    frameIndex: number,
    ...args: Args
  ): Promise<Awaited<T>>;
  async evaluateInFrame(
    input: string | BrowserEvaluateFunction<unknown[], unknown>,
    frameIndex: number,
    ...args: unknown[]
  ): Promise<unknown> {
    if (typeof frameIndex !== 'number' || !Number.isInteger(frameIndex) || frameIndex < 0) {
      throw new ArgumentError(`evaluateInFrame requires a non-negative integer frameIndex, got ${String(frameIndex)}.`);
    }
    const code = buildEvaluateExpression(input, args);
    return sendCommand('exec', { code, frameIndex, ...this._cmdOpts() });
  }

  async cdp(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return sendCommand('cdp', {
      cdpMethod: method,
      cdpParams: params,
      ...this._cmdOpts(),
    });
  }

  /**
   * Dispatch an atomic locator interaction (`click`, `fill`, `type`, `press`,
   * `hover`, `dblclick`, `focus`, `check`, `uncheck`, `select-option`, `wait`, `resolve`)
   * inside the extension's single debugger round-trip.
   */
  async locatorInteract(
    op: LocatorInteractOp,
    locator?: DaemonLocatorSpec,
    payload: LocatorInteractPayload = {},
  ): Promise<{ data: unknown; pageMeta?: PageMeta }> {
    const data = await sendCommand('interact', {
      op,
      ...(locator ? { locator } : {}),
      ...(payload.value !== undefined ? { value: payload.value } : {}),
      ...(payload.values !== undefined ? { values: payload.values } : {}),
      ...(payload.key !== undefined ? { key: payload.key } : {}),
      ...(payload.delayMs !== undefined ? { delayMs: payload.delayMs } : {}),
      ...(payload.state !== undefined ? { state: payload.state } : {}),
      ...(payload.timeoutMs !== undefined ? { timeoutMs: payload.timeoutMs } : {}),
      ...(payload.frameIndex !== undefined ? { frameIndex: payload.frameIndex } : {}),
      ...this._cmdOpts(),
    });
    const pageMeta = isRecord(data) && 'pageMeta' in data && (data.pageMeta === null || isRecord(data.pageMeta))
      ? (data.pageMeta as PageMeta | undefined)
      : undefined;
    if (typeof pageMeta?.url === 'string' && pageMeta.url) {
      this._lastUrl = pageMeta.url;
    }
    return {
      data,
      ...(pageMeta !== undefined ? { pageMeta } : {}),
    };
  }

  async locatorClick(locator: Omit<DaemonLocatorSpec, 'chain'> & { chain?: ReadonlyArray<object>; timeoutMs?: number }): Promise<{
    matches_n: number;
    match_level: 'exact' | 'stable' | 'reidentified';
    click_method?: 'cdp' | 'js' | 'ax';
  }> {
    const { timeoutMs, ...spec } = locator;
    const cleanLocator: DaemonLocatorSpec = Object.fromEntries(
      Object.entries(spec).filter(([, v]) => v !== undefined && v !== ''),
    );
    try {
      const { data: rawData } = await this.locatorInteract(
        'click',
        cleanLocator,
        timeoutMs ? { timeoutMs } : {},
      );
      const data = rawData as { clicked?: unknown; matches_n?: unknown; match_level?: unknown; click_method?: unknown } | null;
      if (data?.clicked !== true || data.matches_n !== 1
        || (data.match_level !== 'exact' && data.match_level !== 'stable' && data.match_level !== 'reidentified')
        || (data.click_method !== 'cdp' && data.click_method !== 'js' && data.click_method !== 'ax')) {
        throw unconfirmedInput('locator click');
      }
      return { matches_n: data.matches_n, match_level: data.match_level, click_method: data.click_method };
    } catch (err) {
      if (!isUnsupportedBrowserAction(err, 'interact')) throw err;
      const hasSemantic = Boolean(
        locator.role
        || locator.name
        || locator.nameRegex
        || locator.label
        || locator.text
        || locator.textRegex
        || locator.testid
        || locator.placeholder
        || locator.alt
        || locator.title
        || locator.ref
        || locator.hasText
        || locator.hasNotText
        || (locator.chain && locator.chain.length > 0),
      );
      if (locator.css && !hasSemantic) {
        const timeout = Math.max(200, Math.min(timeoutMs ?? 8_000, 120_000));
        const { waitForSelectorJs } = await import('./dom-helpers.js');
        const found = await this.evaluate(waitForSelectorJs(locator.css, timeout));
        if (!found) {
          throw new Error(`Locator "${locator.css}" did not appear within ${timeout}ms`);
        }
        return locator.nth !== undefined
          ? this.click(locator.css, { nth: locator.nth })
          : this.click(locator.css);
      }
      const { buildSemanticLocatorWaitJs, isFindError } = await import('./find.js');
      const waited = await this.evaluate(buildSemanticLocatorWaitJs({
        ...cleanLocator,
        timeoutMs,
      } as Parameters<typeof buildSemanticLocatorWaitJs>[0]));
      if (isFindError(waited) || (waited && typeof waited === 'object' && 'error' in (waited as object))) {
        const error = (waited as { error: { message?: string } }).error;
        throw new Error(error?.message ?? 'Locator failed');
      }
      const ref = String((waited as { entries?: Array<{ ref: number }> }).entries?.[0]?.ref ?? '');
      if (!ref) throw new Error('Locator resolved without a ref');
      return this.click(ref);
    }
  }
}
