/**
 * BasePage — shared IPage method implementations for DOM helpers & Playwright Locators.
 *
 * Both Page (daemon-backed) and CDPPage (direct CDP) execute JS the same way
 * for DOM operations. This base class centralizes click/type/fill/scroll/wait/
 * snapshot/interceptor primitives plus Playwright-canonical `Locator` / `FrameLocator`
 * factories, `keyboard` / `mouse` controllers, and millisecond `waitFor*` helpers.
 *
 * Subclasses implement the transport-specific methods: goto, evaluate,
 * getCookies, screenshot, tabs, etc.
 */

import {
  buildEvaluateExpression,
  evaluateOnce,
  isUnsupportedBrowserAction,
  tryNativeInput,
  wrapForEval,
} from './utils.js';
import { requestTarget } from '../observation/redaction.js';
import { DEFAULT_BROWSER_FETCH_TIMEOUT_MS } from '../constants.js';
import type {
  BrowserCookie,
  BrowserEvaluateFunction,
  BrowserKeyboard,
  BrowserMouse,
  FetchJsonOptions,
  IPage,
  ScreenshotOptions,
  SnapshotOptions,
  WaitOptions,
} from '../types.js';
import { generateSnapshotJs, getFormStateJs } from './dom-snapshot.js';
import { buildAxSnapshotFromTrees, findAxRefReplacement, type AxSnapshotTree, type BrowserRef } from './ax-snapshot.js';
import {
  pressKeyJs,
  waitForTextJs,
  waitForCaptureJs,
  waitForSelectorJs,
  scrollJs,
  autoScrollJs,
  networkRequestsJs,
  waitForDomStableJs,
} from './dom-helpers.js';
import {
  CHECK_CLICK_TARGET_JS,
  resolveTargetJs,
  boundingRectResolvedJs,
  clickResolvedJs,
  typeResolvedJs,
  prepareNativeTypeResolvedJs,
  verifyFilledResolvedJs,
  scrollResolvedJs,
  type FillResolvedResult,
  type ResolveOptions,
  type TargetMatchLevel,
} from './target-resolver.js';
import { TargetError, type TargetErrorCode } from './target-errors.js';
import {
  ArgumentError,
  BrowserConnectError,
  CliError,
  CommandExecutionError,
  EmptyResultError,
  SessionBusyError,
  TimeoutError,
} from '../errors.js';
import { cookiesForUrl, isCookie, matchesCookieDomain, type CookieScope } from './cookies.js';
import { classifyBrowserError, pageLifetimeCode, recoverProbe } from './errors.js';
import { formatSnapshot } from '../snapshotFormatter.js';
import { RENDERED_TEXT_JS } from './rendered-text.js';
import { installVisualRefOverlayJs, removeVisualRefOverlayJs } from './visual-refs.js';
import { cdpKeyPressEvents, keyModifierFlags } from './key-definitions.js';
import { LOCATOR_ENGINE_JS } from './locator-engine.js';
import { normalizeRefId } from './target-syntax.js';
import {
  FrameLocator,
  Locator,
  parseFrameSegment,
  type AriaSnapshotOptions,
  type InternalLocatorHost,
  type LocatorActionOptions,
  type LocatorByRoleOptions,
  type LocatorFilterOptions,
  type LocatorTextOptions,
  type LocatorTypeOptions,
  type LocatorWaitOptions,
  type SelectOptionValues,
} from './locator.js';
import {
  buildCleanupPasteStagingJs,
  buildPasteDispatchJs,
  buildStagePasteChunkJs,
  PASTE_CHUNK_BYTES,
  preparePasteFiles,
  type PasteDispatchFileMeta,
  type PasteFilesResult,
} from './paste-files.js';

export type { PasteFilesResult };

export const NATIVE_INPUT_VISIBILITY_JS = 'document.visibilityState';

export function unconfirmedInput(action: string): CliError {
  return new CliError('command_result_unknown', `The browser did not confirm the ${action}.`,
    'Inspect the page before retrying. If this persists, update Browser Bridge and restart the daemon.');
}

export class NativeInputVisibilityError extends CommandExecutionError {
  constructor(hint = 'Select the target tab. If already selected, check whether its window is minimized or covered.') {
    super('Native input requires a visible browser page; input was not dispatched.', hint);
  }
}

export interface ResolveSuccess {
  matches_n: number;
  /**
   * Cascading stale-ref tier the resolver traversed. Callers surface this to
   * agents so `stable` / `reidentified` hits are visibly distinct from a
   * clean `exact` match — the page changed, the action still succeeded.
   */
  match_level: TargetMatchLevel;
  /**
   * Which physical click path executed: `cdp` (trusted Input.dispatchMouseEvent),
   * `js` (el.click() fallback), or `ax` (accessibility-node click). Surfaced so
   * agents can tell a trusted synthetic click from the untrusted JS fallback.
   */
  click_method?: 'cdp' | 'js' | 'ax';
  /**
   * Result of hit-testing the click point against the resolved element:
   * `target` (the point lands on the element or a descendant — trustworthy),
   * `other` (an overlay/sibling covers it — the CDP click would miss), or
   * `none` (nothing at the point). Only set on click().
   */
  hit?: 'target' | 'ancestor' | 'other' | 'none';
  /**
   * True when the click was retargeted from the resolved element to a nearby
   * clickable ancestor (e.g. an <svg> icon whose click handler lives on the
   * wrapping <div>), so the handler actually fires. See issue #2071.
   */
  retargeted?: boolean;
}

export interface FillTextResult extends ResolveSuccess {
  filled: boolean;
  verified: boolean;
  expected: string;
  actual: string;
  length: number;
  mode?: 'input' | 'textarea' | 'contenteditable';
}

export interface SetCheckedResult extends ResolveSuccess {
  checked: boolean;
  changed: boolean;
  kind?: string;
}

export interface UploadFilesResult extends ResolveSuccess {
  uploaded: boolean;
  files: number;
  file_names: string[];
  target: string;
  multiple?: boolean;
  accept?: string;
}

export interface DragResult {
  dragged: boolean;
  source: string;
  target: string;
  source_matches_n: number;
  target_matches_n: number;
  source_match_level: TargetMatchLevel;
  target_match_level: TargetMatchLevel;
}

interface CdpFrameTreeNode {
  frame?: { id?: string; url?: string; unreachableUrl?: string; name?: string };
  childFrames?: CdpFrameTreeNode[];
}

interface AxResolvablePage {
  evaluate(js: string): Promise<unknown>;
  hasInMemoryAxRef?(ref: string): boolean;
  materializeAxRefInPage?(ref: string): Promise<{ matches_n: number; match_level: TargetMatchLevel } | null>;
}

/**
 * Execute `resolveTargetJs` once, with cross-process `--source ax` ref recovery,
 * throwing structured `TargetError` on failure.
 */
export async function runResolve(
  page: AxResolvablePage,
  ref: string,
  opts: ResolveOptions = {},
): Promise<ResolveSuccess> {
  const norm = normalizeRefId(ref);
  if (norm && (norm.source === 'ax' || page.hasInMemoryAxRef?.(norm.ref))) {
    const axResolved = await page.materializeAxRefInPage?.(norm.ref);
    if (axResolved) return axResolved;
  }

  const resolution = (await page.evaluate(resolveTargetJs(ref, opts))) as
    | { ok: true; matches_n: number; match_level: TargetMatchLevel }
    | { ok: false; code: TargetErrorCode; message: string; hint: string; candidates?: string[]; matches_n?: number };
  if (!resolution.ok) {
    if (norm && resolution.code === 'not_found' && typeof page.materializeAxRefInPage === 'function') {
      const axRecovered = await page.materializeAxRefInPage(norm.ref);
      if (axRecovered) return axRecovered;
    }
    throw new TargetError({
      code: resolution.code,
      message: resolution.message,
      hint: resolution.hint,
      candidates: resolution.candidates,
      matches_n: resolution.matches_n,
    });
  }
  return { matches_n: resolution.matches_n, match_level: resolution.match_level };
}

function previewText(text: string | undefined): string | undefined {
  const preview = (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return preview ? `Response preview: ${preview}` : undefined;
}

function parseKeyChord(rawKey: string): { key: string; modifiers: string[] } {
  if (rawKey.length <= 1) return { key: rawKey, modifiers: [] };
  const endsWithPlus = rawKey.endsWith('++');
  const head = endsWithPlus ? rawKey.slice(0, -2) : rawKey;
  const parts = endsWithPlus
    ? [...head.split('+').map(part => part.trim()).filter(Boolean), '+']
    : rawKey.split('+').map(part => part.trim()).filter(Boolean);
  if (parts.length <= 1) return { key: rawKey, modifiers: [] };

  const modifiers: string[] = [];
  for (const token of parts.slice(0, -1)) {
    const normalized = token.toLowerCase();
    if (normalized === 'ctrl' || normalized === 'control') modifiers.push('Ctrl');
    else if (normalized === 'cmd' || normalized === 'command' || normalized === 'meta') modifiers.push('Meta');
    else if (normalized === 'controlormeta') modifiers.push(process.platform === 'darwin' ? 'Meta' : 'Ctrl');
    else if (normalized === 'option' || normalized === 'alt') modifiers.push('Alt');
    else if (normalized === 'shift') modifiers.push('Shift');
    else return { key: rawKey, modifiers: [] };
  }

  const key = parts.at(-1);
  return key ? { key, modifiers } : { key: rawKey, modifiers: [] };
}

function compileUrlGlob(glob: string): RegExp {
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      out += '.*';
      i++;
    } else if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '.';
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  out += '$';
  return new RegExp(out);
}

function matchesWaitForUrl(
  currentHref: string,
  matcher: string | RegExp | ((url: URL) => boolean),
): boolean {
  if (!currentHref) return false;
  let parsed: URL | null = null;
  try {
    parsed = new URL(currentHref);
  } catch {
    parsed = null;
  }

  if (typeof matcher === 'function') {
    if (!parsed) return false;
    return Boolean(matcher(parsed));
  }
  if (matcher instanceof RegExp) {
    const safe = new RegExp(matcher.source, matcher.flags.replace(/g/g, ''));
    return safe.test(currentHref);
  }
  if (matcher.includes('*') || matcher.includes('?')) {
    const re = compileUrlGlob(matcher);
    if (re.test(currentHref)) return true;
    if (parsed && matcher.startsWith('/')) {
      return re.test(`${parsed.pathname}${parsed.search}${parsed.hash}`);
    }
    return false;
  }
  if (matcher.startsWith('/') && parsed) {
    const rel = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return parsed.pathname === matcher || rel === matcher;
  }
  if (currentHref === matcher) return true;
  if (parsed) {
    try {
      return new URL(matcher).href === parsed.href;
    } catch {
      return false;
    }
  }
  return false;
}

const SNAPSHOT_TARGET_ERROR_RE =
  /(?:^|Error:\s*)(not_found|stale_ref|invalid_selector|selector_not_found|selector_ambiguous|selector_nth_out_of_range|semantic_not_found|semantic_ambiguous):\s*(.+)$/;

function isValidPersistedBrowserRef(value: unknown): value is BrowserRef {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.ref === 'string' && typeof v.role === 'string' && typeof v.name === 'string';
}

export abstract class BasePage implements IPage, InternalLocatorHost {
  protected _lastUrl: string | null = null;
  /** Cached previous snapshot hashes for incremental diff marking */
  private _prevSnapshotHashes: string | null = null;
  private _cdpTargetMarkerSeq = 0;
  private _axRefs = new Map<string, BrowserRef>();
  private _keyboardController?: BrowserKeyboard;
  private _mouseController?: BrowserMouse;

  // ── Transport-specific methods (must be implemented by subclasses) ──

  abstract goto(url: string, options?: { waitUntil?: 'load' | 'none'; settleMs?: number; allowBoundNavigation?: boolean; allowStaleRetry?: boolean }): Promise<void>;
  abstract evaluate<T = unknown>(js: string): Promise<T>;
  abstract evaluate<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;

  /**
   * Safely evaluate JS with pre-serialized arguments.
   * Each key in `args` becomes a `const` declaration with JSON-serialized value,
   * wrapped in a lexical block to avoid polluting the global execution context.
   */
  async evaluateWithArgs(js: string, args: Record<string, unknown>, once = false): Promise<unknown> {
    const declarations = Object.entries(args)
      .map(([key, value]) => {
        if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key)) {
          throw new Error(`evaluateWithArgs: invalid key "${key}"`);
        }
        return `const ${key} = ${JSON.stringify(value)};`;
      })
      .join('\n');
    const source = `{\n${declarations}\n${js}\n}`;
    return once ? evaluateOnce(this, source) : this.evaluate(source);
  }

  async fetchJson(url: string, opts: FetchJsonOptions = {}): Promise<unknown> {
    const request = {
      url,
      method: opts.method ?? 'GET',
      headers: opts.headers ?? {},
      body: opts.body,
      hasBody: opts.body !== undefined,
      timeoutMs: opts.timeoutMs ?? DEFAULT_BROWSER_FETCH_TIMEOUT_MS,
    };

    const result = await this.evaluateWithArgs(`
      (async () => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), request.timeoutMs);
        try {
          const headers = { Accept: 'application/json', ...request.headers };
          const init = {
            method: request.method,
            credentials: 'include',
            headers,
            signal: ctrl.signal,
          };
          if (request.hasBody) {
            if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
              headers['Content-Type'] = 'application/json';
            }
            init.body = JSON.stringify(request.body);
          }
          const resp = await fetch(request.url, init);
          const text = await resp.text();
          return {
            ok: resp.ok,
            status: resp.status,
            statusText: resp.statusText,
            url: resp.url,
            contentType: resp.headers.get('content-type') || '',
            text,
          };
        } catch (error) {
          return {
            ok: false,
            status: 0,
            statusText: '',
            url: request.url,
            contentType: '',
            text: '',
            error: error instanceof Error ? error.message : String(error),
          };
        } finally {
          clearTimeout(timer);
        }
      })()
    `, { request }, !['GET', 'HEAD'].includes(request.method.toUpperCase())) as {
      ok?: boolean;
      status?: number;
      statusText?: string;
      url?: string;
      contentType?: string;
      text?: string;
      error?: string;
    };

    const targetUrl = requestTarget(result.url || url);
    if (result.error) {
      throw new CliError(
        'FETCH_ERROR',
        `Browser fetch failed for ${targetUrl}: ${result.error}`,
        'Check that the page is reachable and the current browser profile has access.',
      );
    }
    if (!result.ok) {
      throw new CliError(
        'FETCH_ERROR',
        `HTTP ${result.status ?? 0}${result.statusText ? ` ${result.statusText}` : ''} from ${targetUrl}`,
        previewText(result.text),
      );
    }

    const text = result.text ?? '';
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      const contentType = result.contentType ? ` (${result.contentType})` : '';
      throw new CliError(
        'FETCH_ERROR',
        `Expected JSON from ${targetUrl}${contentType}`,
        previewText(text),
      );
    }
  }

  abstract getCookies(opts?: { domain?: string; url?: string }): Promise<BrowserCookie[]>;
  abstract screenshot(options?: ScreenshotOptions): Promise<string>;

  async annotatedScreenshot(options: ScreenshotOptions = {}): Promise<string> {
    // Refresh DOM refs first so visual labels map to immediate `browser click <ref>` targets.
    await this.snapshot({ source: 'dom', viewportExpand: 0 });
    try {
      await this.evaluate(installVisualRefOverlayJs());
      return await this.screenshot({ ...options, annotate: false });
    } finally {
      await this.evaluate(removeVisualRefOverlayJs()).catch(() => {});
    }
  }
  abstract tabs(): Promise<unknown[]>;
  abstract selectTab(target: number | string): Promise<void>;

  // ── Playwright-Canonical Locator Factories ──

  locator(selector: string, opts?: LocatorFilterOptions): Locator {
    return Locator.fromSelector(this, selector, opts);
  }

  getByRole(role: string, opts?: LocatorByRoleOptions): Locator {
    return Locator.fromRole(this, role, opts);
  }

  getByText(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return Locator.fromText(this, text, opts);
  }

  getByLabel(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return Locator.fromLabel(this, text, opts);
  }

  getByPlaceholder(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return Locator.fromPlaceholder(this, text, opts);
  }

  getByAltText(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return Locator.fromAltText(this, text, opts);
  }

  getByTitle(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return Locator.fromTitle(this, text, opts);
  }

  getByTestId(testId: string | RegExp): Locator {
    return Locator.fromTestId(this, testId);
  }

  getByRef(ref: string | number): Locator {
    return Locator.fromRef(this, ref);
  }

  frameLocator(selectorOrIndex: string | number): FrameLocator {
    return new FrameLocator(this, [parseFrameSegment(selectorOrIndex)]);
  }

  // ── Playwright-Canonical Page Actions ──

  async fill(selector: string, value: string, opts?: LocatorActionOptions): Promise<void> {
    await this.locator(selector).fill(value, opts);
  }

  async clear(selector: string, opts?: LocatorActionOptions): Promise<void> {
    await this.locator(selector).clear(opts);
  }

  async type(selector: string, text: string, opts?: LocatorTypeOptions): Promise<void> {
    await this.locator(selector).type(text, opts);
  }

  /**
   * Supports both Playwright 2-arg `page.press(selector, key, opts?)`
   * and 1-arg `page.press('Enter')` convenience.
   */
  async press(
    selectorOrKey: string,
    maybeKey?: string | LocatorActionOptions,
    opts?: LocatorActionOptions,
  ): Promise<void> {
    if (typeof maybeKey === 'string') {
      await this.locator(selectorOrKey).press(maybeKey, opts);
      return;
    }
    await this.keyboard.press(selectorOrKey);
  }

  async dblclick(selector: string, opts?: LocatorActionOptions): Promise<void> {
    await this.locator(selector).dblclick(opts);
  }

  async check(selector: string, opts?: LocatorActionOptions): Promise<void> {
    await this.locator(selector).check(opts);
  }

  async uncheck(selector: string, opts?: LocatorActionOptions): Promise<void> {
    await this.locator(selector).uncheck(opts);
  }

  async selectOption(selector: string, values: SelectOptionValues, opts?: LocatorActionOptions): Promise<string[]> {
    return await this.locator(selector).selectOption(values, opts);
  }

  async setInputFiles(selector: string, files: string | string[], opts?: LocatorActionOptions): Promise<void> {
    await this.locator(selector).setInputFiles(files, opts);
  }

  // ── Playwright-Canonical `keyboard` & `mouse` Controllers ──

  get keyboard(): BrowserKeyboard {
    if (!this._keyboardController) {
      this._keyboardController = {
        press: async (key: string): Promise<void> => {
          await this.pressKey(key);
        },
        type: async (text: string, opts?: { delay?: number }): Promise<void> => {
          if (typeof text !== 'string') {
            throw new ArgumentError(`keyboard.type(text) requires a string, got ${typeof text}.`);
          }
          if (!text) return;
          const delay = opts?.delay && opts.delay > 0 ? Math.round(opts.delay) : 0;
          if (delay > 0) {
            for (const ch of [...text]) {
              const usedNativeKey = ch.length === 1 && ch.charCodeAt(0) < 128
                ? await this.tryNativeKeyPress(ch, [])
                : false;
              if (!usedNativeKey) {
                if (ch.length === 1 && ch.charCodeAt(0) < 128) {
                  await evaluateOnce(this, pressKeyJs(ch, []));
                }
                await this.keyboard.insertText(ch);
              }
              await new Promise((r) => setTimeout(r, delay));
            }
            return;
          }
          await this.keyboard.insertText(text);
        },
        insertText: async (text: string): Promise<void> => {
          if (typeof text !== 'string') {
            throw new ArgumentError(`keyboard.insertText(text) requires a string, got ${typeof text}.`);
          }
          if (!text) return;
          if ((this as IPage).nativeType || (this as IPage).insertText) {
            await this.assertNativeInputVisible();
            if (await this.tryNativeType(text)) return;
          }
          await evaluateOnce(this, `(() => {
            const TXT = ${JSON.stringify(text)};
            const el = document.activeElement;
            if (!el) return;
            const doc = el.ownerDocument || document;
            const view = doc.defaultView || window;
            const tag = el.tagName ? el.tagName.toLowerCase() : '';
            const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
            if (el.isContentEditable || (ceAttr !== null && ceAttr.toLowerCase() !== 'false')) {
              el.textContent = String(el.textContent || '') + TXT;
              el.dispatchEvent(new view.Event('input', { bubbles: true }));
              return;
            }
            if (tag === 'input' || tag === 'textarea') {
              const cur = String(el.value ?? '');
              let start = cur.length;
              let end = cur.length;
              try {
                if (typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
                  start = el.selectionStart;
                  end = el.selectionEnd;
                }
              } catch (_) {}
              const next = cur.slice(0, start) + TXT + cur.slice(end);
              const proto = tag === 'textarea'
                ? (view.HTMLTextAreaElement || HTMLTextAreaElement).prototype
                : (view.HTMLInputElement || HTMLInputElement).prototype;
              const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (nativeSetter) nativeSetter.call(el, next);
              else el.value = next;
              try {
                if (typeof el.setSelectionRange === 'function') {
                  const caret = start + TXT.length;
                  el.setSelectionRange(caret, caret);
                }
              } catch (_) {}
              el.dispatchEvent(new view.Event('input', { bubbles: true }));
              el.dispatchEvent(new view.Event('change', { bubbles: true }));
            }
          })()`);
        },
      };
    }
    return this._keyboardController;
  }

  get mouse(): BrowserMouse {
    if (!this._mouseController) {
      this._mouseController = {
        click: async (
          x: number,
          y: number,
          opts?: { button?: 'left' | 'right' | 'middle'; clickCount?: number; delay?: number },
        ): Promise<void> => {
          const button = opts?.button ?? 'left';
          const clickCount = opts?.clickCount ?? 1;
          const delay = opts?.delay && opts.delay > 0 ? Math.round(opts.delay) : 0;
          const cdp = (this as IPage).cdp;

          if (button === 'left' && clickCount === 1 && delay === 0 && typeof cdp !== 'function') {
            if (await this.tryNativeClick(x, y)) return;
          }

          if (typeof cdp === 'function') {
            await this.assertNativeInputVisible();
            const moved = await tryNativeInput(() =>
              cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }),
            );
            if (moved) {
              await cdp.call(this, 'Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x,
                y,
                button,
                clickCount,
              });
              if (delay > 0) await new Promise((r) => setTimeout(r, delay));
              await cdp.call(this, 'Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x,
                y,
                button,
                clickCount,
              });
              return;
            }
          }

          const btnNum = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
          await evaluateOnce(this, `(() => {
            const el = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)}) || document.body;
            if (!el) return;
            const init = { bubbles: true, cancelable: true, view: window, clientX: ${JSON.stringify(x)}, clientY: ${JSON.stringify(y)}, button: ${btnNum}, detail: ${clickCount} };
            el.dispatchEvent(new MouseEvent('mousedown', init));
            el.dispatchEvent(new MouseEvent('mouseup', init));
            el.dispatchEvent(new MouseEvent(${button === 'right' ? "'contextmenu'" : "'click'"}, init));
          })()`);
        },
        dblclick: async (x: number, y: number): Promise<void> => {
          if (await this.tryNativeDoubleClick(x, y)) return;
          await evaluateOnce(this, `(() => {
            const el = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)}) || document.body;
            if (!el) return;
            el.dispatchEvent(new MouseEvent('dblclick', {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: ${JSON.stringify(x)},
              clientY: ${JSON.stringify(y)},
              button: 0,
              detail: 2,
            }));
          })()`);
        },
        move: async (x: number, y: number): Promise<void> => {
          if (await this.tryNativeMouseMove(x, y)) return;
          await evaluateOnce(this, `(() => {
            const el = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)}) || document.body;
            if (!el) return;
            el.dispatchEvent(new MouseEvent('mousemove', {
              bubbles: true,
              cancelable: true,
              view: window,
              clientX: ${JSON.stringify(x)},
              clientY: ${JSON.stringify(y)},
            }));
          })()`);
        },
        wheel: async (dx: number, dy: number): Promise<void> => {
          const cdp = (this as IPage).cdp;
          if (typeof cdp === 'function') {
            await this.assertNativeInputVisible();
            const dispatched = await tryNativeInput(() =>
              cdp.call(this, 'Input.dispatchMouseEvent', {
                type: 'mouseWheel',
                x: 0,
                y: 0,
                deltaX: dx,
                deltaY: dy,
              }),
            );
            if (dispatched) return;
          }
          await this.evaluate(`window.scrollBy(${JSON.stringify(dx)}, ${JSON.stringify(dy)})`);
        },
      };
    }
    return this._mouseController;
  }

  // ── Shared DOM helper implementations ──

  async click(ref: string, opts: ResolveOptions = {}): Promise<ResolveSuccess> {
    const axClick = await this.tryClickAxRef(ref, false);
    if (axClick) return axClick;

    // Phase 1: Resolve target with fingerprint verification (or cross-process AX ref click recovery)
    let resolved: ResolveSuccess;
    try {
      resolved = await runResolve({
        evaluate: (js: string) => this.evaluate(js),
        hasInMemoryAxRef: (id: string) => this.hasInMemoryAxRef(id),
        // Defer cross-process AX recovery in `click` so AX coordinate click runs before DOM materialization
      }, ref, opts);
    } catch (err) {
      if (err instanceof TargetError && err.code === 'not_found') {
        const persistedAxClick = await this.tryClickAxRef(ref, true);
        if (persistedAxClick) return persistedAxClick;
        const norm = normalizeRefId(ref);
        if (norm) {
          const materialized = await this.materializeAxRefInPage(norm.ref);
          if (materialized) {
            await this.clickResolvedElement(false);
            return { ...materialized, click_method: 'js' };
          }
        }
      }
      throw err;
    }

    const nativeScrolled = await this.tryCdpOnResolvedElement('DOM.scrollIntoViewIfNeeded');

    // Phase 2: measure first so native click can run before DOM el.click().
    const rect = await this.evaluate(boundingRectResolvedJs({ skipScroll: nativeScrolled, forClick: true })) as
      | { x: number; y: number; w: number; h: number; visible: boolean; hit?: 'target' | 'ancestor' | 'other' | 'none'; retargeted?: boolean }
      | null;
    const meta = { hit: rect?.hit, retargeted: rect?.retargeted } as const;

    if (rect?.visible === true && (rect.hit === 'target' || rect.hit === 'ancestor')) {
      const success = await this.tryNativeClick(rect.x, rect.y);
      if (success) return { ...resolved, click_method: 'cdp', ...meta };
    }

    await this.clickResolvedElement(nativeScrolled);
    return { ...resolved, click_method: 'js', ...meta };
  }

  protected async clickResolvedElement(skipScroll: boolean): Promise<void> {
    const receipt = await evaluateOnce(this, clickResolvedJs({ skipScroll })) as { status?: string } | null;
    if (receipt?.status !== 'clicked') throw unconfirmedInput('DOM click');
  }

  protected async nativeInputVisibilityHint(): Promise<string | undefined> {
    return undefined;
  }

  protected async assertNativeInputVisible(): Promise<void> {
    let visibility: unknown;
    try { visibility = await this.evaluate(NATIVE_INPUT_VISIBILITY_JS); }
    catch (err) { recoverProbe(err); throw new NativeInputVisibilityError(); }
    if (visibility !== 'visible') throw new NativeInputVisibilityError(await this.nativeInputVisibilityHint());
  }

  /** Uses native CDP click support when the concrete page exposes it. */
  protected async tryNativeClick(x: number, y: number): Promise<boolean> {
    const nativeClick = (this as IPage).nativeClick;
    if (typeof nativeClick !== 'function') return false;
    return tryNativeInput(() => nativeClick.call(this, x, y));
  }

  protected async tryNativeMouseMove(x: number, y: number): Promise<boolean> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') return false;
    await this.assertNativeInputVisible();
    return tryNativeInput(() => cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }));
  }

  protected async tryNativeDoubleClick(x: number, y: number): Promise<boolean> {
    const cdp = (this as IPage).cdp;
    if (!cdp || !await this.tryNativeMouseMove(x, y)) return false;
    for (const clickCount of [1, 2]) {
      await cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount });
      await cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount });
    }
    return true;
  }

  protected async tryNativeDrag(from: { x: number; y: number }, to: { x: number; y: number }): Promise<boolean> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') return false;
    await this.assertNativeInputVisible();
    const midX = Math.round((from.x + to.x) / 2);
    const midY = Math.round((from.y + to.y) / 2);
    await cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
    await cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 });
    await cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: midX, y: midY, button: 'left', buttons: 1 });
    await cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: to.x, y: to.y, button: 'left', buttons: 1 });
    await cdp.call(this, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1 });
    return true;
  }

  // ── In-memory + Cross-Process (`window.__opencli_ax_refs`) AX Ref Support ──

  hasInMemoryAxRef(ref: string): boolean {
    const norm = normalizeRefId(ref);
    return norm !== null && this._axRefs.has(norm.ref);
  }

  async hasOrLoadAxRef(ref: string): Promise<boolean> {
    const entry = await this.getOrLoadAxRef(ref);
    return entry !== null;
  }

  async clickAxRefIfPresent(ref: string): Promise<{ matches_n: number; match_level: TargetMatchLevel; click_method: 'ax' } | null> {
    const res = await this.tryClickAxRef(ref, true);
    return res ? { matches_n: res.matches_n, match_level: res.match_level, click_method: 'ax' } : null;
  }

  private async persistAxRefsInPage(
    cdp: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
    refs: Map<string, BrowserRef>,
  ): Promise<void> {
    const payload: Record<string, BrowserRef> = {};
    for (const [key, entry] of refs.entries()) {
      payload[key] = {
        ref: entry.ref,
        ...(entry.backendNodeId !== undefined ? { backendNodeId: entry.backendNodeId } : {}),
        role: entry.role,
        name: entry.name,
        ...(entry.nth !== undefined ? { nth: entry.nth } : {}),
        ...(entry.frame ? { frame: entry.frame } : {}),
      };
    }
    await cdp.call(this, 'Runtime.evaluate', {
      expression: `(() => { window.__opencli_ax_refs = ${JSON.stringify(payload)}; delete window.__opencli_ref_identity; return true; })()`,
      returnByValue: true,
    }).catch(recoverProbe);
  }

  private async persistSingleAxRefInPage(entry: BrowserRef): Promise<void> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') return;
    await cdp.call(this, 'Runtime.evaluate', {
      expression: `(() => {
        if (window.__opencli_ax_refs && typeof window.__opencli_ax_refs === 'object') {
          window.__opencli_ax_refs[${JSON.stringify(entry.ref)}] = ${JSON.stringify(entry)};
        }
        return true;
      })()`,
      returnByValue: true,
    }).catch(recoverProbe);
  }

  private async getOrLoadAxRef(rawRef: string): Promise<BrowserRef | null> {
    const norm = normalizeRefId(rawRef);
    if (!norm) return null;
    const inMem = this._axRefs.get(norm.ref);
    if (inMem) return inMem;

    const cdp = (this as IPage).cdp;
    if (typeof cdp === 'function') {
      const evaluated = await cdp.call(this, 'Runtime.evaluate', {
        expression: '(typeof window !== "undefined" && window.__opencli_ax_refs) || null',
        returnByValue: true,
      }).catch(recoverProbe) as { result?: { value?: unknown } } | Record<string, unknown> | null;

      const mapCandidate = evaluated && typeof evaluated === 'object' && 'result' in evaluated
        ? (evaluated as { result?: { value?: unknown } }).result?.value
        : evaluated;

      if (mapCandidate && typeof mapCandidate === 'object') {
        for (const [k, val] of Object.entries(mapCandidate as Record<string, unknown>)) {
          if (isValidPersistedBrowserRef(val)) {
            this._axRefs.set(k, val);
          }
        }
      }
      if (this._axRefs.has(norm.ref)) {
        return this._axRefs.get(norm.ref) ?? null;
      }
    }

    // Fallback for test doubles that expose window.__opencli_ax_refs via `evaluate` without `cdp` Runtime.evaluate result wrapping
    try {
      const rawEntry = await this.evaluate(
        `(typeof window !== "undefined" && window.__opencli_ax_refs && window.__opencli_ax_refs[${JSON.stringify(norm.ref)}]) || null`,
      );
      if (isValidPersistedBrowserRef(rawEntry)) {
        this._axRefs.set(norm.ref, rawEntry);
        return rawEntry;
      }
    } catch (err) {
      recoverProbe(err);
    }

    return null;
  }

  async materializeAxRefInPage(rawRef: string): Promise<{ matches_n: number; match_level: TargetMatchLevel } | null> {
    const entry = await this.getOrLoadAxRef(rawRef);
    if (!entry) return null;

    if (entry.backendNodeId != null) {
      const ok = await this.bindBackendNodeToWindowResolved(entry.backendNodeId, entry.frame);
      if (ok) return { matches_n: 1, match_level: 'exact' };
    }

    const cdp = (this as IPage).cdp;
    if (typeof cdp === 'function') {
      await cdp.call(this, 'Accessibility.enable', axEnableParams(entry.frame)).catch(recoverProbe);
      const axTree = await cdp.call(this, 'Accessibility.getFullAXTree', axTreeParams(entry.frame)).catch(recoverProbe);
      const recovered = findAxRefReplacement(axTree, entry);
      if (recovered?.backendNodeId != null) {
        this._axRefs.set(entry.ref, recovered);
        await this.persistSingleAxRefInPage(recovered);
        const ok = await this.bindBackendNodeToWindowResolved(recovered.backendNodeId, recovered.frame);
        if (ok) return { matches_n: 1, match_level: 'reidentified' };
      }
    }

    // Semantic role + name + nth fallback when DOM.resolveNode is unavailable/unmocked
    if (entry.role) {
      const spec = {
        role: entry.role.toLowerCase(),
        ...(entry.name ? { name: entry.name, exact: true } : {}),
        nth: entry.nth ?? 0,
      };
      const matched = await this.evaluate(`(() => {
        ${LOCATOR_ENGINE_JS}
        const res = evaluateLocatorSpec(${JSON.stringify(spec)}, document);
        if (res.error || !Array.isArray(res.matches) || res.matches.length === 0) return false;
        const chosen = res.matches.length > 1 ? disambiguateVisibleFirst(res.matches) : res.matches;
        if (chosen.length !== 1) return false;
        const el = chosen[0];
        const chain = [];
        let doc = el.ownerDocument;
        while (doc && doc !== document) {
          const fe = doc.defaultView && doc.defaultView.frameElement;
          if (!fe) break;
          chain.unshift(fe);
          doc = fe.ownerDocument;
        }
        window.__resolved = el;
        window.__resolved_frames = chain;
        return true;
      })()`).catch(recoverProbe);
      if (matched === true) {
        return { matches_n: 1, match_level: 'reidentified' };
      }
    }

    return null;
  }

  private async bindBackendNodeToWindowResolved(
    backendNodeId: number,
    frame?: BrowserRef['frame'],
  ): Promise<boolean> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') return false;
    try {
      const resolved = await cdp.call(this, 'DOM.resolveNode', {
        backendNodeId,
        ...(frame?.sessionId
          ? { frameId: frame.frameId, sessionId: frame.sessionId, ...(frame.targetUrl ? { targetUrl: frame.targetUrl } : {}) }
          : {}),
      }) as { object?: { objectId?: unknown } } | null;
      const objectId = resolved?.object?.objectId;
      if (typeof objectId !== 'string' || !objectId) return false;

      const called = await cdp.call(this, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          if (!this || this.isConnected === false) return false;
          const chain = [];
          let doc = this.ownerDocument;
          while (doc) {
            const fe = doc.defaultView && doc.defaultView.frameElement;
            if (!fe) break;
            chain.unshift(fe);
            doc = fe.ownerDocument;
          }
          try {
            if (window.top) {
              window.top.__resolved = this;
              window.top.__resolved_frames = chain;
            }
          } catch (_) {}
          window.__resolved = this;
          window.__resolved_frames = chain;
          return true;
        }`,
        returnByValue: true,
        ...(frame?.sessionId
          ? { frameId: frame.frameId, sessionId: frame.sessionId, ...(frame.targetUrl ? { targetUrl: frame.targetUrl } : {}) }
          : {}),
      }) as { result?: { value?: unknown } } | null;
      return called?.result?.value === true;
    } catch (err) {
      recoverProbe(err);
      return false;
    }
  }

  protected async tryClickAxRef(ref: string, allowLoadFromPage = false): Promise<ResolveSuccess | null> {
    const norm = normalizeRefId(ref);
    if (!norm) return null;
    const entry = (allowLoadFromPage || norm.source === 'ax')
      ? await this.getOrLoadAxRef(ref)
      : (this._axRefs.get(norm.ref) ?? null);
    if (!entry) return null;
    const resolved = await this.resolveAxRefPoint(entry);
    if (!resolved || !await this.tryNativeClick(resolved.x, resolved.y)) return null;
    return { matches_n: 1, match_level: resolved.matchLevel, click_method: 'ax' };
  }

  private async resolveAxRefPoint(entry: BrowserRef): Promise<{ x: number; y: number; matchLevel: TargetMatchLevel } | null> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') return null;

    if (entry.backendNodeId != null) {
      const point = await this.axBoxCenter(entry.backendNodeId, entry.frame).catch(recoverProbe);
      if (point) return { ...point, matchLevel: 'exact' };
    }

    await cdp.call(this, 'Accessibility.enable', axEnableParams(entry.frame));
    const axTree = await cdp.call(this, 'Accessibility.getFullAXTree', axTreeParams(entry.frame)).catch(recoverProbe);
    const recovered = findAxRefReplacement(axTree, entry);
    if (!recovered?.backendNodeId) return null;
    this._axRefs.set(entry.ref, recovered);
    await this.persistSingleAxRefInPage(recovered);
    const point = await this.axBoxCenter(recovered.backendNodeId, recovered.frame).catch(recoverProbe);
    return point ? { ...point, matchLevel: 'reidentified' } : null;
  }

  private async axBoxCenter(backendNodeId: number, frame?: BrowserRef['frame']): Promise<{ x: number; y: number } | null> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') return null;
    const result = await cdp.call(this, 'DOM.getBoxModel', {
      backendNodeId,
      ...(frame?.sessionId
        ? { frameId: frame.frameId, sessionId: frame.sessionId, ...(frame.targetUrl ? { targetUrl: frame.targetUrl } : {}) }
        : {}),
    }) as
      | { model?: { content?: unknown[]; border?: unknown[] } }
      | null;
    const quad = Array.isArray(result?.model?.content) && result.model.content.length >= 8
      ? result.model.content
      : Array.isArray(result?.model?.border) && result.model.border.length >= 8
        ? result.model.border
        : null;
    return this.quadCenter(quad);
  }

  protected quadCenter(quad: unknown): { x: number; y: number } | null {
    if (!Array.isArray(quad) || quad.length < 8) return null;
    const nums = quad.slice(0, 8).map((value) => typeof value === 'number' ? value : Number(value));
    if (nums.some((value) => !Number.isFinite(value))) return null;
    return {
      x: Math.round((nums[0] + nums[2] + nums[4] + nums[6]) / 4),
      y: Math.round((nums[1] + nums[3] + nums[5] + nums[7]) / 4),
    };
  }

  /** Uses native CDP text insertion when the concrete page exposes it. */
  protected async tryNativeType(text: string): Promise<boolean> {
    const { nativeType, insertText } = this as IPage;
    if (nativeType && await tryNativeInput(() => nativeType.call(this, text))) return true;
    return !!insertText && tryNativeInput(() => insertText.call(this, text), 'insert-text');
  }

  protected async tryNativeKeyPress(key: string, modifiers: string[]): Promise<boolean> {
    const nativeKeyPress = (this as IPage).nativeKeyPress;
    if (typeof nativeKeyPress !== 'function') return false;
    return tryNativeInput(() => nativeKeyPress.call(this, key, modifiers));
  }

  protected async isResolvedFocused(): Promise<boolean> {
    try {
      return await this.evaluate(`
        (() => {
          const el = window.__resolved;
          return !!el && (document.activeElement === el || (typeof el.matches === 'function' && el.matches(':focus')));
        })()
      `) as boolean;
    } catch (err) {
      recoverProbe(err);
      return false;
    }
  }

  protected async tryCdpOnResolvedElement(method: 'DOM.focus' | 'DOM.scrollIntoViewIfNeeded'): Promise<boolean> {
    const cdp = (this as IPage).cdp;
    const nodeId = await this.resolvedNodeId();
    if (!cdp || !nodeId) return false;
    try {
      await cdp.call(this, method, { nodeId });
      return true;
    } catch (err) {
      recoverProbe(err);
      return false;
    }
  }

  /** Focus, scroll and geometry must address the same verified element. */
  protected async resolvedNodeId(): Promise<number | null> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') return null;

    const markerAttr = 'data-opencli-cdp-target';
    const markerValue = `${Date.now().toString(36)}-${++this._cdpTargetMarkerSeq}`;
    const selector = `[${markerAttr}="${markerValue}"]`;
    let marked = false;

    try {
      const marker = await this.evaluateWithArgs(`
        (() => {
          const el = window.__resolved;
          if (!el || el.nodeType !== 1 || typeof el.setAttribute !== 'function') {
            return { ok: false };
          }
          el.setAttribute(markerAttr, markerValue);
          return { ok: true };
        })()
      `, { markerAttr, markerValue }, true) as { ok?: boolean } | null;
      marked = marker?.ok === true;
      if (!marked) return null;

      await cdp.call(this, 'DOM.enable', {}).catch(recoverProbe);
      const doc = await cdp.call(this, 'DOM.getDocument', {}) as { root?: { nodeId?: unknown } } | null;
      const rootNodeId = doc?.root?.nodeId;
      if (typeof rootNodeId !== 'number') return null;

      const query = await cdp.call(this, 'DOM.querySelectorAll', {
        nodeId: rootNodeId,
        selector,
      }) as { nodeIds?: number[] } | null;
      const ids = query?.nodeIds;
      return ids?.length === 1 && Number.isInteger(ids[0]) && ids[0] > 0 ? ids[0] : null;
    } catch (err) {
      return recoverProbe(err);
    } finally {
      if (marked) {
        await this.evaluateWithArgs(`
          (() => {
            for (const el of document.querySelectorAll(selector)) {
              el.removeAttribute(markerAttr);
            }
          })()
        `, { selector, markerAttr }, true).catch(() => undefined);
      }
    }
  }

  async describeResolvedBackendNodeId(): Promise<number | null> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') return null;
    const nodeId = await this.resolvedNodeId();
    if (!nodeId) return null;
    const described = await cdp.call(this, 'DOM.describeNode', { nodeId }).catch(recoverProbe) as {
      node?: { backendNodeId?: unknown };
    } | null;
    const backendNodeId = described?.node?.backendNodeId;
    return typeof backendNodeId === 'number' ? backendNodeId : null;
  }

  async collectAxTreesForLocator(): Promise<AxSnapshotTree[]> {
    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') {
      throw new CliError(
        'BROWSER_AX_UNAVAILABLE',
        'AX snapshot requires CDP support from the active browser backend.',
        'Use the default DOM state, or update/reload the Browser Bridge extension.',
      );
    }
    return await this.collectAxSnapshotTrees(cdp);
  }

  private async prepareNativeType(): Promise<boolean> {
    const skipScroll = await this.tryCdpOnResolvedElement('DOM.scrollIntoViewIfNeeded');
    const skipFocus = await this.tryCdpOnResolvedElement('DOM.focus');
    const result = await evaluateOnce<{ ok?: boolean } | null>(this, prepareNativeTypeResolvedJs({ skipScroll, skipFocus }));
    return result?.ok === true;
  }

  async typeText(ref: string, text: string, opts: ResolveOptions = {}): Promise<ResolveSuccess> {
    const resolved = await runResolve(this, ref, opts);
    const page = this as IPage;
    if ((page.nativeType || page.insertText) && await this.prepareNativeType() && await this.tryNativeType(text)) return resolved;
    await evaluateOnce(this, typeResolvedJs(text));
    return resolved;
  }

  async hover(ref: string, opts: ResolveOptions = {}): Promise<ResolveSuccess> {
    const resolved = await runResolve(this, ref, opts);
    const nativeScrolled = await this.tryCdpOnResolvedElement('DOM.scrollIntoViewIfNeeded');
    const rect = await this.evaluate(boundingRectResolvedJs({ skipScroll: nativeScrolled })) as
      | { x: number; y: number; w: number; h: number; visible: boolean }
      | null;
    if (rect?.visible === true && await this.tryNativeMouseMove(rect.x, rect.y)) return resolved;

    await evaluateOnce(this, `
      (() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved element');
        if (${nativeScrolled ? 'false' : 'true'}) el.scrollIntoView({ behavior: 'instant', block: 'center' });
        const rect = el.getBoundingClientRect();
        const init = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.top + rect.height / 2),
        };
        try { el.dispatchEvent(new PointerEvent('pointerover', init)); } catch (_) {}
        try { el.dispatchEvent(new PointerEvent('pointermove', init)); } catch (_) {}
        el.dispatchEvent(new MouseEvent('mouseover', init));
        el.dispatchEvent(new MouseEvent('mousemove', init));
      })()
    `);
    return resolved;
  }

  async focus(ref: string, opts: ResolveOptions = {}): Promise<ResolveSuccess & { focused: boolean }> {
    const resolved = await runResolve(this, ref, opts);
    let focused = await this.tryCdpOnResolvedElement('DOM.focus') && await this.isResolvedFocused();
    if (!focused) {
      focused = await evaluateOnce(this, `
        (() => {
          const el = window.__resolved;
          if (!el || typeof el.focus !== 'function') return false;
          try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
          return document.activeElement === el || (typeof el.matches === 'function' && el.matches(':focus'));
        })()
      `) as boolean;
    }
    return { ...resolved, focused: !!focused };
  }

  async dblClick(ref: string, opts: ResolveOptions = {}): Promise<ResolveSuccess> {
    const resolved = await runResolve(this, ref, opts);
    const nativeScrolled = await this.tryCdpOnResolvedElement('DOM.scrollIntoViewIfNeeded');
    const rect = await this.evaluate(boundingRectResolvedJs({ skipScroll: nativeScrolled })) as
      | { x: number; y: number; w: number; h: number; visible: boolean }
      | null;
    if (rect?.visible === true && await this.tryNativeDoubleClick(rect.x, rect.y)) return resolved;

    await evaluateOnce(this, `
      (() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved element');
        if (${nativeScrolled ? 'false' : 'true'}) el.scrollIntoView({ behavior: 'instant', block: 'center' });
        const rect = el.getBoundingClientRect();
        const init = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.top + rect.height / 2),
          button: 0,
          detail: 2,
        };
        el.dispatchEvent(new MouseEvent('dblclick', init));
      })()
    `);
    return resolved;
  }

  private async readCheckableState(): Promise<{
    ok?: boolean;
    checked?: boolean;
    disabled?: boolean;
    kind?: string;
    reason?: string;
    tag?: string;
    role?: string;
  } | null> {
    return await this.evaluate(`
      (() => {
        const el = window.__resolved;
        if (!el || el.nodeType !== 1) return { ok: false, reason: 'not_checkable' };
        const tag = el.tagName.toLowerCase();
        const role = (el.getAttribute('role') || '').toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
          return {
            ok: true,
            checked: !!el.checked,
            disabled: !!el.disabled,
            kind: type,
          };
        }
        if (role === 'checkbox' || role === 'switch' || role === 'menuitemcheckbox' || role === 'radio' || role === 'menuitemradio') {
          const aria = (el.getAttribute('aria-checked') || '').toLowerCase();
          return {
            ok: true,
            checked: aria === 'true' || aria === 'mixed',
            disabled: el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'),
            kind: role,
          };
        }
        return { ok: false, reason: 'not_checkable', tag, role };
      })()
    `) as {
      ok?: boolean;
      checked?: boolean;
      disabled?: boolean;
      kind?: string;
      reason?: string;
      tag?: string;
      role?: string;
    } | null;
  }

  async setChecked(ref: string, checked: boolean, opts: ResolveOptions = {}): Promise<SetCheckedResult> {
    const resolved = await runResolve(this, ref, opts);
    const before = await this.readCheckableState();
    if (before?.ok !== true) {
      throw new TargetError({
        code: 'not_checkable',
        message: `Target "${ref}" is not a checkbox, radio, switch, or aria-checked control.`,
        hint: 'Use `opencli browser state` or `browser find` to pick an input[type=checkbox], input[type=radio], or role=checkbox/switch target.',
      });
    }
    if (before.disabled) {
      throw new TargetError({
        code: 'not_checkable',
        message: `Target "${ref}" is disabled and cannot be ${checked ? 'checked' : 'unchecked'}.`,
        hint: 'Pick an enabled control, or inspect the form state before retrying.',
      });
    }
    if ((before.kind === 'radio' || before.kind === 'menuitemradio') && !checked) {
      throw new TargetError({
        code: 'not_checkable',
        message: `Target "${ref}" is a radio button and cannot be unchecked directly.`,
        hint: 'Select another radio option in the same group instead.',
      });
    }
    if (before.checked === checked) {
      return {
        ...resolved,
        checked,
        changed: false,
        ...(before.kind ? { kind: before.kind } : {}),
      };
    }

    const clicked = await this.click(ref, opts);
    const after = await this.readCheckableState();
    if (after?.ok !== true || after.checked !== checked) {
      throw new TargetError({
        code: 'not_checkable',
        message: `Target "${ref}" did not become ${checked ? 'checked' : 'unchecked'} after click.`,
        hint: 'The control may be custom, disabled by app logic, or require a different target such as its visible label.',
      });
    }
    return {
      matches_n: clicked.matches_n,
      match_level: clicked.match_level,
      checked,
      changed: true,
      ...(after.kind ? { kind: after.kind } : {}),
    };
  }

  private async setFileInputBySelector(files: string[], selector: string): Promise<void> {
    const setFileInput = (this as IPage).setFileInput;
    if (typeof setFileInput === 'function') {
      await setFileInput.call(this, files, selector);
      return;
    }

    const cdp = (this as IPage).cdp;
    if (typeof cdp !== 'function') {
      throw new Error('File upload requires setFileInput or CDP support from the active browser backend.');
    }
    await cdp.call(this, 'DOM.enable', {}).catch(recoverProbe);
    const doc = await cdp.call(this, 'DOM.getDocument', {}) as { root?: { nodeId?: unknown } } | null;
    const rootNodeId = doc?.root?.nodeId;
    if (typeof rootNodeId !== 'number') throw new Error('DOM.getDocument returned no root node.');
    const query = await cdp.call(this, 'DOM.querySelector', { nodeId: rootNodeId, selector }) as { nodeId?: unknown } | null;
    const nodeId = query?.nodeId;
    if (typeof nodeId !== 'number' || nodeId <= 0) throw new Error(`No element found matching selector: ${selector}`);
    await cdp.call(this, 'DOM.setFileInputFiles', { files, nodeId });
  }

  async uploadFiles(ref: string, files: string[], opts: ResolveOptions = {}): Promise<UploadFilesResult> {
    if (!Array.isArray(files) || files.length === 0) {
      throw new TargetError({
        code: 'not_file_input',
        message: 'No files were provided for upload.',
        hint: 'Pass one or more local file paths after the target.',
      });
    }
    const resolved = await runResolve(this, ref, opts);
    const markerAttr = 'data-opencli-upload-target';
    const markerValue = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const selector = `[${markerAttr}="${markerValue}"]`;
    let marked = false;
    let info: { ok?: boolean; multiple?: boolean; accept?: string; reason?: string; tag?: string; type?: string } | null = null;

    try {
      info = await this.evaluateWithArgs(`
        (() => {
          const el = window.__resolved;
          if (!el || el.nodeType !== 1) return { ok: false, reason: 'not_file_input' };
          const tag = el.tagName.toLowerCase();
          const type = (el.getAttribute('type') || '').toLowerCase();
          if (tag !== 'input' || type !== 'file') return { ok: false, reason: 'not_file_input', tag, type };
          el.setAttribute(markerAttr, markerValue);
          return {
            ok: true,
            multiple: !!el.multiple,
            accept: el.getAttribute('accept') || '',
          };
        })()
      `, { markerAttr, markerValue }, true) as { ok?: boolean; multiple?: boolean; accept?: string; reason?: string; tag?: string; type?: string } | null;
      marked = info?.ok === true;
      if (!marked) {
        throw new TargetError({
          code: 'not_file_input',
          message: `Target "${ref}" is not an input[type=file].`,
          hint: 'Use `opencli browser find --css "input[type=file]"` or inspect `compound` output from browser state/find.',
        });
      }
      if (files.length > 1 && !info?.multiple) {
        throw new TargetError({
          code: 'not_file_input',
          message: `Target "${ref}" does not allow multiple files, but ${files.length} files were provided.`,
          hint: 'Pass one file, or choose a file input with the multiple attribute.',
        });
      }

      await this.setFileInputBySelector(files, selector);
      const verification = await this.evaluate(`
        (() => {
          const el = window.__resolved;
          const names = [];
          try {
            if (el && el.files) {
              for (let i = 0; i < el.files.length; i++) names.push(el.files[i].name || '');
            }
          } catch (_) {}
          return names;
        })()
      `) as unknown;
      const fileNames = Array.isArray(verification)
        ? verification.map((value) => String(value))
        : [];

      return {
        ...resolved,
        uploaded: true,
        files: fileNames.length || files.length,
        file_names: fileNames,
        target: ref,
        multiple: !!info?.multiple,
        ...(info?.accept ? { accept: info.accept } : {}),
      };
    } finally {
      if (marked) {
        await this.evaluateWithArgs(`
          (() => {
            for (const el of document.querySelectorAll(selector)) {
              el.removeAttribute(markerAttr);
            }
          })()
        `, { selector, markerAttr }, true).catch(() => undefined);
      }
    }
  }

  async pasteFiles(
    files: string[],
    opts: { target?: string; nth?: number; firstOnMulti?: boolean } = {},
  ): Promise<PasteFilesResult> {
    const prepared = preparePasteFiles(files);
    const hasExplicitTarget = typeof opts.target === 'string' && opts.target.trim().length > 0;
    const explicitTarget = hasExplicitTarget ? opts.target!.trim() : undefined;
    const resolved = explicitTarget
      ? await runResolve(this, explicitTarget, { nth: opts.nth, firstOnMulti: opts.firstOnMulti })
      : null;

    const inlineAll = prepared.totalBytes <= PASTE_CHUNK_BYTES
      && prepared.files.every((file) => file.chunks.length === 1);
    const stagingKey = inlineAll
      ? null
      : `__opencli_paste_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;

    let stagedAny = false;
    try {
      const dispatchMeta: PasteDispatchFileMeta[] = [];
      for (let i = 0; i < prepared.files.length; i++) {
        const file = prepared.files[i];
        if (stagingKey) {
          stagedAny = true;
          for (const chunk of file.chunks) {
            await evaluateOnce(this, buildStagePasteChunkJs(stagingKey, i, chunk));
          }
          dispatchMeta.push({
            name: file.name,
            mime: file.mime,
            lastModified: file.lastModified,
            chunkCount: file.chunks.length,
          });
        } else {
          dispatchMeta.push({
            name: file.name,
            mime: file.mime,
            lastModified: file.lastModified,
            chunkCount: file.chunks.length,
            inlineChunks: file.chunks,
          });
        }
      }

      const rawResult = await evaluateOnce(
        this,
        buildPasteDispatchJs(stagingKey, dispatchMeta, Boolean(resolved)),
      ) as {
        ok?: boolean;
        error?: string;
        files?: number;
        file_names?: unknown;
        target_tag?: unknown;
        focused?: unknown;
        default_prevented?: unknown;
      } | null;

      if (!rawResult || typeof rawResult !== 'object') {
        throw unconfirmedInput('file paste');
      }
      if (rawResult.ok === false) {
        throw new CommandExecutionError(
          `File paste failed: ${rawResult.error ?? 'unexpected browser response'}`,
        );
      }
      if (rawResult.ok !== true) {
        throw unconfirmedInput('file paste');
      }

      const fileNames = Array.isArray(rawResult.file_names)
        ? rawResult.file_names.map((value) => String(value))
        : prepared.files.map((file) => file.name);
      return {
        ...(resolved ?? {}),
        pasted: true,
        files: typeof rawResult.files === 'number' ? rawResult.files : prepared.files.length,
        file_names: fileNames,
        mime_types: prepared.files.map((file) => file.mime),
        total_bytes: prepared.totalBytes,
        target: explicitTarget ?? 'activeElement',
        target_tag: typeof rawResult.target_tag === 'string' ? rawResult.target_tag : '',
        focused: rawResult.focused === true,
        default_prevented: rawResult.default_prevented === true,
      };
    } finally {
      if (stagingKey && stagedAny) {
        await evaluateOnce(this, buildCleanupPasteStagingJs(stagingKey)).catch(() => undefined);
      }
    }
  }

  async drag(
    source: string,
    target: string,
    opts: { from?: ResolveOptions; to?: ResolveOptions } = {},
  ): Promise<DragResult> {
    const sourceResolved = await runResolve(this, source, opts.from ?? {});
    const sourceScrolled = await this.tryCdpOnResolvedElement('DOM.scrollIntoViewIfNeeded');
    const sourceRect = await this.evaluate(`
      (() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved drag source');
        window.__opencli_drag_source = el;
        if (${sourceScrolled ? 'false' : 'true'}) el.scrollIntoView({ behavior: 'instant', block: 'center' });
        const rect = el.getBoundingClientRect();
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        const visible = w > 0 && h > 0 && x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
        return { x, y, w, h, visible };
      })()
    `) as
      | { x: number; y: number; w: number; h: number; visible: boolean }
      | null;
    if (sourceRect?.visible !== true) {
      throw new Error(`Drag source "${source}" has no visible bounding box.`);
    }

    try {
      const targetResolved = await runResolve(this, target, opts.to ?? {});
      const targetScrolled = await this.tryCdpOnResolvedElement('DOM.scrollIntoViewIfNeeded');
      const endpoints = await this.evaluate(`
        (() => {
          const sourceEl = window.__opencli_drag_source;
          const targetEl = window.__resolved;
          if (!sourceEl) throw new Error('No resolved drag source');
          if (!targetEl) throw new Error('No resolved drag target');
          if (${targetScrolled ? 'false' : 'true'}) targetEl.scrollIntoView({ behavior: 'instant', block: 'center' });
          const measure = (el) => {
            const rect = el.getBoundingClientRect();
            const w = Math.round(rect.width);
            const h = Math.round(rect.height);
            const x = Math.round(rect.left + rect.width / 2);
            const y = Math.round(rect.top + rect.height / 2);
            const visible = w > 0 && h > 0 && x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
            return { x, y, w, h, visible };
          };
          return { source: measure(sourceEl), target: measure(targetEl) };
        })()
      `) as
        | {
          source?: { x: number; y: number; w: number; h: number; visible: boolean };
          target?: { x: number; y: number; w: number; h: number; visible: boolean };
        }
        | null;

      if (endpoints?.source?.visible !== true) {
        throw new Error(`Drag source "${source}" is not visible at drag time.`);
      }
      if (endpoints?.target?.visible !== true) {
        throw new Error(`Drag target "${target}" has no visible bounding box.`);
      }

      const dragged = await this.tryNativeDrag(
        { x: endpoints.source.x, y: endpoints.source.y },
        { x: endpoints.target.x, y: endpoints.target.y },
      );
      if (!dragged) throw new Error('Native drag requires CDP Input.dispatchMouseEvent support.');

      return {
        dragged: true,
        source,
        target,
        source_matches_n: sourceResolved.matches_n,
        target_matches_n: targetResolved.matches_n,
        source_match_level: sourceResolved.match_level,
        target_match_level: targetResolved.match_level,
      };
    } finally {
      await this.evaluate('delete window.__opencli_drag_source').catch(() => {});
    }
  }

  async fillText(ref: string, text: string, opts: ResolveOptions = {}): Promise<FillTextResult> {
    const resolved = await runResolve(this, ref, opts);
    if (!await this.prepareNativeType()) {
      throw new TargetError({
        code: 'not_editable',
        message: `Target "${ref}" is not a fillable input, textarea, or contenteditable element.`,
        hint: 'Use `opencli browser state` to pick an editable target, or use `browser type` for keyboard-like interactions.',
      });
    }

    const usedNativeInput = text === '' ? true : await this.tryNativeType(text);
    if (!usedNativeInput) {
      await evaluateOnce(this, typeResolvedJs(text));
    }

    let verification = await this.evaluate(verifyFilledResolvedJs(text)) as FillResolvedResult | null;
    if (
      usedNativeInput
      && verification?.ok === false
      && 'actual' in verification
      && ((text !== '' && verification.actual === '') || (text === '' && verification.actual !== ''))
    ) {
      await evaluateOnce(this, typeResolvedJs(text));
      verification = await this.evaluate(verifyFilledResolvedJs(text)) as FillResolvedResult | null;
    }
    const actual = verification && 'actual' in verification ? verification.actual : '';
    const mode = verification && 'mode' in verification ? verification.mode : undefined;

    return {
      ...resolved,
      filled: true,
      verified: verification?.ok === true,
      expected: text,
      actual,
      length: actual.length,
      ...(mode ? { mode } : {}),
    };
  }

  async pressKey(key: string): Promise<void> {
    const parsed = parseKeyChord(key);
    if (!await this.tryNativeKeyPress(parsed.key, parsed.modifiers)) {
      const receipt = await evaluateOnce(this, pressKeyJs(parsed.key, parsed.modifiers));
      if (receipt !== 'pressed') throw unconfirmedInput('DOM key press');
    }
  }

  async scrollTo(ref: string, opts: ResolveOptions = {}): Promise<unknown> {
    const resolved = await runResolve(this, ref, opts);
    const nativeScrolled = await this.tryCdpOnResolvedElement('DOM.scrollIntoViewIfNeeded');
    const result = (await this.evaluate(scrollResolvedJs({ skipScroll: nativeScrolled }))) as Record<string, unknown> | null;
    if (result && typeof result === 'object') {
      return { ...result, matches_n: resolved.matches_n, match_level: resolved.match_level };
    }
    return { matches_n: resolved.matches_n, match_level: resolved.match_level };
  }

  async getFormState(): Promise<Record<string, unknown>> {
    return (await this.evaluate(getFormStateJs())) as Record<string, unknown>;
  }

  async scroll(direction: string = 'down', amount: number = 500): Promise<void> {
    await this.evaluate(scrollJs(direction, amount));
  }

  async autoScroll(options?: { times?: number; delayMs?: number }): Promise<void> {
    const times = options?.times ?? 3;
    const delayMs = options?.delayMs ?? 2000;
    await this.evaluate(autoScrollJs(times, delayMs));
  }

  async networkRequests(includeStatic: boolean = false): Promise<unknown[]> {
    const result = await this.evaluate(networkRequestsJs(includeStatic));
    return Array.isArray(result) ? result : [];
  }

  async consoleMessages(_level: string = 'info'): Promise<unknown[]> {
    return [];
  }

  /**
   * Pure client-side sleep (in seconds) — bare setTimeout with no page evaluation.
   */
  async sleep(seconds: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  }

  async wait(options: number | WaitOptions): Promise<void> {
    if (typeof options === 'number') {
      if (!Number.isFinite(options) || options < 0) {
        throw new ArgumentError(
          `page.wait(seconds) requires a non-negative number of seconds, got ${String(options)}.`,
          'Pass a duration in seconds (e.g. `page.wait(2)`) or use `page.waitForSelector(...)`.',
        );
      }
      if (options >= 1) {
        try {
          const maxMs = options * 1000;
          await this.evaluate(waitForDomStableJs(maxMs, Math.min(500, maxMs)));
          return;
        } catch (err) {
          recoverProbe(err);
        }
      }
      await new Promise(resolve => setTimeout(resolve, options * 1000));
      return;
    }

    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new ArgumentError(
        `page.wait() expects a number of seconds or { time, selector, text }, got ${options === null ? 'null' : typeof options}.`,
        'Use `page.wait({ selector })`, `page.wait({ text })`, `page.waitForLoadState("networkidle")`, or `page.waitForSelector(selector)`.',
      );
    }

    const hasTime = options.time !== undefined;
    const hasSelector = options.selector !== undefined;
    const hasText = options.text !== undefined;

    if (!hasTime && !hasSelector && !hasText) {
      throw new ArgumentError(
        'page.wait(options) requires at least one of "time", "selector", or "text".',
        'Pass `{ selector: "..." }`, `{ text: "..." }`, or `{ time: seconds }`.',
      );
    }

    if (options.timeout !== undefined && (typeof options.timeout !== 'number' || !Number.isFinite(options.timeout) || options.timeout <= 0)) {
      throw new ArgumentError(
        `page.wait({ timeout }) must be a positive number of seconds, got ${String(options.timeout)}.`,
      );
    }

    if (hasTime) {
      const waitSeconds = options.time;
      if (typeof waitSeconds !== 'number' || !Number.isFinite(waitSeconds) || waitSeconds < 0) {
        throw new ArgumentError(
          `page.wait({ time }) requires a non-negative number of seconds, got ${String(waitSeconds)}.`,
        );
      }
      await new Promise(resolve => setTimeout(resolve, waitSeconds * 1000));
      return;
    }

    if (hasSelector) {
      if (typeof options.selector !== 'string' || !options.selector.trim()) {
        throw new ArgumentError('page.wait({ selector }) requires a non-empty selector string.');
      }
      const timeout = (options.timeout ?? 10) * 1000;
      await this.evaluate(
        options.state
          ? waitForSelectorJs(options.selector, timeout, { state: options.state })
          : waitForSelectorJs(options.selector, timeout),
      );
      return;
    }

    if (hasText) {
      if (typeof options.text !== 'string' || !options.text) {
        throw new ArgumentError('page.wait({ text }) requires a non-empty text string.');
      }
      const timeout = (options.timeout ?? 30) * 1000;
      await this.evaluate(waitForTextJs(options.text, timeout));
    }
  }

  // ── Millisecond Playwright Waits ──

  async waitForSelector(selector: string, opts?: LocatorWaitOptions): Promise<void> {
    await this.locator(selector).waitFor({
      state: opts?.state ?? 'visible',
      timeout: opts?.timeout,
    });
  }

  async waitForURL(
    urlOrRegexOrPred: string | RegExp | ((url: URL) => boolean),
    opts?: { timeout?: number },
  ): Promise<void> {
    if (
      typeof urlOrRegexOrPred !== 'string'
      && !(urlOrRegexOrPred instanceof RegExp)
      && typeof urlOrRegexOrPred !== 'function'
    ) {
      throw new ArgumentError('page.waitForURL requires a string, RegExp, or URL predicate function.');
    }
    const timeoutMs = opts?.timeout ?? 15_000;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new ArgumentError(`waitForURL timeout must be a non-negative number of milliseconds, got ${String(timeoutMs)}.`);
    }

    const deadline = Date.now() + timeoutMs;
    const pollMs = Math.min(100, Math.max(20, Math.floor(timeoutMs / 5) || 20));
    while (true) {
      const current = await this.getCurrentUrl();
      if (current && matchesWaitForUrl(current, urlOrRegexOrPred)) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new TimeoutError(
          'waitForURL',
          Math.max(1, Math.ceil(timeoutMs / 1000)),
          `Current URL "${current ?? ''}" did not match expected URL condition within ${timeoutMs}ms.`,
        );
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async waitForFunction<T = unknown>(
    fn: string | ((...args: any[]) => T),
    arg?: unknown,
    opts?: { timeout?: number; polling?: number },
  ): Promise<Awaited<T>> {
    if (typeof fn !== 'string' && typeof fn !== 'function') {
      throw new ArgumentError('page.waitForFunction requires a function or JavaScript expression string.');
    }

    // Support 2-arg `waitForFunction(zeroArgFn, { timeout, polling })` convenience
    let effectiveArg = arg;
    let effectiveOpts = opts;
    if (
      opts === undefined
      && arg !== null
      && typeof arg === 'object'
      && !Array.isArray(arg)
      && (typeof fn === 'string' || fn.length === 0)
    ) {
      const keys = Object.keys(arg as Record<string, unknown>);
      if (keys.length > 0 && keys.every((k) => k === 'timeout' || k === 'polling')) {
        effectiveOpts = arg as { timeout?: number; polling?: number };
        effectiveArg = undefined;
      }
    }

    const timeoutMs = effectiveOpts?.timeout ?? 15_000;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new ArgumentError(`waitForFunction timeout must be a non-negative number of milliseconds, got ${String(timeoutMs)}.`);
    }
    const pollingMs = effectiveOpts?.polling !== undefined
      ? Math.max(1, Math.round(effectiveOpts.polling))
      : null;

    const invokeExpr = typeof fn === 'function'
      ? buildEvaluateExpression(fn, [effectiveArg])
      : wrapForEval(fn);

    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(1, deadline - Date.now());
      const script = `
        (async () => {
          const end = Date.now() + ${remaining};
          const POLL = ${JSON.stringify(pollingMs)};
          const nextTick = () => new Promise((resolve) => {
            if (POLL !== null) setTimeout(resolve, POLL);
            else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
            else setTimeout(resolve, 25);
          });
          while (true) {
            const val = await (${invokeExpr});
            if (val) return { ok: true, value: val };
            if (Date.now() >= end) return { ok: false };
            await nextTick();
          }
        })()
      `;
      try {
        const res = await this.evaluate(script) as { ok?: boolean; value?: Awaited<T> } | null;
        if (res?.ok) {
          return res.value as Awaited<T>;
        }
      } catch (err) {
        if (classifyBrowserError(err).kind === 'target-navigation' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        throw err;
      }
      if (Date.now() >= deadline) {
        throw new TimeoutError(
          'waitForFunction',
          Math.max(1, Math.ceil(timeoutMs / 1000)),
          'Predicate did not return a truthy value before timeout.',
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  async waitForLoadState(
    state: 'load' | 'domcontentloaded' | 'networkidle' = 'load',
    opts?: { timeout?: number },
  ): Promise<void> {
    if (state !== 'load' && state !== 'domcontentloaded' && state !== 'networkidle') {
      throw new ArgumentError(
        `Invalid load state "${String(state)}". Expected "load", "domcontentloaded", or "networkidle".`,
      );
    }
    const timeoutMs = opts?.timeout ?? 15_000;
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new ArgumentError(`waitForLoadState timeout must be a non-negative number of milliseconds, got ${String(timeoutMs)}.`);
    }

    const script = `
      (async () => {
        const STATE = ${JSON.stringify(state)};
        const TIMEOUT = ${JSON.stringify(timeoutMs)};
        const deadline = Date.now() + TIMEOUT;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

        if (STATE === 'domcontentloaded') {
          while (document.readyState === 'loading') {
            if (Date.now() >= deadline) return { ok: false };
            await sleep(25);
          }
          return { ok: true };
        }

        while (document.readyState !== 'complete') {
          if (Date.now() >= deadline) return { ok: false };
          await sleep(25);
        }

        if (STATE === 'load') return { ok: true };

        // STATE === 'networkidle': require 500ms without new resource entries or DOM mutations
        const quietTarget = Math.min(500, Math.max(50, TIMEOUT));
        let lastResCount = typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
          ? performance.getEntriesByType('resource').length
          : 0;
        let quietSince = Date.now();
        let obs = null;
        if (typeof MutationObserver === 'function' && (document.body || document.documentElement)) {
          obs = new MutationObserver(() => { quietSince = Date.now(); });
          try {
            obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
          } catch (_) {}
        }
        try {
          while (Date.now() - quietSince < quietTarget) {
            if (Date.now() >= deadline) return { ok: false };
            await sleep(50);
            const curCount = typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function'
              ? performance.getEntriesByType('resource').length
              : 0;
            if (curCount !== lastResCount) {
              lastResCount = curCount;
              quietSince = Date.now();
            }
          }
          return { ok: true };
        } finally {
          if (obs) {
            try { obs.disconnect(); } catch (_) {}
          }
        }
      })()
    `;

    const res = await this.evaluate(script) as { ok?: boolean } | null;
    if (!res?.ok) {
      throw new TimeoutError(
        `waitForLoadState("${state}")`,
        Math.max(1, Math.ceil(timeoutMs / 1000)),
        `Page did not reach "${state}" state within ${timeoutMs}ms.`,
      );
    }
  }

  async waitForTimeout(ms: number): Promise<void> {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      throw new ArgumentError(`page.waitForTimeout(ms) requires a non-negative number of milliseconds, got ${String(ms)}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ── Snapshots & Page Metadata ──

  async ariaSnapshot(opts: AriaSnapshotOptions = {}): Promise<string> {
    const res = await this.snapshot({
      source: 'ax',
      target: opts.target,
      maxDepth: opts.maxDepth,
      maxChars: opts.maxChars,
      interactiveOnly: opts.interactiveOnly,
      returnMeta: true,
    }) as { text?: string } | string;
    return typeof res === 'string' ? res : String(res?.text ?? '');
  }

  async snapshot(opts: SnapshotOptions = {}): Promise<unknown> {
    const interactiveOnly = opts.interactiveOnly ?? opts.interactive ?? false;
    if (opts.source === 'ax') {
      const cdp = (this as IPage).cdp;
      if (typeof cdp !== 'function') {
        throw new CliError(
          'BROWSER_AX_UNAVAILABLE',
          'AX snapshot requires CDP support from the active browser backend.',
          'Use the default DOM state, or update/reload the Browser Bridge extension.',
        );
      }
      const axTrees = await this.collectAxSnapshotTrees(cdp);
      const built = buildAxSnapshotFromTrees(axTrees, {
        maxDepth: opts.maxDepth,
        interactiveOnly,
        target: opts.target,
        maxChars: opts.maxChars,
      });
      this._axRefs = built.refs;
      await this.persistAxRefsInPage(cdp, built.refs);
      if (opts.returnMeta === true || built.truncated === true) {
        return {
          text: built.text,
          truncated: Boolean(built.truncated),
          totalChars: built.totalChars ?? built.text.length,
        };
      }
      return built.text;
    }

    this._axRefs.clear();
    const snapshotJs = generateSnapshotJs({
      viewportExpand: opts.viewportExpand ?? 2000,
      maxDepth: Math.max(1, Math.min(Number(opts.maxDepth) || 50, 200)),
      target: opts.target,
      maxChars: opts.maxChars,
      returnMeta: opts.returnMeta,
      interactiveOnly,
      maxTextLength: opts.maxTextLength ?? 120,
      includeScrollInfo: true,
      bboxDedup: true,
      previousHashes: this._prevSnapshotHashes,
    });

    try {
      const result = await this.evaluate(snapshotJs);
      // Clear any persisted AX ref table and read back snapshot diff hashes in one evaluation
      try {
        const hashes = await this.evaluate('(delete window.__opencli_ax_refs, window.__opencli_prev_hashes)') as string | null;
        this._prevSnapshotHashes = typeof hashes === 'string' ? hashes : null;
      } catch (err) {
        recoverProbe(err);
      }
      return result;
    } catch (err) {
      if (opts.target) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const targetMatch = SNAPSHOT_TARGET_ERROR_RE.exec(rawMsg);
        if (targetMatch) {
          throw new TargetError({
            code: targetMatch[1] as TargetErrorCode,
            message: targetMatch[2],
            hint: 'Run `opencli browser state` without `--target` to inspect available elements.',
          });
        }
      }
      recoverProbe(err);
      if (process.env.DEBUG_SNAPSHOT) {
        process.stderr.write(`[snapshot] DOM snapshot failed, falling back to accessibility tree: ${(err as Error)?.message?.slice(0, 200)}\n`);
      }
      return this._basicSnapshot(opts);
    }
  }

  private async collectAxSnapshotTrees(
    cdp: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  ): Promise<AxSnapshotTree[]> {
    await cdp.call(this, 'Accessibility.enable', {});
    const rootTree = await cdp.call(this, 'Accessibility.getFullAXTree', {});
    const rootBackendId = firstRootBackendNodeId(rootTree);
    const trees: AxSnapshotTree[] = [{ tree: rootTree }];

    const frameTreeResult = await cdp.call(this, 'Page.getFrameTree', {}).catch(recoverProbe);
    const frames = collectAxFrameRefs(frameTreeResult);
    for (const frame of frames) {
      if (frame.sessionId) {
        await cdp.call(this, 'Accessibility.enable', axEnableParams(frame)).catch(recoverProbe);
      }
      const tree = await cdp.call(this, 'Accessibility.getFullAXTree', axTreeParams(frame)).catch(recoverProbe);
      if (tree) {
        // Guard against direct-CDP parameter stripping returning a duplicate of the main frame's root tree
        const childRootBackendId = firstRootBackendNodeId(tree);
        if (rootBackendId !== null && childRootBackendId !== null && childRootBackendId === rootBackendId) {
          continue;
        }
        trees.push({ tree, frame });
      }
    }

    return trees;
  }

  /** Synchronously returns the latest tracked URL (`''` if not yet resolved). */
  url(): string {
    return this._lastUrl ?? '';
  }

  /** Always queries the live browser URL and updates `_lastUrl`. */
  async getCurrentUrl(): Promise<string | null> {
    try {
      const current = await this.evaluate('window.location.href');
      if (typeof current === 'string' && current) {
        this._lastUrl = current;
        return current;
      }
    } catch (err) {
      return recoverProbe(err);
    }
    return null;
  }

  async title(): Promise<string> {
    const t = await this.evaluate('document.title');
    return typeof t === 'string' ? t : '';
  }

  async content(): Promise<string> {
    const html = await this.evaluate(`(() => {
      const dt = document.doctype;
      const doctype = dt
        ? '<!DOCTYPE ' + dt.name
          + (dt.publicId ? ' PUBLIC "' + dt.publicId + '"' : '')
          + (!dt.publicId && dt.systemId ? ' SYSTEM' : '')
          + (dt.systemId ? ' "' + dt.systemId + '"' : '')
          + '>'
        : '';
      return doctype + (document.documentElement ? document.documentElement.outerHTML : '');
    })()`);
    return typeof html === 'string' ? html : '';
  }

  async installInterceptor(pattern: string): Promise<void> {
    const { generateInterceptorJs } = await import('../interceptor.js');
    await evaluateOnce(this, generateInterceptorJs(JSON.stringify(pattern), {
      arrayName: '__opencli_xhr',
      patchGuard: '__opencli_interceptor_patched',
    }));
  }

  async getInterceptedRequests(): Promise<unknown[]> {
    const { generateReadInterceptedJs } = await import('../interceptor.js');
    const result = await evaluateOnce(this, generateReadInterceptedJs('__opencli_xhr'));
    if (!Array.isArray(result)) {
      throw new CommandExecutionError('Invalid response buffer.', 'Check the current document before retrying.');
    }
    return result;
  }

  async waitForCapture(timeout: number = 10): Promise<void> {
    const result = await evaluateOnce(this, waitForCaptureJs(timeout * 1000));
    if (result === 'empty') {
      throw new EmptyResultError('intercept', 'Check the capture pattern and trigger a new request in the current document.');
    }
    if (result !== 'captured') {
      throw new CommandExecutionError('Missing capture status.', 'Check the current document before retrying.');
    }
  }

  /** Fallback basic snapshot */
  protected async _basicSnapshot(opts: Pick<SnapshotOptions, 'interactive' | 'compact' | 'maxDepth' | 'raw'> = {}): Promise<unknown> {
    const maxDepth = Math.max(1, Math.min(Number(opts.maxDepth) || 50, 200));
    const code = `
      (async () => {
        ${RENDERED_TEXT_JS}
        function buildTree(node, depth) {
          if (depth > ${maxDepth}) return '';
          const role = node.getAttribute?.('role') || node.tagName?.toLowerCase() || 'generic';
          const name = node.getAttribute?.('aria-label') || node.getAttribute?.('alt') || renderedText(node).slice(0, 80);
          const isInteractive = ['a', 'button', 'input', 'select', 'textarea'].includes(node.tagName?.toLowerCase()) || node.getAttribute?.('tabindex') != null;

          ${opts.interactive ? 'if (!isInteractive && !node.children?.length) return "";' : ''}

          let indent = '  '.repeat(depth);
          let line = indent + role;
          if (name) line += ' "' + name.replace(/"/g, '\\\\\\"') + '"';
          if (node.tagName?.toLowerCase() === 'a' && node.href) line += ' [' + node.href + ']';
          if (node.tagName?.toLowerCase() === 'input') line += ' [' + (node.type || 'text') + ']';

          let result = line + '\\n';
          if (node.children) {
            for (const child of node.children) {
              result += buildTree(child, depth + 1);
            }
          }
          return result;
        }
        return buildTree(document.body, 0);
      })()
    `;
    const raw = await this.evaluate(code);
    if (opts.raw) return raw;
    if (typeof raw === 'string') return formatSnapshot(raw, opts);
    return raw;
  }
}

export abstract class CDPBasePage extends BasePage {
  abstract cdp(method: string, params?: Record<string, unknown>): Promise<unknown>;

  protected abstract readCookies(scope: CookieScope): Promise<unknown>;

  async getCookies({ domain, url }: CookieScope = {}): Promise<BrowserCookie[]> {
    if ((!domain && !url) || (domain !== undefined && (typeof domain !== 'string' || !domain.trim()))
      || (url !== undefined && (typeof url !== 'string' || !URL.canParse(url)))) {
      throw new ArgumentError('Cookie lookup requires a domain or valid URL');
    }
    let result: unknown;
    try {
      result = await this.readCookies({ domain, url });
    } catch (cause) {
      if (cause instanceof BrowserConnectError || cause instanceof SessionBusyError) throw cause;
      const error = new CommandExecutionError('Browser cookie lookup failed', 'Check the browser connection and cookie permissions.');
      const code = pageLifetimeCode(cause);
      if (code) error.cause = Object.assign(new Error(code), { code });
      throw error;
    }
    if (!Array.isArray(result) || !result.every(isCookie)) {
      throw new CommandExecutionError('Browser returned an invalid cookies response');
    }
    const cookies = url ? cookiesForUrl(result, url) : result;
    return domain ? cookies.filter(cookie => matchesCookieDomain(cookie.domain, domain)) : cookies;
  }

  async handleJavaScriptDialog(accept: boolean, promptText?: string): Promise<void> {
    await this.cdp('Page.handleJavaScriptDialog', {
      accept,
      ...(promptText !== undefined && { promptText }),
    });
  }

  /** Precise click using DOM.getContentQuads/getBoxModel for inline elements (shared by Page and CDPPage). */
  async clickWithQuads(ref: string): Promise<void> {
    await this.assertNativeInputVisible();
    await runResolve(this, ref);
    await evaluateOnce(this, `(() => {
      const el = window.__resolved;
      ${CHECK_CLICK_TARGET_JS}
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
    })()`);
    const point = await this.elementCenter().catch(recoverProbe);
    if (point && await this.tryNativeClick(point.x, point.y)) return;
    await this.clickResolvedElement(true);
  }

  protected async elementCenter(): Promise<{ x: number; y: number } | null> {
    const nodeId = await this.resolvedNodeId();
    if (!nodeId) return null;
    const quads = await this.cdp('DOM.getContentQuads', { nodeId }).catch(recoverProbe) as { quads?: unknown[] } | null;
    const center = this.quadCenter(quads?.quads?.[0]);
    if (center) return center;
    const box = await this.cdp('DOM.getBoxModel', { nodeId }) as { model?: { content?: unknown[] } };
    return this.quadCenter(box.model?.content);
  }

  // Once the first event is acknowledged, an extension change mid-sequence
  // cannot turn a partially delivered gesture into a safe fallback.
  private async continueInput(method: string, params: Record<string, unknown>): Promise<void> {
    try {
      await this.cdp(method, params);
    } catch (error) {
      if (!isUnsupportedBrowserAction(error)) throw error;
      throw unconfirmedInput('native gesture');
    }
  }

  async nativeClick(x: number, y: number): Promise<void> {
    await this.assertNativeInputVisible();
    await this.cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
    });
    await this.continueInput('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await this.continueInput('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  async nativeType(text: string): Promise<void> {
    await this.cdp('Input.insertText', { text });
  }

  async nativeKeyPress(key: string, modifiers: string[] = []): Promise<void> {
    await this.assertNativeInputVisible();
    const modifierFlags = keyModifierFlags(modifiers);
    const { keyDown, keyUp } = cdpKeyPressEvents(key, modifierFlags);
    await this.cdp('Input.dispatchKeyEvent', keyDown);
    await this.continueInput('Input.dispatchKeyEvent', keyUp);
  }
}

function firstRootBackendNodeId(axTree: unknown): number | null {
  const nodes = Array.isArray((axTree as { nodes?: unknown[] } | null)?.nodes)
    ? ((axTree as { nodes: Array<{ role?: { value?: unknown }; backendDOMNodeId?: unknown }> }).nodes)
    : [];
  const root = nodes.find((n) => n?.role?.value === 'RootWebArea' || n?.role?.value === 'WebArea') ?? nodes[0];
  return typeof root?.backendDOMNodeId === 'number' && root.backendDOMNodeId > 0 ? root.backendDOMNodeId : null;
}

function axTreeParams(frame: BrowserRef['frame'] | undefined): Record<string, unknown> {
  return frame?.frameId
    ? {
        frameId: frame.frameId,
        ...(frame.sessionId ? { sessionId: frame.sessionId } : {}),
        ...(frame.targetUrl ? { targetUrl: frame.targetUrl } : {}),
      }
    : {};
}

function axEnableParams(frame: BrowserRef['frame'] | undefined): Record<string, unknown> {
  return frame?.frameId && frame.sessionId
    ? { frameId: frame.frameId, sessionId: frame.sessionId, ...(frame.targetUrl ? { targetUrl: frame.targetUrl } : {}) }
    : {};
}

function collectAxFrameRefs(frameTreeResult: unknown): Array<NonNullable<BrowserRef['frame']>> {
  const root = (frameTreeResult as { frameTree?: CdpFrameTreeNode } | null)?.frameTree;
  const rootUrl = root?.frame?.url || root?.frame?.unreachableUrl || '';
  const rootOrigin = urlOrigin(rootUrl);
  if (!root || !rootOrigin) return [];

  const frames: Array<NonNullable<BrowserRef['frame']>> = [];
  function collect(node: CdpFrameTreeNode | undefined): void {
    for (const child of node?.childFrames ?? []) {
      const frame = child.frame;
      const frameId = frame?.id;
      const frameUrl = frame?.url || frame?.unreachableUrl || '';
      const origin = urlOrigin(frameUrl);
      if (!frameId) continue;
      if (origin === rootOrigin) {
        frames.push({ frameId, url: frameUrl });
        collect(child);
      } else {
        frames.push({ frameId, url: frameUrl, targetUrl: frameUrl, sessionId: 'target' });
      }
    }
  }
  collect(root);
  return frames;
}

function urlOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
