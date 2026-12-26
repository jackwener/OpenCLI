/**
 * Multi-step Playwright code runner (`opencli browser run-code`).
 *
 * Executes either an `async (page, arg) => { ... }` function expression or
 * top-level `await` statements against an `IPage` instance, capturing snippet
 * `console.*` output, computing compact post-run page `changes`, and enforcing
 * a character budget (`maxChars`, default `30_000`) on serialized results.
 */

import { ArgumentError, TimeoutError } from '../errors.js';
import type { IPage } from '../types.js';
import {
  FrameLocator,
  Locator,
  parseFrameSegment,
  type LocatorByRoleOptions,
  type LocatorFilterOptions,
  type LocatorTextOptions,
} from './locator.js';

export const DEFAULT_RUN_CODE_MAX_CHARS = 30_000;
export const DEFAULT_RUN_CODE_TIMEOUT_MS = 30_000;

export interface RunCodeLogEntry {
  level: string;
  text: string;
}

export interface RunCodeDialogChange {
  type: string;
  open: boolean;
  message?: string;
}

export interface RunCodeChanges {
  url: string;
  title: string;
  navigated: boolean;
  dialog?: RunCodeDialogChange | null;
}

export interface RunBrowserCodeOptions {
  arg?: unknown;
  maxChars?: number;
  timeoutMs?: number;
}

export interface RunBrowserCodeResult {
  result: unknown;
  truncated?: boolean;
  totalChars?: number;
  logs: RunCodeLogEntry[];
  changes: RunCodeChanges;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor;

function canParseSync(body: string): boolean {
  try {
    new Function(body);
    return true;
  } catch {
    return false;
  }
}

function canParseAsync(body: string): boolean {
  try {
    new AsyncFunction(body);
    return true;
  } catch {
    return false;
  }
}

function unwrapOuterParens(expr: string): string {
  let current = expr.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0;
    let quote: '"' | "'" | '`' | null = null;
    let wrapsEntire = true;
    for (let i = 0; i < current.length; i++) {
      const ch = current[i];
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && current[i + 1] === '/') {
        const nl = current.indexOf('\n', i + 2);
        if (nl === -1) break;
        i = nl;
        continue;
      }
      if (ch === '/' && current[i + 1] === '*') {
        const end = current.indexOf('*/', i + 2);
        if (end === -1) break;
        i = end + 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < current.length - 1) {
          wrapsEntire = false;
          break;
        }
      }
    }
    if (!wrapsEntire || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function isFunctionExpression(raw: string): boolean {
  const expr = unwrapOuterParens(raw);
  if (/^(?:async\s+)?function[\s*(]/.test(expr)) return true;
  if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(expr)) return true;

  const asyncParen = /^async\s*\(/.exec(expr);
  const openIdx = asyncParen ? expr.indexOf('(') : (expr.startsWith('(') ? 0 : -1);
  if (openIdx === -1) return false;

  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let closeIdx = -1;
  for (let i = openIdx; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && expr[i + 1] === '/') {
      const nl = expr.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && expr[i + 1] === '*') {
      const end = expr.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) return false;
  return expr.slice(closeIdx + 1).trimStart().startsWith('=>');
}

function compileBrowserSnippet(
  code: string,
): (page: IPage, arg: unknown, sandboxConsole: Record<string, (...args: unknown[]) => void>) => Promise<unknown> {
  if (typeof code !== 'string' || !code.trim()) {
    throw new ArgumentError(
      'runBrowserCode requires non-empty JavaScript code.',
      'Pass an `async (page) => { ... }` function or top-level `await` statements.',
    );
  }

  const trimmed = code.trim();
  const withoutTrailingSemi = trimmed.replace(/;+\s*$/, '').trim();

  // 1. Arrow / function expression: `async (page, arg) => { ... }` or `function(page) { ... }`
  if (
    withoutTrailingSemi
    && isFunctionExpression(withoutTrailingSemi)
    && canParseSync(`return (\n${withoutTrailingSemi}\n);`)
  ) {
    const factory = new Function('console', `return (\n${withoutTrailingSemi}\n);`) as (
      c: Record<string, (...args: unknown[]) => void>,
    ) => (page: IPage, arg: unknown) => unknown;
    return async (page, arg, sandboxConsole) => {
      const fn = factory(sandboxConsole);
      return await fn(page, arg);
    };
  }

  // 2. Single expression without trailing semicolon (e.g. `await page.title()` or `page.url()`)
  if (!trimmed.endsWith(';') && canParseAsync(`return (\n${trimmed}\n);`)) {
    const runner = new AsyncFunction('page', 'arg', 'console', `return (\n${trimmed}\n);`) as (
      page: IPage,
      arg: unknown,
      c: Record<string, (...args: unknown[]) => void>,
    ) => Promise<unknown>;
    return (page, arg, sandboxConsole) => runner(page, arg, sandboxConsole);
  }

  // 3. Top-level await / multi-statement body (`await page.getByRole(...).click(); return await page.title();`)
  try {
    const runner = new AsyncFunction('page', 'arg', 'console', trimmed) as (
      page: IPage,
      arg: unknown,
      c: Record<string, (...args: unknown[]) => void>,
    ) => Promise<unknown>;
    return (page, arg, sandboxConsole) => runner(page, arg, sandboxConsole);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ArgumentError(
      `Invalid JavaScript syntax in run-code: ${msg}`,
      'Pass a valid `async (page) => { ... }` function or top-level `await` statements.',
    );
  }
}

function createCycleSafeReplacer(stringifyFunctionsAndSymbols: boolean) {
  const ancestors: object[] = [];
  return function (this: unknown, _key: string, v: unknown): unknown {
    if (typeof v === 'bigint') return `${v.toString()}n`;
    if (stringifyFunctionsAndSymbols && (typeof v === 'function' || typeof v === 'symbol')) {
      return String(v);
    }
    if (typeof v === 'object' && v !== null) {
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }
      if (ancestors.includes(v)) return '[Circular]';
      ancestors.push(v);
    }
    return v;
  };
}

function formatConsoleArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (value instanceof Error) return value.stack || value.message;
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'symbol' || typeof value === 'function') return String(value);
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value, createCycleSafeReplacer(false));
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function createSandboxConsole(logs: RunCodeLogEntry[]): Record<string, (...args: unknown[]) => void> {
  const record = (level: string) => (...args: unknown[]) => {
    logs.push({
      level,
      text: args.map(formatConsoleArg).join(' '),
    });
  };
  return {
    log: record('log'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
}

/**
 * Ensure lightweight mock `IPage` test objects without `BasePage` inheritance
 * still expose Playwright locator factory helpers inside `runBrowserCode`.
 */
function ensurePlaywrightPageSurface(page: IPage): IPage {
  if (typeof page.locator === 'function' && typeof page.getByRole === 'function') {
    return page;
  }
  return new Proxy(page, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      }
      switch (prop) {
        case 'locator':
          return (selector: string, opts?: LocatorFilterOptions) => Locator.fromSelector(receiver as IPage, selector, opts);
        case 'getByRole':
          return (role: string, opts?: LocatorByRoleOptions) => Locator.fromRole(receiver as IPage, role, opts);
        case 'getByText':
          return (text: string | RegExp, opts?: LocatorTextOptions) => Locator.fromText(receiver as IPage, text, opts);
        case 'getByLabel':
          return (text: string | RegExp, opts?: LocatorTextOptions) => Locator.fromLabel(receiver as IPage, text, opts);
        case 'getByPlaceholder':
          return (text: string | RegExp, opts?: LocatorTextOptions) => Locator.fromPlaceholder(receiver as IPage, text, opts);
        case 'getByAltText':
          return (text: string | RegExp, opts?: LocatorTextOptions) => Locator.fromAltText(receiver as IPage, text, opts);
        case 'getByTitle':
          return (text: string | RegExp, opts?: LocatorTextOptions) => Locator.fromTitle(receiver as IPage, text, opts);
        case 'getByTestId':
          return (testId: string | RegExp) => Locator.fromTestId(receiver as IPage, testId);
        case 'getByRef':
          return (ref: string | number) => Locator.fromRef(receiver as IPage, ref);
        case 'frameLocator':
          return (selectorOrIndex: string | number) => new FrameLocator(receiver as IPage, [parseFrameSegment(selectorOrIndex)]);
        case 'title':
          return async () => {
            const t = await target.evaluate('document.title');
            return typeof t === 'string' ? t : '';
          };
        case 'url':
          return () => '';
        default:
          return undefined;
      }
    },
  });
}

async function readSafeBeforeUrl(page: IPage): Promise<string> {
  if (typeof page.handleDialog === 'function') {
    const dlg = await page.handleDialog('status').catch(() => null);
    if (dlg?.open) {
      return page.url?.() || dlg.dialog?.url || '';
    }
  }
  if (typeof page.getCurrentUrl === 'function') {
    const live = await page.getCurrentUrl().catch(() => null);
    if (typeof live === 'string') return live;
  }
  return page.url?.() ?? '';
}

async function readPostRunChanges(page: IPage, beforeUrl: string): Promise<RunCodeChanges> {
  let dialog: RunCodeDialogChange | null = null;
  if (typeof page.handleDialog === 'function') {
    const status = await page.handleDialog('status').catch(() => null);
    if (status?.open && status.dialog) {
      dialog = {
        type: status.dialog.type,
        open: true,
        ...(status.dialog.message ? { message: status.dialog.message } : {}),
      };
    }
  }

  // If a modal JS dialog is open, Runtime.evaluate is blocked — avoid wedging or throwing.
  if (dialog?.open) {
    const afterUrl = page.url?.() || beforeUrl;
    return {
      url: afterUrl,
      title: '',
      navigated: Boolean(afterUrl && afterUrl !== beforeUrl),
      dialog,
    };
  }

  let afterUrl = '';
  if (typeof page.getCurrentUrl === 'function') {
    const live = await page.getCurrentUrl().catch(() => null);
    afterUrl = typeof live === 'string' ? live : (page.url?.() ?? beforeUrl);
  } else {
    afterUrl = page.url?.() ?? beforeUrl;
  }

  let afterTitle = '';
  if (typeof page.title === 'function') {
    afterTitle = await page.title().catch(() => '');
  } else {
    const evaluatedTitle = await Promise.resolve(page.evaluate('document.title')).catch(() => '');
    afterTitle = typeof evaluatedTitle === 'string' ? evaluatedTitle : '';
  }

  const navigated = Boolean(afterUrl && afterUrl !== beforeUrl);
  return {
    url: afterUrl,
    title: afterTitle,
    navigated,
    dialog,
  };
}

function applyResultBudget(
  rawResult: unknown,
  maxChars: number,
): { result: unknown; truncated?: boolean; totalChars?: number } {
  if (rawResult === undefined) {
    return { result: undefined };
  }
  if (typeof rawResult === 'string') {
    const totalChars = rawResult.length;
    if (totalChars <= maxChars) {
      return { result: rawResult };
    }
    return {
      result: rawResult.slice(0, maxChars),
      truncated: true,
      totalChars,
    };
  }

  let sanitized: unknown;
  let serialized: string;
  try {
    serialized = JSON.stringify(rawResult, createCycleSafeReplacer(true)) ?? 'null';
    sanitized = JSON.parse(serialized);
  } catch {
    serialized = String(rawResult);
    sanitized = serialized;
  }

  const totalChars = serialized.length;
  if (totalChars <= maxChars) {
    return { result: sanitized };
  }
  return {
    result: serialized.slice(0, maxChars),
    truncated: true,
    totalChars,
  };
}

export async function runBrowserCode(
  page: IPage,
  code: string,
  opts?: RunBrowserCodeOptions,
): Promise<RunBrowserCodeResult> {
  const maxChars = opts?.maxChars !== undefined
    ? (typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars) && opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : (() => { throw new ArgumentError(`maxChars must be a positive number, got ${String(opts.maxChars)}.`); })())
    : DEFAULT_RUN_CODE_MAX_CHARS;

  const timeoutMs = opts?.timeoutMs !== undefined
    ? (typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.round(opts.timeoutMs)
      : (() => { throw new ArgumentError(`timeoutMs must be a positive number of milliseconds, got ${String(opts.timeoutMs)}.`); })())
    : DEFAULT_RUN_CODE_TIMEOUT_MS;

  const compiled = compileBrowserSnippet(code);
  const logs: RunCodeLogEntry[] = [];
  const sandboxConsole = createSandboxConsole(logs);
  const wrappedPage = ensurePlaywrightPageSurface(page);
  const beforeUrl = await readSafeBeforeUrl(page);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let rawResult: unknown;
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new TimeoutError(
          'run-code',
          Math.max(1, Math.ceil(timeoutMs / 1000)),
          'Break the script into smaller steps or increase timeoutMs.',
        ));
      }, timeoutMs);
      timer.unref?.();
    });
    const execPromise = compiled(wrappedPage, opts?.arg, sandboxConsole);
    // Attach no-op catch so a late rejection after timeout never triggers unhandledRejection.
    execPromise.catch(() => {});
    rawResult = await Promise.race([execPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const changes = await readPostRunChanges(page, beforeUrl);
  const budgeted = applyResultBudget(rawResult, maxChars);

  return {
    result: budgeted.result,
    ...(budgeted.truncated ? { truncated: true, totalChars: budgeted.totalChars } : {}),
    logs,
    changes,
  };
}
