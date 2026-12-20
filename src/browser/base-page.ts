/**
 * BasePage — shared IPage method implementations for DOM helpers.
 *
 * Both Page (daemon-backed) and CDPPage (direct CDP) execute JS the same way
 * for DOM operations. This base class deduplicates ~200 lines of identical
 * click/type/scroll/wait/snapshot/interceptor methods.
 *
 * Subclasses implement the transport-specific methods: goto, evaluate,
 * getCookies, screenshot, tabs, etc.
 */

import { evaluateOnce, isUnsupportedBrowserAction, tryNativeInput } from './utils.js';
import { requestTarget } from '../observation/redaction.js';
import { DEFAULT_BROWSER_FETCH_TIMEOUT_MS } from '../constants.js';
import type { BrowserCookie, BrowserEvaluateFunction, FetchJsonOptions, IPage, ScreenshotOptions, SnapshotOptions, WaitOptions } from '../types.js';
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
import { ArgumentError, BrowserConnectError, CliError, CommandExecutionError, EmptyResultError, SessionBusyError } from '../errors.js';
import { cookiesForUrl, isCookie, matchesCookieDomain, type CookieScope } from './cookies.js';
import { pageLifetimeCode, recoverProbe } from './errors.js';
import { formatSnapshot } from '../snapshotFormatter.js';
import { RENDERED_TEXT_JS } from './rendered-text.js';
import { installVisualRefOverlayJs, removeVisualRefOverlayJs } from './visual-refs.js';
import { cdpKeyPressEvents, keyModifierFlags } from './key-definitions.js';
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
  constructor() {
    super('Native input requires a visible browser page; input was not dispatched.',
      'Select the target tab and restore/uncover its browser window, then retry.');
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

/**
 * Execute `resolveTargetJs` once, throw structured `TargetError` on failure.
 * Single helper so click/typeText/scrollTo share one resolution pathway,
 * which is what the selector-first contract promises agents.
 */
export async function runResolve(
  page: { evaluate(js: string): Promise<unknown> },
  ref: string,
  opts: ResolveOptions = {},
): Promise<ResolveSuccess> {
  const resolution = (await page.evaluate(resolveTargetJs(ref, opts))) as
    | { ok: true; matches_n: number; match_level: TargetMatchLevel }
    | { ok: false; code: TargetErrorCode; message: string; hint: string; candidates?: string[]; matches_n?: number };
  if (!resolution.ok) {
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
  const parts = rawKey.split('+').map(part => part.trim()).filter(Boolean);
  if (parts.length <= 1) return { key: rawKey, modifiers: [] };

  const modifiers: string[] = [];
  for (const token of parts.slice(0, -1)) {
    const normalized = token.toLowerCase();
    if (normalized === 'ctrl' || normalized === 'control') modifiers.push('Ctrl');
    else if (normalized === 'cmd' || normalized === 'command' || normalized === 'meta') modifiers.push('Meta');
    else if (normalized === 'option' || normalized === 'alt') modifiers.push('Alt');
    else if (normalized === 'shift') modifiers.push('Shift');
    else return { key: rawKey, modifiers: [] };
  }

  const key = parts.at(-1);
  return key ? { key, modifiers } : { key: rawKey, modifiers: [] };
}

export abstract class BasePage implements IPage {
  protected _lastUrl: string | null = null;
  /** Cached previous snapshot hashes for incremental diff marking */
  private _prevSnapshotHashes: string | null = null;
  private _cdpTargetMarkerSeq = 0;
  private _axRefs = new Map<string, BrowserRef>();

  // ── Transport-specific methods (must be implemented by subclasses) ──

  abstract goto(url: string, options?: { waitUntil?: 'load' | 'none'; settleMs?: number; allowBoundNavigation?: boolean }): Promise<void>;
  abstract evaluate<T = unknown>(js: string): Promise<T>;
  abstract evaluate<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;

  /**
   * Safely evaluate JS with pre-serialized arguments.
   * Each key in `args` becomes a `const` declaration with JSON-serialized value,
   * wrapped in a lexical block to avoid polluting the global execution context.
   *
   * Why a block: Chrome's Runtime.evaluate shares a single global context per page.
   * Top-level `const` declarations persist across calls, so re-declaring the same
   * variable name (e.g. `markerAttr` in both click resolution and file upload)
   * throws "SyntaxError: Identifier has already been declared". A block keeps
   * the args scoped without forcing callers to pass expression-only code.
   *
   * Usage:
   *   page.evaluateWithArgs(`(async () => { return sym; })()`, { sym: userInput })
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

  // ── Shared DOM helper implementations ──

  async click(ref: string, opts: ResolveOptions = {}): Promise<ResolveSuccess> {
    const axClick = await this.tryClickAxRef(ref);
    if (axClick) return axClick;

    // Phase 1: Resolve target with fingerprint verification
    const resolved = await runResolve(this, ref, opts);
    const nativeScrolled = await this.tryCdpOnResolvedElement('DOM.scrollIntoViewIfNeeded');

    // Phase 2: measure first so native click can run before DOM el.click().
    // Custom dropdowns often listen to pointer/mouse down/up; DOM el.click()
    // only fires click and can silently report success without opening/selecting.
    const rect = await this.evaluate(boundingRectResolvedJs({ skipScroll: nativeScrolled, forClick: true })) as
      | { x: number; y: number; w: number; h: number; visible: boolean; hit?: 'target' | 'ancestor' | 'other' | 'none'; retargeted?: boolean }
      | null;
    const meta = { hit: rect?.hit, retargeted: rect?.retargeted } as const;

    // Trust a CDP click when the point hit-tests onto the target, a descendant,
    // or an ancestor (open shadow-DOM host / own wrapper — CDP still reaches the
    // target there). Only an unrelated overlay ('other') forces the el.click()
    // fallback, which dispatches straight on the node. See issues #2076/#2071.
    if (rect?.visible === true && (rect.hit === 'target' || rect.hit === 'ancestor')) {
      const success = await this.tryNativeClick(rect.x, rect.y);
      if (success) return { ...resolved, click_method: 'cdp', ...meta };
    }

    // JS fallback: el.click() dispatches straight on __resolved, bypassing the
    // occluding overlay (also covers older backends / zero-rect targets).
    await this.clickResolvedElement(nativeScrolled);
    return { ...resolved, click_method: 'js', ...meta };
  }

  protected async clickResolvedElement(skipScroll: boolean): Promise<void> {
    const receipt = await evaluateOnce(this, clickResolvedJs({ skipScroll })) as { status?: string } | null;
    if (receipt?.status !== 'clicked') throw unconfirmedInput('DOM click');
  }

  protected async assertNativeInputVisible(): Promise<void> {
    let visibility: unknown;
    try { visibility = await this.evaluate(NATIVE_INPUT_VISIBILITY_JS); }
    catch (err) { recoverProbe(err); throw new NativeInputVisibilityError(); }
    if (visibility !== 'visible') throw new NativeInputVisibilityError();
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

  protected async tryClickAxRef(ref: string): Promise<ResolveSuccess | null> {
    if (!/^\d+$/.test(ref)) return null;
    const entry = this._axRefs.get(ref);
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

    const usedNativeInput = await this.tryNativeType(text);
    if (!usedNativeInput) {
      await evaluateOnce(this, typeResolvedJs(text));
    }

    let verification = await this.evaluate(verifyFilledResolvedJs(text)) as FillResolvedResult | null;
    if (usedNativeInput && text !== '' && verification?.ok === false && 'actual' in verification && verification.actual === '') {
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
    // Fold match_level into the scroll payload so the user-facing envelope
    // carries it the same way click / type do.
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
   * Pure client-side sleep — a bare setTimeout with no page evaluation.
   *
   * Unlike `wait(n)`, this never installs a MutationObserver or touches the
   * renderer, so poll loops that already re-check state each iteration don't
   * pay for a whole-body DOM-stable probe on every tick. Use this for fixed
   * poll intervals; use `wait(n)` when DOM-stable early return is desired.
   */
  async sleep(seconds: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  }

  async wait(options: number | WaitOptions): Promise<void> {
    if (typeof options === 'number') {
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
    if (typeof options.time === 'number') {
      await new Promise(resolve => setTimeout(resolve, options.time! * 1000));
      return;
    }
    if (options.selector) {
      const timeout = (options.timeout ?? 10) * 1000;
      await this.evaluate(waitForSelectorJs(options.selector, timeout));
      return;
    }
    if (options.text) {
      const timeout = (options.timeout ?? 30) * 1000;
      await this.evaluate(waitForTextJs(options.text, timeout));
    }
  }

  async snapshot(opts: SnapshotOptions = {}): Promise<unknown> {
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
        interactiveOnly: opts.interactive,
      });
      this._axRefs = built.refs;
      return built.text;
    }

    this._axRefs.clear();
    const snapshotJs = generateSnapshotJs({
      viewportExpand: opts.viewportExpand ?? 2000,
      maxDepth: Math.max(1, Math.min(Number(opts.maxDepth) || 50, 200)),
      interactiveOnly: opts.interactive ?? false,
      maxTextLength: opts.maxTextLength ?? 120,
      includeScrollInfo: true,
      bboxDedup: true,
      previousHashes: this._prevSnapshotHashes,
    });

    try {
      const result = await this.evaluate(snapshotJs);
      // Read back the hashes stored by the snapshot for next diff
      try {
        const hashes = await this.evaluate('window.__opencli_prev_hashes') as string | null;
        this._prevSnapshotHashes = typeof hashes === 'string' ? hashes : null;
      } catch (err) {
        recoverProbe(err);
      }
      return result;
    } catch (err) {
      recoverProbe(err);
      // Log snapshot failure for debugging, then fallback to basic accessibility tree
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
    const trees: AxSnapshotTree[] = [{ tree: rootTree }];

    const frameTreeResult = await cdp.call(this, 'Page.getFrameTree', {}).catch(recoverProbe);
    const frames = collectAxFrameRefs(frameTreeResult);
    for (const frame of frames) {
      if (frame.sessionId) {
        await cdp.call(this, 'Accessibility.enable', axEnableParams(frame)).catch(recoverProbe);
      }
      const tree = await cdp.call(this, 'Accessibility.getFullAXTree', axTreeParams(frame)).catch(recoverProbe);
      if (tree) trees.push({ tree, frame });
    }

    return trees;
  }

  async getCurrentUrl(): Promise<string | null> {
    if (this._lastUrl) return this._lastUrl;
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
    // A domain query includes children. URL queries instead select cookies
    // applicable to this host and path, including matching parent cookies.
    const cookies = url ? cookiesForUrl(result, url) : result;
    return domain ? cookies.filter(cookie => matchesCookieDomain(cookie.domain, domain)) : cookies;
  }

  async handleJavaScriptDialog(accept: boolean, promptText?: string): Promise<void> {
    await this.cdp('Page.handleJavaScriptDialog', {
      accept,
      ...(promptText !== undefined && { promptText }),
    });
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
    // Use Input.insertText for reliable Unicode/CJK text insertion
    await this.cdp('Input.insertText', { text });
  }

  async nativeKeyPress(key: string, modifiers: string[] = []): Promise<void> {
    await this.assertNativeInputVisible();
    const modifierFlags = keyModifierFlags(modifiers);
    // Include code / keyCode / text so pages see the same key fields and
    // keypress phase as a real key press (#2751).
    const { keyDown, keyUp } = cdpKeyPressEvents(key, modifierFlags);
    await this.cdp('Input.dispatchKeyEvent', keyDown);
    await this.continueInput('Input.dispatchKeyEvent', keyUp);
  }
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
