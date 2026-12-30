/**
 * AX-backed browser snapshot builder.
 *
 * Supports:
 *   - Inline child-frame splicing directly underneath parent `Iframe` AX nodes
 *     (falling back to trailing `frame "...":` sections when synthetic root AX
 *     trees omit `Iframe` nodes)
 *   - Subtree scoping (`target?: string` — ref ID, Playwright selector, or role/tag)
 *   - Token/character budgeting (`maxChars?: number` returning `{ truncated, totalChars }`)
 *   - `maxDepth?: number` and `interactiveOnly?: boolean`
 */

import { applySnapshotBudget } from './dom-snapshot.js';
import { TargetError } from './target-errors.js';
import { normalizeRefId, parseTargetInput, type LocatorSpec, type SerializedRegex } from './target-syntax.js';

export interface BrowserRef {
  ref: string;
  backendNodeId?: number;
  role: string;
  name: string;
  nth?: number;
  frame?: { frameId?: string; sessionId?: string; url?: string; targetUrl?: string };
}

export interface AxSnapshotTree {
  tree: unknown;
  frame?: BrowserRef['frame'];
}

export interface AxSnapshotOptions {
  maxDepth?: number;
  interactiveOnly?: boolean;
  /** Scope snapshot to a subtree root (ref `e2` / `2`, Playwright selector `role=dialog`, or role/tag name). */
  target?: string;
  /** Character budget; populates `{ truncated, totalChars }` metadata on result. */
  maxChars?: number;
}

export interface AxSnapshotBuildResult {
  text: string;
  refs: Map<string, BrowserRef>;
  truncated?: boolean;
  totalChars?: number;
}

interface AxValue {
  value?: unknown;
}

interface AxProperty {
  name?: string;
  value?: AxValue;
}

interface AxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  properties?: AxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

interface ChildFrameSlot {
  entry: AxSnapshotTree;
  index: number;
  spliced: boolean;
}

interface PreparedAxTree {
  nodes: AxNode[];
  byId: Map<string, AxNode>;
  root: AxNode | undefined;
  frame?: BrowserRef['frame'];
}

const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'treeitem',
]);

const CONTENT_ROLES = new Set([
  'article',
  'cell',
  'columnheader',
  'gridcell',
  'heading',
  'listitem',
  'main',
  'navigation',
  'region',
  'rowheader',
]);

const STRUCTURAL_ROLES = new Set([
  'generic',
  'group',
  'list',
  'none',
  'presentation',
  'RootWebArea',
  'WebArea',
]);

const TAG_TO_AX_ROLE: Record<string, { role: string; level?: number }> = {
  a: { role: 'link' },
  button: { role: 'button' },
  input: { role: 'textbox' },
  textarea: { role: 'textbox' },
  select: { role: 'combobox' },
  option: { role: 'option' },
  img: { role: 'img' },
  nav: { role: 'navigation' },
  main: { role: 'main' },
  header: { role: 'banner' },
  footer: { role: 'contentinfo' },
  aside: { role: 'complementary' },
  dialog: { role: 'dialog' },
  article: { role: 'article' },
  section: { role: 'region' },
  form: { role: 'form' },
  search: { role: 'search' },
  ul: { role: 'list' },
  ol: { role: 'list' },
  li: { role: 'listitem' },
  table: { role: 'table' },
  tr: { role: 'row' },
  th: { role: 'columnheader' },
  td: { role: 'cell' },
  h1: { role: 'heading', level: 1 },
  h2: { role: 'heading', level: 2 },
  h3: { role: 'heading', level: 3 },
  h4: { role: 'heading', level: 4 },
  h5: { role: 'heading', level: 5 },
  h6: { role: 'heading', level: 6 },
};

export function buildAxSnapshot(
  axTree: unknown,
  opts: AxSnapshotOptions = {},
): AxSnapshotBuildResult {
  return buildAxSnapshotFromTrees([{ tree: axTree }], opts);
}

export function buildAxSnapshotFromTrees(
  trees: AxSnapshotTree[],
  opts: AxSnapshotOptions = {},
): AxSnapshotBuildResult {
  const lines: string[] = ['source: ax'];
  const targetRaw = typeof opts.target === 'string' && opts.target.trim() ? opts.target.trim() : null;
  if (targetRaw) {
    lines.push(`target: ${targetRaw}`);
  }
  lines.push('---');

  const refs = new Map<string, BrowserRef>();
  let nextRef = 1;
  const childSlots: ChildFrameSlot[] = trees.slice(1).map((entry, idx) => ({
    entry,
    index: idx + 1,
    spliced: false,
  }));

  if (targetRaw) {
    const resolved = locateTargetAxSubtree(trees, targetRaw);
    if (!resolved) {
      throw new TargetError({
        code: normalizeRefId(targetRaw) ? 'not_found' : 'selector_not_found',
        message: `AX snapshot target "${targetRaw}" matched 0 accessibility nodes`,
        hint: 'Run opencli browser state --source ax without --target to inspect available roles and names.',
      });
    }
    nextRef = renderPreparedAxTree(resolved.prepared, resolved.node, lines, refs, nextRef, {
      ...opts,
      frame: resolved.prepared.frame,
      baseDepth: 0,
      childSlots,
    });
  } else if (trees.length > 0) {
    const rootPrepared = prepareAxTree(trees[0].tree, trees[0].frame);
    nextRef = renderPreparedAxTree(rootPrepared, rootPrepared.root, lines, refs, nextRef, {
      ...opts,
      frame: trees[0].frame,
      baseDepth: 0,
      childSlots,
    });

    // Any child frames whose parent tree had no matching `Iframe` AX node
    // render in trailing `frame "...":` sections for backward compatibility.
    for (const slot of childSlots) {
      if (slot.spliced) continue;
      slot.spliced = true;
      const label = frameLabelOf(slot.entry.frame, slot.index);
      lines.push(`frame ${label}:`);
      const childPrepared = prepareAxTree(slot.entry.tree, slot.entry.frame);
      nextRef = renderPreparedAxTree(childPrepared, childPrepared.root, lines, refs, nextRef, {
        ...opts,
        frame: slot.entry.frame,
        baseDepth: 1,
        childSlots,
      });
    }
  }

  lines.push('---');
  lines.push(`interactive: ${refs.size}`);

  const fullText = lines.join('\n');
  if (opts.maxChars !== undefined) {
    const budgeted = applySnapshotBudget(fullText, opts.maxChars);
    return {
      text: budgeted.text,
      refs,
      truncated: budgeted.truncated,
      totalChars: budgeted.totalChars,
    };
  }

  return { text: fullText, refs };
}

function frameLabelOf(frame: BrowserRef['frame'] | undefined, fallbackIndex: number): string {
  return frame?.url
    ? JSON.stringify(frame.url)
    : JSON.stringify(frame?.frameId ?? `frame:${fallbackIndex}`);
}

function prepareAxTree(axTree: unknown, frame?: BrowserRef['frame']): PreparedAxTree {
  const rawNodes = Array.isArray((axTree as { nodes?: unknown[] } | null)?.nodes)
    ? ((axTree as { nodes: unknown[] }).nodes as AxNode[])
    : [];
  const nodes = rawNodes.filter((node) => node && !node.ignored);
  const byId = new Map<string, AxNode>();
  const parentIds = new Set<string>();
  for (const node of nodes) {
    if (typeof node.nodeId === 'string') byId.set(node.nodeId, node);
    for (const childId of node.childIds ?? []) parentIds.add(childId);
  }
  const roots = nodes.filter((node) => {
    if (!node.nodeId) return false;
    const role = axString(node.role);
    return !parentIds.has(node.nodeId) || role === 'RootWebArea' || role === 'WebArea';
  });
  return {
    nodes,
    byId,
    root: roots[0] ?? nodes[0],
    frame,
  };
}

function matchChildFrameSlot(node: AxNode, childSlots: ChildFrameSlot[]): ChildFrameSlot | null {
  const nodeFrameId = node.frameId || propertyValue(node, 'frameId');
  if (nodeFrameId) {
    const byFrameId = childSlots.find(s => !s.spliced && s.entry.frame?.frameId === nodeFrameId);
    if (byFrameId) return byFrameId;
  }

  const nodeUrl = cleanText(axString(node.value) || propertyValue(node, 'url') || axString(node.name));
  if (nodeUrl) {
    const byUrl = childSlots.find(s => !s.spliced && s.entry.frame?.url && (
      s.entry.frame.url === nodeUrl
      || s.entry.frame.url.endsWith(nodeUrl)
    ));
    if (byUrl) return byUrl;
  }

  return childSlots.find(s => !s.spliced) ?? null;
}

function renderPreparedAxTree(
  prepared: PreparedAxTree,
  startNode: AxNode | undefined,
  lines: string[],
  refs: Map<string, BrowserRef>,
  nextRef: number,
  opts: {
    maxDepth?: number;
    interactiveOnly?: boolean;
    frame?: BrowserRef['frame'];
    baseDepth: number;
    childSlots: ChildFrameSlot[];
  },
): number {
  const { nodes, byId } = prepared;
  const maxDepth = Math.max(1, Math.min(Number(opts.maxDepth) || 50, 200));
  const roleNameCounts = countRoleNames(nodes);
  const roleNameSeen = new Map<string, number>();

  function render(node: AxNode | undefined, depth: number): boolean {
    if (!node || depth > maxDepth) return false;
    const role = axString(node.role) || 'generic';
    const isIframeRole = role.toLowerCase() === 'iframe';
    const name = cleanText(axString(node.name));
    const value = cleanText(axString(node.value) || propertyValue(node, 'value'));
    const disabled = propertyValue(node, 'disabled');
    const checked = propertyValue(node, 'checked');
    const expanded = propertyValue(node, 'expanded');
    const selected = propertyValue(node, 'selected');

    const matchedSlot = isIframeRole ? matchChildFrameSlot(node, opts.childSlots) : null;
    if (matchedSlot) {
      matchedSlot.spliced = true;
    }

    const refEligible = shouldRef(role, name, node.backendDOMNodeId);
    const childStart = lines.length;
    let hasVisibleChild = false;

    for (const childId of node.childIds ?? []) {
      if (render(byId.get(childId), depth + 1)) hasVisibleChild = true;
    }

    if (matchedSlot && depth + 1 <= maxDepth) {
      const beforeInline = lines.length;
      const childPrepared = prepareAxTree(matchedSlot.entry.tree, matchedSlot.entry.frame);
      nextRef = renderPreparedAxTree(childPrepared, childPrepared.root, lines, refs, nextRef, {
        ...opts,
        frame: matchedSlot.entry.frame,
        baseDepth: depth + 1,
      });
      if (lines.length > beforeInline) hasVisibleChild = true;
    }

    const shouldShowSelf = refEligible
      || (matchedSlot !== null && (hasVisibleChild || !opts.interactiveOnly))
      || !!name
      || !!value
      || CONTENT_ROLES.has(role)
      || (!opts.interactiveOnly && !STRUCTURAL_ROLES.has(role));

    if (!shouldShowSelf && !hasVisibleChild) {
      lines.length = childStart;
      return false;
    }

    if (shouldShowSelf) {
      const indent = '  '.repeat(depth);
      const parts: string[] = [];
      let prefix = '';
      if (refEligible) {
        const ref = String(nextRef++);
        prefix = `[${ref}]`;
        const key = roleNameKey(role, name);
        const seen = roleNameSeen.get(key) ?? 0;
        roleNameSeen.set(key, seen + 1);
        refs.set(ref, {
          ref,
          backendNodeId: node.backendDOMNodeId,
          role,
          name,
          ...(roleNameCounts.get(key)! > 1 ? { nth: seen } : {}),
          ...(opts.frame ? { frame: opts.frame } : {}),
        });
      }
      if (name) parts.push(JSON.stringify(name));
      if (matchedSlot) {
        const frameUrl = matchedSlot.entry.frame?.url || matchedSlot.entry.frame?.frameId;
        if (frameUrl && frameUrl !== name) {
          parts.push(`src=${JSON.stringify(frameUrl)}`);
        }
      }
      if (value && value !== name) parts.push(`value=${JSON.stringify(value)}`);
      if (checked) parts.push(`checked=${checked}`);
      if (expanded) parts.push(`expanded=${expanded}`);
      if (selected) parts.push(`selected=${selected}`);
      if (disabled === 'true') parts.push('disabled');
      lines.splice(childStart, 0, `${indent}${prefix}${role}${parts.length ? ` ${parts.join(' ')}` : ''}`);
    }

    return true;
  }

  render(startNode, opts.baseDepth);
  return nextRef;
}

function matchAxString(
  actual: string,
  expected: string | undefined,
  regex: SerializedRegex | undefined,
  exact?: boolean,
  caseSensitive?: boolean,
): boolean {
  const norm = actual.replace(/\s+/g, ' ').trim();
  if (regex) {
    const re = new RegExp(regex.source, regex.flags.replace(/g/g, ''));
    if (exact) {
      const m = re.exec(norm);
      return !!m && m[0] === norm;
    }
    return re.test(actual) || re.test(norm);
  }
  if (expected !== undefined && expected !== '') {
    const exp = expected.replace(/\s+/g, ' ').trim();
    if (exact) {
      return caseSensitive === false ? norm.toLowerCase() === exp.toLowerCase() : norm === exp;
    }
    return norm.toLowerCase().includes(exp.toLowerCase());
  }
  return true;
}

function axNodeMatchesSpec(node: AxNode, spec: LocatorSpec): boolean {
  const role = (axString(node.role) || 'generic').toLowerCase();
  const name = cleanText(axString(node.name));
  const val = cleanText(axString(node.value) || propertyValue(node, 'value'));

  if (spec.role && role !== spec.role.toLowerCase()) return false;
  if (spec.level !== undefined) {
    const lvl = Number.parseInt(propertyValue(node, 'level') || '', 10);
    if (lvl !== spec.level) return false;
  }
  if ((spec.name || spec.nameRegex) && !matchAxString(name, spec.name, spec.nameRegex, spec.exact, spec.caseSensitive)) {
    return false;
  }
  if ((spec.label || spec.labelRegex) && !matchAxString(name, spec.label, spec.labelRegex, spec.exact, spec.caseSensitive)) {
    return false;
  }
  if ((spec.text || spec.textRegex) && !matchAxString(name || val, spec.text, spec.textRegex, spec.exact, spec.caseSensitive)) {
    return false;
  }
  if ((spec.hasText || spec.hasTextRegex) && !matchAxString(name || val, spec.hasText, spec.hasTextRegex, false)) {
    return false;
  }
  return true;
}

function locateTargetAxSubtree(
  trees: AxSnapshotTree[],
  targetRaw: string,
): { prepared: PreparedAxTree; node: AxNode } | null {
  const preparedList = trees.map(t => prepareAxTree(t.tree, t.frame));
  const parsed = parseTargetInput(targetRaw);

  if (parsed.kind === 'ref') {
    const wantRef = Number.parseInt(parsed.ref, 10);
    let currentRef = 0;
    const childSlots: ChildFrameSlot[] = trees.slice(1).map((entry, idx) => ({
      entry,
      index: idx + 1,
      spliced: false,
    }));

    function searchByRef(prepared: PreparedAxTree, node: AxNode | undefined): { prepared: PreparedAxTree; node: AxNode } | null {
      if (!node) return null;
      const role = axString(node.role) || 'generic';
      const name = cleanText(axString(node.name));
      const matchedSlot = role.toLowerCase() === 'iframe' ? matchChildFrameSlot(node, childSlots) : null;
      if (matchedSlot) matchedSlot.spliced = true;

      if (shouldRef(role, name, node.backendDOMNodeId)) {
        currentRef++;
        if (currentRef === wantRef) return { prepared, node };
      }
      for (const childId of node.childIds ?? []) {
        const hit = searchByRef(prepared, prepared.byId.get(childId));
        if (hit) return hit;
      }
      if (matchedSlot) {
        const childPrep = prepareAxTree(matchedSlot.entry.tree, matchedSlot.entry.frame);
        const hit = searchByRef(childPrep, childPrep.root);
        if (hit) return hit;
      }
      return null;
    }

    if (preparedList[0]) {
      const hit = searchByRef(preparedList[0], preparedList[0].root);
      if (hit) return hit;
    }
    for (const slot of childSlots) {
      if (slot.spliced) continue;
      const childPrep = prepareAxTree(slot.entry.tree, slot.entry.frame);
      const hit = searchByRef(childPrep, childPrep.root);
      if (hit) return hit;
    }
    return null;
  }

  let spec: LocatorSpec;
  if (parsed.kind === 'locator') {
    const last = parsed.locator.chain ? parsed.locator.chain[parsed.locator.chain.length - 1] : parsed.locator;
    // The AX tree has no CSS. Map a tag to its role; any other CSS alone would match every node.
    const mapped = last.css && !last.role ? TAG_TO_AX_ROLE[last.css.toLowerCase()] : undefined;
    spec = mapped ? { ...last, role: mapped.role, ...(mapped.level ? { level: mapped.level } : {}) } : last;
    if (!mapped && last.css && Object.keys(last).every(key => key === 'css' || key === 'nth')) return null;
  } else {
    const clean = parsed.selector.trim().toLowerCase();
    const mapped = TAG_TO_AX_ROLE[clean];
    spec = mapped ? { role: mapped.role, ...(mapped.level ? { level: mapped.level } : {}) } : { role: clean };
  }

  const matches: Array<{ prepared: PreparedAxTree; node: AxNode }> = [];
  for (const prepared of preparedList) {
    function walk(node: AxNode | undefined): void {
      if (!node) return;
      if (axNodeMatchesSpec(node, spec)) {
        matches.push({ prepared, node });
      }
      for (const childId of node.childIds ?? []) {
        walk(prepared.byId.get(childId));
      }
    }
    walk(prepared.root);
  }

  if (matches.length === 0) return null;
  if (spec.nth !== undefined) {
    const idx = spec.nth < 0 ? matches.length + spec.nth : spec.nth;
    return matches[idx] ?? null;
  }
  return matches[0];
}

export function findAxRefReplacement(axTree: unknown, ref: BrowserRef): BrowserRef | null {
  const nodes = Array.isArray((axTree as { nodes?: unknown[] } | null)?.nodes)
    ? ((axTree as { nodes: unknown[] }).nodes as AxNode[])
    : [];
  const targetNth = ref.nth ?? 0;
  let seen = 0;
  for (const node of nodes) {
    if (!node || node.ignored) continue;
    const role = axString(node.role);
    const name = cleanText(axString(node.name));
    if (role !== ref.role || name !== ref.name) continue;
    if (seen === targetNth) {
      if (typeof node.backendDOMNodeId !== 'number') return null;
      return { ...ref, backendNodeId: node.backendDOMNodeId };
    }
    seen++;
  }
  return null;
}

function shouldRef(role: string, name: string, backendNodeId: unknown): backendNodeId is number {
  if (typeof backendNodeId !== 'number') return false;
  if (INTERACTIVE_ROLES.has(role)) return true;
  return CONTENT_ROLES.has(role) && !!name;
}

function countRoleNames(nodes: AxNode[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (!node || node.ignored) continue;
    const role = axString(node.role);
    const name = cleanText(axString(node.name));
    if (!shouldRef(role, name, node.backendDOMNodeId)) continue;
    const key = roleNameKey(role, name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function roleNameKey(role: string, name: string): string {
  return `${role}\u0000${name}`;
}

function axString(value: AxValue | undefined): string {
  const raw = value?.value;
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return '';
}

function propertyValue(node: AxNode, name: string): string {
  const prop = node.properties?.find((candidate) => candidate.name === name);
  return axString(prop?.value);
}

function cleanText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 160);
}
