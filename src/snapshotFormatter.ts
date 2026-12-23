/**
 * Aria snapshot formatter: parses snapshot text into clean format.
 *
 * 4-pass pipeline:
 * 1. Parse & filter: strip annotations, metadata, noise, ads, boilerplate subtrees
 * 2. Deduplicate: generic/text parent match, heading+link, nested identical links
 * 3. Prune: empty containers (iterative bottom-up)
 * 4. Collapse: single-child containers
 *
 * Also supports optional `target` subtree scoping and `maxChars` budgeting via
 * `formatSnapshotWithMeta`.
 */

import type { SnapshotOptions } from './types.js';
import { applySnapshotBudget } from './browser/dom-snapshot.js';
import { normalizeRefId, parseTargetInput } from './browser/target-syntax.js';

export interface FormatSnapshotOptions extends SnapshotOptions {
  /** Scope output to the first subtree matching `target` (ref, Playwright selector, or role). */
  target?: string;
  /** Cap output to `maxChars` characters. */
  maxChars?: number;
}

export interface FormattedSnapshotResult {
  text: string;
  truncated: boolean;
  totalChars: number;
}

const DEFAULT_MAX_TEXT_LENGTH = 200;

// Roles that are pure noise and should always be filtered
const NOISE_ROLES = new Set([
  'none', 'presentation', 'separator', 'paragraph', 'tooltip', 'status',
]);

// Roles whose entire subtree should be removed (footer boilerplate, etc.)
const SUBTREE_NOISE_ROLES = new Set([
  'contentinfo',
]);

// Roles considered interactive (clickable/typeable)
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'checkbox', 'radio',
  'combobox', 'tab', 'menuitem', 'option', 'switch',
  'slider', 'spinbutton', 'searchbox',
]);

// Structural landmark roles kept even in interactive mode
const LANDMARK_ROLES = new Set([
  'main', 'navigation', 'banner', 'heading', 'search',
  'region', 'list', 'listitem', 'article', 'complementary',
  'group', 'toolbar', 'tablist', 'dialog', 'iframe',
]);

// Container roles eligible for pruning and collapse
const CONTAINER_ROLES = new Set([
  'list', 'listitem', 'group', 'toolbar', 'tablist',
  'navigation', 'region', 'complementary',
  'search', 'article', 'paragraph', 'figure',
]);

// Decorator / separator text that adds no semantic value
const DECORATOR_TEXT = new Set(['•', '·', '|', '—', '-', '/', '\\']);

// Ad-related URL patterns
const AD_URL_PATTERNS = [
  'googleadservices.com/pagead/',
  'alb.reddit.com/cr?',
  'doubleclick.net/',
  'cm.bilibili.com/cm/api/fees/',
];

// Boilerplate button labels to filter (back-to-top, etc.)
const BOILERPLATE_LABELS = [
  '回到顶部', 'back to top', 'scroll to top', 'go to top',
];

/**
 * Parse role and text from a trimmed snapshot line.
 * Handles quoted labels and trailing text after colon correctly,
 * including lines wrapped in single quotes.
 */
function parseLine(trimmed: string): { role: string; text: string; hasText: boolean; trailingText: string; rawRef?: string } {
  let line = trimmed;
  if (line.startsWith("'") && line.endsWith("':")) {
    line = line.slice(1, -2) + ':';
  } else if (line.startsWith("'") && line.endsWith("'")) {
    line = line.slice(1, -1);
  }

  const refMatch = line.match(/\[(?:aria-)?ref=([^\]]+)\]/i);
  const rawRef = refMatch ? (normalizeRefId(refMatch[1])?.ref ?? refMatch[1]) : undefined;

  const roleMatch = line.match(/^([a-zA-Z]+)\b/);
  const role = roleMatch ? roleMatch[1].toLowerCase() : '';

  const textMatch = line.match(/"([^"]*)"/);
  const text = textMatch ? textMatch[1] : '';

  let stripped = line;
  stripped = stripped.replace(/"[^"]*"/g, '""');
  stripped = stripped.replace(/\[[^\]]*\]/g, '');

  const colonIdx = stripped.lastIndexOf(':');
  let trailingText = '';
  if (colonIdx !== -1) {
    const afterColon = stripped.slice(colonIdx + 1).trim();
    if (afterColon.length > 0) {
      const origColonIdx = line.lastIndexOf(':');
      if (origColonIdx !== -1) {
        trailingText = line.slice(origColonIdx + 1).trim();
      }
    }
  }

  return { role, text, hasText: text.length > 0 || trailingText.length > 0, trailingText, rawRef };
}

/**
 * Strip ALL bracket annotations from a content line, preserving quoted strings.
 */
function stripAnnotations(content: string): string {
  let line = content;
  if (line.startsWith("'") && (line.endsWith("':") || line.endsWith("'"))) {
    if (line.endsWith("':")) {
      line = line.slice(1, -2) + ':';
    } else {
      line = line.slice(1, -1);
    }
  }

  const parts = line.split('"');
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(/\s*\[[^\]]*\]/g, '');
  }
  return parts.join('"').replace(/\s{2,}/g, ' ').trim();
}

function isMetadataLine(trimmed: string): boolean {
  return /^\/[a-zA-Z]+:/.test(trimmed);
}

function isDecoratorText(text: string): boolean {
  return DECORATOR_TEXT.has(text.trim());
}

function isAdNode(text: string, trailingText: string): boolean {
  const t = (text + ' ' + trailingText).toLowerCase();
  if (t.includes('sponsored') || t.includes('advertisement')) return true;
  if (t.includes('广告')) return true;
  for (const pattern of AD_URL_PATTERNS) {
    if (text.includes(pattern) || trailingText.includes(pattern)) return true;
  }
  return false;
}

function isBoilerplateNode(text: string): boolean {
  const t = text.toLowerCase();
  return BOILERPLATE_LABELS.some(label => t.includes(label));
}

function isNoiseNode(role: string, hasText: boolean, text: string, trailingText: string): boolean {
  if (NOISE_ROLES.has(role)) return true;
  if (role === 'generic' && !hasText) return true;
  if (role === 'img' && !hasText) return true;
  if ((role === 'generic' || role === 'text') && hasText) {
    const content = trailingText || text;
    if (isDecoratorText(content)) return true;
  }
  return false;
}

interface Entry {
  depth: number;
  content: string;
  role: string;
  text: string;
  trailingText: string;
  isInteractive: boolean;
  isLandmark: boolean;
  assignedRef?: string;
  rawRef?: string;
}

function scopeRawSnapshotLines(rawLines: string[], target: string): string[] {
  const parsedTarget = parseTargetInput(target);
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    let content = line.trimStart();
    if (content.startsWith('- ')) content = content.slice(2);
    if (isMetadataLine(content)) continue;
    const info = parseLine(content);

    let matched = false;
    if (parsedTarget.kind === 'ref') {
      matched = info.rawRef === parsedTarget.ref;
    } else if (parsedTarget.kind === 'locator') {
      const spec = parsedTarget.locator.chain
        ? parsedTarget.locator.chain[parsedTarget.locator.chain.length - 1]
        : parsedTarget.locator;
      const roleOk = !spec.role || info.role === spec.role.toLowerCase();
      const label = info.text || info.trailingText;
      const nameOk = !spec.name || (spec.exact
        ? label === spec.name
        : label.toLowerCase().includes(spec.name.toLowerCase()));
      const textOk = !spec.text || (spec.exact
        ? label === spec.text
        : label.toLowerCase().includes(spec.text.toLowerCase()));
      matched = roleOk && nameOk && textOk;
    } else {
      const clean = parsedTarget.selector.trim().toLowerCase();
      const roleAlias = clean === 'nav' ? 'navigation' : clean === 'header' ? 'banner' : clean === 'aside' ? 'complementary' : clean;
      matched = info.role === roleAlias;
    }

    if (matched) {
      const scoped: string[] = [rawLines[i].slice(indent)];
      for (let j = i + 1; j < rawLines.length; j++) {
        const sub = rawLines[j];
        if (!sub.trim()) continue;
        const subIndent = sub.length - sub.trimStart().length;
        if (subIndent <= indent) break;
        scoped.push(sub.slice(indent));
      }
      return scoped;
    }
  }
  return [];
}

function buildFormattedSnapshot(raw: string, opts: FormatSnapshotOptions = {}): string {
  if (!raw || typeof raw !== 'string') return '';

  const maxTextLen = opts.maxTextLength ?? DEFAULT_MAX_TEXT_LENGTH;
  const allLines = raw.split('\n');
  const lines = opts.target ? scopeRawSnapshotLines(allLines, opts.target) : allLines;
  if (lines.length === 0) return '';

  // === Pass 1: Parse, filter, and collect entries ===
  const parsed: Entry[] = [];
  let refCounter = 0;
  let skipUntilDepth = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;

    const indent = line.length - line.trimStart().length;
    const depth = Math.floor(indent / 2);

    if (skipUntilDepth >= 0) {
      if (depth > skipUntilDepth) continue;
      skipUntilDepth = -1;
    }

    let content = line.trimStart();
    if (content.startsWith('- ')) content = content.slice(2);
    if (isMetadataLine(content)) continue;
    if (opts.maxDepth !== undefined && depth > opts.maxDepth) continue;

    const { role, text, hasText, trailingText, rawRef } = parseLine(content);

    if (isNoiseNode(role, hasText, text, trailingText)) continue;
    if (SUBTREE_NOISE_ROLES.has(role)) { skipUntilDepth = depth; continue; }
    if (isAdNode(text, trailingText) || isBoilerplateNode(text)) { skipUntilDepth = depth; continue; }

    content = stripAnnotations(content);

    const isInteractive = INTERACTIVE_ROLES.has(role);
    const isLandmark = LANDMARK_ROLES.has(role);
    if (opts.interactive && !isInteractive && !isLandmark && !hasText) continue;

    if (opts.compact) {
      content = content.replace(/\s*\[.*?\]\s*/g, ' ').replace(/\s+/g, ' ').trim();
    }
    if (maxTextLen > 0 && content.length > maxTextLen) {
      content = content.slice(0, maxTextLen) + '…';
    }
    let assignedRef: string | undefined;
    if (isInteractive) {
      refCounter++;
      assignedRef = String(refCounter);
      content = `[@${assignedRef}] ${content}`;
    }

    parsed.push({ depth, content, role, text, trailingText, isInteractive, isLandmark, assignedRef, rawRef });
  }

  // === Pass 2: Deduplicate ===
  const deduped: Entry[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];

    if (entry.role === 'generic' || entry.role === 'text') {
      let parent: Entry | undefined;
      for (let j = deduped.length - 1; j >= 0; j--) {
        if (deduped[j].depth < entry.depth) { parent = deduped[j]; break; }
        if (deduped[j].depth === entry.depth) break;
      }
      if (parent) {
        const childText = entry.trailingText || entry.text;
        if (childText && parent.text && childText === parent.text) continue;
      }
    }

    if (entry.role === 'heading' && entry.text) {
      const next = parsed[i + 1];
      if (next && next.role === 'link' && next.text === entry.text && next.depth === entry.depth + 1) {
        deduped.push(entry);
        i++;
        continue;
      }
    }

    if (entry.role === 'link' && entry.text) {
      const next = parsed[i + 1];
      if (next && next.role === 'link' && next.text === entry.text && next.depth === entry.depth + 1) {
        continue;
      }
    }

    deduped.push(entry);
  }

  // === Pass 3: Iteratively prune empty containers (bottom-up) ===
  let current = deduped;
  let changed = true;
  while (changed) {
    changed = false;
    const next: Entry[] = [];
    for (let i = 0; i < current.length; i++) {
      const entry = current[i];
      if (CONTAINER_ROLES.has(entry.role) && !entry.text && !entry.trailingText) {
        let hasChildren = false;
        for (let j = i + 1; j < current.length; j++) {
          if (current[j].depth <= entry.depth) break;
          if (current[j].depth > entry.depth) { hasChildren = true; break; }
        }
        if (!hasChildren) { changed = true; continue; }
      }
      next.push(entry);
    }
    current = next;
  }

  // === Pass 4: Collapse single-child containers ===
  const collapsed: Entry[] = [];
  for (let i = 0; i < current.length; i++) {
    const entry = current[i];

    if (CONTAINER_ROLES.has(entry.role) && !entry.text && !entry.trailingText) {
      let childCount = 0;
      let childIdx = -1;
      for (let j = i + 1; j < current.length; j++) {
        if (current[j].depth <= entry.depth) break;
        if (current[j].depth === entry.depth + 1) {
          childCount++;
          if (childCount === 1) childIdx = j;
        }
      }

      if (childCount === 1 && childIdx !== -1) {
        const child = current[childIdx];
        let hasGrandchildren = false;
        for (let j = childIdx + 1; j < current.length; j++) {
          if (current[j].depth <= child.depth) break;
          if (current[j].depth > child.depth) { hasGrandchildren = true; break; }
        }

        if (!hasGrandchildren) {
          collapsed.push({
            ...entry,
            content: entry.content.replace(/:$/, '') + ' > ' + child.content,
            role: child.role,
            text: child.text,
            trailingText: child.trailingText,
            isInteractive: child.isInteractive,
          });
          i++;
          continue;
        }
      }
    }

    collapsed.push(entry);
  }

  return collapsed.map(e => '  '.repeat(e.depth) + e.content).join('\n');
}

export function formatSnapshotWithMeta(raw: string, opts: FormatSnapshotOptions = {}): FormattedSnapshotResult {
  const fullText = buildFormattedSnapshot(raw, opts);
  return applySnapshotBudget(fullText, opts.maxChars);
}

export function formatSnapshot(raw: string, opts: FormatSnapshotOptions = {}): string {
  return formatSnapshotWithMeta(raw, opts).text;
}
