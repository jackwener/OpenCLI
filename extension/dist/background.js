const CHROME_METHODS = {
  "tabs.query": "(queryInfo: object) => Tab[]",
  "tabs.get": "(tabId: number) => Tab",
  "tabs.create": "(createProperties: object) => Tab",
  "tabs.duplicate": "(tabId: number) => Tab",
  "tabs.update": "(tabId: number, updateProperties: object) => Tab",
  "tabs.move": "(tabIds: number | number[], moveProperties: object) => Tab | Tab[]",
  "tabs.remove": "(tabIds: number | number[]) => void",
  "tabs.group": "(options: {tabIds: number[], groupId?: number, createProperties?: {windowId?: number}}) => number",
  "tabs.ungroup": "(tabIds: number | number[]) => void",
  "tabGroups.query": "(queryInfo: object) => TabGroup[]",
  "tabGroups.get": "(groupId: number) => TabGroup",
  "tabGroups.update": "(groupId: number, updateProperties: {title?: string, color?: string, collapsed?: boolean}) => TabGroup",
  "tabGroups.move": "(groupId: number, moveProperties: {index: number, windowId?: number}) => TabGroup",
  "windows.get": "(windowId: number, queryOptions?: object) => Window",
  "windows.getAll": "(queryOptions?: object) => Window[]",
  "windows.create": "(createData: object) => Window",
  "windows.update": "(windowId: number, updateInfo: object) => Window",
  "windows.remove": "(windowId: number) => void"
};
class ChromeApiError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
  hint;
}
const nativeError = (code, message) => new ChromeApiError(code, message);
const READ = /* @__PURE__ */ new Set(["tabs.query", "tabs.get", "tabGroups.query", "tabGroups.get", "windows.get", "windows.getAll"]);
function resolve(method) {
  if (!Object.hasOwn(CHROME_METHODS, method)) throw nativeError("unsupported_chrome_method", `Unsupported Chrome method ${method}. Use chrome describe to list browser-management methods.`);
  const [namespace, name] = method.split(".");
  const receiver = chrome[namespace];
  return { receiver, fn: receiver?.[name], namespace, name };
}
async function describeChrome(method) {
  if (!method) return { methods: Object.keys(CHROME_METHODS), ids: "Use numeric Chrome IDs from tabs.query/tabGroups.query/windows.getAll, not page targetIds.", lifecycle: "Native-created tabs and windows are user-managed and persist after the CLI exits." };
  const { fn, namespace, name } = resolve(method);
  return {
    method,
    signature: CHROME_METHODS[method],
    available: typeof fn === "function",
    access: READ.has(method) ? "read" : "write",
    declaredPermissions: chrome.runtime.getManifest().permissions ?? [],
    grantedPermissions: await chrome.permissions.getAll(),
    documentation: `https://developer.chrome.com/docs/extensions/reference/api/${namespace}#method-${name}`,
    ...namespace === "tabGroups" ? { colors: ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] } : {}
  };
}
async function callChrome(method, args, protectedTabs, protectedGroups) {
  const { receiver, fn } = resolve(method);
  if (!Array.isArray(args)) throw nativeError("invalid_args", "Chrome args must be an array of positional arguments.");
  if (typeof fn !== "function") throw nativeError("chrome_api_unavailable", `chrome.${method} is unavailable.`);
  try {
    if (!READ.has(method)) {
      let tabs = [];
      const first = args[0];
      if (method.startsWith("tabGroups.") || ["windows.update", "windows.remove"].includes(method)) {
        if (!Number.isInteger(first)) throw nativeError("invalid_args", "Use an explicit numeric group or window ID.");
      }
      if (method.startsWith("tabGroups.")) {
        if (protectedGroups.has(first)) throw nativeError("managed_resource_conflict", "This group is managed by OpenCLI browser sessions. Use an ordinary Chrome group.");
        tabs = await chrome.tabs.query({ groupId: first });
      } else if (method === "tabs.group") {
        if (!Array.isArray(first?.tabIds) || !first.tabIds.length || first.tabIds.some((id) => !Number.isInteger(id))) throw nativeError("invalid_args", "tabs.group requires a non-empty tabIds array.");
        if (first.groupId !== void 0) {
          if (protectedGroups.has(first.groupId)) throw nativeError("managed_resource_conflict", "Cannot add tabs to an OpenCLI-managed group.");
          tabs.push(...await chrome.tabs.query({ groupId: first.groupId }));
        }
        tabs.push(...await Promise.all(first.tabIds.map((id) => chrome.tabs.get(id))));
      } else if (["tabs.update", "tabs.move", "tabs.remove", "tabs.ungroup", "tabs.duplicate"].includes(method)) {
        const ids = Array.isArray(first) ? first : [first];
        if (!ids.length || ids.some((id) => !Number.isInteger(id))) throw nativeError("invalid_args", "Use explicit numeric tab IDs from tabs.query.");
        tabs = await Promise.all(ids.map((id) => chrome.tabs.get(id)));
      } else if (["windows.update", "windows.remove"].includes(method)) tabs = await chrome.tabs.query({ windowId: first });
      else if (method === "windows.create" && first?.tabId !== void 0) tabs = [await chrome.tabs.get(first.tabId)];
      if (tabs.some((t) => protectedTabs.has(t.id) || protectedGroups.has(t.groupId))) {
        throw nativeError("managed_resource_conflict", "The operation touches an active OpenCLI session. Finish that session before reorganizing its tabs.");
      }
    }
    return await Reflect.apply(fn, receiver, args) ?? null;
  } catch (error) {
    if (error instanceof ChromeApiError) throw error;
    throw nativeError("chrome_api_error", `chrome.${method}: ${error.message}`);
  }
}

const DAEMON_PORT = 19825;
const DAEMON_HOST = "127.0.0.1";
const DAEMON_WS_URL = `ws://${DAEMON_HOST}:${DAEMON_PORT}/ext`;
const DAEMON_PING_URL = `http://${DAEMON_HOST}:${DAEMON_PORT}/ping`;
class CommandFailure extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.name = "CommandFailure";
  }
}

function markerKey(role) {
  return `opencli_idle_${role}_v1`;
}
const PAGE = "idle.html";
async function idlePlaceholderUrl(role) {
  const key = markerKey(role);
  const data = await chrome.storage.local.get(key);
  const token = data[key];
  return typeof token === "string" && /^[a-f0-9-]{36}$/.test(token) ? `${chrome.runtime.getURL(PAGE)}#${token}` : null;
}
async function parkIdleTab(role, tabId, windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  if (tabs.length !== 1 || tabs[0].id !== tabId || tabs[0].incognito || tabs[0].pendingUrl) return null;
  const token = crypto.randomUUID();
  await chrome.storage.local.set({ [markerKey(role)]: token });
  return `${chrome.runtime.getURL(PAGE)}#${token}`;
}
async function consumeIdlePlaceholder(role, tab, windowId, expectedGroupId = null) {
  const url = await idlePlaceholderUrl(role);
  if (!url || tab.url !== url || tab.pendingUrl || tab.windowId !== windowId || tab.incognito) {
    throw new Error("Idle OpenCLI tab changed or is being navigated; retry the command.");
  }
  const idle = await inspectIdleWindow(url, role, /* @__PURE__ */ new Set(), expectedGroupId !== null);
  if (!idle || idle.windowId !== windowId || idle.tabId !== tab.id || idle.groupId !== expectedGroupId) {
    throw new Error("Idle OpenCLI tab changed before reuse. Retry the command.");
  }
  await chrome.storage.local.remove(markerKey(role));
}
async function findIdleWindow(role, reservedTabs, allowGroups = true) {
  const url = await idlePlaceholderUrl(role);
  return url ? inspectIdleWindow(url, role, reservedTabs, allowGroups) : null;
}
async function inspectIdleWindow(url, role, reservedTabs, allowGroups) {
  const tabs = (await chrome.tabs.query({})).filter((tab2) => tab2.url === url || tab2.pendingUrl === url);
  if (tabs.length !== 1) return null;
  const tab = tabs[0];
  if (tab.id === void 0 || tab.pendingUrl || reservedTabs.has(tab.id) || tab.incognito) return null;
  const window = await chrome.windows.get(tab.windowId);
  if (window.incognito || window.type !== "normal") return null;
  const windowTabs = await chrome.tabs.query({ windowId: tab.windowId });
  if (windowTabs.length !== 1 || windowTabs[0].id !== tab.id || windowTabs[0].incognito || windowTabs[0].url !== url || windowTabs[0].pendingUrl) return null;
  let groupId = null;
  const current = windowTabs[0];
  if (current.groupId !== void 0 && current.groupId !== -1) {
    if (role === "automation" || !allowGroups) return null;
    const group = await chrome.tabGroups.get(current.groupId);
    if (group.windowId !== tab.windowId) return null;
    groupId = group.id;
  }
  return { windowId: tab.windowId, tabId: tab.id, groupId };
}

const attached = /* @__PURE__ */ new Map();
const CONSOLE_BUFFER_LIMIT = 200;
const openDialogs = /* @__PURE__ */ new Map();
const consoleBuffers = /* @__PURE__ */ new Map();
const tabFrameContexts = /* @__PURE__ */ new Map();
const frameTargets = /* @__PURE__ */ new Map();
const frameTargetKeys = /* @__PURE__ */ new Map();
let frameTargetCleanupRegistered = false;
function resolveTabIdFromDebuggee(source) {
  if (typeof source.tabId === "number") return source.tabId;
  const targetId = source.targetId;
  if (typeof targetId === "string" && targetId) {
    const key = frameTargetKeys.get(targetId);
    if (key) {
      const colon = key.indexOf(":");
      const parsed = Number(colon >= 0 ? key.slice(0, colon) : key);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return void 0;
}
function normalizeCdpTimestamp(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1e3) : Math.round(raw);
  }
  return Date.now();
}
function formatRemoteObject(arg) {
  if (!arg || typeof arg !== "object") return "";
  if (typeof arg.value === "string") return arg.value;
  if (arg.value !== void 0) {
    if (arg.value === null) return "null";
    if (typeof arg.value === "object") {
      try {
        return JSON.stringify(arg.value);
      } catch {
        return String(arg.value);
      }
    }
    return String(arg.value);
  }
  if (typeof arg.unserializableValue === "string") return arg.unserializableValue;
  const preview = arg.preview;
  if (preview && Array.isArray(preview.properties) && preview.properties.length > 0) {
    if (preview.subtype === "array") {
      return `[${preview.properties.map((p) => p.value ?? "").join(", ")}]`;
    }
    return `{${preview.properties.map((p) => `${p.name ?? ""}: ${p.value ?? ""}`).join(", ")}}`;
  }
  if (typeof arg.description === "string") return arg.description;
  if (arg.type === "undefined") return "undefined";
  return "";
}
function pushConsoleMessage(tabId, entry) {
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
const CDP_RESPONSE_BODY_CAPTURE_LIMIT = 8 * 1024 * 1024;
const CDP_REQUEST_BODY_CAPTURE_LIMIT = 1 * 1024 * 1024;
const networkCaptures = /* @__PURE__ */ new Map();
const CDP_COMMAND_TIMEOUT_MS = 6e4;
const CDP_PROBE_TIMEOUT_MS = 2e3;
async function sendDebuggerCommand(target, method, params, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
  const tabId = resolveTabIdFromDebuggee(target);
  const needsPage = method === "Runtime.evaluate" || method === "Runtime.callFunctionOn" || method === "DOM.setFileInputFiles" || method === "Page.captureScreenshot" || method.startsWith("Input.");
  const signal = tabId && needsPage ? attached.get(tabId)?.signal : void 0;
  if (signal?.aborted) throw new CommandFailure(
    "javascript_dialog_open",
    `JavaScript dialog is open on tab ${tabId}.`,
    "Handle the dialog in the browser or use browser dialog accept or dismiss for this session."
  );
  let timer;
  let interrupted;
  try {
    return await new Promise((resolve, reject) => {
      if (signal) {
        interrupted = () => reject(new CommandFailure(
          "command_result_unknown",
          "A native dialog interrupted the command. Its outcome is unknown.",
          "Resolve the dialog on the same tab and verify the page state before retrying."
        ));
        signal.addEventListener("abort", interrupted, { once: true });
      }
      timer = setTimeout(() => reject(new Error(
        `CDP command ${method} timed out after ${Math.round(timeoutMs / 1e3)}s — the page may be blocked by a native dialog (alert/confirm/print)`
      )), timeoutMs);
      const request = params === void 0 ? chrome.debugger.sendCommand(target, method) : chrome.debugger.sendCommand(target, method, params);
      request.then(resolve, reject);
    });
  } catch (error) {
    if (method === "Runtime.evaluate" && error instanceof Error && /Execution context was destroyed/i.test(error.message)) {
      throw new CommandFailure(
        "command_result_unknown",
        "The execution context was destroyed during evaluation.",
        "Verify the result on the page before trying again."
      );
    }
    throw error;
  } finally {
    if (timer !== void 0) clearTimeout(timer);
    if (interrupted) signal?.removeEventListener("abort", interrupted);
  }
}
function isDebuggableUrl$1(url) {
  if (!url) return true;
  return url.startsWith("http://") || url.startsWith("https://") || url === "about:blank" || url.startsWith("data:");
}
async function checkAttachTarget(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    attached.delete(tabId);
    throw new Error(`Tab ${tabId} no longer exists`);
  }
  if (tab.discarded || tab.status === "unloaded") {
    attached.delete(tabId);
    throw new CommandFailure(
      "tab_discarded",
      "Chrome unloaded the selected tab.",
      "Activate the tab in Chrome, wait for it to load and verify its contents before retrying."
    );
  }
  if (!isDebuggableUrl$1(tab.url)) {
    attached.delete(tabId);
    throw new CommandFailure(
      "attach_restricted",
      "Chrome does not allow debugging this tab.",
      "Select a regular web page and check the tab identity."
    );
  }
}
async function ensureAttached(tabId, aggressiveRetry = false) {
  await checkAttachTarget(tabId);
  if (attached.has(tabId)) {
    if (attached.get(tabId)?.signal.aborted) return;
    try {
      await sendDebuggerCommand({ tabId }, "Runtime.evaluate", {
        expression: "1",
        returnByValue: true
      }, CDP_PROBE_TIMEOUT_MS);
      return;
    } catch {
      if (attached.get(tabId)?.signal.aborted) return;
      attached.delete(tabId);
    }
  }
  const MAX_ATTACH_RETRIES = aggressiveRetry ? 5 : 2;
  const RETRY_DELAY_MS = aggressiveRetry ? 1500 : 500;
  let lastError = "";
  const preservedNetworkCapture = networkCaptures.get(tabId);
  const preservedConsoleBuffer = consoleBuffers.get(tabId);
  for (let attempt = 1; attempt <= MAX_ATTACH_RETRIES; attempt++) {
    try {
      try {
        await chrome.debugger.detach({ tabId });
      } catch {
      }
      await chrome.debugger.attach({ tabId }, "1.3");
      lastError = "";
      break;
    } catch (e) {
      lastError = (e instanceof Error ? e.message : String(e)) || "Chrome rejected the attachment";
      if (lastError.includes("Cannot access a chrome-extension:// URL")) {
        throw new CommandFailure(
          "attach_restricted",
          "Chrome refused debugger access to an extension resource on this tab.",
          "Verify the intended web tab in Chrome. If this persists on a normal page, report the Chrome and Bridge versions."
        );
      }
      if (attempt < MAX_ATTACH_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        await checkAttachTarget(tabId);
      }
    }
  }
  if (lastError) throw new Error(`attach failed: ${lastError}`);
  attached.set(tabId, new AbortController());
  await sendDebuggerCommand({ tabId }, "Page.enable", void 0, CDP_PROBE_TIMEOUT_MS).catch(() => {
  });
  try {
    await sendDebuggerCommand({ tabId }, "Runtime.enable");
  } catch {
  }
  if (preservedConsoleBuffer) {
    const fresh = consoleBuffers.get(tabId) ?? [];
    const combined = [...preservedConsoleBuffer, ...fresh];
    consoleBuffers.set(
      tabId,
      combined.length > CONSOLE_BUFFER_LIMIT ? combined.slice(combined.length - CONSOLE_BUFFER_LIMIT) : combined
    );
  }
  if (preservedNetworkCapture) {
    try {
      await sendDebuggerCommand({ tabId }, "Network.enable");
      networkCaptures.set(tabId, preservedNetworkCapture);
    } catch {
    }
  }
}
function remainingBudget(expiresAt) {
  const remaining = expiresAt - Date.now();
  if (remaining <= 0) throw new CommandFailure("command_expired", "Command expired before dispatch.");
  return remaining;
}
async function evaluate(tabId, expression, aggressiveRetry = false, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
  try {
    const expiresAt = Date.now() + timeoutMs;
    await ensureAttached(tabId, aggressiveRetry);
    const result = await sendDebuggerCommand({ tabId }, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true
    }, remainingBudget(expiresAt));
    if (result.exceptionDetails) {
      const errMsg = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Eval error";
      throw new CommandFailure("evaluation_failed", errMsg);
    }
    return result.result?.value;
  } catch (e) {
    if (e instanceof CommandFailure) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("Detached") || msg.includes("Debugger is not attached") || msg.includes("Target closed")) {
      attached.delete(tabId);
    }
    throw e;
  }
}
const evaluateAsync = evaluate;
async function screenshot(tabId, options = {}) {
  await ensureAttached(tabId);
  const format = options.format ?? "png";
  const fullPage = options.fullPage === true;
  const overrideWidth = options.width && options.width > 0 ? Math.ceil(options.width) : void 0;
  const overrideHeight = !fullPage && options.height && options.height > 0 ? Math.ceil(options.height) : void 0;
  const needsOverride = fullPage || overrideWidth !== void 0 || overrideHeight !== void 0;
  if (needsOverride) {
    if (overrideWidth !== void 0 && fullPage) {
      await sendDebuggerCommand({ tabId }, "Emulation.setDeviceMetricsOverride", {
        mobile: false,
        width: overrideWidth,
        height: 0,
        deviceScaleFactor: 1
      });
    }
    let finalWidth = overrideWidth ?? 0;
    let finalHeight = overrideHeight ?? 0;
    if (fullPage) {
      const metrics = await sendDebuggerCommand({ tabId }, "Page.getLayoutMetrics");
      const size = metrics.cssContentSize || metrics.contentSize;
      if (size) {
        if (finalWidth === 0) finalWidth = Math.ceil(size.width);
        finalHeight = Math.ceil(size.height);
      }
    }
    await sendDebuggerCommand({ tabId }, "Emulation.setDeviceMetricsOverride", {
      mobile: false,
      width: finalWidth,
      height: finalHeight,
      deviceScaleFactor: 1
    });
  }
  try {
    const params = { format };
    if (format === "jpeg" && options.quality !== void 0) {
      params.quality = Math.max(0, Math.min(100, options.quality));
    }
    const result = await sendDebuggerCommand({ tabId }, "Page.captureScreenshot", params);
    return result.data;
  } finally {
    if (needsOverride) {
      await sendDebuggerCommand({ tabId }, "Emulation.clearDeviceMetricsOverride").catch(() => {
      });
    }
  }
}
async function setFileInputFiles(tabId, files, selector, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
  const expiresAt = Date.now() + timeoutMs;
  await ensureAttached(tabId);
  const send = async (method, params) => sendDebuggerCommand({ tabId }, method, params, remainingBudget(expiresAt));
  await send("DOM.enable");
  await send("Page.enable");
  const query = selector || 'input[type="file"]';
  const found = await send("Runtime.evaluate", {
    expression: `!!document.querySelector(${JSON.stringify(query)})`,
    returnByValue: true
  });
  if (!found.result?.value) {
    throw new Error(`No element found matching selector: ${query}`);
  }
  await send("Page.setInterceptFileChooserDialog", { enabled: true });
  try {
    const backendNodeId = await new Promise((resolve, reject) => {
      const budget = remainingBudget(expiresAt);
      const timer = setTimeout(() => {
        cleanup();
        reject(budget <= 5e3 ? new CommandFailure("command_expired", "File selection expired before dispatch.") : new Error("Page.fileChooserOpened not received within 5s — the input may not have opened a file chooser"));
      }, Math.min(5e3, budget));
      const listener = (source, method, params) => {
        if (source.tabId !== tabId || method !== "Page.fileChooserOpened") return;
        cleanup();
        const backend = params?.backendNodeId;
        if (typeof backend === "number") resolve(backend);
        else reject(new Error("Page.fileChooserOpened carried no backendNodeId"));
      };
      const cleanup = () => {
        clearTimeout(timer);
        chrome.debugger.onEvent.removeListener(listener);
      };
      chrome.debugger.onEvent.addListener(listener);
      void send("Runtime.evaluate", {
        expression: `document.querySelector(${JSON.stringify(query)}).click()`,
        userGesture: true
      }).catch((err) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
    await send("DOM.setFileInputFiles", {
      files,
      backendNodeId
    });
  } finally {
    await sendDebuggerCommand({ tabId }, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {
    });
  }
}
function matchesDownloadPattern(item, pattern) {
  if (!pattern) return true;
  const haystack = [
    item.filename,
    item.url,
    item.finalUrl,
    item.mime
  ].filter(Boolean).join("\n").toLowerCase();
  return haystack.includes(pattern.toLowerCase());
}
function downloadResult(item, startedAt) {
  return {
    downloaded: item.state === "complete",
    id: item.id,
    filename: item.filename,
    url: item.url,
    finalUrl: item.finalUrl,
    mime: item.mime,
    totalBytes: item.totalBytes,
    state: item.state,
    danger: item.danger,
    error: item.error,
    elapsedMs: Date.now() - startedAt
  };
}
async function waitForDownload(pattern = "", timeoutMs = 3e4) {
  const startedAt = Date.now();
  const timeout = Math.max(1, timeoutMs);
  return await new Promise((resolve) => {
    let done = false;
    const inProgressIds = /* @__PURE__ */ new Set();
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.downloads.onCreated.removeListener(onCreated);
      chrome.downloads.onChanged.removeListener(onChanged);
      resolve(result);
    };
    const inspectById = async (id) => {
      const items = await chrome.downloads.search({ id });
      const item = items[0];
      if (!item || !matchesDownloadPattern(item, pattern)) return;
      inProgressIds.add(id);
      if (item.state === "complete" || item.state === "interrupted") finish(downloadResult(item, startedAt));
    };
    const onCreated = (item) => {
      if (!matchesDownloadPattern(item, pattern)) return;
      inProgressIds.add(item.id);
      if (item.state === "complete" || item.state === "interrupted") finish(downloadResult(item, startedAt));
    };
    const onChanged = (delta) => {
      if (!delta.id) return;
      if (!inProgressIds.has(delta.id) && !delta.filename && !delta.url) return;
      if (delta.filename?.current || delta.url?.current) {
        void inspectById(delta.id);
        return;
      }
      if (delta.state?.current === "complete" || delta.state?.current === "interrupted") {
        void inspectById(delta.id);
      }
    };
    const timer = setTimeout(() => {
      finish({
        downloaded: false,
        state: "interrupted",
        error: `No download matched "${pattern || "*"}" within ${timeout}ms`,
        elapsedMs: Date.now() - startedAt
      });
    }, timeout);
    chrome.downloads.onCreated.addListener(onCreated);
    chrome.downloads.onChanged.addListener(onChanged);
    void chrome.downloads.search({
      limit: 50,
      orderBy: ["-startTime"],
      startedAfter: new Date(startedAt - Math.max(timeout, 1e3)).toISOString()
    }).then((recent) => {
      if (done) return;
      const completed = recent.find((item) => item.state === "complete" && matchesDownloadPattern(item, pattern));
      if (completed) {
        finish(downloadResult(completed, startedAt));
        return;
      }
      for (const item of recent) {
        if (item.state === "in_progress" && matchesDownloadPattern(item, pattern)) inProgressIds.add(item.id);
      }
    }).catch((err) => {
      finish({
        downloaded: false,
        state: "interrupted",
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Date.now() - startedAt
      });
    });
  });
}
function frameTargetKey(tabId, frameId) {
  return `${tabId}:${frameId}`;
}
function registerFrameTargetCleanup() {
  if (frameTargetCleanupRegistered) return;
  frameTargetCleanupRegistered = true;
  chrome.debugger.onEvent.addListener((_source, method, params) => {
    if (method === "Target.detachedFromTarget") {
      const targetId = String(params?.targetId || "");
      clearFrameTarget(targetId);
    }
  });
}
function clearFrameTarget(targetId) {
  if (!targetId) return;
  const key = frameTargetKeys.get(targetId);
  if (key) {
    frameTargets.delete(key);
    const colon = key.indexOf(":");
    const parentTabId = Number(colon >= 0 ? key.slice(0, colon) : key);
    if (Number.isFinite(parentTabId) && openDialogs.get(parentTabId)?.targetId === targetId) {
      openDialogs.delete(parentTabId);
      if (attached.get(parentTabId)?.signal.aborted) attached.set(parentTabId, new AbortController());
    }
  }
  frameTargetKeys.delete(targetId);
}
async function getIframeTargets(tabId) {
  const targets = await chrome.debugger.getTargets();
  return targets.filter((candidate) => candidate.tabId === tabId && (candidate.type === "iframe" || candidate.type === "other")).map((candidate) => ({
    targetId: String(candidate.id || ""),
    url: String(candidate.url || ""),
    name: String(candidate.title || "")
  })).filter((candidate) => candidate.targetId);
}
async function ensureFrameTarget(tabId, frameId, aggressiveRetry = false, targetUrl) {
  registerFrameTargetCleanup();
  await ensureAttached(tabId, aggressiveRetry);
  const key = frameTargetKey(tabId, frameId);
  const existing = frameTargets.get(key);
  if (existing) return existing;
  const targetId = await resolveFrameTargetId(tabId, frameId, targetUrl);
  try {
    await chrome.debugger.attach({ targetId }, "1.3");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!message.includes("Another debugger is already attached")) throw err;
  }
  frameTargets.set(key, targetId);
  frameTargetKeys.set(targetId, key);
  await sendDebuggerCommand({ targetId }, "Page.enable", void 0, CDP_PROBE_TIMEOUT_MS).catch(() => {
  });
  return targetId;
}
async function resolveFrameTargetId(tabId, frameId, targetUrl) {
  const targets = await getIframeTargets(tabId);
  const match = targets.find((candidate) => candidate.targetId === frameId);
  if (match) return match.targetId;
  const candidates = targets.map((target) => `${target.targetId} ${target.url}`).join("; ");
  throw new Error(`No iframe target found for frame ${frameId}${targetUrl ? ` (${targetUrl})` : ""}. Candidates: ${candidates || "none"}`);
}
async function sendCommandInFrameTarget(tabId, frameId, method, params = {}, aggressiveRetry = false, timeoutMs = CDP_COMMAND_TIMEOUT_MS, targetUrl) {
  const expiresAt = Date.now() + timeoutMs;
  const targetId = await ensureFrameTarget(tabId, frameId, aggressiveRetry, targetUrl);
  const target = { targetId };
  return sendDebuggerCommand(target, method, params, remainingBudget(expiresAt));
}
async function insertText(tabId, text, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
  const expiresAt = Date.now() + timeoutMs;
  await ensureAttached(tabId);
  await sendDebuggerCommand({ tabId }, "Input.insertText", { text }, remainingBudget(expiresAt));
}
function registerFrameTracking() {
  registerFrameTargetCleanup();
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source.tabId;
    if (!tabId) return;
    if (method === "Runtime.executionContextCreated") {
      const context = params.context;
      if (!context?.auxData?.frameId || context.auxData.isDefault !== true) return;
      const frameId = context.auxData.frameId;
      if (!tabFrameContexts.has(tabId)) {
        tabFrameContexts.set(tabId, /* @__PURE__ */ new Map());
      }
      tabFrameContexts.get(tabId).set(frameId, context.id);
    }
    if (method === "Runtime.executionContextDestroyed") {
      const ctxId = params.executionContextId;
      const contexts = tabFrameContexts.get(tabId);
      if (contexts) {
        for (const [fid, cid] of contexts) {
          if (cid === ctxId) {
            contexts.delete(fid);
            break;
          }
        }
      }
    }
    if (method === "Runtime.executionContextsCleared") {
      tabFrameContexts.delete(tabId);
    }
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabFrameContexts.delete(tabId);
  });
}
async function getFrameTree(tabId) {
  await ensureAttached(tabId);
  return sendDebuggerCommand({ tabId }, "Page.getFrameTree");
}
async function evaluateInFrame(tabId, expression, frameId, aggressiveRetry = false, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
  const expiresAt = Date.now() + timeoutMs;
  await ensureAttached(tabId, aggressiveRetry);
  await sendDebuggerCommand({ tabId }, "Runtime.enable", void 0, remainingBudget(expiresAt)).catch(() => {
  });
  const contexts = tabFrameContexts.get(tabId);
  const contextId = contexts?.get(frameId);
  if (contextId !== void 0) {
    try {
      const result2 = await sendDebuggerCommand({ tabId }, "Runtime.evaluate", {
        expression,
        contextId,
        returnByValue: true,
        awaitPromise: true
      }, remainingBudget(expiresAt));
      if (result2.exceptionDetails) {
        const errMsg = result2.exceptionDetails.exception?.description || result2.exceptionDetails.text || "Eval error";
        throw new CommandFailure("evaluation_failed", errMsg);
      }
      return result2.result?.value;
    } catch (err) {
      if (err instanceof CommandFailure) throw err;
      const msg = String(err?.message || err);
      if (!/Cannot find context with specified id/i.test(msg)) {
        throw err;
      }
      contexts?.delete(frameId);
    }
  }
  await sendCommandInFrameTarget(tabId, frameId, "Runtime.enable", {}, aggressiveRetry, remainingBudget(expiresAt)).catch(() => void 0);
  const result = await sendCommandInFrameTarget(tabId, frameId, "Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  }, aggressiveRetry, remainingBudget(expiresAt));
  if (result.exceptionDetails) {
    const errMsg = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "Eval error";
    throw new CommandFailure("evaluation_failed", errMsg);
  }
  return result.result?.value;
}
function normalizeCapturePatterns(pattern) {
  return String(pattern || "").split("|").map((part) => part.trim()).filter(Boolean);
}
function shouldCaptureUrl(url, patterns) {
  if (!url) return false;
  if (!patterns.length) return true;
  return patterns.some((pattern) => url.includes(pattern));
}
function normalizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    out[String(key)] = String(value);
  }
  return out;
}
function getOrCreateNetworkCaptureEntry(tabId, requestId, fallback) {
  const state = networkCaptures.get(tabId);
  if (!state) return null;
  const existingIndex = state.requestToIndex.get(requestId);
  if (existingIndex !== void 0) {
    return state.entries[existingIndex] || null;
  }
  const url = fallback?.url || "";
  if (!shouldCaptureUrl(url, state.patterns)) return null;
  const entry = {
    kind: "cdp",
    requestId,
    url,
    method: fallback?.method || "GET",
    requestHeaders: fallback?.requestHeaders || {},
    timestamp: Date.now()
  };
  state.entries.push(entry);
  state.requestToIndex.set(requestId, state.entries.length - 1);
  return entry;
}
async function startNetworkCapture(tabId, pattern) {
  await ensureAttached(tabId);
  await sendDebuggerCommand({ tabId }, "Network.enable");
  networkCaptures.set(tabId, {
    patterns: normalizeCapturePatterns(pattern),
    entries: [],
    requestToIndex: /* @__PURE__ */ new Map()
  });
}
async function readNetworkCapture(tabId, retainIncomplete = false) {
  const state = networkCaptures.get(tabId);
  if (!state) return [];
  const entries = state.entries.map((entry) => ({ ...entry }));
  if (!retainIncomplete) {
    state.entries = [];
    state.requestToIndex.clear();
    return entries;
  }
  const pendingEntries = [];
  const pendingMap = /* @__PURE__ */ new Map();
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
function hasActiveNetworkCapture(tabId) {
  return networkCaptures.has(tabId);
}
function clearFrameTargetsForTab(tabId) {
  for (const [key, targetId] of [...frameTargets.entries()]) {
    if (!key.startsWith(`${tabId}:`)) continue;
    frameTargets.delete(key);
    frameTargetKeys.delete(targetId);
    chrome.debugger.detach({ targetId }).catch(() => {
    });
  }
}
function getDialogState(tabId) {
  const state = openDialogs.get(tabId);
  if (!state) return null;
  return {
    type: state.type,
    message: state.message,
    url: state.url,
    openedAt: state.openedAt
  };
}
async function handleJavaScriptDialog(tabId, dialogAction = "status", promptText, aggressiveRetry = false, timeoutMs = CDP_COMMAND_TIMEOUT_MS) {
  await ensureAttached(tabId, aggressiveRetry);
  const current = openDialogs.get(tabId);
  const snapshot = current ? { type: current.type, message: current.message, url: current.url, openedAt: current.openedAt } : null;
  if (dialogAction === "status") {
    return { open: snapshot !== null, dialog: snapshot };
  }
  if (dialogAction !== "accept" && dialogAction !== "dismiss") {
    throw new CommandFailure("invalid_dialog_action", 'Expected dialogAction "status", "accept", or "dismiss".');
  }
  const accept = dialogAction === "accept";
  const params = {
    accept,
    ...accept && promptText !== void 0 ? { promptText } : {}
  };
  const target = current?.targetId ? { targetId: current.targetId } : { tabId };
  try {
    await sendDebuggerCommand(target, "Page.handleJavaScriptDialog", params, timeoutMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/No dialog is showing/i.test(msg)) {
      openDialogs.delete(tabId);
      if (attached.get(tabId)?.signal.aborted) attached.set(tabId, new AbortController());
      throw new CommandFailure(
        "no_dialog_open",
        `No JavaScript dialog is open on tab ${tabId}.`,
        "Check dialog status with browser dialog status before accepting or dismissing."
      );
    }
    throw err;
  }
  openDialogs.delete(tabId);
  if (attached.get(tabId)?.signal.aborted) attached.set(tabId, new AbortController());
  return {
    open: false,
    handled: dialogAction,
    dialog: snapshot
  };
}
function readConsoleMessages(tabId, opts = {}) {
  const entries = consoleBuffers.get(tabId) ?? [];
  const level = opts.level?.trim().toLowerCase();
  const filtered = !level ? entries.map((e) => ({ ...e })) : entries.filter((e) => {
    const t = e.type.toLowerCase();
    if (level === "error") return t === "error" || t === "exception" || t === "assert";
    if (level === "warn" || level === "warning") return t === "warn" || t === "warning";
    return t === level;
  }).map((e) => ({ ...e }));
  if (opts.clear) {
    consoleBuffers.delete(tabId);
  }
  return filtered;
}
async function detach(tabId) {
  clearFrameTargetsForTab(tabId);
  openDialogs.delete(tabId);
  consoleBuffers.delete(tabId);
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  networkCaptures.delete(tabId);
  tabFrameContexts.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
  }
}
function registerListeners() {
  chrome.tabs.onRemoved.addListener((tabId) => {
    attached.delete(tabId);
    openDialogs.delete(tabId);
    consoleBuffers.delete(tabId);
    networkCaptures.delete(tabId);
    tabFrameContexts.delete(tabId);
    clearFrameTargetsForTab(tabId);
  });
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId) {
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
  chrome.tabs.onUpdated.addListener(async (tabId, info) => {
    if (info.url && !isDebuggableUrl$1(info.url)) {
      await detach(tabId);
    }
  });
  chrome.debugger.onEvent.addListener(async (source, method, params) => {
    const tabId = resolveTabIdFromDebuggee(source);
    if (!tabId) return;
    const eventParams = params;
    if (method === "Page.javascriptDialogOpening") {
      openDialogs.set(tabId, {
        type: typeof eventParams?.type === "string" && eventParams.type ? eventParams.type : "alert",
        message: typeof eventParams?.message === "string" ? eventParams.message : "",
        url: typeof eventParams?.url === "string" ? eventParams.url : "",
        openedAt: Date.now(),
        ...typeof source.targetId === "string" ? { targetId: source.targetId } : {}
      });
      attached.get(tabId)?.abort();
      return;
    }
    if (method === "Page.javascriptDialogClosed") {
      openDialogs.delete(tabId);
      if (attached.get(tabId)?.signal.aborted) attached.set(tabId, new AbortController());
      return;
    }
    if (method === "Runtime.consoleAPICalled") {
      const type = typeof eventParams?.type === "string" && eventParams.type ? eventParams.type : "log";
      const args = Array.isArray(eventParams?.args) ? eventParams.args : [];
      const text = args.map((arg) => formatRemoteObject(arg)).join(" ");
      const topFrame = eventParams?.stackTrace?.callFrames?.[0];
      pushConsoleMessage(tabId, {
        type,
        text,
        timestamp: normalizeCdpTimestamp(eventParams?.timestamp),
        ...typeof topFrame?.url === "string" && topFrame.url ? { url: topFrame.url } : {},
        ...typeof topFrame?.lineNumber === "number" ? { lineNumber: topFrame.lineNumber } : {}
      });
      return;
    }
    if (method === "Runtime.exceptionThrown") {
      const details = eventParams?.exceptionDetails;
      const topFrame = details?.stackTrace?.callFrames?.[0];
      const text = typeof details?.exception?.description === "string" && details.exception.description || (details?.exception?.value !== void 0 ? String(details.exception.value) : "") || typeof details?.text === "string" && details.text || "Uncaught exception";
      const url = typeof details?.url === "string" && details.url || typeof topFrame?.url === "string" && topFrame.url || void 0;
      const lineNumber = typeof details?.lineNumber === "number" ? details.lineNumber : typeof topFrame?.lineNumber === "number" ? topFrame.lineNumber : void 0;
      pushConsoleMessage(tabId, {
        type: "exception",
        text,
        timestamp: normalizeCdpTimestamp(eventParams?.timestamp),
        ...url ? { url } : {},
        ...lineNumber !== void 0 ? { lineNumber } : {}
      });
      return;
    }
    const state = networkCaptures.get(tabId);
    if (!state) return;
    if (method === "Network.requestWillBeSent") {
      const requestId = String(eventParams?.requestId || "");
      const request = eventParams?.request;
      const entry = getOrCreateNetworkCaptureEntry(tabId, requestId, {
        url: request?.url,
        method: request?.method,
        requestHeaders: normalizeHeaders(request?.headers)
      });
      if (!entry) return;
      if (!eventParams?.redirectResponse) {
        entry.requestBodyKind = request?.hasPostData ? "string" : "empty";
        {
          const raw = String(request?.postData || "");
          const fullSize = raw.length;
          const truncated = fullSize > CDP_REQUEST_BODY_CAPTURE_LIMIT;
          entry.requestBodyPreview = truncated ? raw.slice(0, CDP_REQUEST_BODY_CAPTURE_LIMIT) : raw;
          entry.requestBodyFullSize = fullSize;
          entry.requestBodyTruncated = truncated;
        }
        entry.requestBodyPending = true;
        try {
          const postData = await sendDebuggerCommand({ tabId }, "Network.getRequestPostData", { requestId });
          if (postData?.postData) {
            const raw = postData.postData;
            const fullSize = raw.length;
            const truncated = fullSize > CDP_REQUEST_BODY_CAPTURE_LIMIT;
            entry.requestBodyKind = "string";
            entry.requestBodyPreview = truncated ? raw.slice(0, CDP_REQUEST_BODY_CAPTURE_LIMIT) : raw;
            entry.requestBodyFullSize = fullSize;
            entry.requestBodyTruncated = truncated;
          }
        } catch {
        } finally {
          entry.requestBodyPending = false;
          if (entry.responseFinished) entry.captureComplete = true;
        }
      }
      return;
    }
    if (method === "Network.responseReceived") {
      const requestId = String(eventParams?.requestId || "");
      const response = eventParams?.response;
      const stateEntryIndex = state.requestToIndex.get(requestId);
      if (stateEntryIndex === void 0) return;
      const entry = state.entries[stateEntryIndex];
      if (!entry) return;
      entry.responseStatus = response?.status;
      entry.responseContentType = response?.mimeType || "";
      entry.responseHeaders = normalizeHeaders(response?.headers);
      return;
    }
    if (method === "Network.loadingFinished") {
      const requestId = String(eventParams?.requestId || "");
      const stateEntryIndex = state.requestToIndex.get(requestId);
      if (stateEntryIndex === void 0) return;
      const entry = state.entries[stateEntryIndex];
      if (!entry) return;
      try {
        const body = await sendDebuggerCommand({ tabId }, "Network.getResponseBody", { requestId });
        if (typeof body?.body === "string") {
          const fullSize = body.body.length;
          const truncated = fullSize > CDP_RESPONSE_BODY_CAPTURE_LIMIT;
          const stored = truncated ? body.body.slice(0, CDP_RESPONSE_BODY_CAPTURE_LIMIT) : body.body;
          entry.responsePreview = body.base64Encoded ? `base64:${stored}` : stored;
          entry.responseBodyFullSize = fullSize;
          entry.responseBodyTruncated = truncated;
        }
      } catch {
      } finally {
        entry.responseFinished = true;
        if (!entry.requestBodyPending) entry.captureComplete = true;
      }
      return;
    }
    if (method === "Network.loadingFailed") {
      const requestId = String(eventParams?.requestId || "");
      const stateEntryIndex = state.requestToIndex.get(requestId);
      if (stateEntryIndex === void 0) return;
      const entry = state.entries[stateEntryIndex];
      if (entry) {
        entry.responseFinished = true;
        if (!entry.requestBodyPending) entry.captureComplete = true;
      }
    }
  });
}

const targetToTab = /* @__PURE__ */ new Map();
const tabToTarget = /* @__PURE__ */ new Map();
async function resolveTargetId(tabId) {
  const cached = tabToTarget.get(tabId);
  if (cached) return cached;
  await refreshMappings();
  const result = tabToTarget.get(tabId);
  if (!result) throw new Error(`No targetId for tab ${tabId} — page may have been closed`);
  return result;
}
async function resolveTabId$1(targetId) {
  const cached = targetToTab.get(targetId);
  if (cached !== void 0) return cached;
  await refreshMappings();
  const result = targetToTab.get(targetId);
  if (result === void 0) throw new Error(`Page not found: ${targetId} — stale page identity`);
  return result;
}
function evictTab(tabId) {
  const targetId = tabToTarget.get(tabId);
  if (targetId) targetToTab.delete(targetId);
  tabToTarget.delete(tabId);
}
async function refreshMappings() {
  const targets = await chrome.debugger.getTargets();
  targetToTab.clear();
  tabToTarget.clear();
  for (const t of targets) {
    if (t.type === "page" && t.tabId !== void 0) {
      targetToTab.set(t.id, t.tabId);
      tabToTarget.set(t.tabId, t.id);
    }
  }
}

const JOURNAL_KEY = "opencli_command_journal_v1";
const JOURNAL_MAX_ENTRIES = 64;
const JOURNAL_RESULT_MAX_BYTES = 64 * 1024;
let cache = null;
let writeQueue = Promise.resolve();
const inFlight = /* @__PURE__ */ new Map();
async function load() {
  if (cache) return cache;
  try {
    const stored = await chrome.storage.session.get(JOURNAL_KEY);
    cache = stored?.[JOURNAL_KEY] ?? {};
  } catch {
    cache = {};
  }
  return cache;
}
function persist() {
  const snapshot = cache;
  if (!snapshot) return;
  writeQueue = writeQueue.then(async () => {
    try {
      await chrome.storage.session.set({ [JOURNAL_KEY]: snapshot });
    } catch {
    }
  });
}
function trim(journal) {
  const ids = Object.keys(journal);
  if (ids.length <= JOURNAL_MAX_ENTRIES) return;
  ids.sort((a, b) => journal[a].ts - journal[b].ts);
  for (const id of ids.slice(0, ids.length - JOURNAL_MAX_ENTRIES)) delete journal[id];
}
function resultByteLength(result) {
  try {
    return JSON.stringify(result).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
const UNKNOWN_OUTCOME_HINT = "Inspect the browser/session state before retrying. Do not blindly re-run write commands such as navigate, click, type, or eval.";
async function executeWithJournal(cmd, execute) {
  const id = cmd.id;
  if (!id) return execute(cmd);
  const running = inFlight.get(id);
  if (running) return running;
  const run = (async () => {
    const journal = await load();
    const entry = journal[id];
    if (entry?.status === "done") {
      if (entry.result) return entry.result;
      return {
        id,
        ok: false,
        errorCode: "result_evicted",
        error: "Command already executed, but its result was too large to record for replay.",
        errorHint: UNKNOWN_OUTCOME_HINT
      };
    }
    if (entry?.status === "started") {
      return {
        id,
        ok: false,
        errorCode: "command_lost",
        error: "Command was interrupted mid-execution (extension or browser restarted); it may or may not have applied.",
        errorHint: UNKNOWN_OUTCOME_HINT
      };
    }
    journal[id] = { status: "started", ts: Date.now() };
    trim(journal);
    persist();
    let result;
    try {
      result = await execute(cmd);
    } catch (err) {
      result = { id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    journal[id] = resultByteLength(result) <= JOURNAL_RESULT_MAX_BYTES ? { status: "done", ts: Date.now(), result } : { status: "done", ts: Date.now() };
    persist();
    return result;
  })();
  inFlight.set(id, run);
  try {
    return await run;
  } finally {
    inFlight.delete(id);
  }
}

function hasLocatorCriteria(locator) {
  if (!locator) return false;
  if (Array.isArray(locator.chain) && locator.chain.length > 0) return true;
  return Boolean(
    locator.css || locator.role || locator.name || locator.nameRegex || locator.label || locator.text || locator.textRegex || locator.testid || locator.placeholder || locator.alt || locator.title || locator.ref || locator.hasText || locator.hasNotText
  );
}
function locatorWaitExpression(locator, timeoutMs, forClickOrOpts = true) {
  const timeout = Math.max(200, Math.min(timeoutMs, 12e4));
  const opts = typeof forClickOrOpts === "boolean" ? { forClick: forClickOrOpts, state: "visible", checkStability: forClickOrOpts, hitTest: forClickOrOpts } : forClickOrOpts;
  const waitState = opts.state ?? "visible";
  const forClick = opts.forClick === true;
  const hitTest = opts.hitTest ?? forClick;
  const checkStability = opts.checkStability ?? forClick;
  const spec = JSON.stringify({
    css: locator.css ?? "",
    role: locator.role ?? "",
    name: locator.name ?? "",
    label: locator.label ?? "",
    text: locator.text ?? "",
    testid: locator.testid ?? "",
    placeholder: locator.placeholder ?? "",
    alt: locator.alt ?? "",
    title: locator.title ?? "",
    exact: typeof locator.exact === "boolean" ? locator.exact : null,
    nth: typeof locator.nth === "number" && Number.isFinite(locator.nth) ? Math.trunc(locator.nth) : null,
    ref: locator.ref ?? "",
    hasText: locator.hasText ?? "",
    hasNotText: locator.hasNotText ?? "",
    nameRegex: locator.nameRegex ?? null,
    textRegex: locator.textRegex ?? null,
    chain: Array.isArray(locator.chain) ? locator.chain : []
  });
  return `
    (async () => {
      const SPEC = ${spec};
      const WAIT_STATE = ${JSON.stringify(waitState)};
      const FOR_CLICK = ${forClick};
      const HIT_TEST = ${hitTest};
      const CHECK_STABILITY = ${checkStability};
      const deadline = Date.now() + ${timeout};
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const nextFrame = () => new Promise((resolve) => {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => resolve());
        } else {
          setTimeout(resolve, 16);
        }
      });

      function collapseWs(value) {
        return String(value || '').replace(/\\s+/g, ' ').trim();
      }
      function normalize(value) {
        return collapseWs(value).toLowerCase();
      }
      function matchValue(actual, expected, exact, regexSpec) {
        const raw = String(actual || '');
        const collapsed = collapseWs(raw);
        if (regexSpec && typeof regexSpec.source === 'string') {
          try {
            const re = new RegExp(regexSpec.source, typeof regexSpec.flags === 'string' ? regexSpec.flags : '');
            return re.test(collapsed) || re.test(raw);
          } catch (e) {
            return false;
          }
        }
        const needle = collapseWs(expected);
        if (!needle) return true;
        if (exact) return collapsed === needle;
        return collapsed.toLowerCase().includes(needle.toLowerCase());
      }

      function getParentOrHost(node) {
        if (!node) return null;
        if (node.parentElement) return node.parentElement;
        const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
        return root && root.host ? root.host : null;
      }

      function deepContains(container, target) {
        if (!container || !target) return false;
        if (container === target) return true;
        if (typeof container.contains === 'function' && container.contains(target)) return true;
        let cur = target;
        const seen = new Set();
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          if (cur === container) return true;
          cur = cur.parentNode || (cur.host ? cur.host : null);
        }
        return false;
      }

      function deepElementFromPoint(doc, x, y) {
        if (!doc || typeof doc.elementFromPoint !== 'function') return null;
        let hit = doc.elementFromPoint(x, y);
        const seen = new Set();
        while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function' && !seen.has(hit)) {
          seen.add(hit);
          const inner = hit.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        return hit;
      }

      function isHitOnTarget(el, hit) {
        if (!hit || !el) return false;
        if (deepContains(el, hit)) return true;
        if (hit.tagName && hit.tagName.toLowerCase() === 'label' && (hit.control === el || deepContains(hit, el))) {
          return true;
        }
        return false;
      }

      function walkElementsDeep(root, includeRoot = false) {
        const out = [];
        const seen = new Set();
        function visit(node) {
          if (!node || seen.has(node)) return;
          seen.add(node);
          if (node.nodeType === 1) {
            if (includeRoot || node !== root) out.push(node);
            if (node.shadowRoot) visit(node.shadowRoot);
          }
          const children = node.children || node.childNodes;
          if (children) {
            for (let i = 0; i < children.length; i++) {
              const child = children[i];
              if (child && (child.nodeType === 1 || child.nodeType === 11)) visit(child);
            }
          }
        }
        visit(root);
        return out;
      }

      function queryCssDeep(root, selector) {
        const results = [];
        const seen = new Set();
        function search(scope) {
          if (!scope) return;
          if (typeof scope.querySelectorAll === 'function') {
            const matched = scope.querySelectorAll(selector);
            for (let i = 0; i < matched.length; i++) {
              const node = matched[i];
              if (!seen.has(node)) {
                seen.add(node);
                results.push(node);
              }
            }
          }
          const nodes = scope.children ? Array.from(scope.children) : [];
          const stack = nodes.slice();
          while (stack.length > 0) {
            const cur = stack.shift();
            if (!cur) continue;
            if (cur.shadowRoot) search(cur.shadowRoot);
            if (cur.children && cur.children.length > 0) {
              for (let i = 0; i < cur.children.length; i++) stack.push(cur.children[i]);
            }
          }
        }
        if (root && root.nodeType === 1 && root.shadowRoot) {
          search(root.shadowRoot);
        }
        search(root);
        return results;
      }

      function isHiddenByStyleOrAttr(el) {
        let cur = el;
        const seen = new Set();
        while (cur && cur.nodeType === 1 && !seen.has(cur)) {
          seen.add(cur);
          if (cur.hasAttribute && cur.hasAttribute('hidden')) return true;
          try {
            const win = (cur.ownerDocument && cur.ownerDocument.defaultView) || window;
            const style = win.getComputedStyle(cur);
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
              return true;
            }
          } catch (_) {}
          cur = getParentOrHost(cur);
        }
        return false;
      }

      function isInertOrModalBlocked(el) {
        let cur = el;
        const seen = new Set();
        while (cur && cur.nodeType === 1 && !seen.has(cur)) {
          seen.add(cur);
          if (cur.hasAttribute && cur.hasAttribute('inert')) return true;
          cur = getParentOrHost(cur);
        }
        try {
          const doc = el.ownerDocument || document;
          const modals = doc.querySelectorAll('dialog:modal');
          if (modals.length > 0) {
            const topModal = modals[modals.length - 1];
            if (!deepContains(topModal, el)) return true;
          }
        } catch (_) {}
        return false;
      }

      function isDisabledOrInert(el) {
        if (isInertOrModalBlocked(el)) return true;
        let cur = el;
        const seen = new Set();
        while (cur && cur.nodeType === 1 && !seen.has(cur)) {
          seen.add(cur);
          if (typeof cur.matches === 'function') {
            try { if (cur.matches(':disabled')) return true; } catch (_) {}
          }
          if (cur.getAttribute && cur.getAttribute('aria-disabled') === 'true') return true;
          cur = getParentOrHost(cur);
        }
        return false;
      }

      function isVisibleBox(el) {
        if (!el || !el.isConnected) return false;
        const tag = el.tagName ? el.tagName.toLowerCase() : '';
        if (tag === 'option') {
          const select = el.closest && el.closest('select');
          return select ? isVisibleBox(select) : false;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        if (isHiddenByStyleOrAttr(el)) return false;
        if (isInertOrModalBlocked(el)) return false;
        return true;
      }

      function visibleTextContent(root, includeHidden, skipNode) {
        const chunks = [];
        const skippedTags = new Set(['script', 'style', 'noscript', 'template']);
        function walk(node) {
          if (!node || node === skipNode) return;
          if (node.nodeType === 3) {
            chunks.push(node.nodeValue || '');
            return;
          }
          if (node.nodeType !== 1 && node.nodeType !== 11) return;
          if (node.nodeType === 1) {
            const tag = node.tagName.toLowerCase();
            if (skippedTags.has(tag)) return;
            if (!includeHidden) {
              if (node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('hidden')) return;
              try {
                const win = (node.ownerDocument && node.ownerDocument.defaultView) || window;
                const style = win.getComputedStyle(node);
                if (style.display === 'none' || style.visibility === 'hidden') return;
              } catch (_) {}
            }
            if (tag === 'img' || tag === 'area') {
              const alt = node.getAttribute('alt');
              if (alt) chunks.push(' ' + alt + ' ');
              return;
            }
            if (tag === 'slot' && typeof node.assignedNodes === 'function') {
              const assigned = node.assignedNodes({ flatten: true });
              if (assigned.length > 0) {
                for (let i = 0; i < assigned.length; i++) walk(assigned[i]);
                return;
              }
            }
            if (node.shadowRoot) {
              walk(node.shadowRoot);
              return;
            }
          }
          const kids = node.childNodes;
          for (let i = 0; i < kids.length; i++) walk(kids[i]);
        }
        walk(root);
        return collapseWs(chunks.join(''));
      }

      function nativeRole(el) {
        if (!el || el.nodeType !== 1) return '';
        const explicitRaw = (el.getAttribute('role') || '').trim();
        if (explicitRaw) return explicitRaw.split(/\\s+/)[0].toLowerCase();
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (tag === 'button') return 'button';
        if ((tag === 'a' || tag === 'area') && el.hasAttribute('href')) return 'link';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'select') {
          const size = Number(el.getAttribute('size') || 0);
          return el.hasAttribute('multiple') || size > 1 ? 'listbox' : 'combobox';
        }
        if (tag === 'option') return 'option';
        if (tag === 'input') {
          if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
          if (type === 'checkbox') return 'checkbox';
          if (type === 'radio') return 'radio';
          if (type === 'search') return el.hasAttribute('list') ? 'combobox' : 'searchbox';
          if (type === 'range') return 'slider';
          if (type === 'number') return 'spinbutton';
          if (type === 'hidden') return '';
          return el.hasAttribute('list') ? 'combobox' : 'textbox';
        }
        if (/^h[1-6]$/.test(tag)) return 'heading';
        if (tag === 'img') {
          return el.getAttribute('alt') === '' && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')
            ? 'presentation'
            : 'img';
        }
        if (tag === 'nav') return 'navigation';
        if (tag === 'main') return 'main';
        if (tag === 'header') {
          return el.closest && el.closest('article, aside, main, nav, section') ? '' : 'banner';
        }
        if (tag === 'footer') {
          return el.closest && el.closest('article, aside, main, nav, section') ? '' : 'contentinfo';
        }
        if (tag === 'aside') return 'complementary';
        if (tag === 'dialog') return 'dialog';
        if (tag === 'summary') return 'button';
        if (tag === 'details') return 'group';
        if (tag === 'ul' || tag === 'ol' || tag === 'menu') return 'list';
        if (tag === 'li') return 'listitem';
        if (tag === 'table') return 'table';
        if (tag === 'tr') return 'row';
        if (tag === 'th') return el.getAttribute('scope') === 'row' ? 'rowheader' : 'columnheader';
        if (tag === 'td') return 'cell';
        if (tag === 'progress') return 'progressbar';
        if (tag === 'meter') return 'meter';
        if (tag === 'article') return 'article';
        if (tag === 'section') {
          return (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) ? 'region' : '';
        }
        if (tag === 'form') {
          return (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.getAttribute('name')) ? 'form' : '';
        }
        const ce = el.getAttribute('contenteditable');
        if (el.isContentEditable || (ce !== null && ce.toLowerCase() !== 'false')) return 'textbox';
        return '';
      }

      function findByIdInScope(el, id) {
        if (!id) return null;
        const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
        if (root && typeof root.getElementById === 'function') {
          const found = root.getElementById(id);
          if (found) return found;
        }
        if (root && typeof root.querySelector === 'function') {
          try {
            const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/([ #;?%&,.+*~':"!^$[\\]()=>|/@])/g, '\\\\$1');
            const found = root.querySelector('#' + esc);
            if (found) return found;
          } catch (_) {}
        }
        const doc = el.ownerDocument || document;
        return doc.getElementById ? doc.getElementById(id) : null;
      }

      function associatedLabelText(el) {
        const parts = [];
        const seenLabels = new Set();
        if (el.labels && el.labels.length > 0) {
          for (let i = 0; i < el.labels.length; i++) {
            const lbl = el.labels[i];
            if (lbl && !seenLabels.has(lbl)) {
              seenLabels.add(lbl);
              const t = visibleTextContent(lbl, false, el);
              if (t) parts.push(t);
            }
          }
        }
        if (el.id) {
          try {
            const root = (typeof el.getRootNode === 'function' ? el.getRootNode() : null) || el.ownerDocument || document;
            const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(el.id) : el.id;
            if (typeof root.querySelectorAll === 'function') {
              const labels = root.querySelectorAll('label[for="' + esc + '"]');
              for (let i = 0; i < labels.length; i++) {
                if (!seenLabels.has(labels[i])) {
                  seenLabels.add(labels[i]);
                  const t = visibleTextContent(labels[i], false, el);
                  if (t) parts.push(t);
                }
              }
            }
          } catch (_) {}
        }
        const parentLabel = el.closest && el.closest('label');
        if (parentLabel && !seenLabels.has(parentLabel)) {
          seenLabels.add(parentLabel);
          const t = visibleTextContent(parentLabel, false, el);
          if (t) parts.push(t);
        }
        return collapseWs(parts.join(' '));
      }

      function labelQueryText(el) {
        const assoc = associatedLabelText(el);
        if (assoc) return assoc;
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const ids = labelledBy.trim().split(/\\s+/);
          const chunks = [];
          for (let i = 0; i < ids.length; i++) {
            const refEl = findByIdInScope(el, ids[i]);
            if (refEl) {
              const t = collapseWs(refEl.getAttribute('aria-label') || visibleTextContent(refEl, true));
              if (t) chunks.push(t);
            }
          }
          const joined = collapseWs(chunks.join(' '));
          if (joined) return joined;
        }
        const tag = el.tagName ? el.tagName.toLowerCase() : '';
        const role = nativeRole(el);
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'listbox' || role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'spinbutton' || role === 'slider') {
          const aria = collapseWs(el.getAttribute('aria-label'));
          if (aria) return aria;
        }
        return '';
      }

      // W3C ACCNAME 1.2 strict precedence:
      // 1. aria-labelledby -> 2. aria-label -> 3. <label> -> 4. alt ->
      // 5. button value / placeholder / caption / legend -> 6. visible textContent -> 7. title
      function accessibleName(el, visited = new Set()) {
        if (!el || el.nodeType !== 1 || visited.has(el)) return '';
        visited.add(el);

        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const ids = labelledBy.trim().split(/\\s+/);
          const parts = [];
          for (let i = 0; i < ids.length; i++) {
            const refEl = findByIdInScope(el, ids[i]);
            if (refEl && !visited.has(refEl)) {
              const aria = collapseWs(refEl.getAttribute('aria-label'));
              const txt = aria || visibleTextContent(refEl, true);
              if (txt) parts.push(txt);
            }
          }
          const joined = collapseWs(parts.join(' '));
          if (joined) return joined;
        }

        const ariaLabel = collapseWs(el.getAttribute('aria-label'));
        if (ariaLabel) return ariaLabel;

        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();

        const isLabelableControl =
          (tag === 'input' && type !== 'hidden' && type !== 'button' && type !== 'submit' && type !== 'reset' && type !== 'image')
          || tag === 'textarea'
          || tag === 'select'
          || tag === 'progress'
          || tag === 'meter'
          || tag === 'output';
        if (isLabelableControl) {
          const lbl = associatedLabelText(el);
          if (lbl) return lbl;
        }

        if (tag === 'img' || tag === 'area' || (tag === 'input' && type === 'image')) {
          const alt = collapseWs(el.getAttribute('alt'));
          if (alt) return alt;
          if (tag === 'input' && type === 'image') {
            const v = collapseWs(el.getAttribute('value'));
            if (v) return v;
            return 'Submit';
          }
        }

        if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset')) {
          const val = collapseWs(el.getAttribute('value'));
          if (val) return val;
          if (type === 'submit') return 'Submit';
          if (type === 'reset') return 'Reset';
        }

        if (tag === 'input' || tag === 'textarea') {
          const ph = collapseWs(el.getAttribute('placeholder') || el.getAttribute('aria-placeholder'));
          if (ph) return ph;
        }

        if (tag === 'table') {
          const cap = el.querySelector && el.querySelector(':scope > caption');
          if (cap) {
            const ct = visibleTextContent(cap, false);
            if (ct) return ct;
          }
        }
        if (tag === 'fieldset') {
          const leg = el.querySelector && el.querySelector(':scope > legend');
          if (leg) {
            const lt = visibleTextContent(leg, false);
            if (lt) return lt;
          }
        }

        const noNameFromContentTags = new Set(['input', 'textarea', 'select', 'datalist', 'progress', 'meter']);
        if (!noNameFromContentTags.has(tag)) {
          const content = visibleTextContent(el, false);
          if (content) return content;
        }

        const title = collapseWs(el.getAttribute('title'));
        if (title) return title;

        if (tag === 'button') {
          const lbl = associatedLabelText(el);
          if (lbl) return lbl;
        }

        return '';
      }

      function normalizeRefKey(raw) {
        const s = String(raw || '').trim();
        if (!s) return '';
        const m = s.match(/^(?:\\[(?:ref=|aria-ref=|@)?|(?:ref=|aria-ref=|@))?(?:e|ax)?(\\d+)\\]?$/i);
        return m ? m[1] : s;
      }

      function resolveRefCandidates(refRaw, roots) {
        const identity = window.__opencli_ref_identity || {};
        const normKey = normalizeRefKey(refRaw);
        const record = identity[refRaw] || identity[normKey] || identity['e' + normKey] || identity['ax' + normKey];
        let el = record && record.element && typeof record.element.deref === 'function' ? record.element.deref() : null;
        let matchLevel = 'exact';
        if (el && !el.isConnected) el = null;

        if (el && record) {
          const tag = el.tagName.toLowerCase();
          const testId = el.getAttribute('data-testid') || el.getAttribute('data-test') || '';
          if (record.tag && record.tag !== tag) el = null;
          else if (record.id && el.id !== record.id) el = null;
          else if (record.testId && testId !== record.testId) el = null;
          else if ((record.role && (el.getAttribute('role') || '') !== record.role)
            || (record.ariaLabel && (el.getAttribute('aria-label') || '') !== record.ariaLabel)) {
            matchLevel = (record.id || record.testId) ? 'stable' : 'exact';
          }
        }

        if (!el && record && (record.id || record.testId || record.ariaLabel)) {
          const all = walkElementsDeep(document, false);
          let recovered = null;
          for (let i = 0; i < all.length; i++) {
            const node = all[i];
            if (record.tag && node.tagName.toLowerCase() !== record.tag) continue;
            if (record.id && node.id !== record.id) continue;
            if (record.testId && (node.getAttribute('data-testid') || node.getAttribute('data-test') || '') !== record.testId) continue;
            if (!record.id && !record.testId && (node.getAttribute('aria-label') || '') !== record.ariaLabel) continue;
            if (recovered) { recovered = null; break; }
            recovered = node;
          }
          if (recovered) {
            el = recovered;
            matchLevel = 'reidentified';
            if (typeof WeakRef === 'function') {
              record.element = new WeakRef(recovered);
            }
          }
        }

        if (!el) {
          return {
            error: {
              code: record ? 'stale_ref' : 'not_found',
              message: record
                ? 'ref=' + refRaw + ' no longer identifies the original <' + (record.tag || 'element') + '> element.'
                : 'ref=' + refRaw + ' not found in DOM.',
              hint: 'Re-run opencli browser state to refresh page references.',
            },
          };
        }
        const inRoots = roots.some((r) => r === document || deepContains(r, el));
        return { elements: inRoots ? [el] : [], matchLevel };
      }

      function hasStepQuery(step) {
        return Boolean(
          step.css || step.role || step.name || step.nameRegex || step.label
          || step.text || step.textRegex || step.testid || step.placeholder
          || step.alt || step.title || step.ref
        );
      }

      function buildSteps() {
        const topHasCriteria = hasStepQuery(SPEC) || Boolean(SPEC.hasText || SPEC.hasNotText);
        const chainSteps = Array.isArray(SPEC.chain) ? SPEC.chain : [];
        if (chainSteps.length === 0) {
          return [SPEC];
        }
        if (topHasCriteria) {
          const first = { ...SPEC, chain: [] };
          return [first, ...chainSteps];
        }
        const steps = chainSteps.map((s) => ({ ...s }));
        if (SPEC.nth !== null && SPEC.nth !== undefined && steps.length > 0 && steps[steps.length - 1].nth === undefined) {
          steps[steps.length - 1].nth = SPEC.nth;
        }
        return steps;
      }

      function evaluateStep(step, currentRoots, isFirstStep) {
        const exact = step.exact === true;
        if (step.ref) {
          const refRes = resolveRefCandidates(step.ref, currentRoots);
          if (refRes.error) return refRes;
          let list = refRes.elements;
          if (step.hasText) list = list.filter((el) => matchValue(visibleTextContent(el, true) || el.textContent, step.hasText, false, null));
          if (step.hasNotText) list = list.filter((el) => !matchValue(visibleTextContent(el, true) || el.textContent, step.hasNotText, false, null));
          return { elements: list, matchLevel: refRes.matchLevel };
        }

        // Filter-only step in a chain (.filter({ hasText, hasNotText }) or .nth(n))
        if (!isFirstStep && !hasStepQuery(step)) {
          let list = currentRoots.filter((r) => r && r.nodeType === 1);
          if (step.hasText) list = list.filter((el) => matchValue(visibleTextContent(el, true) || el.textContent, step.hasText, false, null));
          if (step.hasNotText) list = list.filter((el) => !matchValue(visibleTextContent(el, true) || el.textContent, step.hasNotText, false, null));
          return { elements: list, matchLevel: 'exact' };
        }

        let pool = [];
        const seen = new Set();
        if (step.css) {
          try {
            for (let i = 0; i < currentRoots.length; i++) {
              const found = queryCssDeep(currentRoots[i], step.css);
              for (let j = 0; j < found.length; j++) {
                if (!seen.has(found[j])) {
                  seen.add(found[j]);
                  pool.push(found[j]);
                }
              }
            }
          } catch (e) {
            return { error: { code: 'invalid_selector', message: String((e && e.message) || e) } };
          }
        } else {
          for (let i = 0; i < currentRoots.length; i++) {
            const found = walkElementsDeep(currentRoots[i], false);
            for (let j = 0; j < found.length; j++) {
              if (!seen.has(found[j])) {
                seen.add(found[j]);
                pool.push(found[j]);
              }
            }
          }
        }

        let matched = pool.filter((el) => {
          if (step.role && normalize(nativeRole(el)) !== normalize(step.role)) return false;
          if ((step.name || step.nameRegex) && !matchValue(accessibleName(el), step.name || '', exact, step.nameRegex)) return false;
          if (step.label && !matchValue(labelQueryText(el), step.label, exact, null)) return false;
          if (step.placeholder) {
            const ph = el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || '';
            if (!matchValue(ph, step.placeholder, exact, null)) return false;
          }
          if (step.alt) {
            const tag = el.tagName.toLowerCase();
            if (tag !== 'img' && tag !== 'area' && !(tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'image')) {
              return false;
            }
            const alt = el.getAttribute('alt') || '';
            if (!matchValue(alt, step.alt, exact, null)) return false;
          }
          if (step.title) {
            const t = el.getAttribute('title') || '';
            if (!matchValue(t, step.title, exact, null)) return false;
          }
          if (step.testid) {
            const id = (el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('test-id') || '').trim();
            if (!id) return false;
            if (step.exact === false ? !matchValue(id, step.testid, false, null) : id !== String(step.testid).trim()) return false;
          }
          if (step.text || step.textRegex) {
            const txt = visibleTextContent(el, false) || collapseWs(el.textContent);
            if (!matchValue(txt, step.text || '', exact, step.textRegex)) return false;
          }
          if (step.hasText) {
            const fullTxt = visibleTextContent(el, false) || collapseWs(el.textContent);
            if (!matchValue(fullTxt, step.hasText, false, null)) return false;
          }
          if (step.hasNotText) {
            const fullTxt = visibleTextContent(el, false) || collapseWs(el.textContent);
            if (matchValue(fullTxt, step.hasNotText, false, null)) return false;
          }
          return true;
        });

        // Prefer innermost matching element when querying text without role/css
        if ((step.text || step.textRegex) && !step.role && !step.css && !step.testid && !step.label && !step.placeholder && !step.alt && !step.title) {
          matched = matched.filter((el) => !matched.some((other) => other !== el && deepContains(el, other)));
        }

        return { elements: matched, matchLevel: 'exact' };
      }

      function applyStepNth(elements, nthVal) {
        if (nthVal === null || nthVal === undefined) return { elements, outOfRange: false };
        const n = Number(nthVal);
        if (!Number.isFinite(n)) return { elements, outOfRange: false };
        const idx = n < 0 ? elements.length + Math.trunc(n) : Math.trunc(n);
        if (idx < 0 || idx >= elements.length) return { elements: [], outOfRange: true };
        return { elements: [elements[idx]], outOfRange: false };
      }

      function formatCandidateSummary(el, indexInAll) {
        const role = nativeRole(el) || el.tagName.toLowerCase();
        const name = accessibleName(el).slice(0, 50);
        const prefix = typeof indexInAll === 'number' ? '--nth ' + indexInAll + ': ' : '';
        return prefix + role + (name ? ' "' + name + '"' : '');
      }

      function computeTopViewportRect(el) {
        const r = el.getBoundingClientRect();
        let offsetX = 0;
        let offsetY = 0;
        // Add cumulative same-origin iframe offsets if el lives inside a nested document
        let doc = el.ownerDocument;
        const guard = new Set();
        while (doc && doc !== document && doc.defaultView && doc.defaultView.frameElement && !guard.has(doc)) {
          guard.add(doc);
          const frameEl = doc.defaultView.frameElement;
          const fr = frameEl.getBoundingClientRect();
          offsetX += fr.left + (frameEl.clientLeft || 0);
          offsetY += fr.top + (frameEl.clientTop || 0);
          doc = frameEl.ownerDocument;
        }
        return {
          left: r.left + offsetX,
          top: r.top + offsetY,
          width: r.width,
          height: r.height,
          localLeft: r.left,
          localTop: r.top,
        };
      }

      const steps = buildSteps();
      let lastCount = 0;
      let lastOutOfRange = false;

      while (Date.now() < deadline) {
        let current = [document];
        let matchLevel = 'exact';
        let stepError = null;
        let finalStepNth = null;
        let rawFinalMatches = [];
        lastOutOfRange = false;

        for (let i = 0; i < steps.length; i++) {
          const step = steps[i];
          const isLast = i === steps.length - 1;
          const res = evaluateStep(step, current, i === 0);
          if (res.error) {
            stepError = res.error;
            break;
          }
          if (res.matchLevel && res.matchLevel !== 'exact') matchLevel = res.matchLevel;
          if (isLast) {
            rawFinalMatches = res.elements;
            finalStepNth = (step.nth !== null && step.nth !== undefined) ? step.nth : null;
          } else {
            const sliced = applyStepNth(res.elements, step.nth);
            if (sliced.outOfRange) {
              lastOutOfRange = true;
              current = [];
              break;
            }
            current = sliced.elements;
            if (current.length === 0) break;
          }
        }

        if (stepError) return { error: stepError };

        lastCount = rawFinalMatches.length;

        if (WAIT_STATE === 'detached') {
          const targetSet = finalStepNth !== null ? applyStepNth(rawFinalMatches, finalStepNth).elements : rawFinalMatches;
          if (targetSet.length === 0) {
            return {
              matches_n: 0,
              match_level: matchLevel,
              state: 'detached',
              visibilityState: typeof document.visibilityState === 'string' ? document.visibilityState : 'unknown',
            };
          }
          await sleep(80);
          continue;
        }

        if (WAIT_STATE === 'hidden') {
          const targetSet = finalStepNth !== null ? applyStepNth(rawFinalMatches, finalStepNth).elements : rawFinalMatches;
          if (targetSet.length === 0 || targetSet.every((el) => !isVisibleBox(el))) {
            return {
              matches_n: targetSet.length,
              match_level: matchLevel,
              state: 'hidden',
              visibilityState: typeof document.visibilityState === 'string' ? document.visibilityState : 'unknown',
            };
          }
          await sleep(80);
          continue;
        }

        if (WAIT_STATE === 'attached') {
          let candidates = rawFinalMatches;
          if (finalStepNth !== null) {
            const sliced = applyStepNth(rawFinalMatches, finalStepNth);
            lastOutOfRange = sliced.outOfRange;
            candidates = sliced.elements;
          } else if (candidates.length > 1) {
            const previews = candidates.slice(0, 5).map((el, idx) => formatCandidateSummary(el, idx)).join('; ');
            return {
              error: {
                code: 'semantic_ambiguous',
                message: 'Locator matched ' + candidates.length + ' attached elements',
                hint: 'Colliding matches: ' + previews + '. Use --exact / { exact: true } or --nth <n> to disambiguate.',
              },
              matches_n: candidates.length,
            };
          }
          if (candidates.length === 1 && candidates[0].isConnected) {
            const el = candidates[0];
            const box = computeTopViewportRect(el);
            window.__resolved = el;
            return {
              matches_n: 1,
              match_level: matchLevel,
              state: 'attached',
              rect: { x: box.left + box.width / 2, y: box.top + box.height / 2, w: Math.max(box.width, 0), h: Math.max(box.height, 0) },
              tag: el.tagName.toLowerCase(),
              visibilityState: typeof document.visibilityState === 'string' ? document.visibilityState : 'unknown',
            };
          }
          await sleep(80);
          continue;
        }

        // WAIT_STATE === 'visible' (default actionable / visible path):
        // Filter to visible elements FIRST when nth is omitted so hidden responsive
        // mobile duplicates do not trigger false semantic_ambiguous errors.
        let actionablePool;
        if (finalStepNth !== null) {
          const sliced = applyStepNth(rawFinalMatches, finalStepNth);
          lastOutOfRange = sliced.outOfRange;
          actionablePool = sliced.elements.filter((el) => isVisibleBox(el));
        } else {
          actionablePool = rawFinalMatches.filter((el) => isVisibleBox(el));
          if (actionablePool.length > 1) {
            const previews = actionablePool.slice(0, 5).map((el) => {
              const rawIdx = rawFinalMatches.indexOf(el);
              return formatCandidateSummary(el, rawIdx >= 0 ? rawIdx : undefined);
            }).join('; ');
            return {
              error: {
                code: 'semantic_ambiguous',
                message: 'Locator matched ' + actionablePool.length + ' visible elements',
                hint: 'Colliding matches: ' + previews + '. Use --exact / { exact: true } or --nth <n> to disambiguate.',
              },
              matches_n: actionablePool.length,
            };
          }
        }

        if (actionablePool.length === 1) {
          const el = actionablePool[0];
          if (FOR_CLICK && isDisabledOrInert(el)) {
            await sleep(80);
            continue;
          }

          try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch (_) {}
          let box = computeTopViewportRect(el);
          if (box.width <= 0 || box.height <= 0) {
            await sleep(80);
            continue;
          }

          if (CHECK_STABILITY && Date.now() + 40 < deadline) {
            await nextFrame();
            await nextFrame();
            if (!el.isConnected || !isVisibleBox(el) || (FOR_CLICK && isDisabledOrInert(el))) {
              continue;
            }
            const box2 = computeTopViewportRect(el);
            if (
              Math.abs(box.left - box2.left) > 1
              || Math.abs(box.top - box2.top) > 1
              || Math.abs(box.width - box2.width) > 1
              || Math.abs(box.height - box2.height) > 1
            ) {
              continue;
            }
            box = box2;
          }

          let clickX = box.left + box.width / 2;
          let clickY = box.top + box.height / 2;
          const ownerDoc = el.ownerDocument || document;
          if (HIT_TEST && typeof ownerDoc.elementFromPoint === 'function') {
            const probeOffsets = [
              [0.5, 0.5],
              [0.5, 0.25],
              [0.25, 0.5],
              [0.75, 0.5],
              [0.5, 0.75],
            ];
            let hitOk = false;
            for (let p = 0; p < probeOffsets.length; p++) {
              const localX = box.localLeft + box.width * probeOffsets[p][0];
              const localY = box.localTop + box.height * probeOffsets[p][1];
              const hit = deepElementFromPoint(ownerDoc, localX, localY);
              if (isHitOnTarget(el, hit)) {
                clickX = box.left + box.width * probeOffsets[p][0];
                clickY = box.top + box.height * probeOffsets[p][1];
                hitOk = true;
                break;
              }
            }
            if (!hitOk) {
              await sleep(80);
              continue;
            }
          }

          window.__resolved = el;
          return {
            matches_n: 1,
            match_level: matchLevel,
            state: 'visible',
            rect: { x: clickX, y: clickY, w: box.width, h: box.height },
            tag: el.tagName.toLowerCase(),
            visibilityState: typeof document.visibilityState === 'string' ? document.visibilityState : 'unknown',
          };
        }

        await sleep(80);
      }

      const nthNote = lastOutOfRange && SPEC.nth !== null
        ? ' (nth=' + SPEC.nth + ' out of range for ' + lastCount + ' matched elements)'
        : '';
      return {
        error: {
          code: 'locator_timeout',
          message: WAIT_STATE !== 'visible'
            ? 'Locator did not reach state "' + WAIT_STATE + '" within ${timeout}ms' + nthNote
            : (lastCount === 0
              ? 'Locator did not match a unique visible element within ${timeout}ms'
              : 'Locator matched an element that stayed hidden, disabled or covered for ${timeout}ms' + nthNote),
          hint: lastCount === 0
            ? 'Try browser state, --source ax, or relax the locator.'
            : 'Scroll it into view, wait for animations/overlays to settle, or adjust --nth.',
        },
        matches_n: lastCount,
      };
    })()
  `;
}
function locatorConfirmExpression(x, y, click) {
  return `(() => {
    const el = window.__resolved;
    if (!el || !el.isConnected) return false;
    function getParentOrHost(node) {
      if (!node) return null;
      if (node.parentElement) return node.parentElement;
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      return root && root.host ? root.host : null;
    }
    function deepContains(container, target) {
      if (!container || !target) return false;
      if (container === target) return true;
      if (typeof container.contains === 'function' && container.contains(target)) return true;
      let cur = target;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        if (cur === container) return true;
        cur = cur.parentNode || (cur.host ? cur.host : null);
      }
      return false;
    }
    let cur = el;
    const seen = new Set();
    while (cur && cur.nodeType === 1 && !seen.has(cur)) {
      seen.add(cur);
      if (typeof cur.matches === 'function') {
        try { if (cur.matches(':disabled')) return false; } catch (_) {}
      }
      if (cur.getAttribute && (cur.getAttribute('aria-disabled') === 'true' || cur.hasAttribute('inert'))) return false;
      cur = getParentOrHost(cur);
    }
    const ownerDoc = el.ownerDocument || document;
    if (typeof ownerDoc.elementFromPoint === 'function') {
      let localX = ${x};
      let localY = ${y};
      let d = ownerDoc;
      const guard = new Set();
      while (d && d !== document && d.defaultView && d.defaultView.frameElement && !guard.has(d)) {
        guard.add(d);
        const fe = d.defaultView.frameElement;
        const fr = fe.getBoundingClientRect();
        localX -= fr.left + (fe.clientLeft || 0);
        localY -= fr.top + (fe.clientTop || 0);
        d = fe.ownerDocument;
      }
      let hit = ownerDoc.elementFromPoint(localX, localY);
      const seenRoots = new Set();
      while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function' && !seenRoots.has(hit)) {
        seenRoots.add(hit);
        const inner = hit.shadowRoot.elementFromPoint(localX, localY);
        if (!inner || inner === hit) break;
        hit = inner;
      }
      const hitMatches = hit && (
        deepContains(el, hit)
        || (hit.tagName && hit.tagName.toLowerCase() === 'label' && (hit.control === el || deepContains(hit, el)))
      );
      if (!hitMatches) return false;
    }
    if (!${click}) return document.visibilityState === 'visible';
    if (typeof el.click !== 'function') return false;
    el.click();
    return true;
  })()`;
}
function locatorFocusExpression() {
  return `(() => {
    const el = window.__resolved;
    if (!el || !el.isConnected || typeof el.focus !== 'function') return { ok: false };
    try {
      if (el.ownerDocument && el.ownerDocument.defaultView && typeof el.ownerDocument.defaultView.focus === 'function') {
        el.ownerDocument.defaultView.focus();
      }
    } catch (_) {}
    try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
    let active = (el.ownerDocument || document).activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    const isActive = active === el || (typeof el.matches === 'function' && el.matches(':focus'));
    return { ok: true, active: Boolean(isActive) };
  })()`;
}
function locatorPrepareFillExpression(value) {
  const safeValue = JSON.stringify(value);
  return `(() => {
    const original = window.__resolved;
    if (!original || !original.isConnected) return { ok: false, reason: 'no_resolved_element' };

    function nearestContentEditableHost(el) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const attr = cur.getAttribute && cur.getAttribute('contenteditable');
        if (attr !== null && attr.toLowerCase() !== 'false') return cur;
        cur = cur.parentElement;
      }
      return el.isContentEditable ? el : null;
    }

    const doc = original.ownerDocument || document;
    const win = doc.defaultView || window;
    const editableHost = original.isContentEditable
      || (original.getAttribute && original.getAttribute('contenteditable') !== null && original.getAttribute('contenteditable').toLowerCase() !== 'false')
      ? nearestContentEditableHost(original)
      : null;
    const tag = original.tagName ? original.tagName.toLowerCase() : '';
    const rawType = (original.getAttribute && original.getAttribute('type') || original.type || '').toLowerCase();
    const nonEditableInputTypes = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden']);
    const structuredDateTypes = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
    const isInput = tag === 'input' && !nonEditableInputTypes.has(rawType);
    const isTextarea = tag === 'textarea';
    const isReadOnlyControl = (isInput || isTextarea) && (
      original.readOnly === true
      || (original.hasAttribute && original.hasAttribute('readonly'))
      || (original.getAttribute && original.getAttribute('aria-readonly') === 'true')
    );
    if (isReadOnlyControl || (!editableHost && original.getAttribute && original.getAttribute('aria-readonly') === 'true')) {
      return { ok: false, reason: 'not_editable', tag, type: rawType, readonly: true };
    }
    const el = editableHost || ((isInput || isTextarea) ? original : null);

    if (!el) {
      return { ok: false, reason: 'not_editable', tag, type: rawType };
    }

    window.__resolved = el;
    try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' }); } catch (_) {}
    try { if (win && typeof win.focus === 'function') win.focus(); } catch (_) {}
    try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }

    if (editableHost) {
      const currentText = (el.innerText ?? el.textContent ?? '').replace(/\\r\\n/g, '\\n').replace(/\\n$/, '');
      const sel = win.getSelection ? win.getSelection() : null;
      if (sel) {
        const range = doc.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return {
        ok: true,
        mode: 'contenteditable',
        inputType: 'contenteditable',
        hadContent: currentText.length > 0,
        filledInPage: false,
      };
    }

    if (isInput && structuredDateTypes.has(rawType)) {
      const proto = win.HTMLInputElement ? win.HTMLInputElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${safeValue});
      else el.value = ${safeValue};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        ok: true,
        mode: 'input',
        inputType: rawType,
        hadContent: false,
        filledInPage: true,
      };
    }

    const currentVal = String(el.value ?? '');
    let selected = false;
    try {
      if (typeof el.setSelectionRange === 'function') {
        el.setSelectionRange(0, currentVal.length);
        selected = true;
      }
    } catch (_) {}
    try {
      if (!selected && typeof el.select === 'function') {
        el.select();
        selected = true;
      }
    } catch (_) {}

    // For input[type="number"] or controls where setSelectionRange is unsupported and
    // select() may not replace via insertText, clear existing value via native setter
    // before inserting new text (or directly when clearing to "").
    if (currentVal.length > 0 && (!selected || rawType === 'number' || ${safeValue} === '')) {
      const proto = isTextarea
        ? (win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : HTMLTextAreaElement.prototype)
        : (win.HTMLInputElement ? win.HTMLInputElement.prototype : HTMLInputElement.prototype);
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, '');
      else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      if (${safeValue} === '') {
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return {
          ok: true,
          mode: isTextarea ? 'textarea' : 'input',
          inputType: rawType || (isTextarea ? 'textarea' : 'text'),
          hadContent: false,
          filledInPage: true,
        };
      }
    }

    return {
      ok: true,
      mode: isTextarea ? 'textarea' : 'input',
      inputType: rawType || (isTextarea ? 'textarea' : 'text'),
      hadContent: currentVal.length > 0,
      filledInPage: false,
    };
  })()`;
}
function locatorDomFillFallbackExpression(value) {
  const safeValue = JSON.stringify(value);
  return `(() => {
    const el = window.__resolved;
    if (!el || !el.isConnected) return false;
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (el.isContentEditable || (ce !== null && ce.toLowerCase() !== 'false')) {
      const sel = win.getSelection ? win.getSelection() : null;
      if (sel) {
        const range = doc.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      let ok = false;
      try {
        if (${safeValue} === '') {
          ok = doc.execCommand('delete', false);
        } else {
          doc.execCommand('delete', false);
          ok = doc.execCommand('insertText', false, ${safeValue});
        }
      } catch (_) {}
      if (!ok) {
        el.textContent = ${safeValue};
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    if (el.readOnly === true || (el.hasAttribute && el.hasAttribute('readonly')) || (el.getAttribute && el.getAttribute('aria-readonly') === 'true')) {
      return false;
    }
    const proto = tag === 'textarea'
      ? (win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : HTMLTextAreaElement.prototype)
      : (win.HTMLInputElement ? win.HTMLInputElement.prototype : HTMLInputElement.prototype);
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, ${safeValue});
    else el.value = ${safeValue};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
}
function locatorVerifyFillExpression(expected) {
  const safeExpected = JSON.stringify(expected);
  return `(() => {
    const el = window.__resolved;
    if (!el || !el.isConnected) return { ok: false, reason: 'no_resolved_element' };
    const tag = el.tagName ? el.tagName.toLowerCase() : '';
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    const isCE = el.isContentEditable || (ce !== null && ce.toLowerCase() !== 'false');
    const mode = isCE ? 'contenteditable' : tag === 'textarea' ? 'textarea' : tag === 'input' ? 'input' : '';
    if (!mode) return { ok: false, reason: 'not_editable', tag };
    const rawActual = mode === 'contenteditable'
      ? String(el.innerText ?? el.textContent ?? '')
      : String(el.value ?? '');
    const normalizedActual = mode === 'contenteditable'
      ? rawActual.replace(/\\r\\n/g, '\\n').replace(/\\n$/, '')
      : rawActual;
    const matched = rawActual === ${safeExpected} || normalizedActual === ${safeExpected};
    const actual = matched ? ${safeExpected} : normalizedActual;
    return {
      ok: matched,
      actual,
      expected: ${safeExpected},
      length: actual.length,
      mode,
    };
  })()`;
}
function locatorReadCheckableExpression() {
  return `(() => {
    let el = window.__resolved;
    if (!el || !el.isConnected || el.nodeType !== 1) return { ok: false, reason: 'not_checkable' };
    let tag = el.tagName.toLowerCase();
    if (tag === 'label') {
      const ctrl = el.control || el.querySelector('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="switch"], [role="radio"]');
      if (ctrl) el = ctrl;
      tag = el.tagName.toLowerCase();
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
      return {
        ok: true,
        checked: !!el.checked,
        disabled: !!el.disabled || !!el.closest(':disabled, [aria-disabled="true"], [inert]'),
        kind: type,
      };
    }
    if (role === 'checkbox' || role === 'switch' || role === 'menuitemcheckbox' || role === 'radio' || role === 'menuitemradio') {
      const aria = (el.getAttribute('aria-checked') || '').toLowerCase();
      return {
        ok: true,
        checked: aria === 'true' || aria === 'mixed',
        disabled: el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled') || !!el.closest(':disabled, [aria-disabled="true"], [inert]'),
        kind: role,
      };
    }
    return { ok: false, reason: 'not_checkable', tag, role };
  })()`;
}
function locatorSelectOptionExpression(values) {
  const safeValues = JSON.stringify(values);
  return `(() => {
    const el = window.__resolved;
    if (!el || !el.isConnected) return { ok: false, code: 'locator_timeout', message: 'Select element is no longer connected.' };
    if (el.tagName.toLowerCase() !== 'select') {
      return {
        ok: false,
        code: 'not_selectable',
        message: 'Target <' + el.tagName.toLowerCase() + '> is not a <select> element.',
        hint: 'For custom ARIA combobox/listbox controls, click the trigger then click the option by role="option".',
      };
    }
    if (el.disabled || el.closest(':disabled, [aria-disabled="true"], [inert]')) {
      return {
        ok: false,
        code: 'not_selectable',
        message: 'Target <select> is disabled.',
      };
    }
    const wanted = ${safeValues};
    const options = Array.from(el.options || []);
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    if (wanted.length === 0) {
      if (el.multiple) {
        for (const opt of options) opt.selected = false;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, values: [], labels: [] };
      }
      return {
        ok: false,
        code: 'invalid_interaction',
        message: 'select-option requires at least one value or label for a single <select>.',
      };
    }
    const matched = [];
    for (const needle of wanted) {
      const trimmed = String(needle).trim();
      const found = options.find((o) => o.value === String(needle))
        || options.find((o) => (o.label || '').trim() === trimmed || (o.text || '').trim() === trimmed);
      if (!found) {
        const available = options.slice(0, 10).map((o) => o.value + ' (' + (o.text || '').trim() + ')').join(', ');
        return {
          ok: false,
          code: 'option_not_found',
          message: 'Option ' + JSON.stringify(needle) + ' not found in <select>.',
          hint: available ? 'Available options: ' + available : 'The <select> currently has no <option> elements.',
        };
      }
      if (found.disabled) {
        return {
          ok: false,
          code: 'not_selectable',
          message: 'Option ' + JSON.stringify(needle) + ' is disabled.',
        };
      }
      matched.push(found);
      if (!el.multiple) break;
    }

    try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
    if (el.multiple) {
      const chosen = new Set(matched);
      for (const opt of options) opt.selected = chosen.has(opt);
    } else {
      const targetOpt = matched[0];
      const proto = win.HTMLSelectElement ? win.HTMLSelectElement.prototype : HTMLSelectElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, targetOpt.value);
      else el.value = targetOpt.value;
      targetOpt.selected = true;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      ok: true,
      values: matched.map((o) => o.value),
      labels: matched.map((o) => (o.text || '').trim()),
    };
  })()`;
}
function cursorOverlayExpression(x, y) {
  return `
    (() => {
      const id = 'opencli-agent-cursor';
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.setAttribute('aria-hidden', 'true');
        el.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;width:14px;height:14px;margin-left:-7px;margin-top:-7px;border:2px solid #f97316;border-radius:50%;box-shadow:0 0 0 3px rgba(249,115,22,.25);transition:left 80ms linear,top 80ms linear;';
        document.documentElement.appendChild(el);
      }
      el.style.left = ${JSON.stringify(x)} + 'px';
      el.style.top = ${JSON.stringify(y)} + 'px';
    })()
  `;
}
const KEY_MODIFIER_FLAGS = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 };
const KEY_LAYOUT = [
  { code: "Enter", keyCode: 13, key: "Enter", text: "\r" },
  { code: "Tab", keyCode: 9, key: "Tab" },
  { code: "Backspace", keyCode: 8, key: "Backspace" },
  { code: "Escape", keyCode: 27, key: "Escape" },
  { code: "Space", keyCode: 32, key: " " },
  { code: "Delete", keyCode: 46, key: "Delete" },
  { code: "Insert", keyCode: 45, key: "Insert" },
  { code: "Home", keyCode: 36, key: "Home" },
  { code: "End", keyCode: 35, key: "End" },
  { code: "PageUp", keyCode: 33, key: "PageUp" },
  { code: "PageDown", keyCode: 34, key: "PageDown" },
  { code: "ArrowLeft", keyCode: 37, key: "ArrowLeft" },
  { code: "ArrowUp", keyCode: 38, key: "ArrowUp" },
  { code: "ArrowRight", keyCode: 39, key: "ArrowRight" },
  { code: "ArrowDown", keyCode: 40, key: "ArrowDown" },
  { code: "CapsLock", keyCode: 20, key: "CapsLock" },
  { code: "ContextMenu", keyCode: 93, key: "ContextMenu" },
  { code: "ShiftLeft", keyCode: 16, key: "Shift", location: 1 },
  { code: "ControlLeft", keyCode: 17, key: "Control", location: 1 },
  { code: "AltLeft", keyCode: 18, key: "Alt", location: 1 },
  { code: "MetaLeft", keyCode: 91, key: "Meta", location: 1 },
  { code: "Minus", keyCode: 189, key: "-", shiftKey: "_" },
  { code: "Equal", keyCode: 187, key: "=", shiftKey: "+" },
  { code: "BracketLeft", keyCode: 219, key: "[", shiftKey: "{" },
  { code: "BracketRight", keyCode: 221, key: "]", shiftKey: "}" },
  { code: "Backslash", keyCode: 220, key: "\\", shiftKey: "|" },
  { code: "Semicolon", keyCode: 186, key: ";", shiftKey: ":" },
  { code: "Quote", keyCode: 222, key: "'", shiftKey: '"' },
  { code: "Comma", keyCode: 188, key: ",", shiftKey: "<" },
  { code: "Period", keyCode: 190, key: ".", shiftKey: ">" },
  { code: "Slash", keyCode: 191, key: "/", shiftKey: "?" },
  { code: "Backquote", keyCode: 192, key: "`", shiftKey: "~" }
];
for (let n = 1; n <= 12; n++) KEY_LAYOUT.push({ code: `F${n}`, keyCode: 111 + n, key: `F${n}` });
[...")!@#$%^&*("].forEach((shiftKey, n) => {
  KEY_LAYOUT.push({ code: `Digit${n}`, keyCode: 48 + n, key: String(n), shiftKey });
});
for (let c = 65; c <= 90; c++) {
  const upper = String.fromCharCode(c);
  KEY_LAYOUT.push({ code: `Key${upper}`, keyCode: c, key: upper.toLowerCase(), shiftKey: upper });
}
const KEY_BY_NAME = /* @__PURE__ */ new Map();
for (const entry of KEY_LAYOUT) {
  KEY_BY_NAME.set(entry.key, { entry, shifted: false });
  if (entry.shiftKey) KEY_BY_NAME.set(entry.shiftKey, { entry, shifted: true });
  if (!KEY_BY_NAME.has(entry.code)) KEY_BY_NAME.set(entry.code, { entry, shifted: false });
}
const KEY_ALIASES = {
  return: "Enter",
  esc: "Escape",
  space: " ",
  del: "Delete",
  ctrl: "Control",
  cmd: "Meta",
  command: "Meta",
  controlorMeta: "Meta",
  option: "Alt",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight"
};
const KEY_BY_LOWER = /* @__PURE__ */ new Map();
for (const name of KEY_BY_NAME.keys()) {
  if (name.length > 1 && !KEY_BY_LOWER.has(name.toLowerCase())) KEY_BY_LOWER.set(name.toLowerCase(), name);
}
function lookupKey(name) {
  const exact = KEY_BY_NAME.get(name);
  if (exact) return exact;
  if (name.length <= 1) return void 0;
  const lower = name.toLowerCase();
  const canonical = KEY_ALIASES[lower] ?? KEY_BY_LOWER.get(lower);
  return canonical === void 0 ? void 0 : KEY_BY_NAME.get(canonical);
}
function parseKeyChord(rawKey) {
  if (rawKey.length <= 1) return { key: rawKey, modifiers: [] };
  const endsWithPlus = rawKey.endsWith("++");
  const head = endsWithPlus ? rawKey.slice(0, -2) : rawKey;
  const rawParts = endsWithPlus ? [...head.split("+").map((p) => p.trim()).filter(Boolean), "+"] : rawKey.split("+").map((p) => p.trim()).filter(Boolean);
  if (rawParts.length <= 1) return { key: rawKey, modifiers: [] };
  const modifiers = [];
  for (const token of rawParts.slice(0, -1)) {
    const normalized = token.toLowerCase();
    if (normalized === "ctrl" || normalized === "control") modifiers.push("Ctrl");
    else if (normalized === "cmd" || normalized === "command" || normalized === "meta" || normalized === "controlormeta") modifiers.push("Meta");
    else if (normalized === "option" || normalized === "alt") modifiers.push("Alt");
    else if (normalized === "shift") modifiers.push("Shift");
    else return { key: rawKey, modifiers: [] };
  }
  const key = rawParts.at(-1);
  return key ? { key, modifiers } : { key: rawKey, modifiers: [] };
}
function keyModifierFlags(modifiers) {
  let flags = 0;
  for (const mod of modifiers) {
    if (mod === "Alt") flags |= KEY_MODIFIER_FLAGS.Alt;
    if (mod === "Ctrl" || mod === "Control") flags |= KEY_MODIFIER_FLAGS.Ctrl;
    if (mod === "Meta") flags |= KEY_MODIFIER_FLAGS.Meta;
    if (mod === "Shift") flags |= KEY_MODIFIER_FLAGS.Shift;
  }
  return flags;
}
function cdpKeyPressEvents(name, modifiers = 0) {
  const found = lookupKey(name);
  let key = name;
  let code;
  let keyCode;
  let text;
  let location;
  if (found) {
    const { entry } = found;
    const shifted = found.shifted || (modifiers & KEY_MODIFIER_FLAGS.Shift) !== 0 && entry.shiftKey !== void 0;
    key = shifted && entry.shiftKey ? entry.shiftKey : entry.key;
    code = entry.code;
    keyCode = entry.keyCode;
    text = entry.text ?? (key.length === 1 ? key : void 0);
    location = entry.location;
  } else if ([...name].length === 1) {
    text = name;
  }
  if (modifiers & -9) text = void 0;
  const fields = { key };
  if (code !== void 0) {
    fields.code = code;
    fields.windowsVirtualKeyCode = keyCode;
    fields.nativeVirtualKeyCode = keyCode;
  }
  if (location !== void 0) fields.location = location;
  fields.modifiers = modifiers;
  return {
    keyDown: text !== void 0 ? { type: "keyDown", ...fields, text, unmodifiedText: text } : { type: "rawKeyDown", ...fields },
    keyUp: { type: "keyUp", ...fields }
  };
}

let ws = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
const WS_HANDSHAKE_TIMEOUT_MS = 8e3;
const WS_KEEPALIVE_INTERVAL_MS = 8e3;
const WS_PONG_MAX_MISSED = 2;
const WS_PONG_STALE_MS = 2e4;
const WORKER_RECOVERY_TIMEOUT_MS = 5e3;
let wsConnectStartedAt = 0;
let wsHandshakeTimer = null;
let wsDaemonSupportsPong = false;
let wsHelloAcked = false;
let wsLastPongAt = 0;
let wsMissedPongs = 0;
let wsUnregisteredRehelloSent = false;
const CONTEXT_ID_KEY = "opencli_context_id_v1";
let currentContextId = "default";
let contextIdPromise = null;
let connectInFlight = null;
let workerReady = Promise.resolve();
let workerRecovered = true;
function getCurrentContextId() {
  if (contextIdPromise) return contextIdPromise;
  const local = chrome.storage?.local;
  if (!local) return Promise.resolve(currentContextId);
  let pendingPromise = null;
  pendingPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (id) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(id);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      console.warn(`[opencli] Reading contextId timed out after ${WORKER_RECOVERY_TIMEOUT_MS}ms; using fallback`);
      if (contextIdPromise === pendingPromise) contextIdPromise = null;
      finish(currentContextId);
    }, WORKER_RECOVERY_TIMEOUT_MS);
    void Promise.resolve(local.get(CONTEXT_ID_KEY)).then(async (raw) => {
      const existing = raw?.[CONTEXT_ID_KEY];
      if (typeof existing === "string" && existing.trim()) {
        currentContextId = existing.trim();
        finish(currentContextId);
        return;
      }
      const generated = generateContextId();
      await local.set({ [CONTEXT_ID_KEY]: generated });
      currentContextId = generated;
      finish(currentContextId);
    }).catch(() => finish(currentContextId));
  });
  contextIdPromise = pendingPromise;
  return pendingPromise;
}
function generateContextId() {
  const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
  const maxUnbiasedByte = Math.floor(256 / alphabet.length) * alphabet.length;
  let id = "";
  while (id.length < 8) {
    const bytes = new Uint8Array(8);
    try {
      crypto.getRandomValues(bytes);
    } catch {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    for (const byte of bytes) {
      if (byte >= maxUnbiasedByte) continue;
      id += alphabet[byte % alphabet.length];
      if (id.length === 8) break;
    }
  }
  return id;
}
const _origLog = console.log.bind(console);
const _origWarn = console.warn.bind(console);
const _origError = console.error.bind(console);
function forwardLog(level, args) {
  try {
    const msg = args.map((a) => typeof a === "string" ? a : JSON.stringify(a)).join(" ");
    safeSend(ws, { type: "log", level, msg, ts: Date.now() });
  } catch {
  }
}
function safeSend(socket, payload) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}
console.log = (...args) => {
  _origLog(...args);
  forwardLog("info", args);
};
console.warn = (...args) => {
  _origWarn(...args);
  forwardLog("warn", args);
};
console.error = (...args) => {
  _origError(...args);
  forwardLog("error", args);
};
function clearWsHandshakeTimer() {
  if (wsHandshakeTimer) {
    clearTimeout(wsHandshakeTimer);
    wsHandshakeTimer = null;
  }
}
function armWsHandshakeTimer(socket) {
  clearWsHandshakeTimer();
  wsHandshakeTimer = setTimeout(() => {
    if (ws !== socket) return;
    if (socket.readyState === WebSocket.CONNECTING) {
      teardownSocket(socket, `WebSocket handshake timed out after ${WS_HANDSHAKE_TIMEOUT_MS}ms`);
    } else if (wsDaemonSupportsPong && !wsHelloAcked) {
      teardownSocket(socket, `Daemon hello-ack timed out after ${WS_HANDSHAKE_TIMEOUT_MS}ms`);
    }
  }, WS_HANDSHAKE_TIMEOUT_MS);
}
function resetActiveSocketState(socket) {
  stopWsKeepalive(socket);
  if (ws !== socket) return;
  clearWsHandshakeTimer();
  ws = null;
  wsConnectStartedAt = 0;
  wsDaemonSupportsPong = false;
  wsHelloAcked = false;
  wsLastPongAt = 0;
  wsMissedPongs = 0;
  wsUnregisteredRehelloSent = false;
}
function teardownSocket(socket, reason, { schedule = true } = {}) {
  console.warn(`[opencli] ${reason}; closing socket${schedule ? " and reconnecting" : ""}`);
  resetActiveSocketState(socket);
  try {
    socket.close();
  } catch {
  }
  if (schedule) scheduleReconnect();
}
function sendHello(socket) {
  const compatRange = ">=1.7.0" ;
  safeSend(socket, {
    type: "hello",
    contextId: currentContextId,
    version: chrome.runtime.getManifest().version,
    compatRange,
    supportsPong: true
  });
}
function isDaemonSocketActive(socket = ws) {
  if (!socket) return false;
  if (socket.readyState === WebSocket.CONNECTING) {
    if (socket === ws && wsConnectStartedAt > 0 && Date.now() - wsConnectStartedAt >= WS_HANDSHAKE_TIMEOUT_MS) {
      return false;
    }
    return true;
  }
  if (socket.readyState === WebSocket.OPEN) {
    if (socket === ws && wsDaemonSupportsPong) {
      if (!wsHelloAcked && wsConnectStartedAt > 0 && Date.now() - wsConnectStartedAt >= WS_HANDSHAKE_TIMEOUT_MS) {
        return false;
      }
      if (wsHelloAcked && wsLastPongAt > 0 && Date.now() - wsLastPongAt >= WS_PONG_STALE_MS) {
        return false;
      }
    }
    return true;
  }
  return false;
}
function connect() {
  if (isDaemonSocketActive()) return Promise.resolve();
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
    teardownSocket(ws, "Stalled or unresponsive daemon socket detected", { schedule: false });
  }
  if (connectInFlight) return connectInFlight;
  const attempt = workerRecovered ? connectAttempt() : workerReady.then(() => connectAttempt());
  connectInFlight = attempt.finally(() => {
    connectInFlight = null;
  });
  return connectInFlight;
}
async function connectAttempt() {
  if (isDaemonSocketActive()) return;
  let daemonSupportsPong = false;
  try {
    const res = await fetch(DAEMON_PING_URL, {
      signal: AbortSignal.timeout(1e3),
      credentials: "omit"
    });
    if (!res.ok) {
      console.warn(`[opencli] daemon ping failed: HTTP ${res.status}`);
      scheduleReconnect();
      return;
    }
    if (typeof res.json === "function") {
      const body = await res.json().catch(() => null);
      daemonSupportsPong = body?.pong === true;
    }
    reconnectAttempts = 0;
  } catch {
    scheduleReconnect();
    return;
  }
  if (isDaemonSocketActive()) return;
  let thisWs;
  try {
    const contextId = await getCurrentContextId();
    if (isDaemonSocketActive()) return;
    thisWs = new WebSocket(DAEMON_WS_URL);
    ws = thisWs;
    currentContextId = contextId;
    wsConnectStartedAt = Date.now();
    wsDaemonSupportsPong = daemonSupportsPong;
    wsHelloAcked = false;
    wsLastPongAt = 0;
    wsMissedPongs = 0;
    wsUnregisteredRehelloSent = false;
    armWsHandshakeTimer(thisWs);
  } catch {
    scheduleReconnect();
    return;
  }
  thisWs.onopen = () => {
    if (ws !== thisWs) return;
    console.log("[opencli] Connected to daemon");
    reconnectAttempts = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (wsDaemonSupportsPong) {
      wsConnectStartedAt = Date.now();
      armWsHandshakeTimer(thisWs);
    } else {
      clearWsHandshakeTimer();
    }
    wsLastPongAt = Date.now();
    wsMissedPongs = 0;
    sendHello(thisWs);
    startWsKeepalive(thisWs);
  };
  thisWs.onmessage = async (event) => {
    if (ws !== thisWs) return;
    try {
      const parsed = JSON.parse(event.data);
      if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
        if (parsed.type === "hello-ack") {
          wsDaemonSupportsPong = true;
          wsHelloAcked = true;
          wsLastPongAt = Date.now();
          wsMissedPongs = 0;
          wsUnregisteredRehelloSent = false;
          clearWsHandshakeTimer();
          return;
        }
        if (parsed.type === "pong") {
          wsDaemonSupportsPong = true;
          wsLastPongAt = Date.now();
          wsMissedPongs = 0;
          if (parsed.registered === false) {
            if (!wsUnregisteredRehelloSent) {
              wsUnregisteredRehelloSent = true;
              console.warn("[opencli] Daemon reported socket unregistered on pong; re-sending hello");
              sendHello(thisWs);
            } else {
              teardownSocket(thisWs, "Daemon still reported socket unregistered after re-hello");
            }
          } else {
            wsHelloAcked = true;
            wsUnregisteredRehelloSent = false;
            clearWsHandshakeTimer();
          }
          return;
        }
      }
      const command = parsed;
      const result = await executeWithJournal(command, handleCommand);
      const target = ws && ws.readyState === WebSocket.OPEN ? ws : thisWs;
      safeSend(target, result);
    } catch (err) {
      console.error("[opencli] Message handling error:", err);
    }
  };
  thisWs.onclose = () => {
    stopWsKeepalive(thisWs);
    if (ws !== thisWs) return;
    console.log("[opencli] Disconnected from daemon");
    resetActiveSocketState(thisWs);
    scheduleReconnect();
  };
  thisWs.onerror = () => {
    thisWs.close();
  };
}
let wsKeepaliveTimer = null;
let wsKeepaliveSocket = null;
function startWsKeepalive(socket) {
  if (wsKeepaliveTimer) clearInterval(wsKeepaliveTimer);
  wsKeepaliveSocket = socket;
  wsKeepaliveTimer = setInterval(() => {
    if (socket !== ws || socket.readyState !== WebSocket.OPEN) {
      stopWsKeepalive(socket);
      return;
    }
    if (wsDaemonSupportsPong) {
      if (wsMissedPongs >= WS_PONG_MAX_MISSED) {
        teardownSocket(socket, `Daemon missed ${wsMissedPongs} keepalive pongs`);
        return;
      }
      wsMissedPongs++;
    }
    safeSend(socket, { type: "ping", ts: Date.now(), expectPong: true });
  }, WS_KEEPALIVE_INTERVAL_MS);
}
function stopWsKeepalive(socket) {
  if (wsKeepaliveSocket !== socket) return;
  if (wsKeepaliveTimer) clearInterval(wsKeepaliveTimer);
  wsKeepaliveTimer = null;
  wsKeepaliveSocket = null;
}
const RECONNECT_BASE_DELAY_MS = 1e3;
const RECONNECT_MAX_DELAY_MS = 15e3;
function nextReconnectDelayMs() {
  const exp = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.min(reconnectAttempts, 6));
  return exp + Math.floor(Math.random() * 500);
}
function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = nextReconnectDelayMs();
  reconnectAttempts++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}
const automationSessions = /* @__PURE__ */ new Map();
const IDLE_TIMEOUT_DEFAULT = 3e4;
const IDLE_TIMEOUT_INTERACTIVE = 6e5;
const IDLE_TIMEOUT_NONE = -1;
const REGISTRY_KEY = "opencli_target_lease_registry_v2";
const LEASE_IDLE_ALARM_PREFIX = "opencli:lease-idle:";
const BROWSER_GROUP_TITLE = "OpenCLI Browser";
const OWNED_TAB_GROUP_COLOR = "orange";
let leaseMutationQueue = Promise.resolve();
let tabGroupsAvailable = [
  chrome.tabs.group,
  chrome.tabs.ungroup,
  chrome.tabGroups?.get,
  chrome.tabGroups?.update
].every((method) => typeof method === "function");
const ownedContainers = {
  interactive: { windowId: null, groupId: null },
  automation: { windowId: null, groupId: null }
};
const interactiveGroupLedger = /* @__PURE__ */ new Set();
const sessionOverrides = /* @__PURE__ */ new Map();
function setSessionOverride(key, patch) {
  sessionOverrides.set(key, { ...sessionOverrides.get(key), ...patch });
}
const activeCommandCounts = /* @__PURE__ */ new Map();
const closingLeases = /* @__PURE__ */ new Set();
const closingTabs = /* @__PURE__ */ new Set();
const LEASE_KEY_SEPARATOR = "\0";
function getLeaseKey(session, surface) {
  return `${surface}${LEASE_KEY_SEPARATOR}${encodeURIComponent(session)}`;
}
function getSessionName(session) {
  const raw = session?.trim();
  if (!raw) throw new CommandFailure(
    "session_required",
    "Browser session is required.",
    "Pass a browser session name, e.g. opencli browser <session> <command>."
  );
  return raw;
}
function getCommandSurface(cmd) {
  return cmd.surface === "adapter" ? "adapter" : "browser";
}
function getSurfaceFromKey(key) {
  return key.split(LEASE_KEY_SEPARATOR, 1)[0] === "adapter" ? "adapter" : "browser";
}
function getSessionFromKey(key) {
  const idx = key.indexOf(LEASE_KEY_SEPARATOR);
  if (idx === -1) return key;
  try {
    return decodeURIComponent(key.slice(idx + 1));
  } catch {
    return key.slice(idx + 1);
  }
}
function getIdleTimeout(key) {
  const session = automationSessions.get(key);
  if (session?.kind === "bound") return IDLE_TIMEOUT_NONE;
  const overrides = sessionOverrides.get(key);
  const adapterPersistent = getSurfaceFromKey(key) === "adapter" && (session?.lifecycle === "persistent" || overrides?.lifecycle === "persistent");
  if (adapterPersistent) return IDLE_TIMEOUT_NONE;
  if (overrides?.idleTimeoutMs !== void 0) return overrides.idleTimeoutMs;
  return getSurfaceFromKey(key) === "browser" ? IDLE_TIMEOUT_INTERACTIVE : IDLE_TIMEOUT_DEFAULT;
}
function getLeaseLifecycle(key, kind) {
  if (kind === "bound") return "pinned";
  const override = sessionOverrides.get(key)?.lifecycle;
  if (override) return override;
  return getSurfaceFromKey(key) === "browser" ? "persistent" : "ephemeral";
}
function getOwnedWindowRole(key) {
  return getSurfaceFromKey(key) === "browser" ? "interactive" : "automation";
}
function getWindowRole(key, ownership) {
  return ownership === "borrowed" ? "borrowed-user" : getOwnedWindowRole(key);
}
function getWindowMode(key) {
  return sessionOverrides.get(key)?.windowMode ?? (getOwnedWindowRole(key) === "interactive" ? "foreground" : "background");
}
function makeAlarmName(leaseKey) {
  return `${LEASE_IDLE_ALARM_PREFIX}${encodeURIComponent(leaseKey)}`;
}
function leaseKeyFromAlarmName(name) {
  if (!name.startsWith(LEASE_IDLE_ALARM_PREFIX)) return null;
  try {
    return decodeURIComponent(name.slice(LEASE_IDLE_ALARM_PREFIX.length));
  } catch {
    return null;
  }
}
async function chromeMutation(method, dispatch, cmd) {
  const cap = 3e4;
  const timeout = Math.min(cap, (cmd && commandBudgetMs(cmd)) ?? cap);
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CommandFailure(
      "chrome_call_timeout",
      `chrome.${method} did not return within ${timeout}ms. The outcome is unknown.`,
      "Check the window or tab in Chrome before retrying. Restart Chrome if calls remain unresponsive."
    )), timeout);
  });
  try {
    return await Promise.race([dispatch(), expired]);
  } finally {
    clearTimeout(timer);
  }
}
function withLeaseMutation(fn) {
  const run = leaseMutationQueue.then(fn, fn);
  leaseMutationQueue = run.then(() => void 0, () => void 0);
  return run;
}
function getSessionTabIds(session) {
  if (!session.owned) return session.preferredTabId !== null ? [session.preferredTabId] : [];
  const ids = [];
  for (const id of session.ownedTabIds) {
    if (!ids.includes(id)) ids.push(id);
  }
  if (session.preferredTabId !== null && !ids.includes(session.preferredTabId)) {
    ids.push(session.preferredTabId);
  }
  return ids;
}
function isTabSharedWithOtherLease(leaseKey, tabId) {
  return [...automationSessions.entries()].some(([key, lease]) => key !== leaseKey && (lease.preferredTabId === tabId || lease.ownedTabIds.has(tabId)));
}
function makeSession(key, session) {
  const ownership = session.owned ? "owned" : "borrowed";
  const ownedTabIds = new Set(session.owned ? session.ownedTabIds ?? [] : []);
  if (session.owned && session.preferredTabId !== null) {
    ownedTabIds.add(session.preferredTabId);
  }
  return {
    ...session,
    ownedTabIds,
    contextId: currentContextId,
    ownership,
    lifecycle: getLeaseLifecycle(key, session.kind),
    windowRole: getWindowRole(key, ownership)
  };
}
function emptyRegistry() {
  return {
    version: 2,
    contextId: currentContextId,
    ownedContainers: {
      interactive: {
        windowId: ownedContainers.interactive.windowId,
        groupIds: [...interactiveGroupLedger]
      },
      automation: { windowId: ownedContainers.automation.windowId }
    },
    leases: {}
  };
}
async function readRegistry() {
  try {
    const session = chrome.storage?.session;
    if (!session) return emptyRegistry();
    const raw = await session.get(REGISTRY_KEY);
    const stored = raw[REGISTRY_KEY];
    if (!stored || stored.version !== 2 || typeof stored.leases !== "object") return emptyRegistry();
    const storedContainers = stored.ownedContainers && typeof stored.ownedContainers === "object" ? stored.ownedContainers : emptyRegistry().ownedContainers;
    return {
      version: 2,
      contextId: currentContextId,
      ownedContainers: {
        interactive: {
          windowId: typeof storedContainers.interactive?.windowId === "number" ? storedContainers.interactive.windowId : null,
          groupIds: Array.isArray(storedContainers.interactive?.groupIds) ? storedContainers.interactive.groupIds.filter((id) => typeof id === "number") : []
        },
        automation: {
          windowId: typeof storedContainers.automation?.windowId === "number" ? storedContainers.automation.windowId : null
        }
      },
      leases: stored.leases
    };
  } catch {
    return emptyRegistry();
  }
}
async function writeRegistry(registry) {
  try {
    await chrome.storage?.session?.set({ [REGISTRY_KEY]: registry });
  } catch {
  }
}
async function persistRuntimeState() {
  const leases = {};
  for (const [leaseKey, session] of automationSessions.entries()) {
    const ownedTabIds = session.owned ? getSessionTabIds(session) : void 0;
    leases[leaseKey] = {
      session: session.session,
      surface: session.surface,
      kind: session.kind,
      windowId: session.windowId,
      owned: session.owned,
      preferredTabId: session.preferredTabId,
      ...ownedTabIds && ownedTabIds.length > 0 ? { ownedTabIds } : {},
      ...session.bindIdentity ? { bindIdentity: session.bindIdentity } : {},
      contextId: session.contextId,
      ownership: session.ownership,
      lifecycle: session.lifecycle,
      windowRole: session.windowRole,
      idleDeadlineAt: session.idleDeadlineAt,
      ...session.lastActivityAt !== void 0 ? { lastActivityAt: session.lastActivityAt } : {},
      updatedAt: Date.now()
    };
  }
  await writeRegistry({
    version: 2,
    contextId: currentContextId,
    ownedContainers: {
      interactive: {
        windowId: ownedContainers.interactive.windowId,
        groupIds: [...interactiveGroupLedger]
      },
      automation: { windowId: ownedContainers.automation.windowId }
    },
    leases
  });
}
function scheduleIdleAlarm(leaseKey, timeout) {
  const alarmName = makeAlarmName(leaseKey);
  try {
    if (timeout > 0) {
      chrome.alarms?.create?.(alarmName, { when: Date.now() + timeout });
    } else {
      chrome.alarms?.clear?.(alarmName);
    }
  } catch {
  }
}
async function safeDetach(tabId) {
  try {
    const detach$1 = detach;
    if (typeof detach$1 === "function") await detach$1(tabId);
  } catch {
  }
}
async function removeLeaseSession(leaseKey) {
  const existing = automationSessions.get(leaseKey);
  if (existing?.idleTimer) clearTimeout(existing.idleTimer);
  automationSessions.delete(leaseKey);
  sessionOverrides.delete(leaseKey);
  scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
  await persistRuntimeState();
}
function resetWindowIdleTimer(leaseKey, remainingMs) {
  const session = automationSessions.get(leaseKey);
  if (!session) return;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (remainingMs === void 0) session.lastActivityAt = Date.now();
  const timeout = getIdleTimeout(leaseKey);
  if (timeout <= 0) {
    scheduleIdleAlarm(leaseKey, timeout);
    session.idleTimer = null;
    session.idleDeadlineAt = 0;
    void persistRuntimeState();
    return;
  }
  const interval = remainingMs === void 0 ? timeout : Math.max(0, Math.min(remainingMs, timeout));
  scheduleIdleAlarm(leaseKey, interval);
  session.idleDeadlineAt = Date.now() + interval;
  if (remainingMs === void 0) void persistRuntimeState();
  session.idleTimer = setTimeout(async () => {
    if ((activeCommandCounts.get(leaseKey) ?? 0) > 0) {
      return;
    }
    await releaseLease(leaseKey, { idle: true });
  }, interval);
}
async function focusOwnedWindowIfRequested(windowId, mode) {
  if (mode !== "foreground") return;
  const updateWindow = chrome.windows.update;
  if (typeof updateWindow === "function") await updateWindow(windowId, { focused: true }).catch(() => {
  });
}
async function toOwnedContainerGroupCandidate(group) {
  let chromeWindow;
  try {
    chromeWindow = await chrome.windows.get(group.windowId);
  } catch (err) {
    if (err instanceof Error && classifyExtensionError(err.message) === "tab_gone") return null;
    throw err;
  }
  return {
    id: group.id,
    windowId: group.windowId,
    title: group.title,
    focused: !!chromeWindow.focused
  };
}
function selectOwnedContainerGroupCandidate(candidates) {
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    if (a.windowId !== b.windowId) return a.windowId - b.windowId;
    return a.id - b.id;
  })[0];
}
function getReservedIdleTabs() {
  const reserved = /* @__PURE__ */ new Set();
  for (const session of automationSessions.values()) {
    for (const id of getSessionTabIds(session)) reserved.add(id);
  }
  return reserved;
}
function isMissingTabGroupError(err) {
  return err instanceof Error && /No group with id|group no longer exists/i.test(err.message);
}
function hasOwnedPlacement(tab, windowId, role) {
  if (tab.windowId !== windowId || tab.incognito) return false;
  const id = tab.groupId;
  return id === void 0 || id === -1 || role === "interactive" && (interactiveGroupLedger.has(id) || ownedContainers.interactive.groupId === id);
}
async function collectOwnedGroupCandidates() {
  const container = ownedContainers.interactive;
  const ids = new Set(interactiveGroupLedger);
  if (container.groupId !== null) ids.add(container.groupId);
  const candidates = [];
  let pruned = false;
  for (const id of ids) {
    try {
      const candidate = await toOwnedContainerGroupCandidate(await chrome.tabGroups.get(id));
      if (candidate) candidates.push(candidate);
    } catch (err) {
      if (!isMissingTabGroupError(err)) throw err;
      if (container.groupId === id) container.groupId = null;
      if (interactiveGroupLedger.delete(id)) pruned = true;
    }
  }
  if (pruned) await persistRuntimeState();
  return candidates;
}
function updateOwnedSessionWindowForTabs(role, tabIds, windowId) {
  const moved = new Set(tabIds);
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (!session.owned || getOwnedWindowRole(leaseKey) !== role) continue;
    if (session.preferredTabId !== null && moved.has(session.preferredTabId) || [...session.ownedTabIds].some((id) => moved.has(id))) {
      session.windowId = windowId;
    }
  }
}
async function ensureTabsInWindow(tabIds, windowId) {
  const movedIds = [];
  for (const tabId of tabIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.windowId !== windowId) {
        await chrome.tabs.move(tabId, { windowId, index: -1 });
        movedIds.push(tabId);
      }
    } catch (err) {
      if (!(err instanceof Error) || classifyExtensionError(err.message) !== "tab_gone") throw err;
    }
  }
  return movedIds;
}
async function ensureCanonicalGroupTitle(group) {
  const canonicalTitle = BROWSER_GROUP_TITLE;
  if (group.title === canonicalTitle) return group;
  const updated = await chrome.tabGroups.update(group.id, {
    title: canonicalTitle,
    color: OWNED_TAB_GROUP_COLOR
  });
  return { id: updated.id, windowId: updated.windowId, title: updated.title };
}
async function convergeOwnedGroupDuplicates(role, canonical, candidates) {
  for (const duplicate of candidates) {
    if (duplicate.id === canonical.id) continue;
    const tabs = await chrome.tabs.query({ groupId: duplicate.id });
    const tabIds = tabs.flatMap((tab) => {
      const id = tab.id;
      if (id === void 0 || tab.pendingUrl || tab.incognito) return [];
      const leases = [...automationSessions.entries()].filter(([, lease]) => lease.preferredTabId === id || lease.ownedTabIds.has(id));
      return leases.length === 1 && leases[0][1].owned && leases[0][1].windowId === tab.windowId && getOwnedWindowRole(leases[0][0]) === role ? [id] : [];
    });
    if (tabIds.length === 0) continue;
    await ensureTabsInWindow(tabIds, canonical.windowId);
    await chrome.tabs.group({ groupId: canonical.id, tabIds });
    updateOwnedSessionWindowForTabs(role, tabIds, canonical.windowId);
  }
  return canonical;
}
async function attachTabsToOwnedGroup(role, group, ids) {
  if (ids.length === 0) return group;
  await ensureTabsInWindow(ids, group.windowId);
  const tabs = await Promise.all(ids.map(async (id) => {
    try {
      return await chrome.tabs.get(id);
    } catch (err) {
      if (err instanceof Error && classifyExtensionError(err.message) === "tab_gone") return null;
      throw err;
    }
  }));
  const missing = tabs.filter((tab) => tab !== null && tab.id !== void 0 && tab.groupId !== group.id).map((tab) => tab.id);
  if (missing.length > 0) await chrome.tabs.group({ groupId: group.id, tabIds: missing });
  updateOwnedSessionWindowForTabs(role, ids, group.windowId);
  return group;
}
async function createOwnedGroup(role, windowId, ids) {
  if (ids.length === 0) throw new Error(`Cannot create ${role} tab group without tabs`);
  await ensureTabsInWindow(ids, windowId);
  const groupId = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
  ownedContainers[role].groupId = groupId;
  ownedContainers[role].windowId = windowId;
  if (role === "interactive") interactiveGroupLedger.add(groupId);
  await persistRuntimeState();
  let group;
  try {
    group = await chrome.tabGroups.update(groupId, {
      color: OWNED_TAB_GROUP_COLOR,
      title: BROWSER_GROUP_TITLE,
      collapsed: false
    });
  } catch (err) {
    if (!isMissingTabGroupError(err)) throw err;
    tabGroupsAvailable = false;
    ownedContainers[role].groupId = null;
    interactiveGroupLedger.delete(groupId);
    await persistRuntimeState();
    return null;
  }
  updateOwnedSessionWindowForTabs(role, ids, group.windowId);
  return { id: group.id, windowId: group.windowId, title: group.title };
}
async function ensureOwnedContainerGroup(role, fallbackWindowId, ids, retryMissingGroup = true) {
  if (role === "automation" || !tabGroupsAvailable) return null;
  const key = "opencli_browser_tab_groups_enabled";
  if ((await chrome.storage.local.get(key))[key] === false) return null;
  try {
    const candidates = await collectOwnedGroupCandidates();
    const selected = selectOwnedContainerGroupCandidate(candidates);
    let canonical = selected ? { id: selected.id, windowId: selected.windowId, title: selected.title } : null;
    if (canonical) {
      canonical = await convergeOwnedGroupDuplicates(role, canonical, candidates);
      canonical = await ensureCanonicalGroupTitle(canonical);
      canonical = await attachTabsToOwnedGroup(role, canonical, ids);
    } else if (fallbackWindowId !== null && ids.length > 0) {
      canonical = await createOwnedGroup(role, fallbackWindowId, ids);
    }
    if (canonical) {
      ownedContainers[role].windowId = canonical.windowId;
      ownedContainers[role].groupId = canonical.id;
      if (!interactiveGroupLedger.has(canonical.id)) {
        interactiveGroupLedger.add(canonical.id);
        await persistRuntimeState();
      }
    } else if (tabGroupsAvailable) {
      ownedContainers[role].groupId = null;
    }
    return canonical;
  } catch (err) {
    console.warn(`[opencli] Failed to ensure ${role} tab group: ${err instanceof Error ? err.message : String(err)}`);
    if (isMissingTabGroupError(err)) {
      if (retryMissingGroup) return ensureOwnedContainerGroup(role, fallbackWindowId, ids, false);
      ownedContainers[role].groupId = null;
      return null;
    }
    throw err;
  }
}
async function ensureOwnedContainerWindow(role, mode, cmd) {
  const container = ownedContainers[role];
  const idle = await findIdleWindow(role, getReservedIdleTabs(), tabGroupsAvailable);
  if (idle && (container.windowId === null || container.windowId === idle.windowId)) {
    container.windowId = idle.windowId;
    await focusOwnedWindowIfRequested(idle.windowId, mode);
    return { windowId: idle.windowId, initialTabId: idle.tabId, idle };
  }
  if (container.windowId !== null) {
    const windowId2 = container.windowId;
    try {
      await chrome.windows.get(windowId2);
    } catch (err) {
      if (!(err instanceof Error) || classifyExtensionError(err.message) !== "tab_gone") throw err;
      console.warn(`[opencli] Owned ${role} window ${windowId2} is unavailable: ${err instanceof Error ? err.message : String(err)}`);
      container.windowId = null;
      container.groupId = null;
    }
  }
  const group = await ensureOwnedContainerGroup(role, container.windowId, []);
  const windowId = group?.windowId ?? container.windowId;
  if (windowId !== null && (group || role === "automation" || hasBrowserAnchor(windowId))) {
    await focusOwnedWindowIfRequested(windowId, mode);
    return { windowId };
  }
  const minimize = mode === "background" && (await chrome.runtime.getPlatformInfo?.().catch(() => void 0))?.os === "mac";
  const win = await chromeMutation("windows.create", () => chrome.windows.create({
    url: BLANK_PAGE,
    type: "normal",
    ...minimize ? { state: "minimized" } : { focused: mode === "foreground", width: 1280, height: 900 }
  }), cmd);
  container.windowId = win.id;
  await persistRuntimeState();
  console.log(`[opencli] Created owned ${role} window ${container.windowId}`);
  const initial = win.tabs?.[0] ?? (await chrome.tabs.query({ windowId: win.id }))[0];
  const initialTabId = initial?.id;
  if (initialTabId && initial.status !== "complete") {
    await new Promise((resolve) => {
      const finish = () => {
        chrome.tabs.onUpdated.removeListener(listener);
        clearTimeout(timer);
        resolve();
      };
      const listener = (tabId, info) => {
        if (tabId === initialTabId && info.status === "complete") finish();
      };
      const timer = setTimeout(finish, 500);
      chrome.tabs.onUpdated.addListener(listener);
    });
  }
  return { windowId: container.windowId, initialTabId };
}
function hasBrowserAnchor(windowId) {
  return [...automationSessions.values()].some(
    (session) => session.owned && session.surface === "browser" && session.windowId === windowId && (session.preferredTabId !== null || session.ownedTabIds.size > 0)
  );
}
function initialTabIsAvailable(tabId) {
  if (tabId === void 0) return false;
  for (const session of automationSessions.values()) {
    if (session.preferredTabId === tabId || session.ownedTabIds.has(tabId)) return false;
  }
  return true;
}
async function createOwnedTabLease(leaseKey, initialUrl, placement, cmd) {
  return withLeaseMutation(() => createOwnedTabLeaseUnlocked(leaseKey, initialUrl, placement, cmd));
}
async function createOwnedTabLeaseUnlocked(leaseKey, initialUrl, placement, cmd) {
  if (cmd) commandBudgetMs(cmd);
  const current = automationSessions.get(leaseKey);
  if (current && !current.owned) {
    throw new CommandFailure("bound_tab_mutation_blocked", "This session is now bound to a user tab.", "Unbind the session before creating a tab.");
  }
  const targetUrl = initialUrl && isSafeNavigationUrl(initialUrl) ? initialUrl : BLANK_PAGE;
  const role = getOwnedWindowRole(leaseKey);
  if (placement && current === placement) ownedContainers[role].windowId ??= placement.windowId;
  const { windowId, initialTabId, idle } = await ensureOwnedContainerWindow(role, getWindowMode(leaseKey), cmd);
  let tab;
  const fresh = cmd?.op === "new-fresh";
  const initial = initialTabIsAvailable(initialTabId) ? await chrome.tabs.get(initialTabId) : void 0;
  const markerUrl = idle && initial?.url;
  if (initial && idle) {
    await consumeIdlePlaceholder(role, initial, windowId, idle.groupId);
    ownedContainers[role].groupId = idle.groupId;
  }
  if (initial && initialTabId !== void 0 && !(fresh && idle)) {
    tab = initial;
    if (!isTargetUrl(tab.url, targetUrl)) {
      tab = await chromeMutation("tabs.update", () => chrome.tabs.update(initialTabId, { url: targetUrl }), cmd);
      const settleMs = globalThis.__opencliTestInitialTabSettleMs ?? 300;
      if (settleMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleMs));
      }
      tab = await chrome.tabs.get(initialTabId);
    }
  } else {
    tab = await chromeMutation("tabs.create", () => chrome.tabs.create({ windowId, url: targetUrl, active: true }), cmd);
  }
  const tabId = tab.id;
  if (!tabId) throw new Error("Failed to create tab lease in automation container");
  const group = await ensureOwnedContainerGroup(role, windowId, [tabId]);
  const sessionWindowId = group?.windowId ?? tab.windowId;
  if (tab.windowId !== sessionWindowId) tab = await chrome.tabs.get(tabId);
  if (fresh && idle && initial && idle.tabId !== tabId && windowId === sessionWindowId) {
    const live = await chrome.tabs.query({ windowId }).catch(() => []);
    const old = live.find((t) => t.id === idle.tabId);
    if (old && !old.pendingUrl && !old.incognito && old.url === markerUrl && (old.groupId ?? -1) === (idle.groupId ?? -1) && live.some((t) => t.id === tabId)) {
      await chromeMutation("tabs.remove", () => chrome.tabs.remove(idle.tabId), cmd).catch(() => {
      });
    }
  }
  const mergedOwnedTabIds = current?.owned ? /* @__PURE__ */ new Set([...getSessionTabIds(current), tabId]) : /* @__PURE__ */ new Set([tabId]);
  setLeaseSession(leaseKey, {
    session: getSessionFromKey(leaseKey),
    surface: getSurfaceFromKey(leaseKey),
    kind: "owned",
    windowId: sessionWindowId,
    owned: true,
    preferredTabId: tabId,
    ownedTabIds: mergedOwnedTabIds
  });
  resetWindowIdleTimer(leaseKey);
  return { tabId, tab };
}
chrome.windows.onRemoved.addListener(async (windowId) => {
  await workerReady;
  for (const container of Object.values(ownedContainers)) {
    if (container.windowId === windowId) {
      container.windowId = null;
      container.groupId = null;
    }
  }
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (session.windowId === windowId) {
      console.log(`[opencli] ${session.surface} container closed (session=${session.session})`);
      if (session.idleTimer) clearTimeout(session.idleTimer);
      automationSessions.delete(leaseKey);
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
    }
  }
  await persistRuntimeState();
});
chrome.tabs?.onCreated?.addListener?.(async (tab) => {
  await workerReady;
  const tabId = tab.id;
  const openerTabId = tab.openerTabId;
  if (tabId === void 0 || openerTabId === void 0 || tab.incognito) return;
  for (const existing of automationSessions.values()) {
    if (existing.ownedTabIds.has(tabId) || existing.preferredTabId === tabId) return;
  }
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (!session.owned) continue;
    if (session.ownedTabIds.has(openerTabId) || session.preferredTabId === openerTabId) {
      session.ownedTabIds.add(tabId);
      const role = getOwnedWindowRole(leaseKey);
      if (role === "interactive" && tab.windowId === session.windowId && isDebuggableUrl(tab.url)) {
        void ensureOwnedContainerGroup(role, session.windowId, [tabId]).catch(() => {
        });
      }
      await persistRuntimeState();
      break;
    }
  }
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await workerReady;
  evictTab(tabId);
  let mutated = false;
  for (const [leaseKey, session] of automationSessions.entries()) {
    if (session.owned) {
      const hadOwned = session.ownedTabIds.delete(tabId);
      const wasPreferred = session.preferredTabId === tabId;
      if (!hadOwned && !wasPreferred) continue;
      mutated = true;
      if (session.ownedTabIds.size > 0) {
        if (wasPreferred) {
          session.preferredTabId = [...session.ownedTabIds].at(-1) ?? null;
        }
        continue;
      }
      if (session.idleTimer) clearTimeout(session.idleTimer);
      automationSessions.delete(leaseKey);
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
      console.log(`[opencli] Session ${session.session} detached from tab ${tabId} (tab closed)`);
    } else if (session.preferredTabId === tabId) {
      mutated = true;
      if (session.idleTimer) clearTimeout(session.idleTimer);
      automationSessions.delete(leaseKey);
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
      console.log(`[opencli] Session ${session.session} detached from tab ${tabId} (tab closed)`);
    }
  }
  if (mutated || automationSessions.size >= 0) {
    await persistRuntimeState();
  }
});
let initialized = false;
function initialize() {
  if (initialized) return;
  initialized = true;
  chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
  registerListeners();
  try {
    const registerFrameTracking$1 = registerFrameTracking;
    registerFrameTracking$1?.();
  } catch {
  }
  try {
    void chrome.storage?.local?.remove?.(REGISTRY_KEY)?.catch?.(() => {
    });
  } catch {
  }
  workerRecovered = false;
  let recoveryTimedOut = false;
  workerReady = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(recoveryTimer);
      workerRecovered = true;
      resolve();
    };
    const recoveryTimer = setTimeout(() => {
      recoveryTimedOut = true;
      console.warn(`[opencli] Startup recovery timed out after ${WORKER_RECOVERY_TIMEOUT_MS}ms; continuing`);
      finish();
    }, WORKER_RECOVERY_TIMEOUT_MS);
    void (async () => {
      await getCurrentContextId();
      if (recoveryTimedOut) return;
      await reconcileTargetLeaseRegistry(() => recoveryTimedOut);
    })().catch((err) => {
      console.warn(`[opencli] Startup recovery failed: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(finish);
  });
  void workerReady.then(() => connect());
  console.log("[opencli] OpenCLI extension initialized");
}
chrome.runtime.onInstalled.addListener(() => {
  initialize();
});
chrome.runtime.onStartup.addListener(() => {
  initialize();
});
initialize();
chrome.alarms.onAlarm.addListener(async (alarm) => {
  await workerReady;
  if (alarm.name === "keepalive") void connect();
  const leaseKey = leaseKeyFromAlarmName(alarm.name);
  if (!leaseKey) return;
  if ((activeCommandCounts.get(leaseKey) ?? 0) > 0) {
    resetWindowIdleTimer(leaseKey);
    return;
  }
  await releaseLease(leaseKey, { idle: true });
});
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "getStatus") {
    void (async () => {
      const contextId = await getCurrentContextId();
      const connected = ws?.readyState === WebSocket.OPEN;
      const extensionVersion = chrome.runtime.getManifest().version;
      const daemonVersion = connected ? await fetchDaemonVersion() : null;
      sendResponse({
        connected,
        reconnecting: reconnectTimer !== null,
        contextId,
        extensionVersion,
        daemonVersion
      });
    })();
    return true;
  }
  return false;
});
async function fetchDaemonVersion() {
  try {
    const res = await fetch(`http://${DAEMON_HOST}:${DAEMON_PORT}/status`, {
      method: "GET",
      headers: { "X-OpenCLI": "1" },
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body.daemonVersion === "string" ? body.daemonVersion : null;
  } catch {
    return null;
  }
}
async function handleCommand(cmd) {
  if (cmd.deadlineAt != null && cmd.deadlineAt > 0 && cmd.deadlineAt <= Date.now()) {
    return errorResult(cmd.id, new CommandFailure("command_expired", "Command expired before dispatch."));
  }
  if (cmd.action === "chrome-describe" || cmd.action === "chrome-call") {
    try {
      if (cmd.action === "chrome-describe") return { id: cmd.id, ok: true, data: await describeChrome(cmd.chromeMethod) };
      return await withLeaseMutation(async () => ({ id: cmd.id, ok: true, data: await callChrome(
        cmd.chromeMethod ?? "",
        cmd.chromeArgs ?? [],
        getReservedIdleTabs(),
        /* @__PURE__ */ new Set([...interactiveGroupLedger, ...Object.values(ownedContainers).map((c) => c.groupId).filter((id) => id !== null)])
      ) }));
    } catch (error) {
      return errorResult(cmd.id, error);
    }
  }
  if (cmd.action === "sessions") {
    try {
      return await handleListSessions(cmd);
    } catch (error) {
      return errorResult(cmd.id, error);
    }
  }
  const session = getSessionName(cmd.session);
  const surface = getCommandSurface(cmd);
  const leaseKey = getLeaseKey(session, surface);
  if (closingLeases.has(leaseKey)) {
    return errorResult(cmd.id, new CommandFailure("session_busy", "This session is closing; retry after cleanup finishes."));
  }
  if (cmd.windowMode === "foreground" || cmd.windowMode === "background") {
    setSessionOverride(leaseKey, { windowMode: cmd.windowMode });
  }
  if (surface === "adapter" && (cmd.siteSession === "persistent" || cmd.siteSession === "ephemeral")) {
    setSessionOverride(leaseKey, { lifecycle: cmd.siteSession });
  }
  if (cmd.idleTimeout != null && cmd.idleTimeout > 0) {
    setSessionOverride(leaseKey, { idleTimeoutMs: cmd.idleTimeout * 1e3 });
  }
  resetWindowIdleTimer(leaseKey);
  activeCommandCounts.set(leaseKey, (activeCommandCounts.get(leaseKey) ?? 0) + 1);
  try {
    switch (cmd.action) {
      case "exec":
        return await handleExec(cmd, leaseKey);
      case "navigate":
        return await handleNavigate(cmd, leaseKey);
      case "tabs":
        return await handleTabs(cmd, leaseKey);
      case "cookies":
        return await handleCookies(cmd);
      case "screenshot":
        return await handleScreenshot(cmd, leaseKey);
      case "close-owned-tab":
      case "close-window":
        return await handleCloseWindow(cmd, leaseKey);
      case "cdp":
        return await handleCdp(cmd, leaseKey);
      case "set-file-input":
        return await handleSetFileInput(cmd, leaseKey);
      case "insert-text":
        return await handleInsertText(cmd, leaseKey);
      case "bind":
        return await handleBind(cmd, leaseKey);
      case "network-capture-start":
        return await handleNetworkCaptureStart(cmd, leaseKey);
      case "network-capture-read":
        return await handleNetworkCaptureRead(cmd, leaseKey);
      case "wait-download":
        return await handleWaitDownload(cmd);
      case "frames":
        return await handleFrames(cmd, leaseKey);
      case "interact":
        return await handleInteract(cmd, leaseKey);
      case "console":
        return await handleConsole(cmd, leaseKey);
      case "dialog":
        return await handleDialogCommand(cmd, leaseKey);
      case "finish":
        return await handleFinish(cmd, leaseKey);
      default:
        return { id: cmd.id, ok: false, error: `Unknown action: ${cmd.action}` };
    }
  } catch (err) {
    return errorResult(cmd.id, err);
  } finally {
    const remaining = (activeCommandCounts.get(leaseKey) ?? 1) - 1;
    if (remaining <= 0) activeCommandCounts.delete(leaseKey);
    else activeCommandCounts.set(leaseKey, remaining);
    resetWindowIdleTimer(leaseKey);
  }
}
const BLANK_PAGE = "about:blank";
function isDebuggableUrl(url) {
  if (!url) return true;
  return url.startsWith("http://") || url.startsWith("https://") || url === "about:blank" || url.startsWith("data:");
}
function isSafeNavigationUrl(url) {
  return url.startsWith("http://") || url.startsWith("https://");
}
function normalizeUrlForComparison(url) {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && parsed.port === "443" || parsed.protocol === "http:" && parsed.port === "80") {
      parsed.port = "";
    }
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.protocol}//${parsed.host}${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}
function isTargetUrl(currentUrl, targetUrl) {
  return normalizeUrlForComparison(currentUrl) === normalizeUrlForComparison(targetUrl);
}
function getUrlOrigin(url) {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
function boundIdentityMatches(tab, snap) {
  if (typeof tab.id === "number" && tab.id !== snap.tabId) return false;
  const liveOrigin = getUrlOrigin(tab.url) ?? "";
  if (!snap.origin) return true;
  if (!liveOrigin) return true;
  return liveOrigin === snap.origin;
}
function assertBoundTabIdentity(leaseKey, session, tab) {
  if (!session.owned && session.bindIdentity && !boundIdentityMatches(tab, session.bindIdentity)) {
    automationSessions.delete(leaseKey);
    void persistRuntimeState();
    throw new CommandFailure(
      "bind_identity_mismatch",
      `Bound tab for session "${session.session}" no longer matches the snapshot taken at bind (${session.bindIdentity.origin}).`,
      'Focus the original tab and run "opencli browser bind" again.'
    );
  }
}
function enumerateCrossOriginFrames(tree) {
  const frames = [];
  function collect(node, accessibleOrigin) {
    for (const child of node.childFrames || []) {
      const frame = child.frame;
      const frameUrl = frame.url || frame.unreachableUrl || "";
      const frameOrigin = getUrlOrigin(frameUrl);
      if (accessibleOrigin && frameOrigin && frameOrigin === accessibleOrigin) {
        collect(child, frameOrigin);
        continue;
      }
      frames.push({
        index: frames.length,
        frameId: frame.id,
        url: frameUrl,
        name: frame.name || ""
      });
    }
  }
  const rootFrame = tree?.frameTree?.frame;
  const rootUrl = rootFrame?.url || rootFrame?.unreachableUrl || "";
  collect(tree.frameTree, getUrlOrigin(rootUrl));
  return frames;
}
function setLeaseSession(leaseKey, session) {
  if (session.preferredTabId !== null && closingTabs.has(session.preferredTabId)) {
    throw new CommandFailure("session_busy", "This tab is closing; wait for cleanup to finish.");
  }
  const existing = automationSessions.get(leaseKey);
  if (existing?.idleTimer) clearTimeout(existing.idleTimer);
  const timeout = getIdleTimeout(leaseKey);
  automationSessions.set(leaseKey, {
    ...makeSession(leaseKey, session),
    idleTimer: null,
    idleDeadlineAt: timeout <= 0 ? 0 : Date.now() + timeout,
    lastActivityAt: Date.now()
  });
  void persistRuntimeState();
}
async function resolveCommandTabId(cmd) {
  if (cmd.page) return resolveTabId$1(cmd.page);
  return void 0;
}
async function resolveTab(tabId, leaseKey, initialUrl, cmd) {
  const existingSession = automationSessions.get(leaseKey);
  if (tabId !== void 0) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const session = existingSession;
      const trackedIds = session ? getSessionTabIds(session) : [];
      const matchesSession = session ? session.owned ? trackedIds.length > 0 ? trackedIds.includes(tabId) : tab.windowId === session.windowId : session.preferredTabId === tabId : false;
      if (isDebuggableUrl(tab.url) && matchesSession) {
        if (session) assertBoundTabIdentity(leaseKey, session, tab);
        return { tabId, tab };
      }
      if (session && !session.owned) {
        throw new CommandFailure(
          matchesSession ? "bound_tab_not_debuggable" : "bound_tab_mismatch",
          matchesSession ? `Bound tab for session "${session.session}" is not debuggable (${tab.url ?? "unknown URL"}).` : `Target tab is not the tab bound to session "${session.session}".`,
          'Run "opencli browser bind" again on a debuggable http(s) tab.'
        );
      }
      if (session && !matchesSession && session.preferredTabId === null && isDebuggableUrl(tab.url)) {
        console.warn(`[opencli] Tab ${tabId} drifted to window ${tab.windowId}, moving back to ${session.windowId}`);
        try {
          await chrome.tabs.move(tabId, { windowId: session.windowId, index: -1 });
          const moved = await chrome.tabs.get(tabId);
          if (moved.windowId === session.windowId && isDebuggableUrl(moved.url)) {
            return { tabId, tab: moved };
          }
        } catch (moveErr) {
          console.warn(`[opencli] Failed to move tab back: ${moveErr}`);
        }
      } else if (!isDebuggableUrl(tab.url)) {
        console.warn(`[opencli] Tab ${tabId} URL is not debuggable (${tab.url}), re-resolving`);
      }
    } catch (err) {
      if (err instanceof CommandFailure) throw err;
      if (existingSession && !existingSession.owned) {
        automationSessions.delete(leaseKey);
        throw new CommandFailure(
          "bound_tab_gone",
          `Bound tab for session "${existingSession.session}" no longer exists.`,
          'Run "opencli browser bind" again, then retry the command.'
        );
      }
      console.warn(`[opencli] Tab ${tabId} no longer exists, re-resolving`);
    }
  }
  const existingPreferredTabId = existingSession?.preferredTabId ?? null;
  if (existingSession && existingPreferredTabId !== null) {
    const session = existingSession;
    try {
      const preferredTab = await chrome.tabs.get(existingPreferredTabId);
      if (isDebuggableUrl(preferredTab.url)) {
        assertBoundTabIdentity(leaseKey, session, preferredTab);
        return { tabId: preferredTab.id, tab: preferredTab };
      }
      if (!session.owned) {
        throw new CommandFailure(
          "bound_tab_not_debuggable",
          `Bound tab for session "${session.session}" is not debuggable (${preferredTab.url ?? "unknown URL"}).`,
          'Switch the tab to an http(s) page or run "opencli browser bind" on another tab.'
        );
      }
    } catch (err) {
      if (err instanceof CommandFailure) throw err;
      if (session.owned) {
        session.ownedTabIds.delete(existingPreferredTabId);
        for (const fallbackId of [...session.ownedTabIds].reverse()) {
          try {
            const fallbackTab = await chrome.tabs.get(fallbackId);
            if (isDebuggableUrl(fallbackTab.url)) {
              session.preferredTabId = fallbackId;
              void persistRuntimeState();
              return { tabId: fallbackId, tab: fallbackTab };
            }
          } catch {
            session.ownedTabIds.delete(fallbackId);
          }
        }
      }
      await removeLeaseSession(leaseKey);
      if (!session.owned) {
        throw new CommandFailure(
          "bound_tab_gone",
          `Bound tab for session "${session.session}" no longer exists.`,
          'Run "opencli browser bind" again, then retry the command.'
        );
      }
      return createOwnedTabLease(leaseKey, initialUrl, void 0, cmd);
    }
  }
  if (!existingSession || existingSession.owned && existingSession.preferredTabId === null) {
    return createOwnedTabLease(leaseKey, initialUrl, void 0, cmd);
  }
  if (!existingSession.owned) throw new CommandFailure("bound_tab_gone", "The bound tab is unavailable. Bind the session again.");
  return createOwnedTabLease(leaseKey, initialUrl, existingSession, cmd);
}
async function pageScopedResult(id, tabId, data) {
  try {
    return { id, ok: true, data, page: await resolveTargetId(tabId) };
  } catch {
    throw new CommandFailure(
      "command_result_unknown",
      "The page identity was lost after dispatch.",
      "Verify the action in Chrome before retrying."
    );
  }
}
async function resolveTabId(tabId, leaseKey, initialUrl, cmd) {
  const resolved = await resolveTab(tabId, leaseKey, initialUrl, cmd);
  return resolved.tabId;
}
async function resolvePageTabId(cmd, leaseKey) {
  return resolveTabId(await resolveCommandTabId(cmd), leaseKey, void 0, cmd);
}
async function listAutomationTabs(leaseKey) {
  const session = automationSessions.get(leaseKey);
  if (!session) return [];
  if (!session.owned) {
    if (session.preferredTabId === null) return [];
    try {
      return [await chrome.tabs.get(session.preferredTabId)];
    } catch {
      automationSessions.delete(leaseKey);
      return [];
    }
  }
  const trackedIds = getSessionTabIds(session);
  if (trackedIds.length > 0) {
    const liveTabs = [];
    let pruned = false;
    for (const id of trackedIds) {
      try {
        liveTabs.push(await chrome.tabs.get(id));
      } catch {
        session.ownedTabIds.delete(id);
        pruned = true;
      }
    }
    if (liveTabs.length === 0) {
      automationSessions.delete(leaseKey);
      void persistRuntimeState();
      return [];
    }
    if (session.preferredTabId !== null && !liveTabs.some((t) => t.id === session.preferredTabId)) {
      session.preferredTabId = liveTabs[liveTabs.length - 1].id ?? null;
      pruned = true;
    }
    if (pruned) void persistRuntimeState();
    return liveTabs;
  }
  try {
    return await chrome.tabs.query({ windowId: session.windowId });
  } catch {
    automationSessions.delete(leaseKey);
    return [];
  }
}
async function listAutomationWebTabs(leaseKey) {
  const tabs = await listAutomationTabs(leaseKey);
  return tabs.filter((tab) => isDebuggableUrl(tab.url));
}
function commandBudgetMs(cmd) {
  if (typeof cmd.deadlineAt === "number" && cmd.deadlineAt > 0) {
    const remaining = cmd.deadlineAt - Date.now();
    if (remaining <= 0) throw new CommandFailure("command_expired", "Command expired before dispatch.");
    return Math.max(1, remaining - Math.min(5e3, Math.floor(remaining / 5)));
  }
  if (typeof cmd.timeout === "number" && cmd.timeout > 0) {
    return Math.max(1e4, cmd.timeout * 1e3 - 5e3);
  }
  return void 0;
}
function classifyExtensionError(message) {
  if (/Inspected target navigated|Target closed/.test(message)) return "target_navigated";
  if (/Detached while handling command/.test(message)) return "detached_mid_command";
  if (/CDP command .* timed out/.test(message)) return "cdp_timeout";
  if (/attach failed|Debugger is not attached/.test(message)) return "attach_failed";
  if (/No tab with id|no longer exists|No window with id/.test(message)) return "tab_gone";
  return void 0;
}
function errorResult(id, err) {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof CommandFailure || err instanceof ChromeApiError) {
    return { id, ok: false, error: message, errorCode: err.code, ...err.hint ? { errorHint: err.hint } : {} };
  }
  const errorCode = classifyExtensionError(message);
  return { id, ok: false, error: message, ...errorCode ? { errorCode } : {} };
}
async function settleAfterNavigation(cmd, leaseKey, tabId, code) {
  const session = automationSessions.get(leaseKey);
  const matchesLease = (tab) => {
    if (!session || automationSessions.get(leaseKey) !== session || !isDebuggableUrl(tab.url)) return false;
    if (!session.owned) {
      if (session.preferredTabId !== tabId) return false;
      assertBoundTabIdentity(leaseKey, session, tab);
      return true;
    }
    const tracked = getSessionTabIds(session);
    if (tracked.length > 0) return tracked.includes(tabId);
    return tab.windowId === session.windowId;
  };
  const initial = await chrome.tabs.get(tabId);
  if (!matchesLease(initial) || initial.pendingUrl) throw new CommandFailure("stale_page", "Navigation target is no longer available.");
  const url = initial.url;
  const run = () => evaluateAsync(tabId, code, getSurfaceFromKey(leaseKey) === "browser", commandBudgetMs(cmd));
  let cancellation;
  const onDetach = (source, reason) => {
    if (reason === "canceled_by_user" && (source.tabId === tabId || source.targetId === cmd.page)) {
      cancellation = { id: cmd.id, ok: false, errorCode: "detached_mid_command", error: "Debugger cancelled by the user." };
    }
  };
  const stillCurrent = async () => {
    const [tab, targets] = await Promise.all([chrome.tabs.get(tabId), chrome.debugger.getTargets()]);
    if (cancellation || !url || tab.url !== url || tab.pendingUrl || !matchesLease(tab) || cmd.deadlineAt != null && Date.now() >= cmd.deadlineAt) return false;
    return targets.some((t) => t.type === "page" && t.tabId === tabId && t.id === cmd.page);
  };
  chrome.debugger.onDetach.addListener(onDetach);
  try {
    const data = await run();
    return cancellation ?? pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    if (cancellation) return cancellation;
    const failure = errorResult(cmd.id, err);
    if (failure.errorCode !== "detached_mid_command") return failure;
    try {
      if (!await stillCurrent()) return cancellation ?? failure;
      const data = await run();
      if (await stillCurrent()) return { id: cmd.id, ok: true, data, page: cmd.page };
    } catch {
    }
    return cancellation ?? failure;
  } finally {
    chrome.debugger.onDetach.removeListener(onDetach);
  }
}
async function handleExec(cmd, leaseKey) {
  if (!cmd.code) return { id: cmd.id, ok: false, error: "Missing code" };
  try {
    const cmdTabId = await resolveCommandTabId(cmd);
    if (cmd.navigationSettle === true) {
      if (cmdTabId === void 0 || cmd.frameIndex != null) throw new CommandFailure("stale_page", "Expected the navigation target.");
      return await settleAfterNavigation(cmd, leaseKey, cmdTabId, cmd.code);
    }
    const tabId = await resolveTabId(cmdTabId, leaseKey, void 0, cmd);
    const aggressive = getSurfaceFromKey(leaseKey) === "browser";
    if (cmd.frameIndex != null) {
      const tree = await getFrameTree(tabId);
      const frames = await withFrameTargets(tabId, tree, enumerateCrossOriginFrames(tree));
      if (cmd.frameIndex < 0 || cmd.frameIndex >= frames.length) {
        return { id: cmd.id, ok: false, error: `Frame index ${cmd.frameIndex} out of range (${frames.length} cross-origin frames available)` };
      }
      const data2 = await evaluateInFrame(tabId, cmd.code, frames[cmd.frameIndex].frameId, aggressive, commandBudgetMs(cmd));
      return pageScopedResult(cmd.id, tabId, data2);
    }
    const data = await evaluateAsync(tabId, cmd.code, aggressive, commandBudgetMs(cmd));
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
async function handleFrames(cmd, leaseKey) {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const tree = await getFrameTree(tabId);
    const frames = await withFrameTargets(tabId, tree, enumerateCrossOriginFrames(tree));
    return { id: cmd.id, ok: true, data: frames };
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
const INTERNAL_NON_FRAME_URL_RE = /^(?:devtools|chrome|chrome-extension|chrome-untrusted|edge):/i;
function collectFrameTreeIds(node, out) {
  if (!node || typeof node !== "object") return;
  if (typeof node.frame?.id === "string" && node.frame.id) {
    out.add(node.frame.id);
  }
  if (Array.isArray(node.childFrames)) {
    for (const child of node.childFrames) {
      collectFrameTreeIds(child, out);
    }
  }
}
async function withFrameTargets(tabId, tree, frames) {
  const oopif = typeof getIframeTargets === "function" ? await getIframeTargets(tabId).catch(() => []) : [];
  const known = new Set(frames.map((frame) => frame.frameId));
  collectFrameTreeIds(tree?.frameTree, known);
  const rootUrl = typeof tree?.frameTree?.frame?.url === "string" ? tree.frameTree.frame.url : "";
  const merged = [...frames];
  for (const target of [...oopif].sort((a, b) => a.targetId.localeCompare(b.targetId))) {
    if (known.has(target.targetId)) continue;
    if (INTERNAL_NON_FRAME_URL_RE.test(target.url)) continue;
    if (rootUrl && target.url === rootUrl) continue;
    merged.push({ index: merged.length, frameId: target.targetId, url: target.url, name: target.name });
  }
  return merged;
}
function preferOwnedTab(leaseKey, tabId) {
  const session = automationSessions.get(leaseKey);
  if (!session?.owned) return;
  const merged = /* @__PURE__ */ new Set([...getSessionTabIds(session), tabId]);
  setLeaseSession(leaseKey, {
    session: session.session,
    surface: session.surface,
    kind: session.kind,
    windowId: session.windowId,
    owned: true,
    preferredTabId: tabId,
    ownedTabIds: merged
  });
}
async function handleNavigate(cmd, leaseKey) {
  if (!cmd.url) return { id: cmd.id, ok: false, error: "Missing url" };
  if (!isSafeNavigationUrl(cmd.url)) {
    return { id: cmd.id, ok: false, error: "Blocked URL scheme -- only http:// and https:// are allowed" };
  }
  const cmdTabId = await resolveCommandTabId(cmd);
  const resolved = await resolveTab(cmdTabId, leaseKey, void 0, cmd);
  const tabId = resolved.tabId;
  const beforeTab = resolved.tab ?? await chrome.tabs.get(tabId);
  const beforeNormalized = normalizeUrlForComparison(beforeTab.url);
  const targetUrl = cmd.url;
  if (beforeTab.status === "complete" && isTargetUrl(beforeTab.url, targetUrl)) {
    return pageScopedResult(cmd.id, tabId, { title: beforeTab.title, url: beforeTab.url, timedOut: false });
  }
  if (!hasActiveNetworkCapture(tabId)) {
    await detach(tabId);
  }
  await chromeMutation("tabs.update", () => chrome.tabs.update(tabId, { url: targetUrl }), cmd);
  let timedOut = false;
  await new Promise((resolve) => {
    let settled = false;
    let checkTimer = null;
    let timeoutTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      if (checkTimer) clearTimeout(checkTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      resolve();
    };
    const isNavigationDone = (url) => {
      return isTargetUrl(url, targetUrl) || normalizeUrlForComparison(url) !== beforeNormalized;
    };
    const listener = (id, info, tab2) => {
      if (id !== tabId) return;
      if (info.status === "complete" && isNavigationDone(tab2.url ?? info.url)) {
        finish();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    checkTimer = setTimeout(async () => {
      try {
        const currentTab = await chrome.tabs.get(tabId);
        if (currentTab.status === "complete" && isNavigationDone(currentTab.url)) {
          finish();
        }
      } catch {
      }
    }, 100);
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      console.warn(`[opencli] Navigate to ${targetUrl} timed out after 15s`);
      finish();
    }, 15e3);
  });
  let tab = await chrome.tabs.get(tabId);
  const postNavigationSession = automationSessions.get(leaseKey);
  if (postNavigationSession && tab.windowId !== postNavigationSession.windowId) {
    console.warn(`[opencli] Tab ${tabId} drifted to window ${tab.windowId} during navigation, moving back to ${postNavigationSession.windowId}`);
    try {
      await chrome.tabs.move(tabId, { windowId: postNavigationSession.windowId, index: -1 });
      tab = await chrome.tabs.get(tabId);
    } catch (moveErr) {
      console.warn(`[opencli] Failed to recover drifted tab: ${moveErr}`);
    }
  }
  if (postNavigationSession && !postNavigationSession.owned && postNavigationSession.bindIdentity && tab.id !== void 0) {
    postNavigationSession.bindIdentity = {
      tabId: tab.id,
      url: tab.url ?? "",
      title: tab.title ?? "",
      origin: getUrlOrigin(tab.url) ?? ""
    };
    void persistRuntimeState();
  }
  return pageScopedResult(cmd.id, tabId, { title: tab.title, url: tab.url, timedOut });
}
async function handleTabs(cmd, leaseKey) {
  const session = automationSessions.get(leaseKey);
  if (session && !session.owned && cmd.op !== "list") {
    return {
      id: cmd.id,
      ok: false,
      errorCode: "bound_tab_mutation_blocked",
      error: `Session "${session.session}" is bound to a user tab; tab new/select/close requires an owned OpenCLI session.`,
      errorHint: "Unbind the session first, or use a different session for owned OpenCLI tabs."
    };
  }
  switch (cmd.op) {
    case "list": {
      const tabs = await listAutomationWebTabs(leaseKey);
      const data = await Promise.all(tabs.map(async (t, i) => {
        let page;
        try {
          page = t.id ? await resolveTargetId(t.id) : void 0;
        } catch {
        }
        return { index: i, page, url: t.url, title: t.title, active: t.active };
      }));
      return { id: cmd.id, ok: true, data };
    }
    case "new":
    case "new-fresh": {
      if (cmd.url && !isSafeNavigationUrl(cmd.url)) {
        return { id: cmd.id, ok: false, error: "Blocked URL scheme -- only http:// and https:// are allowed" };
      }
      const created = await createOwnedTabLease(leaseKey, cmd.url, session, cmd);
      return pageScopedResult(cmd.id, created.tabId, { url: created.tab?.url });
    }
    case "close": {
      const closeTargetInLease = async (targetTabId) => {
        const closedPage = await resolveTargetId(targetTabId).catch(() => void 0);
        const currentSession = automationSessions.get(leaseKey);
        if (currentSession?.owned) {
          const tracked = getSessionTabIds(currentSession);
          const remaining = tracked.filter((id) => id !== targetTabId);
          if (tracked.length > 0 && remaining.length === 0) {
            await releaseLease(leaseKey);
          } else {
            currentSession.ownedTabIds.delete(targetTabId);
            if (currentSession.preferredTabId === targetTabId) {
              currentSession.preferredTabId = remaining[remaining.length - 1] ?? null;
            }
            if (!isTabSharedWithOtherLease(leaseKey, targetTabId)) {
              await safeDetach(targetTabId);
              await chrome.tabs.remove(targetTabId);
              evictTab(targetTabId);
            }
            await persistRuntimeState();
          }
          return { id: cmd.id, ok: true, data: { closed: closedPage } };
        }
        if (currentSession?.preferredTabId === targetTabId) {
          await releaseLease(leaseKey);
        } else {
          await safeDetach(targetTabId);
          await chrome.tabs.remove(targetTabId);
        }
        return { id: cmd.id, ok: true, data: { closed: closedPage } };
      };
      if (cmd.index !== void 0) {
        const tabs = await listAutomationWebTabs(leaseKey);
        const target = tabs[cmd.index];
        if (!target?.id) return { id: cmd.id, ok: false, error: `Tab index ${cmd.index} not found` };
        return closeTargetInLease(target.id);
      }
      if (cmd.page !== void 0 && session?.owned) {
        let tabId2;
        try {
          tabId2 = await resolveCommandTabId(cmd);
        } catch {
          return { id: cmd.id, ok: false, error: `Page no longer exists` };
        }
        if (tabId2 === void 0) {
          return { id: cmd.id, ok: false, error: `Page no longer exists` };
        }
        let tab;
        try {
          tab = await chrome.tabs.get(tabId2);
        } catch {
          return { id: cmd.id, ok: false, error: `Page no longer exists` };
        }
        if (!session.ownedTabIds.has(tabId2) && session.preferredTabId !== tabId2 && tab.windowId !== session.windowId) {
          return { id: cmd.id, ok: false, error: `Page is not in the automation container` };
        }
        return closeTargetInLease(tabId2);
      }
      const tabId = await resolvePageTabId(cmd, leaseKey);
      return closeTargetInLease(tabId);
    }
    case "select": {
      if (cmd.index === void 0 && cmd.page === void 0)
        return { id: cmd.id, ok: false, error: "Missing index or page" };
      const cmdTabId = await resolveCommandTabId(cmd);
      if (cmdTabId !== void 0) {
        const session2 = automationSessions.get(leaseKey);
        let tab;
        try {
          tab = await chrome.tabs.get(cmdTabId);
        } catch {
          return { id: cmd.id, ok: false, error: `Page no longer exists` };
        }
        if (!session2 || !session2.ownedTabIds.has(cmdTabId) && session2.preferredTabId !== cmdTabId && tab.windowId !== session2.windowId) {
          return { id: cmd.id, ok: false, error: `Page is not in the automation container` };
        }
        await chrome.tabs.update(cmdTabId, { active: true });
        preferOwnedTab(leaseKey, cmdTabId);
        return pageScopedResult(cmd.id, cmdTabId, { selected: true });
      }
      const tabs = await listAutomationWebTabs(leaseKey);
      const target = tabs[cmd.index];
      if (!target?.id) return { id: cmd.id, ok: false, error: `Tab index ${cmd.index} not found` };
      await chrome.tabs.update(target.id, { active: true });
      preferOwnedTab(leaseKey, target.id);
      return pageScopedResult(cmd.id, target.id, { selected: true });
    }
    default:
      return { id: cmd.id, ok: false, error: `Unknown tabs op: ${cmd.op}` };
  }
}
async function handleCookies(cmd) {
  if (!cmd.domain && !cmd.url) {
    return { id: cmd.id, ok: false, error: "Cookie scope required: provide domain or url to avoid dumping all cookies" };
  }
  const details = {};
  if (cmd.domain) details.domain = cmd.domain;
  if (cmd.url) details.url = cmd.url;
  const cookies = await chrome.cookies.getAll(details);
  const data = cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    expirationDate: c.expirationDate
  }));
  return { id: cmd.id, ok: true, data };
}
async function handleScreenshot(cmd, leaseKey) {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const data = await screenshot(tabId, {
      format: cmd.format,
      quality: cmd.quality,
      fullPage: cmd.fullPage,
      width: cmd.width,
      height: cmd.height
    });
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
const CDP_ALLOWLIST = /* @__PURE__ */ new Set([
  // Agent DOM context
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "DOM.enable",
  "DOM.getDocument",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.focus",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.scrollIntoViewIfNeeded",
  "DOMSnapshot.captureSnapshot",
  // Native input events
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  // Page metrics & screenshots
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "Page.getFrameTree",
  "Page.handleJavaScriptDialog",
  // Runtime.enable needed for CDP attach setup (Runtime.evaluate goes through 'exec' action)
  "Runtime.enable",
  // Emulation (used by screenshot full-page)
  "Emulation.setDeviceMetricsOverride",
  "Emulation.clearDeviceMetricsOverride"
]);
async function handleCdp(cmd, leaseKey) {
  if (!cmd.cdpMethod) return { id: cmd.id, ok: false, error: "Missing cdpMethod" };
  if (!CDP_ALLOWLIST.has(cmd.cdpMethod)) {
    return { id: cmd.id, ok: false, error: `CDP method not permitted: ${cmd.cdpMethod}` };
  }
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const aggressive = getSurfaceFromKey(leaseKey) === "browser";
    await ensureAttached(tabId, aggressive);
    const params = cmd.cdpParams ?? {};
    const routeFrameId = typeof params.frameId === "string" && params.sessionId === "target" ? params.frameId : void 0;
    const routeTargetUrl = typeof params.targetUrl === "string" ? params.targetUrl : void 0;
    const data = routeFrameId ? await sendCommandInFrameTarget(tabId, routeFrameId, cmd.cdpMethod, stripOpenCliFrameRoutingParams(params, true), aggressive, commandBudgetMs(cmd) ?? 3e4, routeTargetUrl) : await sendDebuggerCommand(
      { tabId },
      cmd.cdpMethod,
      stripOpenCliFrameRoutingParams(params, false),
      commandBudgetMs(cmd)
    );
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
function stripOpenCliFrameRoutingParams(params, stripFrameId) {
  const { sessionId, frameId, targetUrl, ...rest } = params;
  if (!stripFrameId && frameId !== void 0) return { ...rest, frameId };
  return rest;
}
async function handleListSessions(cmd) {
  await workerReady;
  const entries = await Promise.all([...automationSessions.values()].map(async (lease) => {
    const rawTabs = [];
    const trackedIds = getSessionTabIds(lease);
    if (trackedIds.length > 0) {
      for (const id of trackedIds) {
        try {
          const tab = await chrome.tabs.get(id);
          if (isDebuggableUrl(tab.url)) rawTabs.push(tab);
        } catch {
        }
      }
    } else {
      try {
        const winTabs = await chrome.tabs.query({ windowId: lease.windowId });
        rawTabs.push(...winTabs.filter((t) => isDebuggableUrl(t.url)));
      } catch {
      }
    }
    const tabs = await Promise.all(rawTabs.map(async (tab) => {
      let page;
      if (tab.id !== void 0) {
        try {
          page = await resolveTargetId(tab.id);
        } catch {
        }
      }
      return {
        ...page ? { page } : {},
        ...tab.url !== void 0 ? { url: tab.url } : {},
        ...tab.title !== void 0 ? { title: tab.title } : {},
        active: !!tab.active
      };
    }));
    return {
      session: lease.session,
      surface: lease.surface,
      kind: lease.kind,
      ownership: lease.ownership,
      lifecycle: lease.lifecycle,
      windowRole: lease.windowRole,
      contextId: lease.contextId,
      windowId: lease.windowId,
      tabs,
      lastActivityAt: lease.lastActivityAt ?? null,
      idleDeadlineAt: lease.idleDeadlineAt > 0 ? lease.idleDeadlineAt : null
    };
  }));
  entries.sort((a, b) => a.surface.localeCompare(b.surface) || a.session.localeCompare(b.session));
  return { id: cmd.id, ok: true, data: { sessions: entries } };
}
async function handleCloseWindow(cmd, leaseKey) {
  if (cmd.action === "close-owned-tab") {
    return withLeaseMutation(async () => {
      if ((activeCommandCounts.get(leaseKey) ?? 0) > 1) {
        throw new CommandFailure("session_busy", "Cannot close a tab while another command is using this session.");
      }
      closingLeases.add(leaseKey);
      const closingTabIds = [];
      try {
        const session = automationSessions.get(leaseKey);
        if (!session?.owned) {
          await releaseLeaseUnlocked(leaseKey);
          return { id: cmd.id, ok: true, data: { closed: true, session: getSessionFromKey(leaseKey), tabCleanup: "no-owned-tab" } };
        }
        const tabIds = getSessionTabIds(session);
        if (tabIds.length === 0) {
          throw new CommandFailure("owned_tab_identity_missing", "Cannot close an owned lease without a tab identity.");
        }
        if (tabIds.some((id) => isTabSharedWithOtherLease(leaseKey, id))) {
          throw new CommandFailure("session_busy", "Another session also uses this tab; release that session before closing it.");
        }
        const role = getOwnedWindowRole(leaseKey);
        const liveToClose = [];
        for (const id of tabIds) {
          closingTabIds.push(id);
          closingTabs.add(id);
          try {
            const tab = await chrome.tabs.get(id);
            if (tab.pendingUrl || !hasOwnedPlacement(tab, session.windowId, role)) {
              if (tabIds.length === 1) {
                throw new CommandFailure(
                  "owned_tab_identity_missing",
                  "The leased tab moved or is navigating. It was left open.",
                  "Check the tab in Chrome before retrying cleanup."
                );
              }
              continue;
            }
            liveToClose.push(tab);
          } catch (err) {
            if (err instanceof CommandFailure || tabIds.length === 1) throw err;
          }
        }
        let tabToPark = null;
        if (liveToClose.length > 0 && typeof chrome.windows?.getAll === "function") {
          const allWindows = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => null);
          const normalWindows = Array.isArray(allWindows) ? allWindows.filter((w) => !w.incognito) : null;
          if (normalWindows && normalWindows.length === 1 && normalWindows[0].id === session.windowId) {
            const winTabs = await chrome.tabs.query({ windowId: session.windowId }).catch(() => null);
            const closingSet = new Set(liveToClose.map((t) => t.id));
            if (Array.isArray(winTabs) && winTabs.length > 0 && winTabs.every((t) => closingSet.has(t.id))) {
              tabToPark = liveToClose.pop() ?? null;
            }
          }
        }
        for (const tab of liveToClose) {
          const tabId = tab.id;
          if (tabGroupsAvailable && tab.groupId !== void 0 && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
            await chrome.tabs.ungroup(tabId);
          }
          await safeDetach(tabId);
          await chrome.tabs.remove(tabId);
          evictTab(tabId);
        }
        if (tabToPark && tabToPark.id !== void 0) {
          const parkTabId = tabToPark.id;
          await safeDetach(parkTabId);
          const idleUrl = await parkIdleTab(role, parkTabId, session.windowId);
          await chrome.tabs.update(parkTabId, { url: idleUrl ?? BLANK_PAGE });
          evictTab(parkTabId);
          if (tabGroupsAvailable && tabToPark.groupId !== void 0 && tabToPark.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
            const groupId = tabToPark.groupId;
            await chrome.tabs.ungroup(parkTabId).catch(() => {
            });
            interactiveGroupLedger.delete(groupId);
          }
          if (role === "interactive") ownedContainers.interactive.groupId = null;
          if (idleUrl) ownedContainers[role].windowId = session.windowId;
          await removeLeaseSession(leaseKey);
          return {
            id: cmd.id,
            ok: true,
            data: { closed: true, session: session.session, tabCleanup: "closed-owned-tab", parkedLastProfileWindow: true }
          };
        }
        await removeLeaseSession(leaseKey);
        return { id: cmd.id, ok: true, data: { closed: true, session: session.session, tabCleanup: "closed-owned-tab" } };
      } finally {
        closingLeases.delete(leaseKey);
        for (const id of closingTabIds) closingTabs.delete(id);
      }
    });
  }
  const sessionName = automationSessions.get(leaseKey)?.session ?? getSessionFromKey(leaseKey);
  await releaseLease(leaseKey);
  return { id: cmd.id, ok: true, data: { closed: true, session: sessionName } };
}
async function handleSetFileInput(cmd, leaseKey) {
  if (!cmd.files || !Array.isArray(cmd.files) || cmd.files.length === 0) {
    return { id: cmd.id, ok: false, error: "Missing or empty files array" };
  }
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    await setFileInputFiles(tabId, cmd.files, cmd.selector, commandBudgetMs(cmd));
    return pageScopedResult(cmd.id, tabId, { count: cmd.files.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "Not allowed" || /"message"\s*:\s*"Not allowed"/.test(message)) {
      const allowed = await chrome.extension?.isAllowedFileSchemeAccess?.().catch(() => void 0);
      if (allowed === false) {
        return errorResult(cmd.id, new CommandFailure(
          "file_access_denied",
          "Not allowed: Chrome denied file selection and file URL access is disabled.",
          'If you trust this extension with local files, open chrome://extensions, choose OpenCLI → Details and enable "Allow access to file URLs".'
        ));
      }
    }
    return errorResult(cmd.id, err);
  }
}
async function handleInsertText(cmd, leaseKey) {
  if (typeof cmd.text !== "string") {
    return { id: cmd.id, ok: false, error: "Missing text payload" };
  }
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    await insertText(tabId, cmd.text, commandBudgetMs(cmd));
    return pageScopedResult(cmd.id, tabId, { inserted: true });
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
async function handleNetworkCaptureStart(cmd, leaseKey) {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    await startNetworkCapture(tabId, cmd.pattern);
    return pageScopedResult(cmd.id, tabId, { started: true });
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
async function handleNetworkCaptureRead(cmd, leaseKey) {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const data = await readNetworkCapture(tabId, cmd.retainIncomplete === true);
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
async function handleWaitDownload(cmd) {
  try {
    const data = await waitForDownload(cmd.pattern ?? "", cmd.timeoutMs ?? 3e4);
    return { id: cmd.id, ok: true, data };
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
async function releaseLease(leaseKey, { idle = false } = {}) {
  const original = automationSessions.get(leaseKey);
  const deadline = original?.idleDeadlineAt;
  await withLeaseMutation(async () => {
    if (automationSessions.get(leaseKey) !== original) return;
    const active = activeCommandCounts.get(leaseKey) ?? 0;
    if (idle && (active > 0 || original?.idleDeadlineAt !== deadline)) return;
    if (active > 1) throw new CommandFailure("session_busy", "Another command is using this session.");
    closingLeases.add(leaseKey);
    try {
      await releaseLeaseUnlocked(leaseKey);
    } finally {
      closingLeases.delete(leaseKey);
    }
  });
}
async function releaseLeaseUnlocked(leaseKey) {
  const session = automationSessions.get(leaseKey);
  if (!session) return removeLeaseSession(leaseKey);
  if (!session.owned) {
    const boundTabId = session.preferredTabId;
    if (boundTabId !== null && !isTabSharedWithOtherLease(leaseKey, boundTabId)) {
      await safeDetach(boundTabId);
    }
    return removeLeaseSession(leaseKey);
  }
  const allTabIds = getSessionTabIds(session);
  const unsharedIds = allTabIds.filter((id) => !isTabSharedWithOtherLease(leaseKey, id));
  if (unsharedIds.length === 0) {
    return removeLeaseSession(leaseKey);
  }
  const role = getOwnedWindowRole(leaseKey);
  const extraIds = unsharedIds.slice(0, -1);
  for (const extraId of extraIds) {
    closingTabs.add(extraId);
    try {
      await safeDetach(extraId);
      evictTab(extraId);
      const extraTab = await chrome.tabs.get(extraId).catch(() => null);
      if (extraTab && !extraTab.pendingUrl && hasOwnedPlacement(extraTab, session.windowId, role)) {
        if (tabGroupsAvailable && extraTab.groupId !== void 0 && extraTab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && (interactiveGroupLedger.has(extraTab.groupId) || ownedContainers.interactive.groupId === extraTab.groupId)) {
          await chrome.tabs.ungroup(extraId).catch(() => {
          });
        }
        await chrome.tabs.remove(extraId).catch(() => {
        });
      }
    } finally {
      closingTabs.delete(extraId);
    }
  }
  const tabId = unsharedIds[unsharedIds.length - 1];
  closingTabs.add(tabId);
  try {
    await safeDetach(tabId);
    evictTab(tabId);
    const tab = await chrome.tabs.get(tabId);
    if (tab.pendingUrl || !hasOwnedPlacement(tab, session.windowId, role)) return;
    const otherOwned = [...automationSessions.entries()].some(([key, lease]) => key !== leaseKey && lease.owned && lease.windowId === session.windowId && (lease.preferredTabId !== null || lease.ownedTabIds.size > 0));
    if (otherOwned) {
      await chrome.tabs.remove(tabId);
      return;
    }
    const idleUrl = await parkIdleTab(role, tabId, session.windowId);
    const current = await chrome.tabs.get(tabId);
    if (current.pendingUrl || !hasOwnedPlacement(current, session.windowId, role) || current.url !== tab.url) return;
    await chrome.tabs.update(tabId, { url: idleUrl ?? BLANK_PAGE });
    if (role === "interactive" && idleUrl) {
      if (tabGroupsAvailable && current.groupId !== void 0 && current.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE) {
        const groupId = current.groupId;
        await chrome.tabs.ungroup(tabId);
        interactiveGroupLedger.delete(groupId);
      }
      ownedContainers.interactive.groupId = null;
      ownedContainers.interactive.windowId = session.windowId;
    }
  } catch (error) {
    console.warn("[opencli] Could not park released tab", tabId, error);
  } finally {
    closingTabs.delete(tabId);
    await removeLeaseSession(leaseKey);
  }
}
async function reconcileTargetLeaseRegistry(shouldAbort = () => false) {
  const registry = await readRegistry();
  if (shouldAbort()) return;
  interactiveGroupLedger.clear();
  for (const id of registry.ownedContainers.interactive.groupIds) interactiveGroupLedger.add(id);
  for (const role of Object.keys(ownedContainers)) {
    ownedContainers[role].windowId = registry.ownedContainers[role]?.windowId ?? null;
    const windowId = ownedContainers[role].windowId;
    if (windowId !== null) {
      try {
        await chrome.windows.get(windowId);
      } catch {
        ownedContainers[role].windowId = null;
      }
      if (shouldAbort()) return;
    }
  }
  if (shouldAbort()) return;
  automationSessions.clear();
  for (const [leaseKey, stored] of Object.entries(registry.leases)) {
    const isBound = stored.kind === "bound" || stored.owned === false;
    const candidateIds = [];
    if (!isBound && Array.isArray(stored.ownedTabIds)) {
      for (const id of stored.ownedTabIds) {
        if (typeof id === "number" && !candidateIds.includes(id)) candidateIds.push(id);
      }
    }
    if (typeof stored.preferredTabId === "number" && !candidateIds.includes(stored.preferredTabId)) {
      candidateIds.push(stored.preferredTabId);
    }
    if (candidateIds.length === 0) continue;
    try {
      const role = getOwnedWindowRole(leaseKey);
      const validTabs = [];
      for (const candidateId of candidateIds) {
        try {
          const tab = await chrome.tabs.get(candidateId);
          if (!isDebuggableUrl(tab.url)) continue;
          if (!isBound && !hasOwnedPlacement(tab, stored.windowId, role)) continue;
          if (isBound) {
            const snap = stored.bindIdentity;
            if (snap && !boundIdentityMatches(tab, snap)) continue;
          }
          validTabs.push(tab);
        } catch {
        }
      }
      if (shouldAbort()) return;
      if (validTabs.length === 0) continue;
      if (stored.lifecycle === "ephemeral" || stored.lifecycle === "persistent" || stored.lifecycle === "pinned") {
        setSessionOverride(leaseKey, { lifecycle: stored.lifecycle });
      }
      const preferredTab = validTabs.find((t) => t.id === stored.preferredTabId) ?? validTabs[validTabs.length - 1];
      const preferredTabId = preferredTab.id;
      const session = makeSession(leaseKey, {
        session: typeof stored.session === "string" ? stored.session : getSessionFromKey(leaseKey),
        surface: stored.surface === "adapter" ? "adapter" : getSurfaceFromKey(leaseKey),
        kind: isBound ? "bound" : "owned",
        windowId: preferredTab.windowId,
        owned: !isBound,
        preferredTabId,
        ownedTabIds: isBound ? [] : validTabs.map((t) => t.id).filter((id) => typeof id === "number"),
        ...stored.bindIdentity ? { bindIdentity: stored.bindIdentity } : {}
      });
      automationSessions.set(leaseKey, {
        ...session,
        idleTimer: null,
        idleDeadlineAt: stored.idleDeadlineAt,
        lastActivityAt: typeof stored.lastActivityAt === "number" ? stored.lastActivityAt : typeof stored.updatedAt === "number" ? stored.updatedAt : void 0
      });
      if (session.owned && ownedContainers[role].windowId === null) ownedContainers[role].windowId = preferredTab.windowId;
    } catch {
    }
  }
  if (shouldAbort()) return;
  const expired = [];
  for (const [key, session] of automationSessions) {
    const timeout = getIdleTimeout(key);
    if (timeout <= 0) continue;
    const remaining = session.idleDeadlineAt > 0 ? session.idleDeadlineAt - Date.now() : timeout;
    if (remaining <= 0) expired.push(key);
    else resetWindowIdleTimer(key, remaining);
  }
  for (const key of expired) await releaseLease(key, { idle: true });
  if (shouldAbort()) return;
  try {
    const group = await ensureOwnedContainerGroup("interactive", null, []);
    const container = ownedContainers.interactive;
    if (!group && !hasBrowserAnchor(container.windowId)) {
      const idle = await findIdleWindow("interactive", getReservedIdleTabs(), tabGroupsAvailable);
      container.windowId = idle?.windowId ?? null;
    }
  } catch (err) {
    console.warn(`[opencli] Startup interactive group convergence failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (shouldAbort()) return;
  await persistRuntimeState();
}
async function handleBind(cmd, leaseKey) {
  let boundTab;
  const requestedUrl = typeof cmd.url === "string" && cmd.url.trim() ? cmd.url.trim() : typeof cmd.bindUrl === "string" && cmd.bindUrl.trim() ? cmd.bindUrl.trim() : void 0;
  const hasExplicitTabId = typeof cmd.bindTabId === "number";
  if (cmd.page || hasExplicitTabId || requestedUrl) {
    let named = [];
    if (cmd.page || hasExplicitTabId) {
      try {
        const resolvedTabId = cmd.page ? await resolveTabId$1(cmd.page) : cmd.bindTabId;
        const tab = await chrome.tabs.get(resolvedTabId);
        if (tab && (!requestedUrl || isTargetUrl(tab.url, requestedUrl))) {
          named = [tab];
        }
      } catch {
        named = [];
      }
    } else if (requestedUrl) {
      named = (await chrome.tabs.query({})).filter((tab) => isTargetUrl(tab.url, requestedUrl));
    }
    if (named.length !== 1 || !isDebuggableUrl(named[0].url)) {
      const namedLabel = cmd.page ?? (hasExplicitTabId ? `tab ${cmd.bindTabId}` : void 0);
      const error = named.length > 1 ? `${named.length} tabs match ${requestedUrl}` : namedLabel && requestedUrl ? `The named tab ${namedLabel} is missing, not debuggable, or does not match ${requestedUrl}` : "The named tab is missing or not debuggable";
      return {
        id: cmd.id,
        ok: false,
        errorCode: "bound_tab_not_found",
        error,
        errorHint: "Name exactly one debuggable tab by page (targetId), tabId, or exact URL."
      };
    }
    boundTab = named[0];
  } else {
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const fallbackTabs = await chrome.tabs.query({ lastFocusedWindow: true });
    boundTab = activeTabs.find((tab) => isDebuggableUrl(tab.url)) ?? fallbackTabs.find((tab) => isDebuggableUrl(tab.url));
  }
  if (!boundTab?.id) {
    return {
      id: cmd.id,
      ok: false,
      errorCode: "bound_tab_not_found",
      error: "No debuggable tab found in the current window",
      errorHint: "Focus the target Chrome tab/window, then retry bind."
    };
  }
  const existing = automationSessions.get(leaseKey);
  if (existing?.owned) {
    await releaseLease(leaseKey);
  }
  const current = automationSessions.get(leaseKey);
  if (current && !current.owned && current.preferredTabId !== null && current.preferredTabId !== boundTab.id) {
    await detach(current.preferredTabId).catch(() => {
    });
  }
  const bindIdentity = {
    tabId: boundTab.id,
    url: boundTab.url ?? "",
    title: boundTab.title ?? "",
    origin: getUrlOrigin(boundTab.url) ?? ""
  };
  setLeaseSession(leaseKey, {
    session: getSessionFromKey(leaseKey),
    surface: getSurfaceFromKey(leaseKey),
    kind: "bound",
    windowId: boundTab.windowId,
    owned: false,
    preferredTabId: boundTab.id,
    bindIdentity
  });
  resetWindowIdleTimer(leaseKey);
  console.log(`[opencli] Session ${getSessionFromKey(leaseKey)} explicitly bound to tab ${boundTab.id} (${boundTab.url})`);
  return pageScopedResult(cmd.id, boundTab.id, {
    url: boundTab.url,
    title: boundTab.title,
    session: getSessionFromKey(leaseKey),
    identity: bindIdentity
  });
}
async function handleConsole(cmd, leaseKey) {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const aggressive = getSurfaceFromKey(leaseKey) === "browser";
    await ensureAttached(tabId, aggressive);
    const readFn = readConsoleMessages;
    const messages = typeof readFn === "function" ? readFn(tabId, { level: cmd.level }) : [];
    return pageScopedResult(cmd.id, tabId, { messages });
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
async function handleDialogCommand(cmd, leaseKey) {
  const tabId = await resolvePageTabId(cmd, leaseKey);
  try {
    const aggressive = getSurfaceFromKey(leaseKey) === "browser";
    const dialogAction = cmd.dialogAction ?? "status";
    const dialogFn = handleJavaScriptDialog;
    if (typeof dialogFn !== "function") {
      throw new Error("Dialog handler unavailable");
    }
    const data = await dialogFn(tabId, dialogAction, cmd.promptText, aggressive, commandBudgetMs(cmd));
    return pageScopedResult(cmd.id, tabId, data);
  } catch (err) {
    return errorResult(cmd.id, err);
  }
}
async function handoffOwnedTab(leaseKey, session, tabId) {
  const pageId = await resolveTargetId(tabId).catch(() => void 0);
  if (!isTabSharedWithOtherLease(leaseKey, tabId)) {
    await safeDetach(tabId);
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tabGroupsAvailable && tab.groupId !== void 0 && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && (interactiveGroupLedger.has(tab.groupId) || ownedContainers.interactive.groupId === tab.groupId)) {
      const groupId = tab.groupId;
      await chrome.tabs.ungroup(tabId).catch(() => {
      });
      const remainingInGroup = await chrome.tabs.query({ groupId }).catch(() => []);
      if (remainingInGroup.length === 0) {
        interactiveGroupLedger.delete(groupId);
        if (ownedContainers.interactive.groupId === groupId) {
          ownedContainers.interactive.groupId = null;
        }
      }
    }
  } catch {
  }
  const role = getOwnedWindowRole(leaseKey);
  const otherOwnedInWindow = [...automationSessions.entries()].some(([key, lease]) => key !== leaseKey && lease.owned && lease.windowId === session.windowId && (lease.preferredTabId !== null || lease.ownedTabIds.size > 0));
  if (!otherOwnedInWindow && ownedContainers[role].windowId === session.windowId) {
    ownedContainers[role].windowId = null;
  }
  return pageId;
}
async function handleFinish(cmd, leaseKey) {
  const mode = cmd.finishMode ?? "handoff";
  if (mode !== "handoff" && mode !== "close") {
    throw new CommandFailure("invalid_finish_mode", 'Expected finishMode "handoff" or "close".');
  }
  return withLeaseMutation(async () => {
    if ((activeCommandCounts.get(leaseKey) ?? 0) > 1) {
      throw new CommandFailure("session_busy", "Cannot finish a session while another command is running on it.");
    }
    const session = automationSessions.get(leaseKey);
    const sessionName = session?.session ?? getSessionFromKey(leaseKey);
    if (!session) {
      sessionOverrides.delete(leaseKey);
      scheduleIdleAlarm(leaseKey, IDLE_TIMEOUT_NONE);
      return {
        id: cmd.id,
        ok: true,
        data: { finished: true, session: sessionName, mode, handedOffPages: [], closedPages: [] }
      };
    }
    closingLeases.add(leaseKey);
    try {
      if (!session.owned) {
        const handedOffPages2 = [];
        if (session.preferredTabId !== null) {
          const pageId = await resolveTargetId(session.preferredTabId).catch(() => void 0);
          if (pageId) handedOffPages2.push(pageId);
          if (!isTabSharedWithOtherLease(leaseKey, session.preferredTabId)) {
            await safeDetach(session.preferredTabId);
          }
        }
        await removeLeaseSession(leaseKey);
        return {
          id: cmd.id,
          ok: true,
          data: { finished: true, session: sessionName, mode, ownership: "borrowed", handedOffPages: handedOffPages2, closedPages: [] }
        };
      }
      const tabIds = getSessionTabIds(session);
      const keepTabIds = /* @__PURE__ */ new Set();
      if (mode === "handoff") {
        for (const id of tabIds) keepTabIds.add(id);
      } else if (Array.isArray(cmd.keepPages) && cmd.keepPages.length > 0) {
        for (const pageTargetId of cmd.keepPages) {
          const resolvedId = await resolveTabId$1(pageTargetId).catch(() => void 0);
          if (resolvedId !== void 0 && tabIds.includes(resolvedId)) {
            keepTabIds.add(resolvedId);
          }
        }
      }
      const handedOffPages = [];
      const closedPages = [];
      if (keepTabIds.size === 0 && mode === "close") {
        for (const id of tabIds) {
          const pageId = await resolveTargetId(id).catch(() => void 0);
          if (pageId) closedPages.push(pageId);
        }
        await releaseLeaseUnlocked(leaseKey);
        return {
          id: cmd.id,
          ok: true,
          data: { finished: true, session: sessionName, mode, ownership: "owned", handedOffPages, closedPages }
        };
      }
      const role = getOwnedWindowRole(leaseKey);
      for (const id of tabIds) {
        if (keepTabIds.has(id)) {
          const pageId = await handoffOwnedTab(leaseKey, session, id);
          if (pageId) handedOffPages.push(pageId);
        } else {
          const pageId = await resolveTargetId(id).catch(() => void 0);
          if (!isTabSharedWithOtherLease(leaseKey, id)) {
            closingTabs.add(id);
            try {
              const tab = await chrome.tabs.get(id).catch(() => null);
              await safeDetach(id);
              if (tab && !tab.pendingUrl && hasOwnedPlacement(tab, session.windowId, role)) {
                if (tabGroupsAvailable && tab.groupId !== void 0 && tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE && (interactiveGroupLedger.has(tab.groupId) || ownedContainers.interactive.groupId === tab.groupId)) {
                  await chrome.tabs.ungroup(id).catch(() => {
                  });
                }
                await chrome.tabs.remove(id).catch(() => {
                });
                evictTab(id);
                if (pageId) closedPages.push(pageId);
              }
            } finally {
              closingTabs.delete(id);
            }
          }
        }
      }
      await removeLeaseSession(leaseKey);
      return {
        id: cmd.id,
        ok: true,
        data: { finished: true, session: sessionName, mode, ownership: "owned", handedOffPages, closedPages }
      };
    } finally {
      closingLeases.delete(leaseKey);
    }
  });
}
async function collectPageMeta(tabId) {
  const getDialog = getDialogState;
  const dialogInfo = typeof getDialog === "function" ? getDialog(tabId) : null;
  const dialog = dialogInfo ? {
    type: dialogInfo.type,
    open: true,
    ...dialogInfo.message ? { message: dialogInfo.message } : {}
  } : null;
  try {
    const tab = await chrome.tabs.get(tabId);
    return {
      ...tab.url !== void 0 ? { url: tab.url } : {},
      ...tab.title !== void 0 ? { title: tab.title } : {},
      dialog
    };
  } catch {
    return { dialog };
  }
}
async function resolveFrameViewportOffset(tabId, targetFrame, budgetMs) {
  try {
    const owner = await sendDebuggerCommand(
      { tabId },
      "DOM.getFrameOwner",
      { frameId: targetFrame.frameId },
      Math.min(budgetMs ?? 5e3, 5e3)
    );
    if (typeof owner?.backendNodeId === "number") {
      const box = await sendDebuggerCommand(
        { tabId },
        "DOM.getBoxModel",
        { backendNodeId: owner.backendNodeId },
        Math.min(budgetMs ?? 5e3, 5e3)
      );
      const content = box?.model?.content;
      if (Array.isArray(content) && content.length >= 2 && Number.isFinite(content[0]) && Number.isFinite(content[1])) {
        return { x: content[0], y: content[1] };
      }
    }
  } catch {
  }
  return { x: 0, y: 0 };
}
const VALID_INTERACT_OPS = /* @__PURE__ */ new Set([
  "click",
  "dblclick",
  "hover",
  "resolve",
  "focus",
  "fill",
  "type",
  "press",
  "check",
  "uncheck",
  "select-option",
  "wait"
]);
async function handleInteract(cmd, leaseKey) {
  const op = cmd.op ?? "click";
  if (!VALID_INTERACT_OPS.has(op)) {
    throw new CommandFailure(
      "invalid_interaction",
      "Expected click, dblclick, hover, resolve, focus, fill, type, press, check, uncheck, select-option or wait."
    );
  }
  const locator = cmd.locator;
  const hasLocator = hasLocatorCriteria(locator);
  if (op !== "press" && !hasLocator) {
    return { id: cmd.id, ok: false, error: "interact requires locator.css or a semantic locator field" };
  }
  const fillValue = typeof cmd.value === "string" ? cmd.value : typeof cmd.text === "string" ? cmd.text : void 0;
  if ((op === "fill" || op === "type") && fillValue === void 0) {
    throw new CommandFailure("invalid_interaction", `interact ${op} requires a string value.`);
  }
  const pressKeyName = typeof cmd.key === "string" && cmd.key ? cmd.key : typeof cmd.value === "string" && cmd.value ? cmd.value : void 0;
  if (op === "press" && !pressKeyName) {
    throw new CommandFailure("invalid_interaction", "interact press requires a non-empty key.");
  }
  const waitState = cmd.state ?? "visible";
  if (op === "wait" && waitState !== "visible" && waitState !== "hidden" && waitState !== "attached" && waitState !== "detached") {
    throw new CommandFailure("invalid_interaction", `Unsupported wait state: ${String(waitState)}`);
  }
  const tabId = await resolvePageTabId(cmd, leaseKey);
  const lease = automationSessions.get(leaseKey);
  const aggressive = getSurfaceFromKey(leaseKey) === "browser";
  let targetFrame;
  if (cmd.frameIndex != null) {
    const tree = await getFrameTree(tabId);
    const frames = await withFrameTargets(tabId, tree, enumerateCrossOriginFrames(tree));
    if (cmd.frameIndex < 0 || cmd.frameIndex >= frames.length) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: "frame_out_of_range",
        error: `Frame index ${cmd.frameIndex} out of range (${frames.length} cross-origin frames available)`
      };
    }
    targetFrame = frames[cmd.frameIndex];
  }
  const evalInTarget = async (expression, budgetMs) => {
    if (targetFrame) {
      return evaluateInFrame(tabId, expression, targetFrame.frameId, aggressive, budgetMs);
    }
    return evaluateAsync(tabId, expression, aggressive, budgetMs);
  };
  const evalQuickInTarget = async (expression) => {
    if (targetFrame) {
      const value = await evaluateInFrame(tabId, expression, targetFrame.frameId, aggressive, commandBudgetMs(cmd));
      return { value };
    }
    const res = await sendDebuggerCommand(
      { tabId },
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      commandBudgetMs(cmd)
    );
    if (res.exceptionDetails) {
      const errMsg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error";
      throw new CommandFailure("evaluation_failed", errMsg);
    }
    return { value: res.result?.value };
  };
  const interactResult = async (payload) => {
    const pageMeta = await collectPageMeta(tabId);
    const res = await pageScopedResult(cmd.id, tabId, { ...payload, pageMeta });
    return { ...res, pageMeta };
  };
  const interrupted = () => new CommandFailure(
    "command_result_unknown",
    "The browser did not confirm the complete gesture.",
    "Inspect the page before retrying."
  );
  const rethrowPreservingDialog = (err, gestureStarted) => {
    if (err instanceof CommandFailure && err.code === "javascript_dialog_open") {
      throw err;
    }
    const getDialog = getDialogState;
    if (typeof getDialog === "function" && getDialog(tabId) !== null) {
      throw new CommandFailure(
        "javascript_dialog_open",
        `JavaScript dialog is open on tab ${tabId}.`,
        "Handle the dialog in the browser or use browser dialog accept or dismiss for this session."
      );
    }
    if (err instanceof CommandFailure && err.code === "command_result_unknown") {
      throw err;
    }
    if (gestureStarted) throw interrupted();
    throw err;
  };
  const assertStillSameTarget = async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!lease || automationSessions.get(leaseKey) !== lease || tab.pendingUrl) {
      throw new CommandFailure("target_navigated", "The locator page changed while waiting.");
    }
    assertBoundTabIdentity(leaseKey, lease, tab);
  };
  const nativeHiddenResult = () => ({
    id: cmd.id,
    ok: false,
    errorCode: "native_input_hidden",
    error: "Native input requires a visible browser page; input was not dispatched.",
    errorHint: "Select the target tab and restore/uncover its browser window, then retry."
  });
  if (op === "press" && !hasLocator) {
    await ensureAttached(tabId, aggressive);
    await assertStillSameTarget();
    commandBudgetMs(cmd);
    if (aggressive) {
      const vis = await evalQuickInTarget('typeof document.visibilityState === "string" ? document.visibilityState : "unknown"');
      if (vis.value !== "visible") return nativeHiddenResult();
    }
    const parsed = parseKeyChord(pressKeyName);
    const { keyDown, keyUp } = cdpKeyPressEvents(parsed.key, keyModifierFlags(parsed.modifiers));
    let keySent = false;
    try {
      const down = sendDebuggerCommand({ tabId }, "Input.dispatchKeyEvent", keyDown, commandBudgetMs(cmd));
      keySent = true;
      await down;
      await sendDebuggerCommand({ tabId }, "Input.dispatchKeyEvent", keyUp, commandBudgetMs(cmd));
    } catch (err) {
      rethrowPreservingDialog(err, keySent);
    }
    return interactResult({ pressed: true, key: pressKeyName });
  }
  const cdpBudgetMs = commandBudgetMs(cmd);
  const requestedTimeoutMs = typeof cmd.timeoutMs === "number" && cmd.timeoutMs > 0 ? cmd.timeoutMs : 8e3;
  const timeoutMs = cdpBudgetMs !== void 0 ? Math.min(requestedTimeoutMs, cdpBudgetMs) : requestedTimeoutMs;
  const isPointerClick = op === "click" || op === "dblclick" || op === "check" || op === "uncheck";
  const needsEnabled = isPointerClick || op === "fill" || op === "type" || op === "select-option";
  const waitExpr = op === "click" || op === "dblclick" || op === "hover" || op === "resolve" ? locatorWaitExpression(locator, timeoutMs, op === "click" || op === "dblclick") : locatorWaitExpression(locator, timeoutMs, {
    forClick: op === "wait" ? false : needsEnabled,
    state: op === "wait" ? waitState : "visible",
    checkStability: isPointerClick,
    hitTest: isPointerClick
  });
  const waitBudget = Math.min(cdpBudgetMs ?? Infinity, timeoutMs + 2e3);
  const waited = await evalInTarget(waitExpr, waitBudget);
  if (waited?.error) {
    return {
      id: cmd.id,
      ok: false,
      error: waited.error.message ?? "Locator failed",
      errorCode: waited.error.code,
      ...waited.error.hint ? { errorHint: waited.error.hint } : {}
    };
  }
  if (op === "wait") {
    return interactResult({
      waited: true,
      state: waitState,
      matches_n: waited?.matches_n ?? (waitState === "detached" ? 0 : 1),
      match_level: waited?.match_level ?? "exact",
      ...waited?.rect ? { rect: waited.rect } : {},
      ...waited?.tag ? { tag: waited.tag } : {}
    });
  }
  const rect = waited?.rect;
  if (waited?.matches_n !== 1 || !waited.match_level || !rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !(rect.w > 0) || !(rect.h > 0)) {
    return { id: cmd.id, ok: false, error: "Locator resolved without a clickable rect", errorCode: "locator_timeout" };
  }
  if (op === "resolve") {
    return interactResult({
      matches_n: 1,
      match_level: waited.match_level,
      rect,
      tag: waited.tag
    });
  }
  await assertStillSameTarget();
  commandBudgetMs(cmd);
  if (op === "focus") {
    const focused = await evalQuickInTarget(locatorFocusExpression());
    const focusOutcome = focused.value;
    if (!focusOutcome || focusOutcome.ok !== true) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: "not_focusable",
        error: "Target element is detached or does not support focus."
      };
    }
    return interactResult({
      focused: true,
      active: focusOutcome.active === true,
      matches_n: 1,
      match_level: waited.match_level,
      rect,
      ...waited.tag ? { tag: waited.tag } : {}
    });
  }
  if (op === "select-option") {
    const requestedValues = Array.isArray(cmd.values) ? cmd.values : typeof cmd.value === "string" ? [cmd.value] : typeof cmd.text === "string" ? [cmd.text] : [];
    const res = await evalQuickInTarget(locatorSelectOptionExpression(requestedValues));
    const outcome = res.value;
    if (!outcome?.ok) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: outcome?.code ?? "not_selectable",
        error: outcome?.message ?? "Failed to select option",
        ...outcome?.hint ? { errorHint: outcome.hint } : {}
      };
    }
    return interactResult({
      selected: outcome.values ?? [],
      values: outcome.values ?? [],
      labels: outcome.labels ?? [],
      value: outcome.values?.[0] ?? "",
      label: outcome.labels?.[0] ?? "",
      matches_n: 1,
      match_level: waited.match_level
    });
  }
  if (op === "fill") {
    const text = fillValue;
    const prepRes = await evalQuickInTarget(locatorPrepareFillExpression(text));
    const prep = prepRes.value;
    if (!prep?.ok) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: "not_editable",
        error: `Target <${prep?.tag || waited.tag || "element"}> is not a fillable input, textarea, or contenteditable element.`,
        errorHint: 'Use browser state to pick an editable target, or use interact op="press" for keyboard shortcuts.'
      };
    }
    if (!prep.filledInPage) {
      let inputStarted = false;
      try {
        if (prep.mode === "contenteditable" && prep.hadContent) {
          if (waited.visibilityState === "visible") {
            const { keyDown, keyUp } = cdpKeyPressEvents("Backspace", 0);
            const del = sendDebuggerCommand({ tabId }, "Input.dispatchKeyEvent", keyDown, commandBudgetMs(cmd));
            inputStarted = true;
            await del;
            await sendDebuggerCommand({ tabId }, "Input.dispatchKeyEvent", keyUp, commandBudgetMs(cmd));
          } else {
            await evalQuickInTarget(locatorDomFillFallbackExpression(""));
          }
        }
        if (text !== "") {
          const ins = sendDebuggerCommand({ tabId }, "Input.insertText", { text }, commandBudgetMs(cmd));
          inputStarted = true;
          await ins;
        }
      } catch (err) {
        rethrowPreservingDialog(err, inputStarted);
      }
    }
    let verifyRes = await evalQuickInTarget(locatorVerifyFillExpression(text));
    let verified = verifyRes.value;
    if (!prep.filledInPage && verified?.ok === false && (text !== "" && verified.actual === "" || text === "")) {
      await evalQuickInTarget(locatorDomFillFallbackExpression(text));
      verifyRes = await evalQuickInTarget(locatorVerifyFillExpression(text));
      verified = verifyRes.value;
    }
    const actual = typeof verified?.actual === "string" ? verified.actual : "";
    const mode = verified?.mode ?? prep.mode;
    return interactResult({
      filled: true,
      verified: verified?.ok === true,
      expected: text,
      actual,
      length: actual.length,
      ...mode ? { mode } : {},
      matches_n: 1,
      match_level: waited.match_level
    });
  }
  if (op === "type") {
    const text = fillValue;
    if (aggressive && waited.visibilityState !== "visible") {
      return nativeHiddenResult();
    }
    await evalQuickInTarget(locatorFocusExpression());
    const delayMs = typeof cmd.delayMs === "number" && cmd.delayMs > 0 ? Math.min(cmd.delayMs, 5e3) : 0;
    let started = false;
    try {
      if (waited.visibilityState !== "visible" && !aggressive) {
        await evalQuickInTarget(locatorDomFillFallbackExpression(text));
      } else if (delayMs > 0) {
        for (const ch of [...text]) {
          commandBudgetMs(cmd);
          const { keyDown, keyUp } = cdpKeyPressEvents(ch, 0);
          if (keyDown.type === "keyDown") {
            const p = sendDebuggerCommand({ tabId }, "Input.dispatchKeyEvent", keyDown, commandBudgetMs(cmd));
            started = true;
            await p;
            await sendDebuggerCommand({ tabId }, "Input.dispatchKeyEvent", keyUp, commandBudgetMs(cmd));
          } else {
            const p = sendDebuggerCommand({ tabId }, "Input.insertText", { text: ch }, commandBudgetMs(cmd));
            started = true;
            await p;
          }
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      } else if (text !== "") {
        const p = sendDebuggerCommand({ tabId }, "Input.insertText", { text }, commandBudgetMs(cmd));
        started = true;
        await p;
      }
    } catch (err) {
      rethrowPreservingDialog(err, started);
    }
    return interactResult({
      typed: true,
      length: text.length,
      matches_n: 1,
      match_level: waited.match_level
    });
  }
  if (op === "press") {
    if (aggressive && waited.visibilityState !== "visible") {
      return nativeHiddenResult();
    }
    await evalQuickInTarget(locatorFocusExpression());
    const parsed = parseKeyChord(pressKeyName);
    const { keyDown, keyUp } = cdpKeyPressEvents(parsed.key, keyModifierFlags(parsed.modifiers));
    let keySent = false;
    try {
      const down = sendDebuggerCommand({ tabId }, "Input.dispatchKeyEvent", keyDown, commandBudgetMs(cmd));
      keySent = true;
      await down;
      await sendDebuggerCommand({ tabId }, "Input.dispatchKeyEvent", keyUp, commandBudgetMs(cmd));
    } catch (err) {
      rethrowPreservingDialog(err, keySent);
    }
    return interactResult({
      pressed: true,
      key: pressKeyName,
      matches_n: 1,
      match_level: waited.match_level
    });
  }
  const target = { tabId };
  const frameOffset = targetFrame ? await resolveFrameViewportOffset(tabId, targetFrame, commandBudgetMs(cmd)) : { x: 0, y: 0 };
  const dispatchX = rect.x + frameOffset.x;
  const dispatchY = rect.y + frameOffset.y;
  const checkPoint = async (click) => {
    if (targetFrame) {
      const value = await evaluateInFrame(
        tabId,
        locatorConfirmExpression(rect.x, rect.y, click),
        targetFrame.frameId,
        aggressive,
        commandBudgetMs(cmd)
      );
      if (click && typeof value !== "boolean") throw interrupted();
      return value === true;
    }
    const result = await sendDebuggerCommand(
      target,
      "Runtime.evaluate",
      {
        expression: locatorConfirmExpression(rect.x, rect.y, click),
        returnByValue: true
      },
      commandBudgetMs(cmd)
    );
    if (click && (result.exceptionDetails || typeof result.result?.value !== "boolean")) throw interrupted();
    return result.result?.value === true;
  };
  const executePointerClick = async (clicks2) => {
    commandBudgetMs(cmd);
    if (waited.visibilityState !== "visible") {
      if (!aggressive && clicks2 === 1 && await checkPoint(true)) {
        return "js";
      }
      return null;
    }
    if (cmd.windowMode === "foreground" && !targetFrame) {
      await sendDebuggerCommand(
        target,
        "Runtime.evaluate",
        { expression: cursorOverlayExpression(dispatchX, dispatchY) },
        Math.min(commandBudgetMs(cmd) ?? Infinity, 2e3)
      );
    }
    const mouse = (type, clickCount) => sendDebuggerCommand(target, "Input.dispatchMouseEvent", {
      type,
      x: dispatchX,
      y: dispatchY,
      ...clickCount && { button: "left", clickCount }
    }, commandBudgetMs(cmd));
    await mouse("mouseMoved");
    let pressed = false;
    try {
      for (let n = 1; n <= clicks2; n++) {
        if (!await checkPoint(false)) throw new CommandFailure("target_navigated", "The click target changed after hover.");
        const press = mouse("mousePressed", n);
        pressed = true;
        await press;
        await mouse("mouseReleased", n);
      }
    } catch (err) {
      rethrowPreservingDialog(err, pressed);
    }
    return "cdp";
  };
  if (op === "check" || op === "uncheck") {
    const desired = op === "check";
    const beforeRes = await evalQuickInTarget(locatorReadCheckableExpression());
    const before = beforeRes.value;
    if (!before?.ok) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: "not_checkable",
        error: "Target is not a checkbox, radio, switch, or aria-checked control.",
        errorHint: "Pick an input[type=checkbox], input[type=radio], or role=checkbox/switch target."
      };
    }
    if (before.disabled) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: "not_checkable",
        error: `Target is disabled and cannot be ${desired ? "checked" : "unchecked"}.`
      };
    }
    if ((before.kind === "radio" || before.kind === "menuitemradio") && !desired) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: "not_checkable",
        error: "Radio buttons cannot be unchecked directly.",
        errorHint: "Check another radio option in the same group instead."
      };
    }
    if (before.checked === desired) {
      return interactResult({
        checked: desired,
        changed: false,
        ...before.kind ? { kind: before.kind } : {},
        matches_n: 1,
        match_level: waited.match_level
      });
    }
    const clickMethod2 = await executePointerClick(1);
    if (!clickMethod2) return nativeHiddenResult();
    let after = null;
    try {
      const afterRes = await evalQuickInTarget(locatorReadCheckableExpression());
      after = afterRes.value ?? null;
    } catch (err) {
      rethrowPreservingDialog(err, true);
    }
    if (!after?.ok || after.checked !== desired) {
      return {
        id: cmd.id,
        ok: false,
        errorCode: "not_checkable",
        error: `Target did not become ${desired ? "checked" : "unchecked"} after click.`,
        errorHint: "The control may be prevented by app logic or require clicking its visible label."
      };
    }
    return interactResult({
      checked: desired,
      changed: true,
      click_method: clickMethod2,
      ...after.kind ? { kind: after.kind } : {},
      matches_n: 1,
      match_level: waited.match_level,
      rect
    });
  }
  const clicks = op === "hover" ? 0 : op === "dblclick" ? 2 : 1;
  const clickMethod = await executePointerClick(clicks);
  if (!clickMethod) return nativeHiddenResult();
  return interactResult({
    ...op === "hover" ? { hovered: true } : { clicked: true },
    matches_n: 1,
    match_level: waited.match_level,
    click_method: clickMethod,
    rect
  });
}
