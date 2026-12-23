import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse, type AnyNode } from 'acorn';

export type ConventionRuleId =
  | 'silent-column-drop'
  | 'camelCase-in-columns'
  | 'missing-access-metadata'
  | 'silent-clamp'
  | 'silent-empty-fallback'
  | 'silent-sentinel'
  | 'write-without-delete-pair'
  | 'adhoc-poll-loop'
  | 'single-locale-selector';

type ManifestArg = {
  name?: string;
  positional?: boolean;
  required?: boolean;
  help?: string;
};

export type ManifestCommand = {
  site?: string;
  name?: string;
  access?: string;
  args?: ManifestArg[];
  columns?: string[];
  modulePath?: string;
  sourceFile?: string;
};

export type ConventionViolation = {
  rule: ConventionRuleId;
  site: string;
  name: string;
  command: string;
  message: string;
  file?: string;
  line?: number;
  details?: Record<string, unknown>;
};

export type ConventionCategory = {
  rule: ConventionRuleId;
  count: number;
  violations: ConventionViolation[];
};

export type ConventionAuditReport = {
  ok: boolean;
  summary: {
    commands: number;
    sites: number;
    files_scanned: number;
    violations: number;
  };
  categories: ConventionCategory[];
};

export type ConventionAuditOptions = {
  projectRoot: string;
  manifestPath?: string;
  target?: string;
  site?: string;
};

const RULES: ConventionRuleId[] = [
  'silent-column-drop',
  'camelCase-in-columns',
  'missing-access-metadata',
  'silent-clamp',
  'silent-empty-fallback',
  'silent-sentinel',
  'write-without-delete-pair',
  'adhoc-poll-loop',
  'single-locale-selector',
];

const COLUMN_DROP_IGNORED_KEYS = new Set([
  'ok',
  'error',
]);

const WRITE_PAIR_RULES: Array<{
  match: RegExp;
  describe: string;
  expected: (name: string) => string[];
}> = [
  {
    match: /(^|[-_])like($|[-_])/,
    describe: 'like',
    expected: (name) => [name.replace(/like/g, 'unlike'), 'unlike'],
  },
  {
    match: /(^|[-_])follow($|[-_])/,
    describe: 'follow',
    expected: (name) => [name.replace(/follow/g, 'unfollow'), 'unfollow'],
  },
  {
    match: /(^|[-_])subscribe($|[-_])/,
    describe: 'subscribe',
    expected: (name) => [name.replace(/subscribe/g, 'unsubscribe'), 'unsubscribe'],
  },
  {
    match: /(^|[-_])bookmark($|[-_])/,
    describe: 'bookmark',
    expected: (name) => [name.replace(/bookmark/g, 'unbookmark'), 'unbookmark'],
  },
  {
    match: /(^|[-_])save($|[-_])/,
    describe: 'save',
    expected: (name) => [name.replace(/save/g, 'unsave'), 'unsave', 'delete', 'remove', 'rm'],
  },
  {
    match: /(^|[-_])create($|[-_])/,
    describe: 'create',
    expected: (name) => [
      name.replace(/create/g, 'delete'),
      name.replace(/create/g, 'remove'),
      'delete',
      'remove',
      'rm',
    ],
  },
  {
    match: /(^|[-_])post($|[-_])/,
    describe: 'post',
    expected: (name) => [name.replace(/post/g, 'delete'), 'delete', 'remove', 'rm'],
  },
];

export function runConventionAudit(opts: ConventionAuditOptions): ConventionAuditReport {
  const manifestPath = opts.manifestPath ?? path.join(opts.projectRoot, 'cli-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ManifestCommand[];
  const filtered = manifest.filter((entry) => matchesTarget(entry, opts));
  const violations: ConventionViolation[] = [];
  const sourceCache = new Map<string, string | null>();
  const automationCache = new Map<string, RawConventionFinding[]>();
  const scannedFiles = new Set<string>();

  for (const entry of filtered) {
    const command = normalizeCommand(entry);
    if (!command) continue;

    if (entry.access !== 'read' && entry.access !== 'write') {
      violations.push({
        rule: 'missing-access-metadata',
        ...command,
        message: `${command.command} must declare access: 'read' | 'write'`,
      });
    }

    for (const column of entry.columns ?? []) {
      if (/[a-z][A-Z]/.test(column)) {
        violations.push({
          rule: 'camelCase-in-columns',
          ...command,
          message: `${command.command} column "${column}" should use snake_case for agent-stable keys`,
          details: { column },
        });
      }
    }

    const sourcePath = resolveSourcePath(opts.projectRoot, entry);
    if (!sourcePath) continue;
    const source = readSource(sourcePath, sourceCache);
    if (source == null) continue;
    scannedFiles.add(sourcePath);

    violations.push(...auditColumnDrop(command, entry, source, sourcePath, opts.projectRoot));
    violations.push(...auditTypedErrorPatterns(command, source, sourcePath, opts.projectRoot));
    violations.push(...auditAutomationPatterns(command, source, sourcePath, opts.projectRoot, automationCache));
  }

  violations.push(...auditWriteDeletePair(filtered));

  const categories = RULES.map((rule) => {
    const items = violations.filter((violation) => violation.rule === rule);
    return { rule, count: items.length, violations: items };
  });

  const commandCount = filtered.filter((entry) => normalizeCommand(entry) != null).length;
  const sites = new Set(filtered.map((entry) => entry.site).filter((site): site is string => typeof site === 'string'));
  return {
    ok: violations.length === 0,
    summary: {
      commands: commandCount,
      sites: sites.size,
      files_scanned: scannedFiles.size,
      violations: violations.length,
    },
    categories,
  };
}

export function renderConventionAuditText(report: ConventionAuditReport): string {
  const lines: string[] = [];
  lines.push('Convention Audit Report');
  lines.push(`Scanned ${report.summary.commands} command(s) across ${report.summary.sites} site(s), ${report.summary.files_scanned} source file(s).`);
  lines.push(`Violations: ${report.summary.violations}`);
  lines.push('');
  for (const category of report.categories) {
    const marker = category.count === 0 ? 'OK' : String(category.count);
    lines.push(`${category.rule}: ${marker}`);
    for (const violation of category.violations) {
      const location = violation.file ? ` (${violation.file}${violation.line ? `:${violation.line}` : ''})` : '';
      lines.push(`  - ${violation.command}${location}`);
      lines.push(`    ${violation.message}`);
      const details = formatDetails(violation.details);
      if (details) lines.push(`    ${details}`);
    }
    lines.push('');
  }
  if (report.ok) {
    lines.push('OK - no convention violations found.');
  } else {
    lines.push('Run with -f yaml or -f json for machine-readable output.');
  }
  return lines.join('\n');
}

function normalizeCommand(entry: ManifestCommand): Pick<ConventionViolation, 'site' | 'name' | 'command'> | null {
  if (typeof entry.site !== 'string' || typeof entry.name !== 'string') return null;
  return {
    site: entry.site,
    name: entry.name,
    command: `${entry.site}/${entry.name}`,
  };
}

function matchesTarget(entry: ManifestCommand, opts: Pick<ConventionAuditOptions, 'target' | 'site'>): boolean {
  const target = opts.target?.trim();
  const site = opts.site?.trim();
  if (site && entry.site !== site) return false;
  if (!target) return true;
  if (target.includes('/')) return `${entry.site}/${entry.name}` === target;
  return entry.site === target;
}

function resolveSourcePath(projectRoot: string, entry: ManifestCommand): string | null {
  const relative = entry.sourceFile ?? entry.modulePath;
  if (!relative) return null;
  const sourcePath = path.join(projectRoot, 'clis', relative);
  return fs.existsSync(sourcePath) ? sourcePath : null;
}

function readSource(sourcePath: string, cache: Map<string, string | null>): string | null {
  if (cache.has(sourcePath)) return cache.get(sourcePath) ?? null;
  try {
    const source = fs.readFileSync(sourcePath, 'utf-8');
    cache.set(sourcePath, source);
    return source;
  } catch {
    cache.set(sourcePath, null);
    return null;
  }
}

function auditColumnDrop(
  command: Pick<ConventionViolation, 'site' | 'name' | 'command'>,
  entry: ManifestCommand,
  source: string,
  sourcePath: string,
  projectRoot: string,
): ConventionViolation[] {
  const columns = new Set(entry.columns ?? []);
  if (columns.size === 0) return [];
  const transformedIntermediateKeys = findTransformedIntermediateKeys(source, columns);
  const seen = new Set<string>();
  const violations: ConventionViolation[] = [];
  for (const object of extractPotentialRowObjects(source)) {
    if (isFailureDiagnosticObject(object.text)) continue;
    const keys = extractObjectKeys(object.text)
      .filter((key) => !COLUMN_DROP_IGNORED_KEYS.has(key));
    if (keys.length < 2) continue;
    if (looksLikeCommandMetadata(keys)) continue;
    const overlap = keys.filter((key) => columns.has(key));
    if (overlap.length === 0) continue;
    const missing = keys.filter((key) => !columns.has(key) && !transformedIntermediateKeys.has(key));
    if (missing.length === 0) continue;
    const signature = missing.sort().join(',');
    if (seen.has(signature)) continue;
    seen.add(signature);
    violations.push({
      rule: 'silent-column-drop',
      ...command,
      file: relativeFile(projectRoot, sourcePath),
      line: lineForIndex(source, object.index),
      message: `${command.command} row emits key(s) not present in columns: ${missing.join(', ')}`,
      details: { emitted_keys: keys, columns: [...columns], missing },
    });
  }
  return violations;
}

function auditTypedErrorPatterns(
  command: Pick<ConventionViolation, 'site' | 'name' | 'command'>,
  source: string,
  sourcePath: string,
  projectRoot: string,
): ConventionViolation[] {
  const violations: ConventionViolation[] = [];
  const relative = relativeFile(projectRoot, sourcePath);
  const lines = source.split(/\r?\n/);
  const catchRanges = findCatchBlockRanges(source);
  let offset = 0;
  lines.forEach((line, index) => {
    if (/Math\.min\s*\([^)]*limit[^)]*\)/i.test(line)) {
      violations.push({
        rule: 'silent-clamp',
        ...command,
        file: relative,
        line: index + 1,
        message: 'limit is clamped with Math.min; prefer validating and throwing ArgumentError on invalid input',
        details: { text: line.trim() },
      });
    }
    const emptyReturnIndex = line.search(/\breturn\s+\[\s*\]\s*;?/);
    if (emptyReturnIndex >= 0 && isInsideAnyRange(offset + emptyReturnIndex, catchRanges)) {
      violations.push({
        rule: 'silent-empty-fallback',
        ...command,
        file: relative,
        line: index + 1,
        message: 'empty array fallback hides fetch/parse failures from agents; prefer a typed error when data is expected',
        details: { text: line.trim() },
      });
    }
    const sentinel = /(?:\?\?|\|\|)\s*(['"])(unknown|Unknown|UNKNOWN|N\/A|n\/a|NA|未知|-)\1/.exec(line);
    if (sentinel) {
      if (!isThrowMessageLine(line)) {
        violations.push({
          rule: 'silent-sentinel',
          ...command,
          file: relative,
          line: index + 1,
          message: `sentinel fallback ${sentinel[0].trim()} can turn missing data into fake data; prefer dropping the field or throwing a typed error`,
          details: { text: line.trim() },
        });
      }
    }
    offset += line.length + 1;
  });
  return dedupeViolations(violations);
}

function isThrowMessageLine(line: string): boolean {
  // Only single-line `throw new X(...)` diagnostics are ignored. Multi-line
  // throw expressions with row-like sentinel fallbacks still stay visible.
  return /\bthrow\s+new\b/.test(line);
}

function auditWriteDeletePair(entries: ManifestCommand[]): ConventionViolation[] {
  const bySite = new Map<string, ManifestCommand[]>();
  for (const entry of entries) {
    if (!entry.site || !entry.name) continue;
    const list = bySite.get(entry.site) ?? [];
    list.push(entry);
    bySite.set(entry.site, list);
  }

  const violations: ConventionViolation[] = [];
  for (const [site, siteEntries] of bySite) {
    const names = new Set(siteEntries.map((entry) => entry.name).filter((name): name is string => typeof name === 'string'));
    for (const entry of siteEntries) {
      if (entry.access !== 'write' || !entry.name) continue;
      const pair = WRITE_PAIR_RULES.find((rule) => rule.match.test(entry.name!));
      if (!pair) continue;
      const expected = [...new Set(pair.expected(entry.name).filter((name) => name !== entry.name))];
      if (expected.some((name) => names.has(name))) continue;
      violations.push({
        rule: 'write-without-delete-pair',
        site,
        name: entry.name,
        command: `${site}/${entry.name}`,
        message: `write command "${entry.name}" looks like ${pair.describe} but no matching undo/delete command exists on this site`,
        details: { expected_any_of: expected },
      });
    }
  }
  return violations;
}

function extractPotentialRowObjects(source: string): Array<{ text: string; index: number }> {
  const objects: Array<{ text: string; index: number }> = [];
  const triggers = [
    /\.push\s*\(\s*{/g,
    /\breturn\s+(?:\(\s*)?{/g,
    /=>\s*\(\s*{/g,
    /\bmap\s*:\s*{/g,
  ];
  for (const trigger of triggers) {
    for (const match of source.matchAll(trigger)) {
      const token = match[0];
      const openOffset = token.lastIndexOf('{');
      if (match.index === undefined || openOffset < 0) continue;
      const index = match.index + openOffset;
      const text = readBalancedBlock(source, index);
      if (text) objects.push({ text, index });
    }
  }
  return objects;
}

function findCatchBlockRanges(source: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const match of source.matchAll(/\bcatch\s*(?:\([^)]*\))?\s*{/g)) {
    if (match.index === undefined) continue;
    const openIndex = match.index + match[0].lastIndexOf('{');
    const end = findBalancedBlockEnd(source, openIndex);
    if (end >= 0) ranges.push({ start: openIndex, end });
  }
  return ranges;
}

function findBalancedBlockEnd(source: string, openIndex: number): number {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isInsideAnyRange(index: number, ranges: Array<{ start: number; end: number }>): boolean {
  return ranges.some((range) => index >= range.start && index <= range.end);
}

function readBalancedBlock(source: string, openIndex: number): string | null {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  return null;
}

function extractObjectKeys(objectText: string): string[] {
  return [...new Set(extractObjectProperties(objectText).map((property) => property.key))];
}

function extractObjectProperties(objectText: string): Array<{ key: string; value: string }> {
  const body = objectText.trim().replace(/^\{/, '').replace(/\}$/, '');
  const parts = splitTopLevel(body, ',');
  const properties: Array<{ key: string; value: string }> = [];
  for (const part of parts) {
    const property = extractProperty(part);
    if (property) properties.push(property);
  }
  return properties;
}

function extractProperty(part: string): { key: string; value: string } | null {
  const trimmed = part.trim();
  if (!trimmed || trimmed.startsWith('...') || trimmed.startsWith('[')) return null;
  const colonIndex = findTopLevelChar(trimmed, ':');
  if (colonIndex >= 0) {
    const raw = trimmed.slice(0, colonIndex).trim();
    const value = trimmed.slice(colonIndex + 1).trim();
    if (/^['"][^'"]+['"]$/.test(raw)) return { key: raw.slice(1, -1), value };
    const identifier = /^([A-Za-z_$][\w$]*)$/.exec(raw);
    return identifier ? { key: identifier[1], value } : null;
  }
  const shorthand = /^([A-Za-z_$][\w$]*)\b/.exec(trimmed);
  return shorthand ? { key: shorthand[1], value: shorthand[1] } : null;
}

function isFailureDiagnosticObject(objectText: string): boolean {
  const ok = extractObjectProperties(objectText).find((property) => property.key === 'ok');
  return ok != null && /^false\b/.test(ok.value);
}

function findTransformedIntermediateKeys(source: string, columns: Set<string>): Set<string> {
  const transformed = new Set<string>();
  for (const object of extractArrowReturnObjects(source)) {
    for (const property of extractObjectProperties(object.text)) {
      if (!columns.has(property.key)) continue;
      for (const match of property.value.matchAll(/\b([A-Za-z_$][\w$]*(?:Raw|Class))\b/g)) {
        const rawKey = match[1];
        if (rawKey !== property.key) transformed.add(rawKey);
      }
    }
  }
  return transformed;
}

function extractArrowReturnObjects(source: string): Array<{ text: string; index: number }> {
  const objects: Array<{ text: string; index: number }> = [];
  for (const match of source.matchAll(/=>\s*\(\s*{/g)) {
    const token = match[0];
    const openOffset = token.lastIndexOf('{');
    if (match.index === undefined || openOffset < 0) continue;
    const index = match.index + openOffset;
    const text = readBalancedBlock(source, index);
    if (text) objects.push({ text, index });
  }
  return objects;
}

function splitTopLevel(input: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    if (ch === '}' || ch === ']' || ch === ')') depth--;
    if (depth === 0 && ch === separator) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function findTopLevelChar(input: string, target: string): number {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++;
    if (ch === '}' || ch === ']' || ch === ')') depth--;
    if (depth === 0 && ch === target) return i;
  }
  return -1;
}

function looksLikeCommandMetadata(keys: string[]): boolean {
  const set = new Set(keys);
  return set.has('site') && (set.has('description') || set.has('access') || set.has('strategy'));
}

function lineForIndex(source: string, index: number): number {
  return source.slice(0, index).split(/\r?\n/).length;
}

function relativeFile(projectRoot: string, sourcePath: string): string {
  return path.relative(projectRoot, sourcePath).replaceAll(path.sep, '/');
}

function formatDetails(details: Record<string, unknown> | undefined): string {
  if (!details) return '';
  return Object.entries(details)
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`)
    .join(' | ');
}

function dedupeViolations(violations: ConventionViolation[]): ConventionViolation[] {
  const seen = new Set<string>();
  return violations.filter((violation) => {
    const key = `${violation.rule}:${violation.command}:${violation.file}:${violation.line}:${violation.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type RawConventionFinding = Omit<ConventionViolation, 'site' | 'name' | 'command'>;

type LocalizedConstraint = {
  attr: 'aria-label' | 'placeholder' | 'title';
  value: string;
  normalizedValue: string;
  multiLocaleRegex: boolean;
  rawSelector: string;
  line: number;
};

type SelectorBranch = {
  kind: 'structural' | 'localized';
  constraints: LocalizedConstraint[];
};

const EVALUATE_METHODS = new Set(['evaluate', 'evaluateOnce', 'evaluateWithArgs', 'evaluateInFrame', 'evaluateWithoutDebugger']);
const SELECTOR_CALL_METHODS = new Set([
  'locator',
  'click',
  'dblclick',
  'dblClick',
  'fill',
  'fillText',
  'type',
  'typeText',
  'press',
  'hover',
  'focus',
  'check',
  'uncheck',
  'waitForSelector',
  'querySelector',
  'querySelectorAll',
  'closest',
  'matches',
]);
const STRUCTURAL_CALL_METHODS = new Set(['getByTestId', 'getElementById', 'getElementsByClassName']);
const METADATA_SKIP_KEYS = new Set(['description', 'help', 'example']);
const HTML_TAG_SELECTOR_RE = /^(?:a|button|input|textarea|select|option|form|div|span|img|svg|nav|main|header|footer|section|article|aside|dialog|label|ul|ol|li|table|tr|td|th|h[1-6])$/i;
const NON_LATIN_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Thai}\p{Script=Devanagari}]/u;
const EMBEDDED_JS_HINT_RE = /(?:=>|\bfunction\b|\bdocument\.(?:querySelector|getElement)|\bquerySelector(?:All)?\s*\()/;

function auditAutomationPatterns(
  command: Pick<ConventionViolation, 'site' | 'name' | 'command'>,
  source: string,
  sourcePath: string,
  projectRoot: string,
  cache: Map<string, RawConventionFinding[]>,
): ConventionViolation[] {
  let findings = cache.get(sourcePath);
  if (!findings) {
    const relative = relativeFile(projectRoot, sourcePath);
    findings = scanSourceAutomationPatterns(source, relative);
    cache.set(sourcePath, findings);
  }
  return dedupeViolations(findings.map((finding) => ({ ...finding, ...command })));
}

function scanSourceAutomationPatterns(source: string, relative: string): RawConventionFinding[] {
  const findings: RawConventionFinding[] = [];
  const lines = source.split(/\r?\n/);
  const ast = parseJsModule(source);
  if (!ast) return findings;

  scanAdhocPollLoops(ast, lines, relative, findings);
  scanSingleLocaleSelectors(ast, 0, relative, findings);
  return findings;
}

function parseJsModule(source: string): AnyNode | null {
  try {
    return parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
    });
  } catch {
    return null;
  }
}

function unwrapChain(node: AnyNode): AnyNode {
  return node.type === 'ChainExpression' ? node.expression : node;
}

function isPageObjectNode(node: AnyNode): boolean {
  const target = unwrapChain(node);
  if (target.type === 'Identifier' && target.name === 'page') return true;
  if (
    target.type === 'MemberExpression'
    && !target.computed
    && target.object.type === 'Identifier'
    && target.object.name === 'ctx'
    && target.property.type === 'Identifier'
    && target.property.name === 'page'
  ) {
    return true;
  }
  return false;
}

function getMemberMethodName(callee: AnyNode): { object: AnyNode; method: string } | null {
  const target = unwrapChain(callee);
  if (target.type !== 'MemberExpression') return null;
  if (!target.computed && target.property.type === 'Identifier') {
    return { object: target.object, method: target.property.name };
  }
  if (target.computed && target.property.type === 'Literal' && typeof target.property.value === 'string') {
    return { object: target.object, method: target.property.value };
  }
  return null;
}

function isConditionWaitCall(args: AnyNode[]): boolean {
  const first = args[0];
  if (!first || first.type !== 'ObjectExpression') return false;
  let hasCondition = false;
  let hasTime = false;
  for (const prop of first.properties) {
    if (prop.type !== 'Property') continue;
    const key = prop.key.type === 'Identifier'
      ? prop.key.name
      : (prop.key.type === 'Literal' ? String(prop.key.value) : '');
    if (key === 'selector' || key === 'text') hasCondition = true;
    if (key === 'time') hasTime = true;
  }
  return hasCondition && !hasTime;
}

function forEachAstChild(node: AnyNode, visitor: (child: AnyNode) => void): void {
  const record = node as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    const val = record[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object' && 'type' in item) {
          visitor(item as AnyNode);
        }
      }
    } else if (val && typeof val === 'object' && 'type' in val) {
      visitor(val as AnyNode);
    }
  }
}

function isFunctionBoundary(node: AnyNode): boolean {
  return (
    node.type === 'FunctionDeclaration'
    || node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression'
  );
}

function isLoopStatement(node: AnyNode): boolean {
  return (
    node.type === 'ForStatement'
    || node.type === 'WhileStatement'
    || node.type === 'DoWhileStatement'
  );
}

function scanAdhocPollLoops(
  node: AnyNode,
  lines: string[],
  relative: string,
  findings: RawConventionFinding[],
): boolean {
  let innerLoopFlaggedInScope = false;

  forEachAstChild(node, (child) => {
    if (isFunctionBoundary(child)) {
      scanAdhocPollLoops(child, lines, relative, findings);
    } else if (scanAdhocPollLoops(child, lines, relative, findings)) {
      innerLoopFlaggedInScope = true;
    }
  });

  if (!isLoopStatement(node) || innerLoopFlaggedInScope) {
    return innerLoopFlaggedInScope;
  }

  const body = (node as { body: AnyNode }).body;
  let evaluateCalls = 0;
  let waitCall: 'page.wait' | 'page.sleep' | null = null;

  const inspectBody = (current: AnyNode) => {
    if (isFunctionBoundary(current)) return;
    if (current.type === 'CallExpression') {
      const member = getMemberMethodName(current.callee);
      if (member && isPageObjectNode(member.object)) {
        if (EVALUATE_METHODS.has(member.method)) {
          evaluateCalls++;
        } else if (member.method === 'sleep') {
          waitCall = 'page.sleep';
        } else if (member.method === 'wait' && !isConditionWaitCall(current.arguments as AnyNode[])) {
          waitCall ??= 'page.wait';
        }
      }
    }
    forEachAstChild(current, inspectBody);
  };
  inspectBody(body);

  if (evaluateCalls > 0 && waitCall !== null) {
    const line = node.loc?.start.line ?? 1;
    findings.push({
      rule: 'adhoc-poll-loop',
      file: relative,
      line,
      message: 'ad-hoc page.evaluate + page.wait/page.sleep polling loop; prefer page.locator(...).click() or page.waitForSelector(...)',
      details: {
        wait_call: waitCall,
        evaluate_calls: evaluateCalls,
        text: (lines[line - 1] ?? '').trim(),
      },
    });
    return true;
  }

  return false;
}

function scanSingleLocaleSelectors(
  root: AnyNode,
  lineOffset: number,
  relative: string,
  findings: RawConventionFinding[],
): void {
  const consumed = new WeakSet<AnyNode>();

  const markSubtreeConsumed = (node: AnyNode) => {
    consumed.add(node);
    forEachAstChild(node, markSubtreeConsumed);
  };

  const nodeLine = (node: AnyNode): number => (node.loc?.start.line ?? 1) + lineOffset;

  const recordViolationFromBranches = (branches: SelectorBranch[]) => {
    const violation = evaluateSelectorBranches(branches, relative);
    if (violation) findings.push(violation);
  };

  const tryScanEmbeddedJs = (node: AnyNode, forceJs: boolean): boolean => {
    let innerSource: string | null = null;
    const baseOffset = nodeLine(node) - 1;
    if (node.type === 'Literal' && typeof node.value === 'string') {
      if (!forceJs && !EMBEDDED_JS_HINT_RE.test(node.value)) return false;
      innerSource = node.value;
    } else if (node.type === 'TemplateLiteral') {
      const reconstructed = reconstructTemplateJs(node);
      if (!forceJs && !EMBEDDED_JS_HINT_RE.test(reconstructed)) return false;
      innerSource = reconstructed;
    }
    if (!innerSource) return false;
    const innerAst = parseJsModule(innerSource);
    if (!innerAst) {
      if (forceJs || EMBEDDED_JS_HINT_RE.test(innerSource)) {
        scanFallbackCommentStrippedJs(innerSource, baseOffset, relative, findings);
        markSubtreeConsumed(node);
        return true;
      }
      return false;
    }
    markSubtreeConsumed(node);
    scanSingleLocaleSelectors(innerAst, baseOffset, relative, findings);
    return true;
  };

  const extractBranchesFromExpr = (
    expr: AnyNode,
    opts?: { allowPlaywrightPrefix?: boolean; requireSelectorLookForStructural?: boolean },
  ): { branches: SelectorBranch[]; nodesToConsume: AnyNode[] } => {
    const target = unwrapChain(expr);
    if (target.type === 'Literal' && typeof target.value === 'string') {
      if (EMBEDDED_JS_HINT_RE.test(target.value)) return { branches: [], nodesToConsume: [] };
      return {
        branches: analyzeSelectorString(target.value, nodeLine(target), opts),
        nodesToConsume: [expr, target],
      };
    }
    if (target.type === 'TemplateLiteral' && target.expressions.length === 0) {
      const text = target.quasis[0]?.value.cooked ?? target.quasis[0]?.value.raw ?? '';
      if (EMBEDDED_JS_HINT_RE.test(text)) return { branches: [], nodesToConsume: [] };
      return {
        branches: analyzeSelectorString(text, nodeLine(target), opts),
        nodesToConsume: [expr, target],
      };
    }
    if (target.type === 'CallExpression') {
      const member = getMemberMethodName(target.callee);
      if (!member) return { branches: [], nodesToConsume: [] };
      if (
        member.method === 'getByLabel'
        || member.method === 'getByPlaceholder'
        || member.method === 'getByTitle'
      ) {
        const branches = analyzeSemanticByAttrCall(member.method, target.arguments as AnyNode[], nodeLine(target));
        return { branches, nodesToConsume: [expr, target] };
      }
      if (member.method === 'locatorClick') {
        const branches = analyzeLocatorClickCall(target.arguments as AnyNode[], nodeLine(target));
        return { branches, nodesToConsume: [expr, target] };
      }
      if (STRUCTURAL_CALL_METHODS.has(member.method)) {
        return {
          branches: [{ kind: 'structural', constraints: [] }],
          nodesToConsume: [expr, target],
        };
      }
      if (member.method === 'getByRole' && isLocaleSafeGetByRole(target.arguments as AnyNode[])) {
        return {
          branches: [{ kind: 'structural', constraints: [] }],
          nodesToConsume: [expr, target],
        };
      }
      if (SELECTOR_CALL_METHODS.has(member.method) && target.arguments[0]) {
        const inner = extractBranchesFromExpr(target.arguments[0] as AnyNode, {
          allowPlaywrightPrefix: true,
          requireSelectorLookForStructural: true,
        });
        if (inner.branches.length > 0) {
          return {
            branches: inner.branches,
            nodesToConsume: [expr, target, ...inner.nodesToConsume],
          };
        }
      }
      // Chained action on a locator, e.g. page.locator('...').click() or page.getByLabel('...').first()
      if (target.arguments.length === 0 || member.method === 'nth' || member.method === 'first' || member.method === 'last') {
        const inner = extractBranchesFromExpr(member.object, opts);
        if (inner.branches.length > 0) {
          return {
            branches: inner.branches,
            nodesToConsume: [expr, target, ...inner.nodesToConsume],
          };
        }
      }
    }
    return { branches: [], nodesToConsume: [] };
  };

  const flattenDisjunctiveOperands = (expr: AnyNode): AnyNode[] => {
    const target = unwrapChain(expr);
    if (target.type === 'LogicalExpression' && (target.operator === '||' || target.operator === '??')) {
      return [...flattenDisjunctiveOperands(target.left), ...flattenDisjunctiveOperands(target.right)];
    }
    if (target.type === 'ConditionalExpression') {
      return [...flattenDisjunctiveOperands(target.consequent), ...flattenDisjunctiveOperands(target.alternate)];
    }
    if (target.type === 'CallExpression') {
      const member = getMemberMethodName(target.callee);
      if (member && member.method === 'or' && target.arguments.length === 1) {
        return [
          ...flattenDisjunctiveOperands(member.object),
          ...flattenDisjunctiveOperands(target.arguments[0] as AnyNode),
        ];
      }
      // Unwrap terminal action on `.or(...)`, e.g. `locA.or(locB).click()`
      if (member && (target.arguments.length === 0 || member.method === 'first' || member.method === 'nth')) {
        const innerOps = flattenDisjunctiveOperands(member.object);
        if (innerOps.length > 1) return innerOps;
      }
    }
    return [expr];
  };

  const groupSequentialBlockFallbacks = (statements: AnyNode[]) => {
    const byVar = new Map<string, { branches: SelectorBranch[]; nodes: AnyNode[] }>();

    const recordVarAssign = (varName: string, rhs: AnyNode) => {
      const extracted = extractBranchesFromExpr(rhs, {
        allowPlaywrightPrefix: true,
        requireSelectorLookForStructural: true,
      });
      if (extracted.branches.length === 0) return;
      const entry = byVar.get(varName) ?? { branches: [], nodes: [] };
      entry.branches.push(...extracted.branches);
      entry.nodes.push(...extracted.nodesToConsume);
      byVar.set(varName, entry);
    };

    for (const stmt of statements) {
      if (stmt.type === 'VariableDeclaration') {
        for (const decl of stmt.declarations) {
          if (decl.id.type === 'Identifier' && decl.init) {
            recordVarAssign(decl.id.name, decl.init);
          }
        }
      } else if (stmt.type === 'ExpressionStatement' && stmt.expression.type === 'AssignmentExpression') {
        const assign = stmt.expression;
        if (
          assign.left.type === 'Identifier'
          && (assign.operator === '=' || assign.operator === '||=' || assign.operator === '??=')
        ) {
          recordVarAssign(assign.left.name, assign.right);
        }
      } else if (stmt.type === 'IfStatement' && !stmt.alternate) {
        const test = stmt.test;
        const negatedVar = test.type === 'UnaryExpression' && test.operator === '!' && test.argument.type === 'Identifier'
          ? test.argument.name
          : null;
        if (negatedVar && byVar.has(negatedVar)) {
          const singleStmt = stmt.consequent.type === 'BlockStatement' && stmt.consequent.body.length === 1
            ? stmt.consequent.body[0]
            : stmt.consequent;
          if (
            singleStmt.type === 'ExpressionStatement'
            && singleStmt.expression.type === 'AssignmentExpression'
            && singleStmt.expression.left.type === 'Identifier'
            && singleStmt.expression.left.name === negatedVar
          ) {
            recordVarAssign(negatedVar, singleStmt.expression.right);
          }
        }
      }
    }

    for (const entry of byVar.values()) {
      if (entry.nodes.length >= 2 && entry.branches.some((b) => b.kind === 'localized')) {
        for (const n of entry.nodes) markSubtreeConsumed(n);
        recordViolationFromBranches(entry.branches);
      }
    }
  };

  const walk = (node: AnyNode) => {
    if (consumed.has(node)) return;

    if (node.type === 'ThrowStatement') {
      markSubtreeConsumed(node);
      return;
    }

    if (node.type === 'Property') {
      const key = node.key.type === 'Identifier'
        ? node.key.name
        : (node.key.type === 'Literal' ? String(node.key.value) : '');
      if (METADATA_SKIP_KEYS.has(key)) {
        markSubtreeConsumed(node.value);
        return;
      }
      if ((key === 'selector' || key === 'css') && !consumed.has(node.value)) {
        const extracted = extractBranchesFromExpr(node.value, {
          allowPlaywrightPrefix: true,
          requireSelectorLookForStructural: true,
        });
        if (extracted.branches.some((b) => b.kind === 'localized')) {
          markSubtreeConsumed(node.value);
          recordViolationFromBranches(extracted.branches);
          return;
        }
      }
    }

    if (node.type === 'Program' || node.type === 'BlockStatement') {
      groupSequentialBlockFallbacks(node.body as AnyNode[]);
    }

    const disjuncts = flattenDisjunctiveOperands(node);
    if (disjuncts.length >= 2) {
      const collected: SelectorBranch[] = [];
      const toConsume: AnyNode[] = [];
      for (const op of disjuncts) {
        const extracted = extractBranchesFromExpr(op, {
          allowPlaywrightPrefix: true,
          requireSelectorLookForStructural: true,
        });
        collected.push(...extracted.branches);
        toConsume.push(...extracted.nodesToConsume);
      }
      if (collected.some((b) => b.kind === 'localized')) {
        for (const n of toConsume) markSubtreeConsumed(n);
        recordViolationFromBranches(collected);
      }
    }

    if (node.type === 'ArrayExpression') {
      const collected: SelectorBranch[] = [];
      const toConsume: AnyNode[] = [];
      for (const el of node.elements) {
        if (!el || el.type === 'SpreadElement') continue;
        const extracted = extractBranchesFromExpr(el, {
          allowPlaywrightPrefix: true,
          requireSelectorLookForStructural: true,
        });
        collected.push(...extracted.branches);
        toConsume.push(...extracted.nodesToConsume);
      }
      if (collected.some((b) => b.kind === 'localized')) {
        for (const n of toConsume) markSubtreeConsumed(n);
        recordViolationFromBranches(collected);
      }
    }

    if (node.type === 'CallExpression') {
      const member = getMemberMethodName(node.callee);
      if (member && EVALUATE_METHODS.has(member.method) && node.arguments[0]) {
        tryScanEmbeddedJs(node.arguments[0] as AnyNode, true);
      } else if (
        member
        && (
          member.method === 'getByLabel'
          || member.method === 'getByPlaceholder'
          || member.method === 'getByTitle'
          || member.method === 'locatorClick'
        )
      ) {
        const extracted = extractBranchesFromExpr(node, {
          allowPlaywrightPrefix: true,
          requireSelectorLookForStructural: true,
        });
        if (extracted.branches.length > 0) {
          markSubtreeConsumed(node);
          recordViolationFromBranches(extracted.branches);
          return;
        }
      } else if (member && SELECTOR_CALL_METHODS.has(member.method) && node.arguments[0] && !consumed.has(node.arguments[0] as AnyNode)) {
        const arg0 = node.arguments[0] as AnyNode;
        const extracted = extractBranchesFromExpr(arg0, {
          allowPlaywrightPrefix: true,
          requireSelectorLookForStructural: true,
        });
        if (extracted.branches.some((b) => b.kind === 'localized')) {
          markSubtreeConsumed(arg0);
          recordViolationFromBranches(extracted.branches);
        }
      }
    }

    if ((node.type === 'Literal' && typeof node.value === 'string') || node.type === 'TemplateLiteral') {
      if (tryScanEmbeddedJs(node, false)) return;
      if (node.type === 'Literal' && typeof node.value === 'string') {
        const branches = analyzeSelectorString(node.value, nodeLine(node), {
          allowPlaywrightPrefix: false,
          requireSelectorLookForStructural: true,
        });
        if (branches.some((b) => b.kind === 'localized')) {
          consumed.add(node);
          recordViolationFromBranches(branches);
        }
        return;
      }
      if (node.type === 'TemplateLiteral') {
        const reconstructed = reconstructTemplateJs(node);
        const branches = analyzeSelectorString(reconstructed, nodeLine(node), {
          allowPlaywrightPrefix: false,
          requireSelectorLookForStructural: true,
        });
        if (branches.some((b) => b.kind === 'localized')) {
          markSubtreeConsumed(node);
          recordViolationFromBranches(branches);
          return;
        }
      }
    }

    forEachAstChild(node, walk);
  };

  walk(root);
}

function reconstructTemplateJs(node: AnyNode & { type: 'TemplateLiteral' }): string {
  let out = '';
  for (let i = 0; i < node.quasis.length; i++) {
    const quasi = node.quasis[i];
    out += quasi.value.cooked ?? quasi.value.raw;
    if (i < node.expressions.length) {
      const nextQuasi = node.quasis[i + 1];
      const exprStartLine = quasi.loc?.end.line ?? 0;
      const exprEndLine = nextQuasi?.loc?.start.line ?? exprStartLine;
      const extraNewlines = Math.max(0, exprEndLine - exprStartLine);
      out += `__opencli_hole__${'\n'.repeat(extraNewlines)}`;
    }
  }
  return out;
}

function scanFallbackCommentStrippedJs(
  jsText: string,
  baseOffset: number,
  relative: string,
  findings: RawConventionFinding[],
): void {
  const stripped = stripJsCommentsPreservingLines(jsText);
  const stringLiteralRe = /(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1/g;
  for (const match of stripped.matchAll(stringLiteralRe)) {
    if (match.index === undefined) continue;
    const content = match[2].replace(/\\(['"])/g, '$1');
    const line = baseOffset + lineForIndex(stripped, match.index);
    const branches = analyzeSelectorString(content, line, {
      allowPlaywrightPrefix: false,
      requireSelectorLookForStructural: true,
    });
    const violation = evaluateSelectorBranches(branches, relative);
    if (violation) findings.push(violation);
  }
}

function stripJsCommentsPreservingLines(input: string): string {
  let out = '';
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i++;
      if (i < input.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        if (input[i] === '\n') out += '\n';
        i++;
      }
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function analyzeSemanticByAttrCall(
  method: 'getByLabel' | 'getByPlaceholder' | 'getByTitle',
  args: AnyNode[],
  line: number,
): SelectorBranch[] {
  const attr = method === 'getByLabel'
    ? 'aria-label'
    : (method === 'getByPlaceholder' ? 'placeholder' : 'title');
  const first = args[0];
  if (!first) return [];
  if (first.type === 'Literal' && typeof first.value === 'string') {
    if (!isNaturalLanguageLocaleText(first.value)) return [];
    return [{
      kind: 'localized',
      constraints: [{
        attr,
        value: first.value,
        normalizedValue: normalizeLocaleValue(first.value),
        multiLocaleRegex: hasMultipleScripts(first.value),
        rawSelector: `${method}(${JSON.stringify(first.value)})`,
        line,
      }],
    }];
  }
  if (first.type === 'Literal' && 'regex' in first && first.regex) {
    const pattern = first.regex.pattern;
    if (!isNaturalLanguageLocaleText(pattern)) return [];
    return [{
      kind: 'localized',
      constraints: [{
        attr,
        value: `/${pattern}/${first.regex.flags}`,
        normalizedValue: normalizeLocaleValue(pattern),
        multiLocaleRegex: isMultiLocaleRegexPattern(pattern),
        rawSelector: `${method}(/${pattern}/${first.regex.flags})`,
        line,
      }],
    }];
  }
  return [];
}

function isLocaleSafeGetByRole(args: AnyNode[]): boolean {
  const opts = args[1];
  if (!opts || opts.type !== 'ObjectExpression') return true;
  for (const prop of opts.properties) {
    if (prop.type !== 'Property') continue;
    const key = prop.key.type === 'Identifier'
      ? prop.key.name
      : (prop.key.type === 'Literal' ? String(prop.key.value) : '');
    if (key !== 'name') continue;
    if (prop.value.type === 'Literal' && typeof prop.value.value === 'string') {
      return !isNaturalLanguageLocaleText(prop.value.value) || hasMultipleScripts(prop.value.value);
    }
    if (prop.value.type === 'Literal' && 'regex' in prop.value && prop.value.regex) {
      return isMultiLocaleRegexPattern(prop.value.regex.pattern);
    }
  }
  return true;
}

function analyzeLocatorClickCall(args: AnyNode[], line: number): SelectorBranch[] {
  const first = args[0];
  if (!first || first.type !== 'ObjectExpression') return [];
  const branches: SelectorBranch[] = [];
  for (const prop of first.properties) {
    if (prop.type !== 'Property') continue;
    const key = prop.key.type === 'Identifier'
      ? prop.key.name
      : (prop.key.type === 'Literal' ? String(prop.key.value) : '');
    if ((key === 'testid' || key === 'role') && prop.value.type === 'Literal' && prop.value.value) {
      if (key === 'testid') branches.push({ kind: 'structural', constraints: [] });
    } else if (key === 'css' && prop.value.type === 'Literal' && typeof prop.value.value === 'string') {
      branches.push(...analyzeSelectorString(prop.value.value, line, {
        allowPlaywrightPrefix: true,
        requireSelectorLookForStructural: true,
      }));
    } else if (key === 'label' && prop.value.type === 'Literal' && typeof prop.value.value === 'string') {
      if (isNaturalLanguageLocaleText(prop.value.value)) {
        branches.push({
          kind: 'localized',
          constraints: [{
            attr: 'aria-label',
            value: prop.value.value,
            normalizedValue: normalizeLocaleValue(prop.value.value),
            multiLocaleRegex: hasMultipleScripts(prop.value.value),
            rawSelector: `locatorClick({ label: ${JSON.stringify(prop.value.value)} })`,
            line,
          }],
        });
      }
    }
  }
  return branches;
}

function unwrapIsWhereBranches(selector: string): string[] {
  const parts = splitTopLevel(selector, ',').map((s) => s.trim()).filter(Boolean);
  const expanded: string[] = [];
  for (const part of parts) {
    const pseudoMatch = /^(?:[a-zA-Z0-9_-]*)?:(?:is|where)\(([\s\S]+)\)$/.exec(part);
    if (pseudoMatch) {
      expanded.push(...splitTopLevel(pseudoMatch[1], ',').map((s) => s.trim()).filter(Boolean));
    } else {
      expanded.push(part);
    }
  }
  return expanded;
}

function analyzeSelectorString(
  raw: string,
  baseLine: number,
  opts?: { allowPlaywrightPrefix?: boolean; requireSelectorLookForStructural?: boolean },
): SelectorBranch[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const hasAttrBracket = /\[\s*(?:aria-label|placeholder|title)\s*[*^$|~]?=/i.test(trimmed);
  const hasPlaywrightPrefix = Boolean(
    opts?.allowPlaywrightPrefix
    && /(?:^|>>\s*)(?:placeholder|title|label)\s*=/i.test(trimmed),
  );

  if (!hasAttrBracket && !hasPlaywrightPrefix) {
    if (opts?.requireSelectorLookForStructural && looksLikeStructuralCssSelector(trimmed, false)) {
      return [{ kind: 'structural', constraints: [] }];
    }
    return [];
  }

  const rawBranches = unwrapIsWhereBranches(raw);
  const hasMultipleCommaBranches = rawBranches.length >= 2;
  const branches: SelectorBranch[] = [];

  for (const branch of rawBranches) {
    const constraints: LocalizedConstraint[] = [];
    const attrRe = /\[\s*(aria-label|placeholder|title)\s*([*^$|~]?=)\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([^\]\s]+))\s*(?:[iIsS]\s*)?\]/gi;
    for (const match of branch.matchAll(attrRe)) {
      const attr = match[1].toLowerCase() as 'aria-label' | 'placeholder' | 'title';
      const val = (match[3] ?? match[4] ?? match[5] ?? '').replace(/\\(['"])/g, '$1').trim();
      if (!isNaturalLanguageLocaleText(val)) continue;
      constraints.push({
        attr,
        value: val,
        normalizedValue: normalizeLocaleValue(val),
        multiLocaleRegex: hasMultipleScripts(val),
        rawSelector: branch,
        line: baseLine,
      });
    }

    if (opts?.allowPlaywrightPrefix) {
      const prefixRe = /(?:^|>>\s*)(placeholder|title|label)\s*=\s*(?:"([^"]+)"|'([^']+)'|\/([^/]+)\/([a-z]*)|([^\s>][^>]*))$/i;
      const pm = prefixRe.exec(branch);
      if (pm) {
        const rawAttr = pm[1].toLowerCase();
        const attr: 'aria-label' | 'placeholder' | 'title' = rawAttr === 'label'
          ? 'aria-label'
          : (rawAttr as 'placeholder' | 'title');
        const regexBody = pm[4];
        const val = (pm[2] ?? pm[3] ?? pm[4] ?? pm[6] ?? '').trim();
        if (isNaturalLanguageLocaleText(val)) {
          constraints.push({
            attr,
            value: regexBody ? `/${regexBody}/${pm[5] ?? ''}` : val,
            normalizedValue: normalizeLocaleValue(val),
            multiLocaleRegex: regexBody ? isMultiLocaleRegexPattern(regexBody) : hasMultipleScripts(val),
            rawSelector: branch,
            line: baseLine,
          });
        }
      }
    }

    if (constraints.length > 0) {
      branches.push({ kind: 'localized', constraints });
    } else if (looksLikeStructuralCssSelector(branch, hasMultipleCommaBranches)) {
      branches.push({ kind: 'structural', constraints: [] });
    }
  }

  return branches;
}

function looksLikeStructuralCssSelector(branch: string, allowBareHtmlTag: boolean): boolean {
  const trimmed = branch.trim();
  if (!trimmed || trimmed.length > 240 || /[\r\n]/.test(trimmed)) return false;
  if (/^(?:#|\.|\[|\*|:|(?:css|testid|data-testid|role|xpath|id)\s*=)/i.test(trimmed)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9-]*\s*(?:[#.\[:>+~]|\s+[a-zA-Z#.\[*])/.test(trimmed)) return true;
  if (allowBareHtmlTag && HTML_TAG_SELECTOR_RE.test(trimmed)) return true;
  return false;
}

function isNaturalLanguageLocaleText(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes('${') || trimmed.includes('__opencli_hole__')) return false;
  if (/^(?:https?:\/\/|mailto:|tel:|\/)/i.test(trimmed)) return false;
  if (/^[0-9YMDHMSymdhms\s/:.,+-]+$/.test(trimmed) && !/[A-Za-z]{5,}/.test(trimmed)) return false;
  if (NON_LATIN_SCRIPT_RE.test(trimmed)) return true;
  return /[A-Za-z]{2,}/.test(trimmed);
}

function hasMultipleScripts(value: string): boolean {
  return /[A-Za-z]{2,}/.test(value) && NON_LATIN_SCRIPT_RE.test(value);
}

function isMultiLocaleRegexPattern(pattern: string): boolean {
  if (hasMultipleScripts(pattern)) return true;
  const parts = splitTopLevel(pattern, '|')
    .map((part) => normalizeLocaleValue(part.replace(/^[\\^$(\s?:]+|[\\^$)\s?*+]+$/g, '')))
    .filter((part) => isNaturalLanguageLocaleText(part));
  return new Set(parts).size >= 2;
}

function normalizeLocaleValue(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function evaluateSelectorBranches(
  branches: SelectorBranch[],
  relative: string,
): RawConventionFinding | null {
  const localizedBranches = branches.filter((branch) => branch.kind === 'localized');
  if (localizedBranches.length === 0) return null;
  if (branches.some((branch) => branch.kind === 'structural')) return null;
  if (localizedBranches.some((branch) => branch.constraints.some((c) => c.multiLocaleRegex))) {
    return null;
  }

  if (localizedBranches.length >= 2) {
    const firstBranchValues = new Set(localizedBranches[0].constraints.map((c) => c.normalizedValue));
    const hasDistinctAlternativeBranch = localizedBranches.slice(1).some((branch) =>
      branch.constraints.some((c) => !firstBranchValues.has(c.normalizedValue)),
    );
    if (hasDistinctAlternativeBranch) return null;
  }

  const first = localizedBranches[0].constraints[0];
  return {
    rule: 'single-locale-selector',
    file: relative,
    line: first.line,
    message: `single-locale ${first.attr} selector ${JSON.stringify(first.value)} lacks structural or multi-locale fallback`,
    details: {
      attribute: first.attr,
      value: first.value,
      selector: first.rawSelector,
    },
  };
}
