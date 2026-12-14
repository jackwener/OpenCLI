/**
 * Pipeline template engine: ${{ ... }} expression rendering.
 */

import vm from 'node:vm';
import { parse, tokenizer, type AnyNode, type Pattern } from 'acorn';

export interface RenderContext {
  args?: Record<string, unknown>;
  data?: unknown;
  root?: unknown;
  item?: unknown;
  index?: number;
}

import { isRecord } from '../utils.js';
import { log } from '../logger.js';

// Rendering and request planning must see exactly the same expressions.
// Tokenize only when a nested object, literal or comment could hide a close.
function* expressions(template: string) {
  let start = template.indexOf('${{');
  while (start !== -1) {
    const body = start + 3;
    let close = template.indexOf('}}', body);
    if (close === -1) return;
    if (template.indexOf('}}', close + 1) !== -1 && /['"`{\/]/.test(template.slice(body, close))) {
      const source = template.slice(body);
      try {
        for (const token of topLevelTokens(source)) {
          if (token.type.label === '}' && source.startsWith('}}', token.start)) {
            close = body + token.start;
            break;
          }
        }
      } catch {
        // Legacy filters such as join(/) accept unquoted, non-JS arguments.
      }
    }
    const end = close + 2;
    yield { start, end, expr: template.slice(body, close).trim() };
    start = template.indexOf('${{', end);
  }
}

// Prepare the static structure once per map column. Keep request data and
// evaluated values local to the current row.
export function prepareTemplate(template: unknown): (ctx: RenderContext) => unknown {
  if (typeof template !== 'string' || !template.includes('${{')) return () => template;
  const parts = Array.from(expressions(template));
  if (parts.length === 1) {
    const { start, end, expr } = parts[0];
    if (!template.slice(0, start).trim() && !template.slice(end).trim()) return ctx => evalExpr(expr, ctx);
  }
  return ctx => {
    let result = '';
    let cursor = 0;
    for (const { start, end, expr } of parts) {
      result += template.slice(cursor, start) + String(evalExpr(expr, ctx));
      cursor = end;
    }
    return result + template.slice(cursor);
  };
}

export function render(template: unknown, ctx: RenderContext): unknown {
  return prepareTemplate(template)(ctx);
}

export function evalExpr(expr: string, ctx: RenderContext): unknown {
  const args = ctx.args ?? {};
  const item = ctx.item ?? {};
  const data = ctx.data;
  const root = ctx.root;
  const index = ctx.index ?? 0;

  // ── Pipe filters: expr | filter1(arg) | filter2 ──
  // Only top-level operators separate filters; quoted/regex/nested pipes belong to JS.
  const pipeSegments = expr.includes('|') ? splitTopLevel(expr, '|') : [expr];
  if (pipeSegments.length > 1) {
    let result = evalExpr(pipeSegments[0], ctx);
    for (let i = 1; i < pipeSegments.length; i++) {
      result = applyFilter(pipeSegments[i], result);
    }
    return result;
  }

  // Fast path: quoted string literal — skip VM overhead.
  // The body must not contain its own quote or a backslash, otherwise
  // `'a' + item.x + 'b'` would be returned verbatim instead of evaluated.
  const strLit = expr.match(/^'([^'\\]*)'$|^"([^"\\]*)"$/);
  if (strLit) return strLit[1] ?? strLit[2];

  // Fast path: numeric literal
  if (/^\d+(\.\d+)?$/.test(expr)) return Number(expr);

  // Try resolving as a simple dotted path (item.foo.bar, args.limit, index)
  const resolved = resolvePath(expr, { args, item, data, root, index });
  if (resolved !== null && resolved !== undefined) return resolved;

  // Fallback: evaluate as JS in a sandboxed VM.
  // Handles ||, ??, arithmetic, ternary, method calls, etc. natively.
  return evalJsExpr(expr, { args, item, data, root, index });
}

function* topLevelTokens(source: string) {
  let depth = 0;
  for (const token of tokenizer(source, { ecmaVersion: 'latest' })) {
    if (!depth) yield token;
    const label = token.type.label;
    if (label === '(' || label === '[' || label === '{' || label === '${') depth++;
    else if (label === ')' || label === ']' || label === '}') depth--;
  }
}

function splitTopLevel(expr: string, delimiter: '|' | ','): string[] {
  const splitBare = () => {
    if (delimiter === '|') return expr.split(/(?<!\|)\|(?!\|)/).map(s => s.trim());
    const comma = expr.indexOf(',');
    return comma < 0 ? [expr] : [expr.slice(0, comma).trim(), expr.slice(comma + 1).trim()];
  };
  if (!/['"`()\[\]{}\/]/.test(expr)) return splitBare();
  const segments: string[] = [];
  let start = 0;
  try {
    for (const token of topLevelTokens(expr)) {
      if (token.type.label === delimiter) {
        segments.push(expr.slice(start, token.start).trim());
        start = token.end;
        if (delimiter === ',') break; // replace takes the entire remainder as its second argument.
      }
    }
  } catch {
    // Keep legacy non-JavaScript filter arguments, such as the bare slash in join(/).
    return splitBare();
  }
  segments.push(expr.slice(start).trim());
  return segments;
}

// Split before decoding so an encoded slash cannot introduce a path separator.
function getFilenamePath(value: string): string {
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return value;
  let segment: string;
  try {
    const pathname = new URL(value).pathname.replace(/\/+$/, '');
    segment = pathname.slice(pathname.lastIndexOf('/') + 1);
  } catch {
    return value;
  }
  try {
    const decoded = decodeURIComponent(segment);
    return /[/\\\0]/.test(decoded) ? segment : decoded;
  } catch {
    return segment;
  }
}

/**
 * Apply a named filter to a value.
 * Supported filters:
 *   default(val), join(sep), upper, lower, truncate(n), trim,
 *   replace(old,new), keys, length, first, last, json
 */
function applyFilter(filterExpr: string, value: unknown): unknown {
  const match = filterExpr.match(/^(\w+)(?:\((.+)\))?$/);
  if (!match) return value;
  const [, name, rawArgs] = match;
  const filterArg = rawArgs?.replace(/^['"]|['"]$/g, '') ?? '';

  switch (name) {
    case 'default': {
      if (value === null || value === undefined || value === '') {
        const intVal = parseInt(filterArg, 10);
        if (!Number.isNaN(intVal) && String(intVal) === filterArg.trim()) return intVal;
        return filterArg;
      }
      return value;
    }
    case 'join':
      return Array.isArray(value) ? value.join(rawArgs === undefined ? ', ' : filterArg) : value;
    case 'upper':
      return typeof value === 'string' ? value.toUpperCase() : value;
    case 'lower':
      return typeof value === 'string' ? value.toLowerCase() : value;
    case 'trim':
      return typeof value === 'string' ? value.trim() : value;
    case 'truncate': {
      const n = parseInt(filterArg, 10) || 50;
      return typeof value === 'string' && value.length > n ? `${value.slice(0, n)}...` : value;
    }
    case 'replace': {
      if (typeof value !== 'string' || rawArgs === undefined) return value;
      const [from, to] = splitTopLevel(rawArgs, ',').map(s => s.replace(/^['"]|['"]$/g, ''));
      return to === undefined ? value : value.replaceAll(from, to);
    }
    case 'keys':
      return value && typeof value === 'object' ? Object.keys(value) : value;
    case 'length':
      return Array.isArray(value) ? value.length : typeof value === 'string' ? value.length : value;
    case 'first':
      return Array.isArray(value) ? value[0] : value;
    case 'last':
      return Array.isArray(value) ? value[value.length - 1] : value;
    case 'json':
      return JSON.stringify(value ?? null);
    case 'slugify':
      // Convert to URL-safe slug
      return typeof value === 'string'
        ? value
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, '-')
            .replace(/^-|-$/g, '')
        : value;
    case 'sanitize':
      // Remove invalid filename characters
      return typeof value === 'string'
        // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional - strips C0 control chars from filenames
        ? value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        : value;
    case 'ext': {
      // Extract file extension from URL or path
      if (typeof value !== 'string') return value;
      const filenamePath = getFilenamePath(value);
      const lastDot = filenamePath.lastIndexOf('.');
      const lastSlash = Math.max(filenamePath.lastIndexOf('/'), filenamePath.lastIndexOf('\\'));
      return lastDot > lastSlash ? filenamePath.slice(lastDot) : '';
    }
    case 'basename': {
      // Extract filename from URL or path
      if (typeof value !== 'string') return value;
      const filenamePath = getFilenamePath(value);
      const parts = filenamePath.split(/[/\\]/);
      return parts[parts.length - 1] || filenamePath;
    }
    case 'urlencode':
      return typeof value === 'string' ? encodeURIComponent(value) : value;
    case 'urldecode':
      return typeof value === 'string' ? decodeURIComponent(value) : value;
    default:
      return value;
  }
}

export function resolvePath(pathStr: string, ctx: RenderContext): unknown {
  const args = ctx.args ?? {};
  const item = ctx.item ?? {};
  const data = ctx.data;
  const root = ctx.root;
  const index = ctx.index ?? 0;
  const parts = pathStr.split('.');
  const rootName = parts[0];
  let obj: unknown;
  let rest: string[];
  if (rootName === 'args') { obj = args; rest = parts.slice(1); }
  else if (rootName === 'item') { obj = item; rest = parts.slice(1); }
  else if (rootName === 'data') { obj = data; rest = parts.slice(1); }
  else if (rootName === 'root') { obj = root; rest = parts.slice(1); }
  else if (rootName === 'index') return parts.length === 1 ? index : null;
  else { obj = item; rest = parts; }
  for (const part of rest) {
    if (isRecord(obj)) obj = Object.hasOwn(obj, part) ? obj[part] : undefined;
    else if (Array.isArray(obj) && /^\d+$/.test(part)) obj = obj[parseInt(part, 10)];
    else return null;
  }
  return obj;
}

/**
 * Evaluate arbitrary JS expressions as a last-resort fallback.
 * Runs with dynamic code generation disabled. Pipeline code still needs to be trusted.
 *
 * Reuse compiled expressions across pipeline rows.
 */
const FORBIDDEN_EXPR_PATTERNS = /\b(constructor|__proto__|prototype|globalThis|process|require|import|eval)\b/;

// A source object can change between calls. Cache compiled code, never its inputs.
function serializeInput(obj: unknown): string | undefined {
  try {
    return JSON.stringify(obj, (_key, value) => typeof value === 'bigint' ? value.toString() : value);
  } catch (err) {
    log.warn(`[pipeline/template] Cannot serialize input: ${err instanceof Error ? err.message : String(err)}`);
    return '{}';
  }
}

// Only free references to item and index trigger implicit batches. Object keys,
// member names and local bindings must never multiply a single POST.
function bind(pattern: Pattern, names: Set<string>) {
  switch (pattern.type) {
    case 'Identifier': names.add(pattern.name); break;
    case 'AssignmentPattern': bind(pattern.left, names); break;
    case 'RestElement': bind(pattern.argument, names); break;
    case 'ArrayPattern': for (const part of pattern.elements) if (part) bind(part, names); break;
    case 'ObjectPattern':
      for (const part of pattern.properties) bind(part.type === 'RestElement' ? part.argument : part.value as Pattern, names);
  }
}

function sourceReads(expr: string) {
  const reads = { data: false, root: false, row: false, writes: false };
  function visit(node: AnyNode, locals: Set<string>) {
    switch (node.type) {
      case 'Identifier':
        if (locals.has(node.name)) return;
        if (node.name === 'data' || node.name === 'root') reads[node.name] = true;
        if (node.name === 'item' || node.name === 'index') reads.row = true;
        return;
      case 'ThisExpression': reads.data = reads.root = true; return;
      case 'MemberExpression':
        visit(node.object, locals);
        if (node.computed) visit(node.property, locals);
        return;
      case 'Property':
        if (node.computed) visit(node.key, locals);
        visit(node.value, locals);
        return;
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
      case 'FunctionDeclaration':
        locals = new Set(locals);
        if (node.id) bind(node.id, locals);
        for (const param of node.params) bind(param, locals);
        break;
      case 'BlockStatement':
        locals = new Set(locals);
        for (const stmt of node.body) {
          if (stmt.type === 'VariableDeclaration') for (const decl of stmt.declarations) bind(decl.id, locals);
          if (stmt.type === 'FunctionDeclaration' && stmt.id) bind(stmt.id, locals);
        }
        break;
      case 'CatchClause':
        locals = new Set(locals);
        if (node.param) bind(node.param, locals);
        break;
      case 'AssignmentExpression':
      case 'UpdateExpression': reads.writes = true; break;
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string') visit(child, locals);
      }
    }
  }
  try {
    visit(parse(`(${expr})`, { ecmaVersion: 'latest' }), new Set());
    return reads;
  } catch {
    return { data: true, root: true, row: false, writes: true };
  }
}

/** Only the input expression is evaluated. Filter arguments are literal text. */
export function referencesRow(template: string): boolean {
  for (const { expr } of expressions(template)) {
    if (sourceReads(splitTopLevel(expr, '|')[0]).row) return true;
  }
  return false;
}

const MAX_VM_CACHE_SIZE = 256;
const _vmCache = new Map<string, { script: vm.Script; reads: ReturnType<typeof sourceReads> }>();

function getOrCompileScript(expr: string) {
  const cached = _vmCache.get(expr);
  if (cached) return cached;

  const entry = { script: new vm.Script(`(${expr})`), reads: sourceReads(expr) };
  if (_vmCache.size >= MAX_VM_CACHE_SIZE) {
    const firstKey = _vmCache.keys().next().value;
    if (firstKey !== undefined) _vmCache.delete(firstKey);
  }
  _vmCache.set(expr, entry);
  return entry;
}

// Use the VM's own JSON parser and built-ins. Only serialized data crosses
// into the realm, and expressions with explicit writes get a disposable realm.
function createRealm() {
  const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
  const decode = vm.runInContext('JSON.parse', context) as (text: string) => unknown;
  return { context, decode };
}
let sharedRealm: ReturnType<typeof createRealm> | undefined;

function evalJsExpr(expr: string, ctx: RenderContext): unknown {
  if (expr.length > 2000 || FORBIDDEN_EXPR_PATTERNS.test(expr)) return undefined;
  try {
    const { script, reads } = getOrCompileScript(expr);
    const { context, decode } = reads.writes ? createRealm() : (sharedRealm ??= createRealm());
    const copy = (input: unknown) => {
      const json = serializeInput(input);
      return json === undefined ? undefined : decode(json);
    };
    context.args = copy(ctx.args ?? {});
    context.item = copy(ctx.item ?? {});
    context.data = reads.data ? copy(ctx.data) : undefined;
    context.root = reads.root ? copy(ctx.root) : undefined;
    context.index = ctx.index ?? 0;
    try {
      return script.runInContext(context, { timeout: 50 });
    } finally {
      context.args = context.item = context.data = context.root = undefined;
    }
  } catch {
    return undefined;
  }
}

/**
 * Normalize JavaScript source for browser evaluate() calls.
 */
export function normalizeEvaluateSource(source: string): string {
  const stripped = source.trim();
  if (!stripped) return '() => undefined';
  if (stripped.startsWith('(') && stripped.endsWith(')()')) return `() => (${stripped})`;
  if (/^(async\s+)?\([^)]*\)\s*=>/.test(stripped)) return stripped;
  if (/^(async\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=>/.test(stripped)) return stripped;
  if (stripped.startsWith('function ') || stripped.startsWith('async function ')) return stripped;
  return `() => (${stripped})`;
}
