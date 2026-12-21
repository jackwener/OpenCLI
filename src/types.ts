/**
 * Page interface: type-safe abstraction over browser page.
 *
 * All pipeline steps and CLI adapters should use this interface
 * instead of `any` for browser interactions.
 */

import type {
  AriaSnapshotOptions,
  BoundingBox,
  FrameLocator,
  Locator,
  LocatorActionOptions,
  LocatorByRoleOptions,
  LocatorFilterOptions,
  LocatorTextOptions,
  LocatorTypeOptions,
  LocatorWaitOptions,
  SelectOptionItem,
  SelectOptionValues,
} from './browser/locator.js';

export type {
  AriaSnapshotOptions,
  BoundingBox,
  FrameLocator,
  Locator,
  LocatorActionOptions,
  LocatorByRoleOptions,
  LocatorFilterOptions,
  LocatorTextOptions,
  LocatorTypeOptions,
  LocatorWaitOptions,
  SelectOptionItem,
  SelectOptionValues,
};

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
}

export interface SnapshotOptions {
  interactive?: boolean;
  interactiveOnly?: boolean;
  compact?: boolean;
  maxDepth?: number;
  maxChars?: number;
  target?: string;
  returnMeta?: boolean;
  raw?: boolean;
  viewportExpand?: number;
  maxTextLength?: number;
  /** Observation backend. `dom` is the stable default; `ax` is an opt-in prototype. */
  source?: 'dom' | 'ax';
}

/** All durations for IPage.wait are in seconds. A timeout needs a selector or text. */
export interface WaitOptions {
  text?: string;
  selector?: string;   // wait until selector reaches state (default 'attached')
  state?: 'visible' | 'hidden' | 'attached' | 'detached';
  time?: number;
  timeout?: number;
}

export interface BrowserDownloadWaitResult {
  downloaded: boolean;
  id?: number;
  filename?: string;
  url?: string;
  finalUrl?: string;
  mime?: string;
  totalBytes?: number;
  state?: string;
  danger?: string;
  error?: string;
  elapsedMs: number;
}

export interface ScreenshotOptions {
  format?: 'png' | 'jpeg';
  quality?: number;
  fullPage?: boolean;
  /** Overlay current browser-state refs on visible interactive elements. */
  annotate?: boolean;
  /** Override viewport width in CSS pixels for the screenshot only (cleared after). */
  width?: number;
  /** Override viewport height in CSS pixels for the screenshot only (ignored when fullPage). */
  height?: number;
  path?: string;
}

export interface FetchJsonOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

export interface BrowserDialogInfo {
  type: string;
  message: string;
  url: string;
  openedAt: number;
}

export interface BrowserDialogResult {
  open: boolean;
  handled?: 'accept' | 'dismiss';
  dialog: BrowserDialogInfo | null;
}

export interface BrowserFinishResult {
  finished: boolean;
  session: string;
  mode: 'close' | 'handoff';
  ownership?: 'owned' | 'borrowed';
  handedOffPages: string[];
  closedPages: string[];
}

export interface BrowserKeyboard {
  press(key: string): Promise<void>;
  type(text: string, opts?: { delay?: number }): Promise<void>;
  insertText(text: string): Promise<void>;
}

export interface BrowserMouse {
  click(x: number, y: number, opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delay?: number }): Promise<void>;
  dblclick(x: number, y: number): Promise<void>;
  move(x: number, y: number): Promise<void>;
  wheel(dx: number, dy: number): Promise<void>;
}

export type BrowserEvaluateFunction<Args extends unknown[] = unknown[], Result = unknown> = (...args: Args) => Result | Promise<Result>;

export interface IPage {
  goto(url: string, options?: { waitUntil?: 'load' | 'none'; settleMs?: number; allowStaleRetry?: boolean }): Promise<void>;
  evaluate<T = any>(js: string): Promise<T>;
  evaluate<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;
  /** Execute a write without replaying page code after navigation; throws on an unknown outcome. */
  evaluateOnce?<T = any>(js: string): Promise<T>;
  /** Safely evaluate JS with pre-serialized arguments — prevents injection. */
  evaluateWithArgs?(js: string, args: Record<string, unknown>): Promise<any>;
  /**
   * Fetch JSON from inside the browser context, carrying the page's cookies.
   * This is intentionally narrow: browser-context JSON fetch, not a generic
   * HTTP client.
   */
  fetchJson(url: string, opts?: FetchJsonOptions): Promise<unknown>;
  getCookies(opts?: { domain?: string; url?: string }): Promise<BrowserCookie[]>;
  snapshot(opts?: SnapshotOptions): Promise<any>;
  ariaSnapshot?(opts?: AriaSnapshotOptions): Promise<string>;
  click(ref: string, opts?: { nth?: number; firstOnMulti?: boolean }): Promise<{ matches_n: number; match_level: 'exact' | 'stable' | 'reidentified'; click_method?: 'cdp' | 'js' | 'ax'; hit?: 'target' | 'ancestor' | 'other' | 'none'; retargeted?: boolean }>;
  clickWithQuads?(ref: string): Promise<void>;
  /**
   * Wait for a unique locator on the extension debugger session, then click.
   * Falls back to CLI-side find+click when the extension has no `interact` action.
   */
  locatorClick?(locator: {
    css?: string;
    role?: string;
    name?: string;
    label?: string;
    text?: string;
    testid?: string;
    placeholder?: string;
    alt?: string;
    title?: string;
    exact?: boolean;
    nth?: number;
    ref?: string;
    hasText?: string;
    hasNotText?: string;
    nameRegex?: { source: string; flags: string };
    textRegex?: { source: string; flags: string };
    chain?: ReadonlyArray<object>;
    timeoutMs?: number;
  }): Promise<{ matches_n: number; match_level: 'exact' | 'stable' | 'reidentified'; click_method?: 'cdp' | 'js' | 'ax' }>;
  dblClick?(ref: string, opts?: { nth?: number; firstOnMulti?: boolean }): Promise<{ matches_n: number; match_level: 'exact' | 'stable' | 'reidentified' }>;
  hover?(ref: string, opts?: { nth?: number; firstOnMulti?: boolean }): Promise<{ matches_n: number; match_level: 'exact' | 'stable' | 'reidentified' }>;
  focus?(ref: string, opts?: { nth?: number; firstOnMulti?: boolean }): Promise<{ focused: boolean; matches_n: number; match_level: 'exact' | 'stable' | 'reidentified' }>;
  setChecked?(ref: string, checked: boolean, opts?: { nth?: number; firstOnMulti?: boolean }): Promise<{ checked: boolean; changed: boolean; matches_n: number; match_level: 'exact' | 'stable' | 'reidentified'; kind?: string }>;
  uploadFiles?(ref: string, files: string[], opts?: { nth?: number; firstOnMulti?: boolean }): Promise<{ uploaded: boolean; files: number; file_names: string[]; target: string; matches_n: number; match_level: 'exact' | 'stable' | 'reidentified'; multiple?: boolean; accept?: string }>;
  pasteFiles?(files: string[], opts?: { target?: string; nth?: number; firstOnMulti?: boolean }): Promise<{ pasted: boolean; files: number; file_names: string[]; mime_types: string[]; total_bytes: number; target: string; target_tag: string; focused: boolean; default_prevented: boolean; matches_n?: number; match_level?: 'exact' | 'stable' | 'reidentified' }>;
  drag?(source: string, target: string, opts?: { from?: { nth?: number; firstOnMulti?: boolean }; to?: { nth?: number; firstOnMulti?: boolean } }): Promise<{ dragged: boolean; source: string; target: string; source_matches_n: number; target_matches_n: number; source_match_level: 'exact' | 'stable' | 'reidentified'; target_match_level: 'exact' | 'stable' | 'reidentified' }>;
  typeText(ref: string, text: string, opts?: { nth?: number; firstOnMulti?: boolean }): Promise<{ matches_n: number; match_level: 'exact' | 'stable' | 'reidentified' }>;
  fillText(ref: string, text: string, opts?: { nth?: number; firstOnMulti?: boolean }): Promise<{
    filled: boolean;
    verified: boolean;
    expected: string;
    actual: string;
    length: number;
    matches_n: number;
    match_level: 'exact' | 'stable' | 'reidentified';
    mode?: 'input' | 'textarea' | 'contenteditable';
  }>;
  pressKey(key: string): Promise<void>;
  scrollTo(ref: string, opts?: { nth?: number; firstOnMulti?: boolean }): Promise<any>;
  getFormState(): Promise<any>;
  wait(options: number | WaitOptions): Promise<void>;
  /** Pure client-side sleep (bare setTimeout, no page evaluation). */
  sleep(seconds: number): Promise<void>;
  waitForDownload?(pattern?: string, timeoutMs?: number): Promise<BrowserDownloadWaitResult>;
  tabs(): Promise<any>;
  closeTab?(target?: number | string): Promise<void>;
  newTab?(url?: string, options?: { fresh?: boolean }): Promise<string | undefined>;
  selectTab(target: number | string): Promise<void>;
  networkRequests(includeStatic?: boolean): Promise<any>;
  consoleMessages(level?: string): Promise<any>;
  scroll(direction?: string, amount?: number): Promise<void>;
  autoScroll(options?: { times?: number; delayMs?: number }): Promise<void>;
  /** Observe future requests in the current document only. Navigation replaces the hook. */
  installInterceptor(pattern: string): Promise<void>;
  getInterceptedRequests(): Promise<any[]>;
  waitForCapture(timeout?: number): Promise<void>;
  screenshot(options?: ScreenshotOptions): Promise<string>;
  annotatedScreenshot?(options?: ScreenshotOptions): Promise<string>;
  startNetworkCapture?(pattern?: string): Promise<boolean>;
  readNetworkCapture?(options?: { retainIncomplete?: boolean }): Promise<unknown[]>;
  /**
   * Set local file paths on a file input element via CDP DOM.setFileInputFiles.
   * Chrome reads the files directly — no base64 encoding or payload size limits.
   */
  setFileInput?(files: string[], selector?: string): Promise<void>;
  /**
   * Insert text via native CDP Input.insertText into the currently focused element.
   * Useful for rich editors that ignore synthetic DOM value/text mutations.
   */
  insertText?(text: string): Promise<void>;
  closeWindow?(): Promise<void>;
  finishSession?(opts?: { mode?: 'close' | 'handoff'; keepPages?: string[] }): Promise<BrowserFinishResult>;
  /** Returns the current live page URL, or null if unavailable. */
  getCurrentUrl?(): Promise<string | null>;
  /** Synchronously returns the latest tracked URL ('' if not yet resolved). */
  url?(): string;
  /** Returns the current document title. */
  title?(): Promise<string>;
  /** Returns the full HTML content of the current document (including doctype). */
  content?(): Promise<string>;
  /** Returns the active page identity (targetId), or undefined if not yet resolved. */
  getActivePage?(): string | undefined;
  /** Bind the page object to a specific page identity (targetId). */
  setActivePage?(page?: string): void;
  /** Send a raw CDP command via chrome.debugger passthrough. */
  cdp?(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** Accept or dismiss the currently open JavaScript alert/confirm/prompt dialog. */
  handleJavaScriptDialog?(accept: boolean, promptText?: string): Promise<void>;
  /** Inspect, accept, or dismiss a JavaScript alert/confirm/prompt dialog with structured status. */
  handleDialog?(dialogAction?: 'status' | 'accept' | 'dismiss', promptText?: string): Promise<BrowserDialogResult>;
  /** List cross-origin iframe targets in snapshot order. */
  frames?(): Promise<Array<{ index: number; frameId: string; url: string; name: string }>>;
  /** Evaluate JavaScript or a serializable function inside a cross-origin iframe identified by its frame index. */
  evaluateInFrame?<T = unknown>(js: string, frameIndex: number): Promise<T>;
  evaluateInFrame?<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, frameIndex: number, ...args: Args): Promise<Awaited<T>>;
  /** Evaluate JavaScript via the extension scripting API without attaching chrome.debugger. */
  evaluateWithoutDebugger?<T = unknown>(js: string): Promise<T>;
  evaluateWithoutDebugger?<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;
  /** Click at native coordinates via CDP Input.dispatchMouseEvent. */
  nativeClick?(x: number, y: number): Promise<void>;
  /** Type text via CDP Input.insertText. */
  nativeType?(text: string): Promise<void>;
  /** Press a key via CDP Input.dispatchKeyEvent. */
  nativeKeyPress?(key: string, modifiers?: string[]): Promise<void>;

  // ── Playwright-canonical Locator factories, actions, input devices, and waits (all optional for lightweight mocks) ──
  locator?(selector: string, opts?: LocatorFilterOptions): Locator;
  getByRole?(role: string, opts?: LocatorByRoleOptions): Locator;
  getByText?(text: string | RegExp, opts?: LocatorTextOptions): Locator;
  getByLabel?(text: string | RegExp, opts?: LocatorTextOptions): Locator;
  getByPlaceholder?(text: string | RegExp, opts?: LocatorTextOptions): Locator;
  getByAltText?(text: string | RegExp, opts?: LocatorTextOptions): Locator;
  getByTitle?(text: string | RegExp, opts?: LocatorTextOptions): Locator;
  getByTestId?(testId: string | RegExp): Locator;
  getByRef?(ref: string | number): Locator;
  frameLocator?(selectorOrIndex: string | number): FrameLocator;

  fill?(selector: string, value: string, opts?: LocatorActionOptions): Promise<void>;
  clear?(selector: string, opts?: LocatorActionOptions): Promise<void>;
  type?(selector: string, text: string, opts?: LocatorTypeOptions): Promise<void>;
  press?(selectorOrKey: string, maybeKey?: string | LocatorActionOptions, opts?: LocatorActionOptions): Promise<void>;
  dblclick?(selector: string, opts?: LocatorActionOptions): Promise<void>;
  check?(selector: string, opts?: LocatorActionOptions): Promise<void>;
  uncheck?(selector: string, opts?: LocatorActionOptions): Promise<void>;
  selectOption?(selector: string, values: SelectOptionValues, opts?: LocatorActionOptions): Promise<string[]>;
  setInputFiles?(selector: string, files: string | string[], opts?: LocatorActionOptions): Promise<void>;

  keyboard?: BrowserKeyboard;
  mouse?: BrowserMouse;

  waitForSelector?(selector: string, opts?: LocatorWaitOptions): Promise<void>;
  waitForURL?(urlOrRegexOrPred: string | RegExp | ((url: URL) => boolean), opts?: { timeout?: number }): Promise<void>;
  waitForFunction?<T = unknown>(fn: string | ((...args: any[]) => T), arg?: unknown, opts?: { timeout?: number; polling?: number }): Promise<Awaited<T>>;
  waitForLoadState?(state?: 'load' | 'domcontentloaded' | 'networkidle', opts?: { timeout?: number }): Promise<void>;
  waitForTimeout?(ms: number): Promise<void>;
}
