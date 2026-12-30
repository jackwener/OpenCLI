/**
 * Utility functions for browser operations
 */

import type { IPage } from '../types.js';
export { pageLifetimeCode } from './errors.js';
export { cookieHeaderForUrl } from './cookies.js';

/** Use the non-replaying transport for page code that can change state.
 * Legacy IPage providers may have only a single evaluation method. */
export function evaluateOnce<T = unknown>(page: Pick<IPage, 'evaluate' | 'evaluateOnce'>, js: string): Promise<T> {
  return page.evaluateOnce ? page.evaluateOnce<T>(js) : page.evaluate<T>(js);
}

// Older extensions reply without a code when the action is absent. A typed
// page exception can contain identical text and is never a capability probe.
export function isUnsupportedBrowserAction(error: unknown, action: 'cdp' | 'insert-text' | 'interact' = 'cdp'): boolean {
  return error instanceof Error && (!('code' in error) || error.code == null)
    && error.message.toLowerCase() === `unknown action: ${action}`;
}

/** False means that no input was dispatched and another mechanism is safe. */
export async function tryNativeInput(input: () => Promise<unknown>, action: 'cdp' | 'insert-text' = 'cdp'): Promise<boolean> {
  try {
    await input();
    return true;
  } catch (error) {
    if (!isUnsupportedBrowserAction(error, action)) throw error;
    return false;
  }
}

type EvaluateFunction = (...args: never[]) => unknown;

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as FunctionConstructor;

function canParseSyncBody(body: string): boolean {
  try {
    new Function(body);
    return true;
  } catch {
    return false;
  }
}

function canParseAsyncBody(body: string): boolean {
  try {
    new AsyncFunction(body);
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize a function's `.toString()` representation into a standalone
 * invocable JS function expression (supporting arrow functions with nested
 * parens in default params, async/generator functions, and object/class
 * method shorthand like `foo(a = bar()) { return a; }`).
 */
function normalizeFunctionSource(fn: EvaluateFunction): string {
  const source = fn.toString().trim();
  if (
    !source
    || /\{\s*\[native code\]\s*\}/.test(source)
    || /^(?:async\s+)?class\b/.test(source)
  ) {
    throw new Error('page.evaluate(fn) requires a serializable arrow/function expression');
  }

  // Standard arrow functions (including nested parens in default params) and
  // `function` / `async function` expressions parse directly inside `(...)`.
  if (canParseSyncBody(`return (\n${source}\n)`)) {
    return source;
  }

  // Object/class method shorthand: `foo(x) {}`, `async foo(x) {}`, `*foo(x) {}`,
  // `[computed](x) {}`, `"quoted"(x) {}`, `get prop() {}`.
  const normalized = convertMethodShorthand(source);
  if (normalized && canParseSyncBody(`return (\n${normalized}\n)`)) {
    return normalized;
  }

  throw new Error('page.evaluate(fn) requires a serializable arrow/function expression');
}

function convertMethodShorthand(source: string): string | null {
  let rest = source;
  let isAsync = false;
  let isGenerator = false;

  const asyncMatch = /^async(?:\s+|(?=\*|[[\]"']))/.exec(rest);
  if (asyncMatch) {
    isAsync = true;
    rest = rest.slice(asyncMatch[0].length).trimStart();
  }

  if (rest.startsWith('*')) {
    isGenerator = true;
    rest = rest.slice(1).trimStart();
  } else if (!isAsync) {
    const accessor = /^(?:get|set)\s+/.exec(rest);
    if (accessor) {
      rest = rest.slice(accessor[0].length).trimStart();
    }
  }

  // Consume method name: `[computed]`, `"string"`, `'string'`, or identifier/number
  let idx = 0;
  if (rest[0] === '[') {
    let depth = 1;
    let quote: '"' | "'" | '`' | null = null;
    idx = 1;
    while (idx < rest.length && depth > 0) {
      const ch = rest[idx];
      if (quote) {
        if (ch === '\\') { idx += 2; continue; }
        if (ch === quote) quote = null;
        idx++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; idx++; continue; }
      if (ch === '[') depth++;
      else if (ch === ']') depth--;
      idx++;
    }
    if (depth !== 0) return null;
  } else if (rest[0] === '"' || rest[0] === "'") {
    const q = rest[0];
    idx = 1;
    while (idx < rest.length) {
      if (rest[idx] === '\\') { idx += 2; continue; }
      if (rest[idx] === q) { idx++; break; }
      idx++;
    }
  } else {
    const idMatch = /^[A-Za-z_$][\w$]*|^\d+/.exec(rest);
    if (!idMatch) return null;
    idx = idMatch[0].length;
  }

  const afterName = rest.slice(idx).trimStart();
  if (!afterName.startsWith('(')) return null;

  const prefix = `${isAsync ? 'async ' : ''}function${isGenerator ? '*' : ''}`;
  return `${prefix}${afterName}`;
}

/**
 * Serialize evaluation arguments to a JS array literal while preserving
 * `undefined` (unlike `JSON.stringify([undefined])` which turns `undefined`
 * into `null` and breaks default parameters like `(opts = {}) => ...`).
 */
function serializeEvalValue(value: unknown, seen: Set<object>): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';

  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return Object.is(value, -0) ? '-0' : String(value);
  }
  if (t === 'bigint' || t === 'function' || t === 'symbol') {
    throw new Error(`page.evaluate arguments must be JSON-serializable: unsupported type ${t}`);
  }

  if (typeof value === 'object') {
    const obj = value as Record<string, unknown> & { toJSON?: () => unknown };
    if (seen.has(obj)) {
      throw new Error('page.evaluate arguments must be JSON-serializable: Converting circular structure to JSON');
    }
    if (typeof obj.toJSON === 'function') {
      seen.add(obj);
      try {
        return serializeEvalValue(obj.toJSON(), seen);
      } finally {
        seen.delete(obj);
      }
    }
    seen.add(obj);
    try {
      if (Array.isArray(obj)) {
        const items = obj.map(item => serializeEvalValue(item, seen));
        return `[${items.join(',')}]`;
      }
      const entries: string[] = [];
      for (const key of Object.keys(obj)) {
        const propVal = obj[key];
        const pt = typeof propVal;
        if (pt === 'function' || pt === 'symbol' || pt === 'bigint') {
          throw new Error(`page.evaluate arguments must be JSON-serializable: unsupported property "${key}" of type ${pt}`);
        }
        entries.push(`${JSON.stringify(key)}:${serializeEvalValue(propVal, seen)}`);
      }
      return `{${entries.join(',')}}`;
    } finally {
      seen.delete(obj);
    }
  }

  throw new Error('page.evaluate arguments must be JSON-serializable');
}

/**
 * Serialize a function-form page.evaluate call for CDP Runtime.evaluate.
 *
 * Functions execute in the browser page context, so they cannot close over
 * Node-side variables. Pass external values as serializable args instead.
 */
export function serializeFunctionForEval(fn: EvaluateFunction, args: readonly unknown[] = []): string {
  const source = normalizeFunctionSource(fn);
  const serializedArgs = `[${args.map(arg => serializeEvalValue(arg, new Set())).join(',')}]`;
  const wrappedFn = source.includes('//') ? `(\n${source}\n)` : `(${source})`;
  return `${wrappedFn}(...${serializedArgs})`;
}

/**
 * Check whether a valid single JS expression is an uninvoked function or arrow
 * literal (e.g. `() => 42`, `({ a = f() }) => a`, `async x => x`, `function() {}`)
 * as opposed to an already-invoked IIFE `(() => 42)()` or value expression.
 */
function isUninvokedFunctionExpression(expr: string): boolean {
  if (/^(?:async\s+)?function[\s*(]/.test(expr)) {
    return true;
  }
  if (/^(?:async\s+)?[A-Za-z_$][\w$]*\s*=>/.test(expr)) {
    return true;
  }
  const asyncParen = /^async\s*\(/.exec(expr);
  const openIdx = asyncParen ? expr.indexOf('(') : (expr.startsWith('(') ? 0 : -1);
  if (openIdx === -1) return false;

  // Walk balanced parens from `openIdx` respecting quotes, templates, and comments.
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
  const afterClose = expr.slice(closeIdx + 1).trimStart();
  return afterClose.startsWith('=>');
}

/**
 * Check if `code` is a single `{ ... }` lexical block spanning the entire string.
 */
function isSingleOuterBlock(code: string): boolean {
  if (!code.startsWith('{') || !code.endsWith('}')) return false;
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      if (nl === -1) return false;
      i = nl;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i === code.length - 1;
    }
  }
  return false;
}

/**
 * Collect candidate top-level statement split offsets (`;` or `\n`) in reverse
 * order, used to turn a trailing expression statement into `return (<expr>);`
 * inside an IIFE wrapper while letting V8's parser reject mid-expression splits.
 */
function collectTopLevelBoundaries(code: string): number[] {
  const offsets: number[] = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: '"' | "'" | '`' | null = null;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      if (nl === -1) break;
      if (paren === 0 && bracket === 0 && brace === 0) offsets.push(nl + 1);
      i = nl;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') { if (paren > 0) paren--; }
    else if (ch === '[') bracket++;
    else if (ch === ']') { if (bracket > 0) bracket--; }
    else if (ch === '{') brace++;
    else if (ch === '}') {
      if (brace > 0) {
        brace--;
        if (paren === 0 && bracket === 0 && brace === 0 && i + 1 < code.length) {
          offsets.push(i + 1);
        }
      }
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === ';' || ch === '\n') {
        offsets.push(i + 1);
      }
    }
  }
  return offsets;
}

function stripTrailingSemicolons(code: string): string {
  let end = code.length;
  while (end > 0 && /[\s;]/.test(code[end - 1])) end--;
  return code.slice(0, end);
}

function injectCompletionReturn(body: string, parseCheck: (candidate: string) => boolean): string {
  const trimmed = stripTrailingSemicolons(body);
  if (!trimmed) return body;

  const boundaries = collectTopLevelBoundaries(trimmed);
  for (let idx = boundaries.length - 1; idx >= 0; idx--) {
    const splitAt = boundaries[idx];
    const prefix = trimmed.slice(0, splitAt);
    const tail = trimmed.slice(splitAt).trim();
    if (!tail) continue;
    const candidate = `${prefix}\nreturn (\n${tail}\n);`;
    if (parseCheck(candidate)) {
      return candidate;
    }
  }
  return body;
}

/**
 * Wrap JS code for CDP Runtime.evaluate without touching `window.eval`:
 * - Single expression (`21 + 21`, `document.title`, IIFE `(...)()`) → as-is
 * - Uninvoked arrow/function expression (`() => 42`, `function() {}`) → `(code)()`
 * - Pre-scoped `{ ... }` block without top-level `return`/`await` → as-is
 * - Multi-statement / `const` / `let` / top-level `return` / top-level `await` →
 *   wrapped in an IIFE (sync `(() => { ... })()` or `(async () => { ... })()`)
 *   preserving completion-value semantics and preventing global lexical pollution.
 */
export function wrapForEval(js: string): string {
  if (typeof js !== 'string') return 'undefined';
  const code = js.trim();
  if (!code) return 'undefined';

  // 1. Single synchronous expression
  if (canParseSyncBody(`return (\n${code}\n)`)) {
    if (isUninvokedFunctionExpression(code)) {
      return code.includes('//') ? `(\n${code}\n)()` : `(${code})()`;
    }
    return code;
  }

  // 2. Single expression using top-level `await`
  if (canParseAsyncBody(`return (\n${code}\n)`)) {
    return `(async () => (\n${code}\n))()`;
  }

  // 3. Pre-scoped lexical block `{ ... }` (e.g. BasePage.evaluateWithArgs)
  if (isSingleOuterBlock(code) && canParseSyncBody(code)) {
    return code;
  }

  // 4. Multi-statement / `const` / `let` / top-level `return` (synchronous)
  if (canParseSyncBody(code)) {
    const body = injectCompletionReturn(code, canParseSyncBody);
    return `(() => {\n${body}\n})()`;
  }

  // 5. Multi-statement / `const` / `let` / top-level `return` with top-level `await`
  if (canParseAsyncBody(code)) {
    const body = injectCompletionReturn(code, canParseAsyncBody);
    return `(async () => {\n${body}\n})()`;
  }

  // 6. Syntax error in input: pass through so the browser reports the exact SyntaxError.
  return code;
}

export function buildEvaluateExpression(input: string | EvaluateFunction, args: readonly unknown[] = []): string {
  if (typeof input === 'function') {
    return serializeFunctionForEval(input, args);
  }
  if (args.length > 0) {
    throw new Error('page.evaluate string input does not accept args; use page.evaluate(fn, ...args) instead');
  }
  return wrapForEval(input);
}
