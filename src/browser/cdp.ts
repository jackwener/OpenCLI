/**
 * CDP client — implements IPage by connecting directly to a Chrome CDP WebSocket.
 *
 * Full parity with Extension-backed `Page`:
 * - Shared `CDPBasePage` (`clickWithQuads`, Playwright `Locator` / `FrameLocator`,
 *   `keyboard` / `mouse`, `waitFor*`, cross-process AX snapshot refs)
 * - `locatorClick`, `frames()`, `evaluateInFrame(fnOrJs, frameIndex, ...args)`
 * - Synthetic `{ frameId, sessionId: 'target', targetUrl }` routing-key stripping in `cdp()`
 * - Pipe-separated multi-pattern `a|b` network capture + `responseHeaders`
 * - `Page.javascriptDialogOpening` / `Page.javascriptDialogClosed` tracking with
 *   immediate abort of wedged page evaluations + `handleDialog`
 */

import { WebSocket, type RawData } from 'ws';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { readFileSync, statSync } from 'node:fs';
import type {
  BrowserDialogInfo,
  BrowserDialogResult,
  BrowserEvaluateFunction,
  IPage,
  ScreenshotOptions,
} from '../types.js';
import type { IBrowserFactory } from '../runtime.js';
import { buildEvaluateExpression } from './utils.js';
import { generateStealthJs } from './stealth.js';
import { waitForDomStableJs } from './dom-helpers.js';
import { isRecord, saveBase64ToFile } from '../utils.js';
import type { CookieScope } from './cookies.js';
import { assertBrowserDispatch } from './command-scope.js';
import { ArgumentError, CliError } from '../errors.js';
import { CDPBasePage } from './base-page.js';
import { Locator, type LocatorStep } from './locator.js';
import type { DaemonLocatorSpec } from './daemon-client.js';

export interface CDPTarget {
  type?: string;
  url?: string;
  title?: string;
  webSocketDebuggerUrl?: string;
}

interface RuntimeEvaluateResult {
  result?: {
    value?: unknown;
  };
  exceptionDetails?: {
    text?: string;
    exception?: {
      description?: string;
    };
  };
}

interface CdpFrameNode {
  frame?: { id?: string; url?: string; unreachableUrl?: string; name?: string };
  childFrames?: CdpFrameNode[];
}

const CDP_SEND_TIMEOUT = 30_000;

export const CDP_RESPONSE_BODY_CAPTURE_LIMIT = 8 * 1024 * 1024;
export const CDP_REQUEST_BODY_CAPTURE_LIMIT = 1 * 1024 * 1024;

function isPageBlockingCdpMethod(method: string): boolean {
  return (
    method === 'Runtime.evaluate'
    || method === 'Runtime.callFunctionOn'
    || method === 'DOM.setFileInputFiles'
    || method === 'Page.captureScreenshot'
    || method.startsWith('Input.')
  );
}

function normalizeCapturePatterns(pattern?: string): string[] {
  return String(pattern || '')
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
}

function shouldCaptureUrl(url: string | undefined, patterns: string[]): boolean {
  if (!url) return false;
  if (patterns.length === 0) return true;
  return patterns.some((p) => url.includes(p));
}

function getUrlOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

const INTERNAL_NON_FRAME_URL_RE = /^(?:devtools|chrome|chrome-extension|chrome-untrusted|edge):/i;

type CdpTargetInfo = {
  targetId?: string;
  id?: string;
  type?: string;
  url?: string;
  title?: string;
  parentFrameId?: string;
};

function collectFrameTreeIds(node: CdpFrameNode | undefined, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (typeof node.frame?.id === 'string' && node.frame.id) {
    out.add(node.frame.id);
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      collectFrameTreeIds(child, out);
    }
  }
}

export function enumerateCrossOriginFrames(
  tree: unknown,
): Array<{ index: number; frameId: string; url: string; name: string }> {
  const frames: Array<{ index: number; frameId: string; url: string; name: string }> = [];
  const rootTree = (tree as { frameTree?: CdpFrameNode } | null)?.frameTree;
  if (!rootTree) return frames;

  function collect(node: CdpFrameNode, accessibleOrigin: string | null): void {
    for (const child of node.childFrames ?? []) {
      const frame = child.frame;
      if (!frame?.id) continue;
      const frameUrl = frame.url || frame.unreachableUrl || '';
      const frameOrigin = getUrlOrigin(frameUrl);
      if (accessibleOrigin && frameOrigin && frameOrigin === accessibleOrigin) {
        collect(child, frameOrigin);
        continue;
      }
      frames.push({
        index: frames.length,
        frameId: frame.id,
        url: frameUrl,
        name: frame.name || '',
      });
    }
  }

  const rootUrl = rootTree.frame?.url || rootTree.frame?.unreachableUrl || '';
  collect(rootTree, getUrlOrigin(rootUrl));
  return frames;
}

export class CDPBridge implements IBrowserFactory {
  private _ws: WebSocket | null = null;
  private _idCounter = 0;
  private _pending = new Map<number, {
    resolve: (val: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private _eventListeners = new Map<string, Set<(params: unknown, sessionId?: string) => void>>();

  async connect(opts?: {
    timeout?: number;
    session?: string;
    cdpEndpoint?: string;
    contextId?: string;
    idleTimeout?: number;
    windowMode?: 'foreground' | 'background';
    surface?: 'browser' | 'adapter';
    siteSession?: 'ephemeral' | 'persistent';
  }): Promise<IPage> {
    if (this._ws) throw new Error('CDPBridge is already connected. Call close() before reconnecting.');

    const endpoint = opts?.cdpEndpoint ?? process.env.OPENCLI_CDP_ENDPOINT;
    if (!endpoint) throw new Error('CDP endpoint not provided (pass cdpEndpoint or set OPENCLI_CDP_ENDPOINT)');

    // Validate before connecting: reading a FIFO synchronously could block forever.
    const initPath = process.env.OPENCLI_CDP_INIT_SCRIPT;
    if (initPath && !statSync(initPath).isFile()) {
      throw new Error('OPENCLI_CDP_INIT_SCRIPT must point to a regular JavaScript file');
    }
    const initSource = initPath ? readFileSync(initPath, 'utf8') : undefined;

    let wsUrl = endpoint;
    if (endpoint.startsWith('http')) {
      const targets = await fetchJsonDirect(`${endpoint.replace(/\/$/, '')}/json`) as CDPTarget[];
      const target = selectCDPTarget(targets);
      if (!target || !target.webSocketDebuggerUrl) {
        throw new Error('No inspectable targets found at CDP endpoint');
      }
      wsUrl = target.webSocketDebuggerUrl;
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timeoutMs = (opts?.timeout ?? 10) * 1000;
      const timeout = setTimeout(() => {
        this._ws = null;
        ws.close();
        reject(new Error('CDP connect timeout'));
      }, timeoutMs);

      ws.on('open', async () => {
        clearTimeout(timeout);
        this._ws = ws;
        try {
          await this.send('Page.enable');
          await this.send('Page.addScriptToEvaluateOnNewDocument', { source: generateStealthJs() });
          if (initSource !== undefined) await this.send('Page.addScriptToEvaluateOnNewDocument', { source: initSource });
        } catch (err) {
          ws.close();
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        resolve(new CDPPage(this));
      });

      ws.on('error', (err: Error) => {
        clearTimeout(timeout);
        reject(err);
      });

      ws.on('message', (data: RawData) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.id && this._pending.has(msg.id)) {
            const entry = this._pending.get(msg.id)!;
            clearTimeout(entry.timer);
            this._pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message));
            } else {
              entry.resolve(msg.result);
            }
          }
          if (msg.method) {
            const listeners = this._eventListeners.get(msg.method);
            if (listeners) {
              const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
              for (const fn of listeners) fn(msg.params, sessionId);
            }
          }
        } catch (err) {
          if (process.env.OPENCLI_VERBOSE) {
            // eslint-disable-next-line no-console
            console.error('[cdp] Failed to parse WebSocket message:', err instanceof Error ? err.message : err);
          }
        }
      });
    });
  }

  async close(): Promise<void> {
    if (this._ws) {
      this._ws.close();
      this._ws = null;
    }
    for (const p of this._pending.values()) {
      clearTimeout(p.timer);
      p.reject(new CliError('command_result_unknown', 'CDP connection closed during a request.', 'Inspect the page before retrying.'));
    }
    this._pending.clear();
    this._eventListeners.clear();
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs: number = CDP_SEND_TIMEOUT,
    sessionId?: string,
  ): Promise<unknown> {
    assertBrowserDispatch();
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      throw new Error('CDP connection is not open');
    }
    const id = ++this._idCounter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new CliError('cdp_timeout', `CDP command '${method}' timed out after ${timeoutMs / 1000}s`, 'Inspect the page before retrying.'));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this._ws!.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  on(event: string, handler: (params: unknown, sessionId?: string) => void): void {
    let set = this._eventListeners.get(event);
    if (!set) {
      set = new Set();
      this._eventListeners.set(event, set);
    }
    set.add(handler);
  }

  off(event: string, handler: (params: unknown, sessionId?: string) => void): void {
    this._eventListeners.get(event)?.delete(handler);
  }

  waitForEvent(event: string, timeoutMs: number = 15_000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(event, handler);
        reject(new Error(`Timed out waiting for CDP event '${event}'`));
      }, timeoutMs);
      const handler = (params: unknown) => {
        clearTimeout(timer);
        this.off(event, handler);
        resolve(params);
      };
      this.on(event, handler);
    });
  }
}

export class CDPPage extends CDPBasePage {
  private _pageEnabled = false;

  // Dialog tracking (mirrors extension/src/cdp.ts; never stores defaultPrompt #2725)
  private _openDialog: (BrowserDialogInfo & { sessionId?: string }) | null = null;
  private _dialogAbort = new AbortController();

  // Frame execution contexts & flattened OOPIF sessions
  private _frameContexts = new Map<string, number>();
  private _frameSessions = new Map<string, string>(); // frameId -> flattened CDP sessionId
  private _runtimeTrackingRegistered = false;

  // Network capture state (mirrors extension/src/cdp.ts NetworkCaptureEntry shape)
  private _networkCapturing = false;
  private _networkCapturePatterns: string[] = [];
  private _networkEntries: Array<{
    requestId: string;
    url: string;
    method: string;
    responseStatus?: number;
    requestHeaders?: Record<string, string>;
    requestBodyKind?: string;
    requestBodyPreview?: string;
    requestBodyFullSize?: number;
    requestBodyTruncated?: boolean;
    responseContentType?: string;
    responseHeaders?: Record<string, string>;
    responsePreview?: string;
    responseBodyFullSize?: number;
    responseBodyTruncated?: boolean;
    requestBodyPending?: boolean;
    responseFinished?: boolean;
    captureComplete?: boolean;
    timestamp: number;
  }> = [];
  private _pendingRequests = new Map<string, number>(); // requestId → index in _networkEntries
  private _pendingBodyFetches: Set<Promise<void>> = new Set();
  private _consoleMessages: Array<{ type: string; text: string; timestamp: number }> = [];
  private _consoleCapturing = false;

  constructor(private bridge: CDPBridge) {
    super();
    this._registerDialogAndTargetListeners();
  }

  private _registerDialogAndTargetListeners(): void {
    this.bridge.on('Page.javascriptDialogOpening', (params: unknown, sessionId?: string) => {
      const p = isRecord(params) ? params : {};
      // Never store or expose defaultPrompt (#2725).
      this._openDialog = {
        type: typeof p.type === 'string' && p.type ? p.type : 'alert',
        message: typeof p.message === 'string' ? p.message : '',
        url: typeof p.url === 'string' ? p.url : (this._lastUrl ?? ''),
        openedAt: Date.now(),
        ...(sessionId ? { sessionId } : {}),
      };
      this._dialogAbort.abort();
    });

    this.bridge.on('Page.javascriptDialogClosed', () => {
      this._clearDialogState();
    });

    this.bridge.on('Target.attachedToTarget', (params: unknown) => {
      const p = isRecord(params) ? params : {};
      const sessionId = typeof p.sessionId === 'string' ? p.sessionId : undefined;
      const targetInfo = isRecord(p.targetInfo) ? p.targetInfo : undefined;
      const targetId = typeof targetInfo?.targetId === 'string' ? targetInfo.targetId : undefined;
      if (sessionId && targetId && targetInfo?.type === 'iframe') {
        this._frameSessions.set(targetId, sessionId);
      }
    });

    this.bridge.on('Target.detachedFromTarget', (params: unknown) => {
      const p = isRecord(params) ? params : {};
      const sessionId = typeof p.sessionId === 'string' ? p.sessionId : undefined;
      const targetId = typeof p.targetId === 'string' ? p.targetId : undefined;
      if (targetId) this._frameSessions.delete(targetId);
      if (sessionId) {
        for (const [fid, sid] of this._frameSessions.entries()) {
          if (sid === sessionId) this._frameSessions.delete(fid);
        }
        if (this._openDialog?.sessionId === sessionId) {
          this._clearDialogState();
        }
      }
    });

    this.bridge.on('Runtime.executionContextCreated', (params: unknown, sessionId?: string) => {
      if (sessionId) return;
      const p = isRecord(params) ? params : {};
      const ctx = isRecord(p.context) ? p.context : undefined;
      const aux = isRecord(ctx?.auxData) ? ctx.auxData : undefined;
      if (typeof ctx?.id === 'number' && typeof aux?.frameId === 'string' && aux.isDefault === true) {
        this._frameContexts.set(aux.frameId, ctx.id);
      }
    });

    this.bridge.on('Runtime.executionContextDestroyed', (params: unknown, sessionId?: string) => {
      if (sessionId) return;
      const p = isRecord(params) ? params : {};
      const ctxId = typeof p.executionContextId === 'number' ? p.executionContextId : undefined;
      if (ctxId !== undefined) {
        for (const [fid, id] of this._frameContexts.entries()) {
          if (id === ctxId) {
            this._frameContexts.delete(fid);
            break;
          }
        }
      }
    });

    this.bridge.on('Runtime.executionContextsCleared', (_params: unknown, sessionId?: string) => {
      if (sessionId) return;
      this._frameContexts.clear();
    });
  }

  private _clearDialogState(): void {
    this._openDialog = null;
    if (this._dialogAbort.signal.aborted) {
      this._dialogAbort = new AbortController();
    }
  }

  private async _sendPageAware(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> {
    const needsPage = isPageBlockingCdpMethod(method);
    const signal = needsPage ? this._dialogAbort.signal : undefined;

    if (signal?.aborted) {
      throw new CliError(
        'javascript_dialog_open',
        'JavaScript dialog is open on the page.',
        'Handle the dialog via `opencli browser dialog accept` / `dismiss` or `page.handleDialog(...)`.',
      );
    }

    const dispatch = () => sessionId !== undefined
      ? this.bridge.send(method, params, CDP_SEND_TIMEOUT, sessionId)
      : this.bridge.send(method, params);

    if (!signal) {
      const out = await dispatch();
      if (method === 'Page.handleJavaScriptDialog') {
        this._clearDialogState();
      }
      return out;
    }

    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        onAbort = () => {
          reject(new CliError(
            'command_result_unknown',
            'A native JavaScript dialog interrupted the command. Its outcome is unknown.',
            'Inspect or resolve the dialog via `page.handleDialog(...)` before retrying.',
          ));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const pending = dispatch();
        pending.then(resolve, reject);
      });
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async goto(url: string, options?: { waitUntil?: 'load' | 'none'; settleMs?: number; allowBoundNavigation?: boolean }): Promise<void> {
    if (!this._pageEnabled) {
      await this.bridge.send('Page.enable');
      this._pageEnabled = true;
    }
    const loadPromise = this.bridge.waitForEvent('Page.loadEventFired', 30_000).catch(() => {});
    await this.bridge.send('Page.navigate', { url });
    await loadPromise;
    this._lastUrl = url;
    if (options?.waitUntil !== 'none') {
      const maxMs = options?.settleMs ?? 1000;
      await this.evaluate(waitForDomStableJs(maxMs, Math.min(500, maxMs)));
    }
  }

  async evaluate<T = unknown>(js: string): Promise<T>;
  async evaluate<Args extends unknown[], T>(fn: BrowserEvaluateFunction<Args, T>, ...args: Args): Promise<Awaited<T>>;
  async evaluate(input: string | BrowserEvaluateFunction<unknown[], unknown>, ...args: unknown[]): Promise<unknown> {
    const expression = buildEvaluateExpression(input, args);
    const result = await this._sendPageAware('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }) as RuntimeEvaluateResult;
    if (result.exceptionDetails) {
      throw new Error('Evaluate error: ' + (result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Unknown exception'));
    }
    return result.result?.value;
  }

  /** Direct CDP evaluation has no replay/retry path. */
  async evaluateOnce<T = unknown>(js: string): Promise<T> {
    return this.evaluate<T>(js);
  }

  protected async readCookies(opts: CookieScope): Promise<unknown> {
    const result = opts.url
      ? await this.bridge.send('Network.getCookies', { urls: [opts.url] })
      : await this.bridge.send('Storage.getCookies', {});
    return isRecord(result) ? result.cookies : undefined;
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<string> {
    const fullPage = options.fullPage === true;
    const overrideWidth = options.width && options.width > 0 ? Math.ceil(options.width) : undefined;
    const overrideHeight = !fullPage && options.height && options.height > 0 ? Math.ceil(options.height) : undefined;
    const needsOverride = overrideWidth !== undefined || overrideHeight !== undefined;

    if (needsOverride) {
      if (overrideWidth !== undefined && fullPage) {
        await this.bridge.send('Emulation.setDeviceMetricsOverride', {
          mobile: false,
          width: overrideWidth,
          height: 0,
          deviceScaleFactor: 1,
        });
      }
      let finalWidth = overrideWidth ?? 0;
      let finalHeight = overrideHeight ?? 0;
      if (fullPage) {
        const metrics = await this.bridge.send('Page.getLayoutMetrics');
        const m = isRecord(metrics) ? metrics : {};
        const css = isRecord(m.cssContentSize) ? m.cssContentSize : undefined;
        const fb = isRecord(m.contentSize) ? m.contentSize : undefined;
        const size = css ?? fb;
        if (size && typeof size.width === 'number' && typeof size.height === 'number') {
          if (finalWidth === 0) finalWidth = Math.ceil(size.width);
          finalHeight = Math.ceil(size.height);
        }
      }
      await this.bridge.send('Emulation.setDeviceMetricsOverride', {
        mobile: false,
        width: finalWidth,
        height: finalHeight,
        deviceScaleFactor: 1,
      });
    }

    try {
      const result = await this._sendPageAware('Page.captureScreenshot', {
        format: options.format ?? 'png',
        quality: options.format === 'jpeg' ? (options.quality ?? 80) : undefined,
        captureBeyondViewport: !needsOverride && fullPage,
      });
      const base64 = isRecord(result) && typeof result.data === 'string' ? result.data : '';
      if (options.path) {
        await saveBase64ToFile(base64, options.path);
      }
      return base64;
    } finally {
      if (needsOverride) {
        await this.bridge.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      }
    }
  }

  async startNetworkCapture(pattern: string = ''): Promise<boolean> {
    this._networkCapturePatterns = normalizeCapturePatterns(pattern);

    if (!this._networkCapturing) {
      this._networkEntries = [];
      this._pendingRequests.clear();
      this._pendingBodyFetches.clear();
      await this.bridge.send('Network.enable');

      this.bridge.on('Network.requestWillBeSent', (params: unknown) => {
        const p = params as {
          requestId: string;
          request: {
            method: string;
            url: string;
            headers?: Record<string, unknown>;
            postData?: string;
            hasPostData?: boolean;
          };
          timestamp: number;
        };
        if (this._pendingRequests.has(p.requestId)) return;
        if (shouldCaptureUrl(p.request.url, this._networkCapturePatterns)) {
          const rawBody = typeof p.request.postData === 'string' ? p.request.postData : '';
          const bodyTruncated = rawBody.length > CDP_REQUEST_BODY_CAPTURE_LIMIT;
          const entry: (typeof this._networkEntries)[number] = {
            requestId: p.requestId,
            url: p.request.url,
            method: p.request.method,
            requestHeaders: Object.fromEntries(
              Object.entries(p.request.headers ?? {}).map(([name, value]) => [name, String(value)]),
            ),
            requestBodyKind: p.request.hasPostData ? 'string' : 'empty',
            requestBodyPreview: bodyTruncated ? rawBody.slice(0, CDP_REQUEST_BODY_CAPTURE_LIMIT) : rawBody,
            requestBodyFullSize: rawBody.length,
            requestBodyTruncated: bodyTruncated,
            timestamp: Date.now(),
          };
          const idx = this._networkEntries.push(entry) - 1;
          this._pendingRequests.set(p.requestId, idx);

          if (p.request.hasPostData && p.request.postData === undefined) {
            entry.requestBodyPending = true;
            const settleComplete = () => {
              entry.captureComplete = entry.responseFinished === true && entry.requestBodyPending !== true;
            };
            const requestBodyFetch = this.bridge.send('Network.getRequestPostData', { requestId: p.requestId }).then((result: unknown) => {
              const postData = (result as { postData?: string } | undefined)?.postData;
              if (typeof postData !== 'string') return;
              const truncated = postData.length > CDP_REQUEST_BODY_CAPTURE_LIMIT;
              entry.requestBodyPreview = truncated
                ? postData.slice(0, CDP_REQUEST_BODY_CAPTURE_LIMIT)
                : postData;
              entry.requestBodyFullSize = postData.length;
              entry.requestBodyTruncated = truncated;
            }).catch(() => {
              // Some request types do not expose post data.
            }).finally(() => {
              entry.requestBodyPending = false;
              settleComplete();
              this._pendingBodyFetches.delete(requestBodyFetch);
            });
            this._pendingBodyFetches.add(requestBodyFetch);
          }
        }
      });

      this.bridge.on('Network.responseReceived', (params: unknown) => {
        const p = params as {
          requestId: string;
          response: { status: number; mimeType?: string; headers?: Record<string, unknown> };
        };
        const idx = this._pendingRequests.get(p.requestId);
        if (idx !== undefined) {
          this._networkEntries[idx].responseStatus = p.response.status;
          this._networkEntries[idx].responseContentType = p.response.mimeType || '';
          this._networkEntries[idx].responseHeaders = Object.fromEntries(
            Object.entries(p.response.headers ?? {}).map(([name, value]) => [name, String(value)]),
          );
        }
      });

      this.bridge.on('Network.loadingFinished', (params: unknown) => {
        const p = params as { requestId: string };
        const idx = this._pendingRequests.get(p.requestId);
        if (idx !== undefined) {
          const entry = this._networkEntries[idx];
          const bodyFetch = this.bridge.send('Network.getResponseBody', { requestId: p.requestId }).then((result: unknown) => {
            const r = result as { body?: string; base64Encoded?: boolean } | undefined;
            if (typeof r?.body === 'string') {
              const fullSize = r.body.length;
              const truncated = fullSize > CDP_RESPONSE_BODY_CAPTURE_LIMIT;
              const body = truncated ? r.body.slice(0, CDP_RESPONSE_BODY_CAPTURE_LIMIT) : r.body;
              entry.responsePreview = r.base64Encoded ? `base64:${body}` : body;
              entry.responseBodyFullSize = fullSize;
              entry.responseBodyTruncated = truncated;
            }
          }).catch((err) => {
            if (process.env.OPENCLI_VERBOSE) {
              // eslint-disable-next-line no-console
              console.error(`[cdp] getResponseBody failed for ${p.requestId}:`, err instanceof Error ? err.message : err);
            }
          }).finally(() => {
            entry.responseFinished = true;
            entry.captureComplete = entry.requestBodyPending !== true;
            this._pendingBodyFetches.delete(bodyFetch);
          });
          this._pendingBodyFetches.add(bodyFetch);
          this._pendingRequests.delete(p.requestId);
        }
      });

      this.bridge.on('Network.loadingFailed', (params: unknown) => {
        const p = params as { requestId: string };
        const idx = this._pendingRequests.get(p.requestId);
        if (idx !== undefined) {
          const entry = this._networkEntries[idx];
          entry.responseFinished = true;
          entry.captureComplete = entry.requestBodyPending !== true;
          this._pendingRequests.delete(p.requestId);
        }
      });

      this._networkCapturing = true;
    }
    return true;
  }

  async readNetworkCapture(options: { retainIncomplete?: boolean } = {}): Promise<unknown[]> {
    if (!options.retainIncomplete && this._pendingBodyFetches.size > 0) {
      await Promise.all([...this._pendingBodyFetches]);
    }
    const entries = this._networkEntries.map(entry => ({ ...entry }));
    if (!options.retainIncomplete) {
      this._networkEntries = [];
      this._pendingRequests.clear();
      return entries;
    }
    const retained: typeof this._networkEntries = [];
    const reindexed = new Map<number, number>();
    this._networkEntries.forEach((entry, index) => {
      if (!entry.captureComplete) {
        reindexed.set(index, retained.length);
        retained.push(entry);
      }
    });
    this._networkEntries = retained;
    this._pendingRequests = new Map([...this._pendingRequests].flatMap(([id, index]) =>
      reindexed.has(index) ? [[id, reindexed.get(index)!]] : []));
    return entries;
  }

  override async consoleMessages(level: string = 'all'): Promise<Array<{ type: string; text: string; timestamp: number }>> {
    if (!this._consoleCapturing) {
      await this.bridge.send('Runtime.enable');
      this._runtimeTrackingRegistered = true;
      this.bridge.on('Runtime.consoleAPICalled', (params: unknown) => {
        const p = params as { type: string; args: Array<{ value?: unknown; description?: string }>; timestamp: number };
        const text = (p.args || []).map(a => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ');
        this._consoleMessages.push({ type: p.type, text, timestamp: Date.now() });
        if (this._consoleMessages.length > 500) this._consoleMessages.shift();
      });
      this.bridge.on('Runtime.exceptionThrown', (params: unknown) => {
        const p = params as { timestamp: number; exceptionDetails?: { exception?: { description?: string }; text?: string } };
        const desc = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Unknown exception';
        this._consoleMessages.push({ type: 'error', text: desc, timestamp: Date.now() });
        if (this._consoleMessages.length > 500) this._consoleMessages.shift();
      });
      this._consoleCapturing = true;
    }
    const norm = level.trim().toLowerCase();
    if (!norm || norm === 'all') return [...this._consoleMessages];
    if (norm === 'error') return this._consoleMessages.filter(m => m.type === 'error' || m.type === 'exception' || m.type === 'assert');
    if (norm === 'warn' || norm === 'warning') return this._consoleMessages.filter(m => m.type === 'warn' || m.type === 'warning');
    return this._consoleMessages.filter(m => m.type.toLowerCase() === norm);
  }

  async handleDialog(
    dialogAction: 'status' | 'accept' | 'dismiss' = 'status',
    promptText?: string,
  ): Promise<BrowserDialogResult> {
    if (dialogAction !== 'status' && dialogAction !== 'accept' && dialogAction !== 'dismiss') {
      throw new ArgumentError(`Invalid dialog action "${String(dialogAction)}". Expected "status", "accept", or "dismiss".`);
    }
    const current = this._openDialog;
    const snapshot: BrowserDialogInfo | null = current
      ? { type: current.type, message: current.message, url: current.url, openedAt: current.openedAt }
      : null;

    if (dialogAction === 'status') {
      return { open: snapshot !== null, dialog: snapshot };
    }

    const accept = dialogAction === 'accept';
    const params: Record<string, unknown> = {
      accept,
      ...(accept && promptText !== undefined ? { promptText } : {}),
    };

    try {
      if (current?.sessionId) {
        await this.bridge.send('Page.handleJavaScriptDialog', params, CDP_SEND_TIMEOUT, current.sessionId);
      } else {
        await this.bridge.send('Page.handleJavaScriptDialog', params);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/No dialog is showing/i.test(msg)) {
        this._clearDialogState();
        throw new CliError(
          'no_dialog_open',
          'No JavaScript dialog is open on the page.',
          'Check dialog status with `opencli browser dialog status` before accepting or dismissing.',
        );
      }
      throw err;
    }

    this._clearDialogState();
    return {
      open: false,
      handled: dialogAction,
      dialog: snapshot,
    };
  }

  async frames(): Promise<Array<{ index: number; frameId: string; url: string; name: string }>> {
    const tree = await this.bridge.send('Page.getFrameTree', {});
    const frames = enumerateCrossOriginFrames(tree);
    const rootTree = (tree as { frameTree?: CdpFrameNode } | null)?.frameTree;
    const known = new Set(frames.map((frame) => frame.frameId));
    collectFrameTreeIds(rootTree, known);
    const rootUrl = rootTree?.frame?.url || rootTree?.frame?.unreachableUrl || '';

    const targetRes = await this.bridge.send('Target.getTargets', {}).catch(() => null) as {
      targetInfos?: CdpTargetInfo[];
    } | null;
    const iframeTargets = (targetRes?.targetInfos ?? [])
      .filter((t): t is CdpTargetInfo => Boolean(t) && t.type === 'iframe')
      .map((t) => ({
        targetId: String(t.targetId || t.id || ''),
        parentFrameId: typeof t.parentFrameId === 'string' ? t.parentFrameId : '',
        url: String(t.url || ''),
        name: String(t.title || ''),
      }))
      .filter((t) => Boolean(t.targetId));

    // Scope OOPIF discovery to descendants of this page's frame tree so other
    // tabs' iframe targets never leak in, while still finding nested OOPIFs.
    const ownedIds = new Set(known);
    const descendants: Array<{ targetId: string; url: string; name: string }> = [];
    const included = new Set<string>();
    let added = true;
    while (added) {
      added = false;
      for (const target of iframeTargets) {
        if (included.has(target.targetId)) continue;
        if (!target.parentFrameId || !ownedIds.has(target.parentFrameId)) continue;
        if (INTERNAL_NON_FRAME_URL_RE.test(target.url)) continue;
        included.add(target.targetId);
        ownedIds.add(target.targetId);
        if (!rootUrl || target.url !== rootUrl) {
          descendants.push(target);
        }
        added = true;
      }
    }

    const merged = [...frames];
    for (const target of descendants.sort((a, b) => a.targetId.localeCompare(b.targetId))) {
      if (known.has(target.targetId)) continue;
      merged.push({
        index: merged.length,
        frameId: target.targetId,
        url: target.url,
        name: target.name,
      });
    }
    return merged;
  }

  private async _attachOopifSession(frameId: string): Promise<string | null> {
    if (!frameId) return null;
    const cached = this._frameSessions.get(frameId);
    if (cached) return cached;

    const targetRes = await this.bridge.send('Target.getTargets', {}).catch(() => null) as {
      targetInfos?: CdpTargetInfo[];
    } | null;
    const targets = targetRes?.targetInfos ?? [];
    // Exact target id match only: never fall back by URL, so same-URL sibling
    // frames remain distinct and a replaced frame fails instead of drifting.
    const matched = targets.find(
      (t) => Boolean(t) && t.type === 'iframe' && String(t.targetId || t.id || '') === frameId,
    );
    const targetId = matched ? String(matched.targetId || matched.id || '') : '';
    if (!targetId) return null;

    const attached = await this.bridge.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    }).catch(() => null) as { sessionId?: string } | null;

    if (typeof attached?.sessionId === 'string' && attached.sessionId) {
      this._frameSessions.set(frameId, attached.sessionId);
      await this.bridge.send('Page.enable', {}, CDP_SEND_TIMEOUT, attached.sessionId).catch(() => {});
      return attached.sessionId;
    }
    return null;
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
    const expression = buildEvaluateExpression(input, args);
    const frameList = await this.frames();
    if (frameIndex >= frameList.length) {
      throw new CliError(
        'frame_out_of_range',
        `Frame index ${frameIndex} out of range (${frameList.length} cross-origin frames available)`,
        'Run `opencli browser frames` to inspect available cross-origin frame indices.',
      );
    }
    const targetFrame = frameList[frameIndex];

    if (!this._runtimeTrackingRegistered) {
      this._runtimeTrackingRegistered = true;
      await this.bridge.send('Runtime.enable', {}).catch(() => {});
    }

    const cachedContextId = this._frameContexts.get(targetFrame.frameId);
    if (cachedContextId !== undefined) {
      try {
        const res = await this._sendPageAware('Runtime.evaluate', {
          expression,
          contextId: cachedContextId,
          returnByValue: true,
          awaitPromise: true,
        }) as RuntimeEvaluateResult;
        if (res.exceptionDetails) {
          throw new Error('Evaluate error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Unknown exception'));
        }
        return res.result?.value;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/Cannot find context with specified id/i.test(msg)) throw err;
        this._frameContexts.delete(targetFrame.frameId);
      }
    }

    // Try flattened OOPIF target session
    const sessionId = await this._attachOopifSession(targetFrame.frameId);
    if (sessionId) {
      await this.bridge.send('Runtime.enable', {}, CDP_SEND_TIMEOUT, sessionId).catch(() => {});
      const res = await this._sendPageAware('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      }, sessionId) as RuntimeEvaluateResult;
      if (res.exceptionDetails) {
        throw new Error('Evaluate error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Unknown exception'));
      }
      return res.result?.value;
    }

    // Fallback for same-process cross-origin / sandboxed frames without separate targetInfos
    const world = await this.bridge.send('Page.createIsolatedWorld', {
      frameId: targetFrame.frameId,
      worldName: 'opencli',
      grantUniveralAccess: true,
    }) as { executionContextId?: number } | null;

    if (typeof world?.executionContextId !== 'number') {
      throw new CliError(
        'COMMAND_EXEC',
        `Unable to resolve execution context for cross-origin frame ${frameIndex} (${targetFrame.url || targetFrame.frameId}).`,
      );
    }
    const res = await this._sendPageAware('Runtime.evaluate', {
      expression,
      contextId: world.executionContextId,
      returnByValue: true,
      awaitPromise: true,
    }) as RuntimeEvaluateResult;
    if (res.exceptionDetails) {
      throw new Error('Evaluate error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Unknown exception'));
    }
    return res.result?.value;
  }

  async locatorClick(locator: Omit<DaemonLocatorSpec, 'chain'> & { chain?: ReadonlyArray<object>; timeoutMs?: number }): Promise<{
    matches_n: number;
    match_level: 'exact' | 'stable' | 'reidentified';
    click_method?: 'cdp' | 'js' | 'ax';
  }> {
    const { timeoutMs, chain, ...rest } = locator;
    const steps: LocatorStep[] = Array.isArray(chain) && chain.length > 0
      ? (chain as LocatorStep[])
      : [rest as LocatorStep];
    const loc = new Locator(this, steps);
    return await loc.clickWithReceipt(timeoutMs !== undefined ? { timeout: timeoutMs } : undefined);
  }

  async tabs(): Promise<unknown[]> {
    return [];
  }

  async selectTab(_target: number | string): Promise<void> {
    // Not supported in direct CDP mode
  }

  async cdp(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    // Strip synthetic `{ frameId, sessionId: 'target', targetUrl }` routing keys
    // injected by `collectAxFrameRefs` / `axBoxCenter` so raw CDP never fails `-32602 Invalid parameters`.
    if (params.sessionId === 'target' || 'targetUrl' in params) {
      const { frameId, sessionId: _syntheticSession, targetUrl: _syntheticUrl, ...cleanParams } = params;
      const attachedSessionId = typeof frameId === 'string' ? this._frameSessions.get(frameId) : undefined;
      return this._sendPageAware(method, cleanParams, attachedSessionId);
    }
    return this._sendPageAware(method, params);
  }

  async insertText(text: string): Promise<void> {
    await this.nativeType(text);
  }
}

function selectCDPTarget(targets: CDPTarget[]): CDPTarget | undefined {
  const preferredPattern = compilePreferredPattern(process.env.OPENCLI_CDP_TARGET);
  return targets
    .map((target, index) => ({ target, index, score: scoreCDPTarget(target, preferredPattern) }))
    .filter(({ score }) => Number.isFinite(score))
    .sort((a, b) => b.score - a.score || a.index - b.index)[0]?.target;
}

function scoreCDPTarget(target: CDPTarget, preferredPattern?: RegExp): number {
  if (!target.webSocketDebuggerUrl) return Number.NEGATIVE_INFINITY;

  const type = (target.type ?? '').toLowerCase();
  const url = (target.url ?? '').toLowerCase();
  const title = (target.title ?? '').toLowerCase();
  const haystack = `${title} ${url}`;

  if (!haystack.trim() && !type) return Number.NEGATIVE_INFINITY;
  if (haystack.includes('devtools')) return Number.NEGATIVE_INFINITY;
  if (/^chrome(?:-untrusted)?:\/\/[^/]*\.top-chrome(?:\/|$)/.test(url)) return Number.NEGATIVE_INFINITY;
  if (type === 'background_page' || type === 'service_worker') return Number.NEGATIVE_INFINITY;

  let score = 0;

  if (preferredPattern && preferredPattern.test(haystack)) score += 1000;

  if (type === 'page') score += 80;
  else if (type === 'iframe') score += 20;

  if (url.startsWith('about:blank')) score -= 120;
  if (url === '' || url === 'about:blank') score -= 40;

  if (title && title !== 'devtools') score += 25;

  return score;
}

function compilePreferredPattern(raw: string | undefined): RegExp | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  return new RegExp(escapeRegExp(value.toLowerCase()));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const __test__ = {
  selectCDPTarget,
  scoreCDPTarget,
  enumerateCrossOriginFrames,
};

function fetchJsonDirect(url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const request = (parsed.protocol === 'https:' ? httpsRequest : httpRequest)(parsed, (res) => {
      const statusCode = res.statusCode ?? 0;
      if (statusCode < 200 || statusCode >= 300) {
        res.resume();
        reject(new Error(`Failed to fetch CDP targets: HTTP ${statusCode}`));
        return;
      }

      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });

    request.on('error', reject);
    request.setTimeout(10_000, () => request.destroy(new Error('Timed out fetching CDP targets')));
    request.end();
  });
}
