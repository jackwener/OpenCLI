/**
 * CDP execution via chrome.debugger API.
 *
 * chrome.debugger only needs the "debugger" permission — no host_permissions.
 * It can attach to any http/https tab. Avoid chrome:// and chrome-extension://
 * tabs (resolveTabId in background.ts filters them).
 */

import { CommandFailure } from './protocol';

// Each attachment has one signal for page-blocking commands. Store neither
// the dialog text nor the URL. A fresh signal resumes work after dismissal.
const attached = new Map<number, AbortController>();

export type DialogInfo = {
  type: string;
  message: string;
  url: string;
  openedAt: number;
};

type TrackedDialogState = DialogInfo & {
  /** Present when the dialog opened inside an attached OOPIF target. */
  targetId?: string;
};

export type ConsoleMessageEntry = {
  type: string;
  text: string;
  timestamp: number;
  url?: string;
  lineNumber?: number;
};

/** Tabs OpenCLI opened for itself. Supplied by the worker that owns the leases. */
let isOwnedTab: (tabId: number) => boolean = () => false;
/** Owned tabs whose only viewport is the one OpenCLI gave them. */
const sizedTabs = new Set<number>();
/** Owned tabs kept rendering, with the commands that are using each one. */
const renderingTabs = new Map<number, { commands: number; on: boolean; ready?: Promise<unknown>; idleTimer?: ReturnType<typeof setTimeout> }>();

const CONSOLE_BUFFER_LIMIT = 200;
const openDialogs = new Map<number, TrackedDialogState>();
const consoleBuffers = new Map<number, ConsoleMessageEntry[]>();

const tabFrameContexts = new Map<number, Map<string, number>>();
const frameTargets = new Map<string, string>();
const frameTargetKeys = new Map<string, string>();
let frameTargetCleanupRegistered = false;

function resolveTabIdFromDebuggee(source: chrome.debugger.Debuggee): number | undefined {
  if (typeof source.tabId === 'number') return source.tabId;
  const targetId = (source as { targetId?: unknown }).targetId;
  if (typeof targetId === 'string' && targetId) {
    const key = frameTargetKeys.get(targetId);
    if (key) {
      const colon = key.indexOf(':');
      const parsed = Number(colon >= 0 ? key.slice(0, colon) : key);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function normalizeCdpTimestamp(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  return Date.now();
}

function formatRemoteObject(arg: Record<string, unknown> | null | undefined): string {
  if (!arg || typeof arg !== 'object') return '';
  if (typeof arg.value === 'string') return arg.value;
  if (arg.value !== undefined) {
    if (arg.value === null) return 'null';
    if (typeof arg.value === 'object') {
      try { return JSON.stringify(arg.value); } catch { return String(arg.value); }
    }
    return String(arg.value);
  }
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue;
  const preview = arg.preview as {
    subtype?: string;
    description?: string;
    properties?: Array<{ name?: string; value?: string }>;
  } | undefined;
  if (preview && Array.isArray(preview.properties) && preview.properties.length > 0) {
    if (preview.subtype === 'array') {
      return `[${preview.properties.map((p) => p.value ?? '').join(', ')}]`;
    }
    return `{${preview.properties.map((p) => `${p.name ?? ''}: ${p.value ?? ''}`).join(', ')}}`;
  }
  if (typeof arg.description === 'string') return arg.description;
  if (arg.type === 'undefined') return 'undefined';
  return '';
}

function pushConsoleMessage(tabId: number, entry: ConsoleMessageEntry): void {
  let buf = consoleBuffers.get(tabId);
  if (!buf) {
    buf = [];
    consoleBuffers.set(tabId, buf);
  }
  buf.push(entry);
  if (buf.length > CONSOLE_BUFFER_LIMIT) {
    buf.splice(0, buf.length - CONSOLE_BUFFER_LIMIT);
  }
}

// Large cap so agents stop hitting silent JSON.parse failures on real API bodies.
// See src/browser/cdp.ts CDP_RESPONSE_BODY_CAPTURE_LIMIT for the matching constant
// on the direct-CDP path. Keep in sync.
const CDP_RESPONSE_BODY_CAPTURE_LIMIT = 8 * 1024 * 1024;
const CDP_REQUEST_BODY_CAPTURE_LIMIT = 1 * 1024 * 1024;

type NetworkCaptureEntry = {
  kind: 'cdp';
  requestId: string;
  url: string;
  method: string;
  requestHeaders?: Record<string, string>;
  requestBodyKind?: string;
  requestBodyPreview?: string;
  requestBodyFullSize?: number;
  requestBodyTruncated?: boolean;
  responseStatus?: number;
  responseContentType?: string;
  responseHeaders?: Record<string, string>;
  responsePreview?: string;
  responseBodyFullSize?: number;
  responseBodyTruncated?: boolean;
  captureComplete?: boolean;
  requestBodyPending?: boolean;
  responseFinished?: boolean;
  timestamp: number;
};

type NetworkCaptureState = {
  patterns: string[];
  entries: NetworkCaptureEntry[];
  requestToIndex: Map<string, number>;
};

export type DownloadWaitResult = {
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
};

const networkCaptures = new Map<number, NetworkCaptureState>();

/**
 * Default deadline for a single chrome.debugger command. chrome.debugger has
 * no timeout of its own: a page-blocking native dialog (alert/confirm/print/
 * beforeunload) makes Runtime.evaluate hang forever, wedging every later
 * command on the tab. Long enough for legitimate in-page waits (default 30s
 * plus headroom), short enough to fail before the daemon's 120s timer.
 */
const CDP_COMMAND_TIMEOUT_MS = 60_000;
/** Health-check probe deadline — a blocked probe should fail fast. */
const CDP_PROBE_TIMEOUT_MS = 2_000;
/** A visible tab usually answers a capture within this time. */
const CAPTURE_NUDGE_MS = 50;
/** Long enough to finish loading or keep a menu open between two commands. */
const RENDER_IDLE_MS = 120_000;

/**
 * Page.captureScreenshot waits until Chrome presents the frame it forced. In a
 * minimized window or an unselected tab nothing is presented, so it hangs until
 * something else makes the browser compositor draw. Starting a screencast does,
 * without touching the page or the window. One start can land too early, so
 * repeat it until the capture settles.
 */
async function nudgeCapture(target: chrome.debugger.Debuggee, isPending: () => boolean): Promise<void> {
  while (true) {
    await new Promise(resolve => setTimeout(resolve, CAPTURE_NUDGE_MS));
    if (!isPending()) return;
    try {
      await chrome.debugger.sendCommand(target, 'Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 });
      await chrome.debugger.sendCommand(target, 'Page.stopScreencast');
    } catch {
      // A concurrent capture may hold the screencast. The capture reports real failures.
    }
  }
}

/**
 * chrome.debugger.sendCommand with a deadline. The underlying command cannot
 * be cancelled — this only unblocks the caller so the CLI gets an error
 * instead of an infinite hang.
 */
async function dispatchCommand<T>(
  target: chrome.debugger.Debuggee,
  method: string,
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<T> {
  const tabId = resolveTabIdFromDebuggee(target);
  const needsPage = method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn'
    || method === 'DOM.setFileInputFiles' || method === 'Page.captureScreenshot' || method.startsWith('Input.');
  const signal = tabId && needsPage ? attached.get(tabId)?.signal : undefined;
  if (signal?.aborted) throw new CommandFailure('javascript_dialog_open', `JavaScript dialog is open on tab ${tabId}.`,
    'Handle the dialog in the browser or use browser dialog accept or dismiss for this session.');

  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupted: (() => void) | undefined;
  let capturing = method === 'Page.captureScreenshot';
  try {
    const result = await new Promise<T>((resolve, reject) => {
      if (signal) {
        interrupted = () => reject(new CommandFailure('command_result_unknown',
          'A native dialog interrupted the command. Its outcome is unknown.',
          'Resolve the dialog on the same tab and verify the page state before retrying.'));
        signal.addEventListener('abort', interrupted, { once: true });
      }
      timer = setTimeout(() => reject(new Error(
        `CDP command ${method} timed out after ${Math.round(timeoutMs / 1000)}s — the page may be blocked by a native dialog (alert/confirm/print)`,
      )), timeoutMs);
      const request = params === undefined
        ? chrome.debugger.sendCommand(target, method)
        : chrome.debugger.sendCommand(target, method, params);
      // A late debugger rejection is observed even after a timeout or dialog.
      (request as Promise<T>).then(resolve, reject);
      if (capturing) void nudgeCapture(target, () => capturing);
    });
    // Without this, the next document in the tab would load with a 0x0 viewport.
    if (method === 'Emulation.clearDeviceMetricsOverride' && tabId && sizedTabs.has(tabId)) await giveViewport(tabId).catch(() => {});
    return result;
  } catch (error) {
    if (method === 'Runtime.evaluate' && error instanceof Error && /Execution context was destroyed/i.test(error.message)) {
      throw new CommandFailure('command_result_unknown', 'The execution context was destroyed during evaluation.',
        'Verify the result on the page before trying again.');
    }
    throw error;
  } finally {
    capturing = false;
    if (timer !== undefined) clearTimeout(timer);
    if (interrupted) signal?.removeEventListener('abort', interrupted);
  }
}

export async function sendDebuggerCommand<T = unknown>(
  target: chrome.debugger.Debuggee,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs: number = CDP_COMMAND_TIMEOUT_MS,
): Promise<T> {
  const tabId = resolveTabIdFromDebuggee(target);
  const releaseRendering = tabId && method !== 'Emulation.setFocusEmulationEnabled' ? await useRendering(tabId) : undefined;
  try {
    return await dispatchCommand<T>(target, method, params, timeoutMs);
  } finally {
    releaseRendering?.();
  }
}

/**
 * A page that animates in a covered window paints at full speed, and a
 * persistent session stays attached for good. Let it rest between commands.
 */
async function useRendering(tabId: number): Promise<(() => void) | undefined> {
  const state = renderingTabs.get(tabId);
  if (!state) return undefined;
  clearTimeout(state.idleTimer);
  state.commands++;
  if (!state.on) {
    state.on = true;
    state.ready = setFocusEmulation(tabId, true).catch(() => {});
  }
  await state.ready;
  return () => {
    if (--state.commands > 0 || renderingTabs.get(tabId) !== state) return;
    state.idleTimer = setTimeout(() => {
      state.on = false;
      void setFocusEmulation(tabId, false).catch(() => {});
    }, RENDER_IDLE_MS);
  };
}

async function setFocusEmulation(tabId: number, enabled: boolean): Promise<void> {
  await sendDebuggerCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled }, CDP_PROBE_TIMEOUT_MS);
}

/** Check if a URL can be attached via CDP — only allow http(s) and blank pages. */
function isDebuggableUrl(url?: string): boolean {
  if (!url) return true;  // empty/undefined = tab still loading, allow it
  return url.startsWith('http://') || url.startsWith('https://') || url === 'about:blank' || url.startsWith('data:');
}

// Checking a target must not reload a bound page or override Chrome's Memory Saver policy.
async function checkAttachTarget(tabId: number): Promise<void> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    attached.delete(tabId);
    throw new Error(`Tab ${tabId} no longer exists`);
  }
  if (tab.discarded || tab.status === 'unloaded') {
    attached.delete(tabId);
    throw new CommandFailure('tab_discarded', 'Chrome unloaded the selected tab.',
      'Activate the tab in Chrome, wait for it to load and verify its contents before retrying.');
  }
  if (!isDebuggableUrl(tab.url)) {
    attached.delete(tabId);
    throw new CommandFailure('attach_restricted', 'Chrome does not allow debugging this tab.',
      'Select a regular web page and check the tab identity.');
  }
}

/**
 * Chrome stops painting a minimized, covered or unselected tab: no animation
 * frames, no IntersectionObserver, and sites that hydrate on the first frame
 * stay blank. Focus emulation keeps the page rendering without touching the
 * window. A tab opened while its window is minimized also has a 0x0 viewport,
 * so nothing ever scrolls into view. Both overrides end with the attachment.
 */
async function keepRendering(tabId: number): Promise<void> {
  forgetRendering(tabId);
  try {
    await setFocusEmulation(tabId, true);
    renderingTabs.set(tabId, { commands: 0, on: true });
    const { cssLayoutViewport } = await sendDebuggerCommand({ tabId }, 'Page.getLayoutMetrics', undefined, CDP_PROBE_TIMEOUT_MS) as {
      cssLayoutViewport?: { clientWidth: number };
    };
    if (cssLayoutViewport?.clientWidth === 0) {
      sizedTabs.add(tabId);
      await giveViewport(tabId);
    }
  } catch {
    // The page is still readable. Native input keeps its own visibility check.
  }
}

/** The overrides end with the attachment. The next one may be a `bind` to the same tab, by then the user's. */
function forgetRendering(tabId: number): void {
  sizedTabs.delete(tabId);
  clearTimeout(renderingTabs.get(tabId)?.idleTimer);
  renderingTabs.delete(tabId);
}

async function giveViewport(tabId: number): Promise<void> {
  await sendDebuggerCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 900, deviceScaleFactor: 0, mobile: false,
  }, CDP_PROBE_TIMEOUT_MS);
}

export async function ensureAttached(tabId: number, aggressiveRetry: boolean = false): Promise<void> {
  await checkAttachTarget(tabId);

  if (attached.has(tabId)) {
    // Probing a blocked page would detach the very session needed to answer it.
    if (attached.get(tabId)?.signal.aborted) return;
    // Verify the debugger is still actually attached by sending a harmless command
    try {
      await sendDebuggerCommand({ tabId }, 'Runtime.evaluate', {
        expression: '1', returnByValue: true,
      }, CDP_PROBE_TIMEOUT_MS);
      return; // Still attached and working
    } catch {
      if (attached.get(tabId)?.signal.aborted) return;
      // Stale cache entry — need to re-attach
      attached.delete(tabId);
    }
  }

  // Recheck the target between transient failures. A restricted target needs user action.
  const MAX_ATTACH_RETRIES = aggressiveRetry ? 5 : 2;
  const RETRY_DELAY_MS = aggressiveRetry ? 1500 : 500;
  let lastError = '';

  // The forced detach below fires chrome.debugger.onDetach, whose handler wipes
  // this tab's armed network-capture state; detaching also disables the CDP
  // Network domain. Snapshot the capture so we can restore it after a successful
  // re-attach instead of silently dropping in-flight capture — otherwise any
  // non-navigate command that triggers a re-attach (a stale-attach health-check
  // failure during SPA navigation or third-party debugger interference) leaves
  // network-capture-read returning [] even though requests fired.
  const preservedNetworkCapture = networkCaptures.get(tabId);
  const preservedConsoleBuffer = consoleBuffers.get(tabId);

  for (let attempt = 1; attempt <= MAX_ATTACH_RETRIES; attempt++) {
    try {
      // Force detach first to clear any stale state from other extensions
      try { await chrome.debugger.detach({ tabId }); } catch { /* ignore */ }
      await chrome.debugger.attach({ tabId }, '1.3');
      lastError = '';
      break; // Success
    } catch (e: unknown) {
      lastError = (e instanceof Error ? e.message : String(e)) || 'Chrome rejected the attachment';
      if (lastError.includes('Cannot access a chrome-extension:// URL')) {
        throw new CommandFailure('attach_restricted', 'Chrome refused debugger access to an extension resource on this tab.',
          'Verify the intended web tab in Chrome. If this persists on a normal page, report the Chrome and Bridge versions.');
      }
      if (attempt < MAX_ATTACH_RETRIES) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
        await checkAttachTarget(tabId);
      }
    }
  }

  if (lastError) throw new Error(`attach failed: ${lastError}`);
  attached.set(tabId, new AbortController());
  await sendDebuggerCommand({ tabId }, 'Page.enable', undefined, CDP_PROBE_TIMEOUT_MS).catch(() => {});

  try {
    await sendDebuggerCommand({ tabId }, 'Runtime.enable');
  } catch {
    // Some pages may not need explicit enable
  }

  // A borrowed tab is the user's: its site must not be told they are looking at it.
  if (isOwnedTab(tabId)) await keepRendering(tabId);

  if (preservedConsoleBuffer) {
    const fresh = consoleBuffers.get(tabId) ?? [];
    const combined = [...preservedConsoleBuffer, ...fresh];
    consoleBuffers.set(
      tabId,
      combined.length > CONSOLE_BUFFER_LIMIT ? combined.slice(combined.length - CONSOLE_BUFFER_LIMIT) : combined,
    );
  }

  // Restore network capture that the re-attach (detach + onDetach) tore down.
  // The detach always disables the CDP Network domain, so re-enable it and put
  // the accumulated capture state back unconditionally. Done last (after the
  // awaits above) so it wins over the onDetach handler's delete, which fires
  // while those awaits yield to the event loop.
  if (preservedNetworkCapture) {
    try {
      await sendDebuggerCommand({ tabId }, 'Network.enable');
      networkCaptures.set(tabId, preservedNetworkCapture);
    } catch {
      // Leave capture cleared rather than arm a half-attached Network domain;
      // the next start-capture re-arms cleanly.
    }
  }
}

function remainingBudget(expiresAt: number): number {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) throw new CommandFailure('command_expired', 'Command expired before dispatch.');
  return remaining;
}

export async function evaluate(
  tabId: number,
  expression: string,
  aggressiveRetry: boolean = false,
  timeoutMs: number = CDP_COMMAND_TIMEOUT_MS,
): Promise<unknown> {
  // No retry loop here: failures carry a machine-readable errorCode (see
  // classifyExtensionError in background.ts) and the CLI decides whether a
  // NEW logical attempt is safe. ensureAttached still does its own local
  // attach retries; a debugger error mid-evaluate invalidates the attach
  // cache so the next attempt re-attaches.
  try {
    const expiresAt = Date.now() + timeoutMs;
    await ensureAttached(tabId, aggressiveRetry);

    const result = await sendDebuggerCommand({ tabId }, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, remainingBudget(expiresAt)) as {
      result?: { type: string; value?: unknown; description?: string; subtype?: string };
      exceptionDetails?: { exception?: { description?: string }; text?: string };
    };

    if (result.exceptionDetails) {
      const errMsg = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || 'Eval error';
      throw new CommandFailure('evaluation_failed', errMsg);
    }

    return result.result?.value;
  } catch (e) {
    if (e instanceof CommandFailure) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('Detached') || msg.includes('Debugger is not attached') || msg.includes('Target closed')) {
      attached.delete(tabId); // Force re-attach on the next command
    }
    throw e;
  }
}

export const evaluateAsync = evaluate;

/**
 * Capture a screenshot via CDP Page.captureScreenshot.
 * Returns base64-encoded image data.
 */
export async function screenshot(
  tabId: number,
  options: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean; width?: number; height?: number } = {},
): Promise<string> {
  await ensureAttached(tabId);

  const format = options.format ?? 'png';
  const fullPage = options.fullPage === true;
  const overrideWidth = options.width && options.width > 0 ? Math.ceil(options.width) : undefined;
  // height is ignored under fullPage so the existing measure-from-content path stays unchanged for users who pass --height alongside --full-page.
  const overrideHeight = !fullPage && options.height && options.height > 0 ? Math.ceil(options.height) : undefined;
  const needsOverride = fullPage || overrideWidth !== undefined || overrideHeight !== undefined;

  if (needsOverride) {
    // When width is set, apply it first so layout reflows before we read content size.
    if (overrideWidth !== undefined && fullPage) {
      await sendDebuggerCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
        mobile: false,
        width: overrideWidth,
        height: 0,
        deviceScaleFactor: 1,
      });
    }
    let finalWidth = overrideWidth ?? 0;
    let finalHeight = overrideHeight ?? 0;
    if (fullPage) {
      const metrics = await sendDebuggerCommand({ tabId }, 'Page.getLayoutMetrics') as {
        contentSize?: { width: number; height: number };
        cssContentSize?: { width: number; height: number };
      };
      const size = metrics.cssContentSize || metrics.contentSize;
      if (size) {
        if (finalWidth === 0) finalWidth = Math.ceil(size.width);
        finalHeight = Math.ceil(size.height);
      }
    }
    await sendDebuggerCommand({ tabId }, 'Emulation.setDeviceMetricsOverride', {
      mobile: false,
      width: finalWidth,
      height: finalHeight,
      deviceScaleFactor: 1,
    });
  }

  try {
    const params: Record<string, unknown> = { format };
    if (format === 'jpeg' && options.quality !== undefined) {
      params.quality = Math.max(0, Math.min(100, options.quality));
    }

    const result = await sendDebuggerCommand({ tabId }, 'Page.captureScreenshot', params) as {
      data: string; // base64-encoded
    };

    return result.data;
  } finally {
    if (needsOverride) {
      await sendDebuggerCommand({ tabId }, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
    }
  }
}

/**
 * Set local file paths on a file input element via CDP DOM.setFileInputFiles.
 * This bypasses the need to send large base64 payloads through the message channel —
 * Chrome reads the files directly from the local filesystem.
 *
 * @param tabId - Target tab ID
 * @param files - Array of absolute local file paths
 * @param selector - CSS selector to find the file input (optional, defaults to first file input)
 */
export async function setFileInputFiles(
  tabId: number,
  files: string[],
  selector?: string,
  timeoutMs: number = CDP_COMMAND_TIMEOUT_MS,
): Promise<void> {
  const expiresAt = Date.now() + timeoutMs;
  await ensureAttached(tabId);

  const send = async (method: string, params?: Record<string, unknown>) =>
    sendDebuggerCommand({ tabId }, method, params, remainingBudget(expiresAt));

  // Enable DOM + Page domains. Page is needed for file-chooser interception.
  await send('DOM.enable');
  await send('Page.enable');

  // Find the file input element (used to trigger the chooser).
  const query = selector || 'input[type="file"]';
  const found = await send('Runtime.evaluate', {
    expression: `!!document.querySelector(${JSON.stringify(query)})`,
    returnByValue: true,
  }) as { result?: { value?: boolean } };
  if (!found.result?.value) {
    throw new Error(`No element found matching selector: ${query}`);
  }

  // Chrome rejects DOM.setFileInputFiles with a plain nodeId/backendNodeId when
  // the debugger is attached via chrome.debugger (crbug 928255, "-32000 Not
  // allowed"). The only accepted path is file-chooser interception: enable it,
  // programmatically open the chooser, and use the backendNodeId that the
  // intercepted Page.fileChooserOpened event hands back. See issue #2108.
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    const backendNodeId = await new Promise<number>((resolve, reject) => {
      const budget = remainingBudget(expiresAt);
      const timer = setTimeout(() => {
        cleanup();
        reject(budget <= 5_000 ? new CommandFailure('command_expired', 'File selection expired before dispatch.')
          : new Error('Page.fileChooserOpened not received within 5s — the input may not have opened a file chooser'));
      }, Math.min(5_000, budget));
      const listener = (source: chrome.debugger.Debuggee, method: string, params: unknown) => {
        if (source.tabId !== tabId || method !== 'Page.fileChooserOpened') return;
        // This is our chooser event — settle now either way, so a malformed
        // event rejects immediately instead of hanging until the 5s timeout.
        cleanup();
        const backend = (params as { backendNodeId?: number })?.backendNodeId;
        if (typeof backend === 'number') resolve(backend);
        else reject(new Error('Page.fileChooserOpened carried no backendNodeId'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        chrome.debugger.onEvent.removeListener(listener);
      };
      chrome.debugger.onEvent.addListener(listener);
      // Open the chooser programmatically — interception suppresses the native
      // dialog and fires Page.fileChooserOpened instead. Chrome requires user
      // activation even for visible inputs; hidden inputs need no style changes.
      void send('Runtime.evaluate', {
        expression: `document.querySelector(${JSON.stringify(query)}).click()`,
        userGesture: true,
      }).catch((err) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });

    // backendNodeId from the intercepted chooser IS accepted by Chrome.
    await send('DOM.setFileInputFiles', {
      files,
      backendNodeId,
    });
  } finally {
    await sendDebuggerCommand({ tabId }, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }
}

function matchesDownloadPattern(item: chrome.downloads.DownloadItem, pattern: string): boolean {
  if (!pattern) return true;
  const haystack = [
    item.filename,
    item.url,
    item.finalUrl,
    item.mime,
  ].filter(Boolean).join('\n').toLowerCase();
  return haystack.includes(pattern.toLowerCase());
}

function downloadResult(item: chrome.downloads.DownloadItem, startedAt: number): DownloadWaitResult {
  return {
    downloaded: item.state === 'complete',
    id: item.id,
    filename: item.filename,
    url: item.url,
    finalUrl: item.finalUrl,
    mime: item.mime,
    totalBytes: item.totalBytes,
    state: item.state,
    danger: item.danger,
    error: item.error,
    elapsedMs: Date.now() - startedAt,
  };
}

export async function waitForDownload(pattern: string = '', timeoutMs: number = 30000): Promise<DownloadWaitResult> {
  const startedAt = Date.now();
  const timeout = Math.max(1, timeoutMs);

  return await new Promise<DownloadWaitResult>((resolve) => {
    let done = false;
    const inProgressIds = new Set<number>();
    const finish = (result: DownloadWaitResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.downloads.onCreated.removeListener(onCreated);
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve(result);
    };

    const inspectById = async (id: number) => {
      const items = await chrome.downloads.search({ id });
      const item = items[0];
      if (!item || !matchesDownloadPattern(item, pattern)) return;
      inProgressIds.add(id);
      if (item.state === 'complete' || item.state === 'interrupted') finish(downloadResult(item, startedAt));
    };

    const onCreated = (item: chrome.downloads.DownloadItem) => {
      if (!matchesDownloadPattern(item, pattern)) return;
      inProgressIds.add(item.id);
      if (item.state === 'complete' || item.state === 'interrupted') finish(downloadResult(item, startedAt));
    };
    const onChanged = (delta: chrome.downloads.DownloadDelta) => {
      if (!delta.id) return;
      if (!inProgressIds.has(delta.id) && !delta.filename && !delta.url) return;
      if (delta.filename?.current || delta.url?.current) {
        void inspectById(delta.id);
        return;
      }
      if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
        void inspectById(delta.id);
      }
    };
    const timer = setTimeout(() => {
      finish({
        downloaded: false,
        state: 'interrupted',
        error: `No download matched "${pattern || '*'}" within ${timeout}ms`,
        elapsedMs: Date.now() - startedAt,
      });
    }, timeout);

    chrome.downloads.onCreated.addListener(onCreated);
    chrome.downloads.onChanged.addListener(onChanged);

    void chrome.downloads.search({
      limit: 50,
      orderBy: ['-startTime'],
      startedAfter: new Date(startedAt - Math.max(timeout, 1000)).toISOString(),
    }).then((recent) => {
      if (done) return;
      const completed = recent.find((item) => item.state === 'complete' && matchesDownloadPattern(item, pattern));
      if (completed) {
        finish(downloadResult(completed, startedAt));
        return;
      }
      for (const item of recent) {
        if (item.state === 'in_progress' && matchesDownloadPattern(item, pattern)) inProgressIds.add(item.id);
      }
    }).catch((err) => {
      finish({
        downloaded: false,
        state: 'interrupted',
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - startedAt,
      });
    });
  });
}

function frameTargetKey(tabId: number, frameId: string): string {
  return `${tabId}:${frameId}`;
}

function registerFrameTargetCleanup(): void {
  if (frameTargetCleanupRegistered) return;
  frameTargetCleanupRegistered = true;
  chrome.debugger.onEvent.addListener((_source, method, params: any) => {
    if (method === 'Target.detachedFromTarget') {
      const targetId = String(params?.targetId || '');
      clearFrameTarget(targetId);
    }
  });
}

function clearFrameTarget(targetId: string): void {
  if (!targetId) return;
  const key = frameTargetKeys.get(targetId);
  if (key) {
    frameTargets.delete(key);
    const colon = key.indexOf(':');
    const parentTabId = Number(colon >= 0 ? key.slice(0, colon) : key);
    if (Number.isFinite(parentTabId) && openDialogs.get(parentTabId)?.targetId === targetId) {
      openDialogs.delete(parentTabId);
      if (attached.get(parentTabId)?.signal.aborted) attached.set(parentTabId, new AbortController());
    }
  }
  frameTargetKeys.delete(targetId);
}

/**
 * List frame targets for one tab via the chrome.debugger API.
 *
 * CDP `Target.getTargets` is rejected for extension clients (the handler runs
 * auto-attach-only), but `chrome.debugger.getTargets()` does list OOPIF frame
 * targets — surfaced as `type: "other"`, because `type: "iframe"` is not a
 * chrome.debugger TargetInfo value at all. See issue #2223.
 */
export async function getIframeTargets(tabId: number): Promise<Array<{ targetId: string; url: string; name: string }>> {
  const targets = await chrome.debugger.getTargets();
  return targets
    .filter((candidate) => candidate.tabId === tabId && (candidate.type === 'iframe' || candidate.type === 'other'))
    .map((candidate) => ({
      targetId: String(candidate.id || ''),
      url: String(candidate.url || ''),
      name: String(candidate.title || ''),
    }))
    .filter((candidate) => candidate.targetId);
}

async function ensureFrameTarget(
  tabId: number,
  frameId: string,
  aggressiveRetry: boolean = false,
  targetUrl?: string,
): Promise<string> {
  registerFrameTargetCleanup();
  await ensureAttached(tabId, aggressiveRetry);
  const key = frameTargetKey(tabId, frameId);
  const existing = frameTargets.get(key);
  if (existing) return existing;

  const targetId = await resolveFrameTargetId(tabId, frameId, targetUrl);
  try {
    await chrome.debugger.attach({ targetId } as chrome.debugger.Debuggee, '1.3');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes('Another debugger is already attached')) throw err;
  }
  frameTargets.set(key, targetId);
  frameTargetKeys.set(targetId, key);
  await sendDebuggerCommand({ targetId } as chrome.debugger.Debuggee, 'Page.enable', undefined, CDP_PROBE_TIMEOUT_MS).catch(() => {});
  return targetId;
}

async function resolveFrameTargetId(tabId: number, frameId: string, targetUrl?: string): Promise<string> {
  const targets = await getIframeTargets(tabId);
  // Exact id only: for ordinary RenderFrame OOPIF targets the DOM owner's
  // frameId and the target id derive from the same DevTools frame token, so
  // they are equal. Never fall back by URL — a same-src sibling frame in this
  // tab would make a URL match ambiguous, and a stale frame must not be
  // silently reidentified. See issue #2223.
  const match = targets.find((candidate) => candidate.targetId === frameId);
  if (match) return match.targetId;
  const candidates = targets
    .map((target) => `${target.targetId} ${target.url}`)
    .join('; ');
  throw new Error(`No iframe target found for frame ${frameId}${targetUrl ? ` (${targetUrl})` : ''}. Candidates: ${candidates || 'none'}`);
}

export async function sendCommandInFrameTarget(
  tabId: number,
  frameId: string,
  method: string,
  params: Record<string, unknown> = {},
  aggressiveRetry: boolean = false,
  timeoutMs: number = CDP_COMMAND_TIMEOUT_MS,
  targetUrl?: string,
): Promise<unknown> {
  const expiresAt = Date.now() + timeoutMs;
  const targetId = await ensureFrameTarget(tabId, frameId, aggressiveRetry, targetUrl);
  const target = { targetId } as chrome.debugger.Debuggee;
  return sendDebuggerCommand(target, method, params, remainingBudget(expiresAt));
}

export async function insertText(
  tabId: number,
  text: string,
  timeoutMs: number = CDP_COMMAND_TIMEOUT_MS,
): Promise<void> {
  const expiresAt = Date.now() + timeoutMs;
  await ensureAttached(tabId);
  await sendDebuggerCommand({ tabId }, 'Input.insertText', { text }, remainingBudget(expiresAt));
}

export function registerFrameTracking(): void {
  registerFrameTargetCleanup();
  chrome.debugger.onEvent.addListener((source, method, params: any) => {
    const tabId = source.tabId;
    if (!tabId) return;

    if (method === 'Runtime.executionContextCreated') {
      const context = params.context;
      if (!context?.auxData?.frameId || context.auxData.isDefault !== true) return;
      const frameId = context.auxData.frameId as string;
      if (!tabFrameContexts.has(tabId)) {
        tabFrameContexts.set(tabId, new Map());
      }
      tabFrameContexts.get(tabId)!.set(frameId, context.id);
    }

    if (method === 'Runtime.executionContextDestroyed') {
      const ctxId = params.executionContextId;
      const contexts = tabFrameContexts.get(tabId);
      if (contexts) {
        for (const [fid, cid] of contexts) {
          if (cid === ctxId) { contexts.delete(fid); break; }
        }
      }
    }

    if (method === 'Runtime.executionContextsCleared') {
      tabFrameContexts.delete(tabId);
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    tabFrameContexts.delete(tabId);
  });
}

export async function getFrameTree(tabId: number): Promise<any> {
  await ensureAttached(tabId);
  return sendDebuggerCommand({ tabId }, 'Page.getFrameTree');
}

export async function evaluateInFrame(
  tabId: number,
  expression: string,
  frameId: string,
  aggressiveRetry: boolean = false,
  timeoutMs: number = CDP_COMMAND_TIMEOUT_MS,
): Promise<unknown> {
  const expiresAt = Date.now() + timeoutMs;
  await ensureAttached(tabId, aggressiveRetry);

  await sendDebuggerCommand({ tabId }, 'Runtime.enable', undefined, remainingBudget(expiresAt)).catch(() => {});

  const contexts = tabFrameContexts.get(tabId);
  const contextId = contexts?.get(frameId);

  if (contextId !== undefined) {
    try {
      const result = await sendDebuggerCommand({ tabId }, 'Runtime.evaluate', {
        expression,
        contextId,
        returnByValue: true,
        awaitPromise: true,
      }, remainingBudget(expiresAt)) as {
        result?: { type: string; value?: unknown; description?: string; subtype?: string };
        exceptionDetails?: { exception?: { description?: string }; text?: string };
      };
      if (result.exceptionDetails) {
        const errMsg = result.exceptionDetails.exception?.description
          || result.exceptionDetails.text
          || 'Eval error';
        throw new CommandFailure('evaluation_failed', errMsg);
      }
      return result.result?.value;
    } catch (err) {
      if (err instanceof CommandFailure) throw err;
      // A navigated/reloaded frame invalidates its cached context id, but the
      // Runtime.executionContextDestroyed event may not have been processed
      // yet — the cache still holds the stale id and Runtime.evaluate rejects
      // with "Cannot find context with specified id". Drop the stale id and
      // fall through to the frame-target path instead of failing (evaluate()
      // likewise re-resolves on a dead context). Re-throw genuine page errors.
      const msg = String((err as { message?: string })?.message || err);
      if (!/Cannot find context with specified id/i.test(msg)) {
        throw err;
      }
      contexts?.delete(frameId);
    }
  }

  // No cached context, or the cached one went stale: resolve via the frame target.
  await sendCommandInFrameTarget(tabId, frameId, 'Runtime.enable', {}, aggressiveRetry, remainingBudget(expiresAt)).catch(() => undefined);
  const result = await sendCommandInFrameTarget(tabId, frameId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  }, aggressiveRetry, remainingBudget(expiresAt)) as {
    result?: { type: string; value?: unknown; description?: string; subtype?: string };
    exceptionDetails?: { exception?: { description?: string }; text?: string };
  };

  if (result.exceptionDetails) {
    const errMsg = result.exceptionDetails.exception?.description
      || result.exceptionDetails.text
      || 'Eval error';
    throw new CommandFailure('evaluation_failed', errMsg);
  }

  return result.result?.value;
}

function normalizeCapturePatterns(pattern?: string): string[] {
  return String(pattern || '')
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
}

function shouldCaptureUrl(url: string | undefined, patterns: string[]): boolean {
  if (!url) return false;
  if (!patterns.length) return true;
  return patterns.some((pattern) => url.includes(pattern));
}

function normalizeHeaders(headers: unknown): Record<string, string> {
  if (!headers || typeof headers !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    out[String(key)] = String(value);
  }
  return out;
}

function getOrCreateNetworkCaptureEntry(tabId: number, requestId: string, fallback?: {
  url?: string;
  method?: string;
  requestHeaders?: Record<string, string>;
}): NetworkCaptureEntry | null {
  const state = networkCaptures.get(tabId);
  if (!state) return null;
  const existingIndex = state.requestToIndex.get(requestId);
  if (existingIndex !== undefined) {
    return state.entries[existingIndex] || null;
  }
  const url = fallback?.url || '';
  if (!shouldCaptureUrl(url, state.patterns)) return null;
  const entry: NetworkCaptureEntry = {
    kind: 'cdp',
    requestId,
    url,
    method: fallback?.method || 'GET',
    requestHeaders: fallback?.requestHeaders || {},
    timestamp: Date.now(),
  };
  state.entries.push(entry);
  state.requestToIndex.set(requestId, state.entries.length - 1);
  return entry;
}

export async function startNetworkCapture(
  tabId: number,
  pattern?: string,
): Promise<void> {
  await ensureAttached(tabId);
  await sendDebuggerCommand({ tabId }, 'Network.enable');
  networkCaptures.set(tabId, {
    patterns: normalizeCapturePatterns(pattern),
    entries: [],
    requestToIndex: new Map(),
  });
}

export async function readNetworkCapture(tabId: number, retainIncomplete = false): Promise<NetworkCaptureEntry[]> {
  const state = networkCaptures.get(tabId);
  if (!state) return [];
  // A request can be visible in the page before CDP finishes fetching its
  // response body. Return a snapshot, but retain unfinished entries so a
  // later read can observe the completed response instead of losing it.
  const entries = state.entries.map(entry => ({ ...entry }));
  if (!retainIncomplete) {
    state.entries = [];
    state.requestToIndex.clear();
    return entries;
  }
  const pendingEntries: NetworkCaptureEntry[] = [];
  const pendingMap = new Map<string, number>();
  for (const [requestId, index] of state.requestToIndex) {
    const entry = state.entries[index];
    if (entry && !entry.captureComplete) {
      pendingMap.set(requestId, pendingEntries.length);
      pendingEntries.push(entry);
    }
  }
  state.entries = pendingEntries;
  state.requestToIndex = pendingMap;
  return entries;
}

export function hasActiveNetworkCapture(tabId: number): boolean {
  return networkCaptures.has(tabId);
}

function clearFrameTargetsForTab(tabId: number): void {
  for (const [key, targetId] of [...frameTargets.entries()]) {
    if (!key.startsWith(`${tabId}:`)) continue;
    frameTargets.delete(key);
    frameTargetKeys.delete(targetId);
    chrome.debugger.detach({ targetId } as chrome.debugger.Debuggee).catch(() => {});
  }
}

export function getDialogState(tabId: number): DialogInfo | null {
  const state = openDialogs.get(tabId);
  if (!state) return null;
  return {
    type: state.type,
    message: state.message,
    url: state.url,
    openedAt: state.openedAt,
  };
}

export async function handleJavaScriptDialog(
  tabId: number,
  dialogAction: 'status' | 'accept' | 'dismiss' = 'status',
  promptText?: string,
  aggressiveRetry = false,
  timeoutMs: number = CDP_COMMAND_TIMEOUT_MS,
): Promise<{
  open: boolean;
  handled?: 'accept' | 'dismiss';
  dialog: DialogInfo | null;
}> {
  await ensureAttached(tabId, aggressiveRetry);
  const current = openDialogs.get(tabId);
  const snapshot: DialogInfo | null = current
    ? { type: current.type, message: current.message, url: current.url, openedAt: current.openedAt }
    : null;

  if (dialogAction === 'status') {
    return { open: snapshot !== null, dialog: snapshot };
  }
  if (dialogAction !== 'accept' && dialogAction !== 'dismiss') {
    throw new CommandFailure('invalid_dialog_action', 'Expected dialogAction "status", "accept", or "dismiss".');
  }

  const accept = dialogAction === 'accept';
  const params: Record<string, unknown> = {
    accept,
    ...(accept && promptText !== undefined ? { promptText } : {}),
  };
  const target: chrome.debugger.Debuggee = current?.targetId
    ? ({ targetId: current.targetId } as chrome.debugger.Debuggee)
    : { tabId };

  try {
    await sendDebuggerCommand(target, 'Page.handleJavaScriptDialog', params, timeoutMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/No dialog is showing/i.test(msg)) {
      openDialogs.delete(tabId);
      if (attached.get(tabId)?.signal.aborted) attached.set(tabId, new AbortController());
      throw new CommandFailure(
        'no_dialog_open',
        `No JavaScript dialog is open on tab ${tabId}.`,
        'Check dialog status with browser dialog status before accepting or dismissing.',
      );
    }
    throw err;
  }

  openDialogs.delete(tabId);
  if (attached.get(tabId)?.signal.aborted) attached.set(tabId, new AbortController());
  return {
    open: false,
    handled: dialogAction,
    dialog: snapshot,
  };
}

export function readConsoleMessages(
  tabId: number,
  opts: { level?: string; clear?: boolean } = {},
): ConsoleMessageEntry[] {
  const entries = consoleBuffers.get(tabId) ?? [];
  const level = opts.level?.trim().toLowerCase();
  const filtered = !level
    ? entries.map((e) => ({ ...e }))
    : entries
      .filter((e) => {
        const t = e.type.toLowerCase();
        if (level === 'error') return t === 'error' || t === 'exception' || t === 'assert';
        if (level === 'warn' || level === 'warning') return t === 'warn' || t === 'warning';
        return t === level;
      })
      .map((e) => ({ ...e }));
  if (opts.clear) {
    consoleBuffers.delete(tabId);
  }
  return filtered;
}

export async function detach(tabId: number): Promise<void> {
  forgetRendering(tabId);
  clearFrameTargetsForTab(tabId);
  openDialogs.delete(tabId);
  consoleBuffers.delete(tabId);
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  networkCaptures.delete(tabId);
  tabFrameContexts.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch { /* ignore */ }
}

export function registerListeners(ownsTab: (tabId: number) => boolean = () => false): void {
  isOwnedTab = ownsTab;
  chrome.tabs.onRemoved.addListener((tabId) => {
    forgetRendering(tabId);
    attached.delete(tabId);
    openDialogs.delete(tabId);
    consoleBuffers.delete(tabId);
    networkCaptures.delete(tabId);
    tabFrameContexts.delete(tabId);
    clearFrameTargetsForTab(tabId);
  });
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId) {
      forgetRendering(source.tabId);
      attached.delete(source.tabId);
      openDialogs.delete(source.tabId);
      consoleBuffers.delete(source.tabId);
      networkCaptures.delete(source.tabId);
      tabFrameContexts.delete(source.tabId);
      clearFrameTargetsForTab(source.tabId);
      return;
    }
    if (source.targetId) clearFrameTarget(source.targetId);
  });
  // Invalidate attached cache when tab URL changes to non-debuggable
  chrome.tabs.onUpdated.addListener(async (tabId, info) => {
    if (info.url && !isDebuggableUrl(info.url)) {
      await detach(tabId);
    }
  });
  chrome.debugger.onEvent.addListener(async (source, method, params) => {
    const tabId = resolveTabIdFromDebuggee(source);
    if (!tabId) return;
    const eventParams = params as Record<string, any> | undefined;
    if (method === 'Page.javascriptDialogOpening') {
      // Never store or expose defaultPrompt (#2725).
      openDialogs.set(tabId, {
        type: typeof eventParams?.type === 'string' && eventParams.type ? eventParams.type : 'alert',
        message: typeof eventParams?.message === 'string' ? eventParams.message : '',
        url: typeof eventParams?.url === 'string' ? eventParams.url : '',
        openedAt: Date.now(),
        ...(typeof (source as { targetId?: unknown }).targetId === 'string'
          ? { targetId: (source as { targetId: string }).targetId }
          : {}),
      });
      attached.get(tabId)?.abort();
      return;
    }
    if (method === 'Page.javascriptDialogClosed') {
      openDialogs.delete(tabId);
      if (attached.get(tabId)?.signal.aborted) attached.set(tabId, new AbortController());
      return;
    }
    if (method === 'Runtime.consoleAPICalled') {
      const type = typeof eventParams?.type === 'string' && eventParams.type ? eventParams.type : 'log';
      const args = Array.isArray(eventParams?.args) ? eventParams.args as Array<Record<string, unknown>> : [];
      const text = args.map((arg) => formatRemoteObject(arg)).join(' ');
      const topFrame = eventParams?.stackTrace?.callFrames?.[0] as { url?: unknown; lineNumber?: unknown } | undefined;
      pushConsoleMessage(tabId, {
        type,
        text,
        timestamp: normalizeCdpTimestamp(eventParams?.timestamp),
        ...(typeof topFrame?.url === 'string' && topFrame.url ? { url: topFrame.url } : {}),
        ...(typeof topFrame?.lineNumber === 'number' ? { lineNumber: topFrame.lineNumber } : {}),
      });
      return;
    }
    if (method === 'Runtime.exceptionThrown') {
      const details = eventParams?.exceptionDetails as {
        text?: unknown;
        url?: unknown;
        lineNumber?: unknown;
        exception?: { description?: unknown; value?: unknown };
        stackTrace?: { callFrames?: Array<{ url?: unknown; lineNumber?: unknown }> };
      } | undefined;
      const topFrame = details?.stackTrace?.callFrames?.[0];
      const text = (typeof details?.exception?.description === 'string' && details.exception.description)
        || (details?.exception?.value !== undefined ? String(details.exception.value) : '')
        || (typeof details?.text === 'string' && details.text)
        || 'Uncaught exception';
      const url = (typeof details?.url === 'string' && details.url)
        || (typeof topFrame?.url === 'string' && topFrame.url)
        || undefined;
      const lineNumber = typeof details?.lineNumber === 'number'
        ? details.lineNumber
        : (typeof topFrame?.lineNumber === 'number' ? topFrame.lineNumber : undefined);
      pushConsoleMessage(tabId, {
        type: 'exception',
        text,
        timestamp: normalizeCdpTimestamp(eventParams?.timestamp),
        ...(url ? { url } : {}),
        ...(lineNumber !== undefined ? { lineNumber } : {}),
      });
      return;
    }
    const state = networkCaptures.get(tabId);
    if (!state) return;

    if (method === 'Network.requestWillBeSent') {
      const requestId = String(eventParams?.requestId || '');
      const request = eventParams?.request as {
        url?: string;
        method?: string;
        headers?: Record<string, unknown>;
        postData?: string;
        hasPostData?: boolean;
      } | undefined;
      const entry = getOrCreateNetworkCaptureEntry(tabId, requestId, {
        url: request?.url,
        method: request?.method,
        requestHeaders: normalizeHeaders(request?.headers),
      });
      if (!entry) return;
      // On an HTTP 30x, CDP re-fires requestWillBeSent with the SAME requestId
      // (the prior hop is carried in `redirectResponse`) for the redirect
      // target — typically a GET with no postData. Overwriting the body here
      // would wipe the original request's captured POST body, so only populate
      // the body on the initial send.
      if (!eventParams?.redirectResponse) {
        entry.requestBodyKind = request?.hasPostData ? 'string' : 'empty';
        {
          const raw = String(request?.postData || '');
          const fullSize = raw.length;
          const truncated = fullSize > CDP_REQUEST_BODY_CAPTURE_LIMIT;
          entry.requestBodyPreview = truncated ? raw.slice(0, CDP_REQUEST_BODY_CAPTURE_LIMIT) : raw;
          entry.requestBodyFullSize = fullSize;
          entry.requestBodyTruncated = truncated;
        }
        entry.requestBodyPending = true;
        try {
          const postData = await sendDebuggerCommand({ tabId }, 'Network.getRequestPostData', { requestId }) as { postData?: string };
          if (postData?.postData) {
            const raw = postData.postData;
            const fullSize = raw.length;
            const truncated = fullSize > CDP_REQUEST_BODY_CAPTURE_LIMIT;
            entry.requestBodyKind = 'string';
            entry.requestBodyPreview = truncated ? raw.slice(0, CDP_REQUEST_BODY_CAPTURE_LIMIT) : raw;
            entry.requestBodyFullSize = fullSize;
            entry.requestBodyTruncated = truncated;
          }
        } catch {
          // Optional; some requests do not expose postData.
        } finally {
          entry.requestBodyPending = false;
          if (entry.responseFinished) entry.captureComplete = true;
        }
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      const requestId = String(eventParams?.requestId || '');
      const response = eventParams?.response as {
        url?: string;
        mimeType?: string;
        status?: number;
        headers?: Record<string, unknown>;
      } | undefined;
      // Lookup-only (like loadingFinished below): never create an entry from a
      // response. If the matching requestWillBeSent was already drained by a
      // readNetworkCapture() while the request was in flight, creating one here
      // produces an orphan half-entry with a defaulted method ('GET') and no
      // request data.
      const stateEntryIndex = state.requestToIndex.get(requestId);
      if (stateEntryIndex === undefined) return;
      const entry = state.entries[stateEntryIndex];
      if (!entry) return;
      entry.responseStatus = response?.status;
      entry.responseContentType = response?.mimeType || '';
      entry.responseHeaders = normalizeHeaders(response?.headers);
      return;
    }

    if (method === 'Network.loadingFinished') {
      const requestId = String(eventParams?.requestId || '');
      const stateEntryIndex = state.requestToIndex.get(requestId);
      if (stateEntryIndex === undefined) return;
      const entry = state.entries[stateEntryIndex];
      if (!entry) return;
      try {
        const body = await sendDebuggerCommand({ tabId }, 'Network.getResponseBody', { requestId }) as {
          body?: string;
          base64Encoded?: boolean;
        };
        if (typeof body?.body === 'string') {
          const fullSize = body.body.length;
          const truncated = fullSize > CDP_RESPONSE_BODY_CAPTURE_LIMIT;
          const stored = truncated ? body.body.slice(0, CDP_RESPONSE_BODY_CAPTURE_LIMIT) : body.body;
          entry.responsePreview = body.base64Encoded ? `base64:${stored}` : stored;
          entry.responseBodyFullSize = fullSize;
          entry.responseBodyTruncated = truncated;
        }
      } catch {
        // Optional; bodies are unavailable for some requests (e.g. uploads).
      } finally {
        entry.responseFinished = true;
        if (!entry.requestBodyPending) entry.captureComplete = true;
      }
      return;
    }

    if (method === 'Network.loadingFailed') {
      const requestId = String(eventParams?.requestId || '');
      const stateEntryIndex = state.requestToIndex.get(requestId);
      if (stateEntryIndex === undefined) return;
      const entry = state.entries[stateEntryIndex];
      if (entry) {
        entry.responseFinished = true;
        if (!entry.requestBodyPending) entry.captureComplete = true;
      }
    }
  });
}
