/**
 * DOM Snapshot Engine — Advanced DOM pruning for LLM consumption.
 *
 * Inspired by browser-use's multi-layer pruning pipeline, adapted for opencli's
 * Chrome Extension + CDP architecture. Runs entirely in-page via Runtime.evaluate.
 */

import { REF_FINGERPRINT_JS, REF_INDEX_JS } from './ref-identity.js';
import { DEEP_DOM_JS } from './locator-engine.js';
import { resolveTargetJs, scrollResolvedJs } from './target-resolver.js';
import { RENDERED_TEXT_JS } from './rendered-text.js';
import { COMPOUND_INFO_JS } from './compound.js';
import { normalizeRefId } from './target-syntax.js';

// ─── Types ───────────────────────────────────────────────────────────

export interface DomSnapshotOptions {
  /** Extra pixels beyond viewport to include (default 800) */
  viewportExpand?: number;
  /** Maximum DOM depth to traverse (default 50) */
  maxDepth?: number;
  /** Scope snapshot to a subtree root (ref `e12` / `12`, Playwright selector, or CSS selector) */
  target?: string;
  /** Optional character budget; when output exceeds `maxChars`, returns `{ text, truncated: true, totalChars }` */
  maxChars?: number;
  /** Always return `{ text, truncated, totalChars }` envelope even when under `maxChars` (default false) */
  returnMeta?: boolean;
  /** Only emit interactive elements and their landmark ancestors */
  interactiveOnly?: boolean;
  /** Maximum text content length per node (default 120) */
  maxTextLength?: number;
  /** Include scroll position info on scrollable containers (default true) */
  includeScrollInfo?: boolean;
  /** Enable bounding-box parent-child dedup (default true) */
  bboxDedup?: boolean;
  /** Traverse Shadow DOM roots (default true) */
  includeShadowDom?: boolean;
  /** Extract same-origin iframe content (default true) */
  includeIframes?: boolean;
  /** Maximum number of iframes to process (default 5) */
  maxIframes?: number;
  /** Enable paint-order occlusion detection (default true) */
  paintOrderCheck?: boolean;
  /** Annotate interactive elements with data-opencli-ref for legacy consumers (default false) */
  annotateRefs?: boolean;
  /** Report hidden interactive elements outside viewport (default true) */
  reportHidden?: boolean;
  /** Filter ad/noise elements (default true) */
  filterAds?: boolean;
  /** Serialize tables as markdown (default true) */
  markdownTables?: boolean;
  /** Previous snapshot hash set (JSON array of hashes) for diff marking (default null) */
  previousHashes?: string | null;
}

export interface DomSnapshotResult {
  text: string;
  truncated: boolean;
  totalChars: number;
}

/**
 * Deterministically cap snapshot text to `maxChars` characters, cutting cleanly
 * on a line boundary when space permits and appending a recovery hint.
 */
export function applySnapshotBudget(text: string, maxChars?: number): DomSnapshotResult {
  const totalChars = text.length;
  if (maxChars === undefined || maxChars === null || !Number.isFinite(maxChars) || maxChars <= 0 || totalChars <= maxChars) {
    return { text, truncated: false, totalChars };
  }
  const budget = Math.floor(maxChars);
  const notice = `\n… [truncated to ${budget} of ${totalChars} chars; narrow with target or maxDepth]`;
  if (budget <= notice.length + 16) {
    return { text: text.slice(0, budget), truncated: true, totalChars };
  }
  const headLimit = budget - notice.length;
  let head = text.slice(0, headLimit);
  const lastNewline = head.lastIndexOf('\n');
  if (lastNewline >= Math.floor(headLimit * 0.5)) {
    head = head.slice(0, lastNewline);
  }
  return {
    text: head + notice,
    truncated: true,
    totalChars,
  };
}

// ─── Utility JS Generators ───────────────────────────────────────────

/**
 * Generate JS to scroll to an element by reference.
 * Completes the snapshot→action loop: snapshot identifies `[3]<button>`,
 * caller can then `scrollToRef('3')` (or `'e3'`, `'[ref=e3]'`) to bring it into view.
 */
export function scrollToRefJs(ref: string): string {
  const normalized = normalizeRefId(ref);
  const target = normalized
    ? normalized.ref
    : `[data-opencli-ref=${JSON.stringify(ref)}], [data-ref=${JSON.stringify(ref)}]`;
  return `(() => {
    const result = ${resolveTargetJs(target)};
    if (!result.ok) throw new Error('Element not found: ' + result.message);
    return (${scrollResolvedJs()});
  })()`;
}

/**
 * Generate JS to extract all form field values from the page.
 * Returns structured JSON: { forms: [{ id, action, fields: [{ tag, type, name, value, ... }] }] }
 */
export function getFormStateJs(): string {
  return `
    (() => {
      ${RENDERED_TEXT_JS}
      ${REF_INDEX_JS}
      const identity = window.__opencli_ref_identity || {};
      const refs = liveRefs(identity);
      const result = { forms: [], orphanFields: [] };

      // Collect all forms
      for (const form of document.forms) {
        const formData = {
          id: form.id || null,
          name: form.name || null,
          action: form.action || null,
          method: (form.method || 'get').toUpperCase(),
          fields: [],
        };
        for (const el of form.elements) {
          const field = extractField(el);
          if (field) formData.fields.push(field);
        }
        if (formData.fields.length > 0) result.forms.push(formData);
      }

      // Collect orphan fields (not inside a form)
      const allInputs = document.querySelectorAll('input, textarea, select, [contenteditable="true"]');
      for (const el of allInputs) {
        if (el.form) continue; // already in a form
        const field = extractField(el);
        if (field) result.orphanFields.push(field);
      }

      function extractField(el) {
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : 'text')).toLowerCase();
        if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset' || !isRendered(el)) return null;
        const name = el.name || el.id || null;
        const legacy = el.getAttribute('data-opencli-ref');
        const ref = refs.get(el) ?? (legacy && !identity[legacy]?.element ? legacy : null);
        const label = findLabel(el);
        let value;
        if (tag === 'select') {
          const opt = el.options?.[el.selectedIndex];
          value = opt ? opt.textContent.trim() : '';
        } else if (type === 'checkbox' || type === 'radio') {
          value = el.checked;
        } else if (type === 'password') {
          value = el.value ? '••••' : '';
        } else if (el.isContentEditable) {
          value = renderedText(el).slice(0, 200);
        } else {
          value = (el.value || '').slice(0, 200);
        }
        return { tag, type, name, ref, label, value, required: el.required || false, disabled: el.disabled || false };
      }

      function findLabel(el) {
        if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
        const label = el.labels?.[0] || el.closest('label');
        if (label) return renderedText(label).slice(0, 80);
        return el.placeholder || null;
      }

      return result;
    })()
  `.trim();
}

// ─── Main Snapshot JS Generator ──────────────────────────────────────

/**
 * Generate JavaScript code that, when evaluated in a page context via CDP
 * Runtime.evaluate, returns a pruned DOM snapshot string optimised for LLMs
 * (or `{ text, truncated, totalChars }` when `maxChars` caps the output or
 * `returnMeta` is `true`).
 */
export function generateSnapshotJs(opts: DomSnapshotOptions = {}): string {
  const viewportExpand = opts.viewportExpand ?? 800;
  const maxDepth = Math.max(1, Math.min(opts.maxDepth ?? 50, 200));
  const target = typeof opts.target === 'string' && opts.target.trim() ? opts.target.trim() : null;
  const maxChars = typeof opts.maxChars === 'number' && Number.isFinite(opts.maxChars) && opts.maxChars > 0
    ? Math.floor(opts.maxChars)
    : null;
  const returnMeta = opts.returnMeta === true;
  const interactiveOnly = opts.interactiveOnly ?? false;
  const maxTextLength = opts.maxTextLength ?? 120;
  const includeScrollInfo = opts.includeScrollInfo ?? true;
  const bboxDedup = opts.bboxDedup ?? true;
  const includeShadowDom = opts.includeShadowDom ?? true;
  const includeIframes = opts.includeIframes ?? true;
  const maxIframes = opts.maxIframes ?? 5;
  const paintOrderCheck = opts.paintOrderCheck ?? true;
  const annotateRefs = opts.annotateRefs ?? false;
  const reportHidden = opts.reportHidden ?? true;
  const filterAds = opts.filterAds ?? true;
  const markdownTables = opts.markdownTables ?? true;
  const previousHashes = opts.previousHashes ?? null;
  const resolveScopedRootExpr = target ? resolveTargetJs(target, { firstOnMulti: true }) : 'null';

  return `
(() => {
  'use strict';

  ${COMPOUND_INFO_JS}
  ${RENDERED_TEXT_JS}
  ${DEEP_DOM_JS}

  // ── Config ─────────────────────────────────────────────────────────
  const VIEWPORT_EXPAND = ${viewportExpand};
  const MAX_DEPTH = ${maxDepth};
  const TARGET_SCOPE = ${JSON.stringify(target)};
  const MAX_CHARS = ${JSON.stringify(maxChars)};
  const RETURN_META = ${JSON.stringify(returnMeta)};
  const INTERACTIVE_ONLY = ${interactiveOnly};
  const MAX_TEXT_LEN = ${maxTextLength};
  const INCLUDE_SCROLL_INFO = ${includeScrollInfo};
  const BBOX_DEDUP = ${bboxDedup};
  const INCLUDE_SHADOW_DOM = ${includeShadowDom};
  const INCLUDE_IFRAMES = ${includeIframes};
  const MAX_IFRAMES = ${maxIframes};
  const PAINT_ORDER_CHECK = ${paintOrderCheck};
  const ANNOTATE_REFS = ${annotateRefs};
  const REPORT_HIDDEN = ${reportHidden};
  const FILTER_ADS = ${filterAds};
  const MARKDOWN_TABLES = ${markdownTables};
  const PREV_HASHES = ${previousHashes ? `new Set(${previousHashes})` : 'null'};

  // Resolve optional target subtree root BEFORE overwriting __opencli_ref_identity
  // so callers can scope to a ref (e.g. "e2" / "2") from the prior snapshot.
  let scopedRoot = null;
  let scopedFrameChain = [];
  if (TARGET_SCOPE !== null) {
    const targetRes = ${resolveScopedRootExpr};
    if (!targetRes || !targetRes.ok || !window.__resolved) {
      const code = (targetRes && targetRes.code) || 'selector_not_found';
      const msg = (targetRes && targetRes.message) || ('Target "' + TARGET_SCOPE + '" not found');
      throw new Error(code + ': ' + msg);
    }
    scopedRoot = window.__resolved;
    scopedFrameChain = Array.isArray(window.__resolved_frames) ? window.__resolved_frames.slice() : [];
  }

  // ── Constants ──────────────────────────────────────────────────────

  const SKIP_TAGS = new Set([
    'script', 'style', 'noscript', 'link', 'meta', 'head',
    'template', 'br', 'wbr', 'col', 'colgroup',
  ]);

  const SVG_CHILDREN = new Set([
    'path', 'rect', 'g', 'circle', 'ellipse', 'line', 'polyline',
    'polygon', 'use', 'defs', 'clippath', 'mask', 'pattern',
    'text', 'tspan', 'lineargradient', 'radialgradient', 'stop',
    'filter', 'fegaussianblur', 'fecolormatrix', 'feblend',
    'symbol', 'marker', 'foreignobject', 'desc', 'title',
  ]);

  const INTERACTIVE_TAGS = new Set([
    'a', 'button', 'input', 'select', 'textarea', 'details',
    'summary', 'option', 'optgroup',
  ]);

  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'menuitem', 'option', 'radio', 'checkbox',
    'tab', 'textbox', 'combobox', 'slider', 'spinbutton',
    'searchbox', 'switch', 'menuitemcheckbox', 'menuitemradio',
    'treeitem', 'gridcell', 'row',
  ]);

  const LANDMARK_ROLES = new Set([
    'main', 'navigation', 'banner', 'search', 'region',
    'complementary', 'contentinfo', 'form', 'dialog',
  ]);

  const LANDMARK_TAGS = new Set([
    'nav', 'main', 'header', 'footer', 'aside', 'form',
    'search', 'dialog', 'section', 'article',
  ]);

  const ATTR_WHITELIST = new Set([
    'id', 'name', 'type', 'value', 'placeholder', 'title', 'alt',
    'role', 'aria-label', 'aria-expanded', 'aria-checked', 'aria-selected',
    'aria-disabled', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow',
    'aria-haspopup', 'aria-live', 'aria-required',
    'href', 'src', 'action', 'method', 'for', 'checked', 'selected',
    'disabled', 'required', 'multiple', 'accept', 'min', 'max',
    'pattern', 'maxlength', 'minlength', 'data-testid', 'data-test',
    'contenteditable', 'tabindex', 'autocomplete',
  ]);

  const PROPAGATING_TAGS = new Set(['a', 'button']);
  const PROPAGATING_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'option']);

  function isBboxPropagator(el, tag) {
    if (PROPAGATING_TAGS.has(tag)) return true;
    const role = el.getAttribute('role');
    return !!(role && PROPAGATING_ROLES.has(role));
  }

  function isDistinctivelyInteractive(el) {
    if (el.hasAttribute('aria-label')) return true;
    if (el.hasAttribute('aria-labelledby')) return true;
    if (el.id) return true;
    if (el.getAttribute('data-testid') || el.getAttribute('data-test')) return true;
    if (el.hasAttribute('name')) return true;
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return true;
    if (tag === 'a' && el.hasAttribute('href')) return true;
    return false;
  }

  const AD_PATTERNS = [
    'googleadservices.com', 'doubleclick.net', 'googlesyndication.com',
    'facebook.com/tr', 'analytics.google.com', 'connect.facebook.net',
    'ad.doubleclick', 'pagead', 'adsense',
  ];

  const AD_SELECTOR_RE = /\\b(ad[_-]?(?:banner|container|wrapper|slot|unit|block|frame|leaderboard|sidebar)|google[_-]?ad|sponsored|adsbygoogle|banner[_-]?ad)\\b/i;

  const SEARCH_INDICATORS = new Set([
    'search', 'magnify', 'glass', 'lookup', 'find', 'query',
    'search-icon', 'search-btn', 'search-button', 'searchbox',
    'fa-search', 'icon-search', 'btn-search',
  ]);

  // ── Viewport & Layout Helpers ──────────────────────────────────────

  const vw = window.innerWidth;
  const vh = window.innerHeight;

  function getStyle(el) {
    const view = el.ownerDocument?.defaultView || window;
    return view.getComputedStyle(el);
  }

  function isInExpandedViewport(rect, el) {
    if (!rect || (rect.width === 0 && rect.height === 0)) return false;
    const view = el?.ownerDocument?.defaultView || window;
    const frameW = view.innerWidth || vw;
    const frameH = view.innerHeight || vh;
    return rect.bottom > -VIEWPORT_EXPAND && rect.top < frameH + VIEWPORT_EXPAND &&
           rect.right > -VIEWPORT_EXPAND && rect.left < frameW + VIEWPORT_EXPAND;
  }

  function isVisibleByCSS(el) {
    const style = el.style;
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.opacity === '0') return false;
    try {
      const cs = getStyle(el);
      if (cs.display === 'none') return false;
      if (cs.visibility === 'hidden') return false;
      if (parseFloat(cs.opacity) <= 0) return false;
      if (cs.clip === 'rect(0px, 0px, 0px, 0px)' && cs.position === 'absolute') return false;
      if (cs.overflow === 'hidden' && el.offsetWidth === 0 && el.offsetHeight === 0) return false;
    } catch {}
    return true;
  }

  // ── Paint Order Occlusion (Shadow-DOM & iframe aware) ──────────────

  function isOccludedByOverlay(el) {
    if (!PAINT_ORDER_CHECK) return false;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const doc = el.ownerDocument || document;
      const view = doc.defaultView || window;
      const frameW = view.innerWidth || vw;
      const frameH = view.innerHeight || vh;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (cx < 0 || cy < 0 || cx > frameW || cy > frameH) return false;
      const topEl = deepElementFromPoint(doc, cx, cy);
      if (!topEl || topEl === el || deepContains(el, topEl) || deepContains(topEl, el)) return false;
      const cs = getStyle(topEl);
      if (parseFloat(cs.opacity) < 0.5) return false;
      const bg = cs.backgroundColor;
      if (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') return false;
      return true;
    } catch { return false; }
  }

  // ── Ad/Noise Detection ─────────────────────────────────────────────

  function isAdElement(el) {
    if (!FILTER_ADS) return false;
    try {
      const id = el.id || '';
      const cls = el.className || '';
      const testStr = id + ' ' + (typeof cls === 'string' ? cls : '');
      if (AD_SELECTOR_RE.test(testStr)) return true;
      if (el.tagName === 'IFRAME') {
        const src = el.src || '';
        for (const p of AD_PATTERNS) { if (src.includes(p)) return true; }
      }
      if (el.hasAttribute('data-ad') || el.hasAttribute('data-ad-slot') ||
          el.hasAttribute('data-adunit') || el.hasAttribute('data-google-query-id')) return true;
    } catch {}
    return false;
  }

  // ── Interactivity Detection ────────────────────────────────────────

  function hasFormControlDescendant(el, maxDepth = 2) {
    if (maxDepth <= 0) return false;
    for (const child of el.children || []) {
      const tag = child.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return true;
      if (hasFormControlDescendant(child, maxDepth - 1)) return true;
    }
    return false;
  }

  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    if (el.matches(':disabled, [aria-disabled="true"]')) return false;
    if (INTERACTIVE_TAGS.has(tag)) {
      if (tag === 'label') {
        if (el.hasAttribute('for')) return false;
        if (hasFormControlDescendant(el, 2)) return true;
      }
      return true;
    }
    if (tag === 'span') {
      if (hasFormControlDescendant(el, 2)) return true;
    }
    const role = el.getAttribute('role');
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick') || el.hasAttribute('onmousedown') || el.hasAttribute('ontouchstart')) return true;
    if (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') return true;
    if (hasFrameworkListener(el)) return true;
    try { if (getStyle(el).cursor === 'pointer') return true; } catch {}
    if (el.isContentEditable && el.getAttribute('contenteditable') !== 'false') return true;
    if (isSearchElement(el)) return true;
    return false;
  }

  function hasFrameworkListener(el) {
    try {
      for (const key of Object.keys(el)) {
        if (key.startsWith('__reactProps$') || key.startsWith('__reactEvents$')) {
          const props = el[key];
          if (props && (props.onClick || props.onMouseDown || props.onPointerDown)) return true;
        }
      }
      if (el._vei && (el._vei.onClick || el._vei.click || el._vei.onMousedown)) return true;
      if (el.__vue__?.$listeners?.click) return true;
      if (el.hasAttribute('ng-reflect-click')) return true;
    } catch {}
    return false;
  }

  function isSearchElement(el) {
    const className = (typeof el.className === 'string' ? el.className : el.className?.baseVal || '').toLowerCase();
    const classes = className.split(/\\s+/).filter(Boolean);
    for (const cls of classes) {
      const cleaned = cls.replace(/[^a-z0-9-]/g, '');
      if (SEARCH_INDICATORS.has(cleaned)) return true;
    }
    const id = el.id?.toLowerCase() || '';
    const cleanedId = id.replace(/[^a-z0-9-]/g, '');
    if (SEARCH_INDICATORS.has(cleanedId)) return true;
    for (const attr of el.attributes || []) {
      if (attr.name.startsWith('data-')) {
        const value = attr.value.toLowerCase();
        for (const kw of SEARCH_INDICATORS) {
          if (value.includes(kw)) return true;
        }
      }
    }
    return false;
  }

  function isLandmark(el) {
    const role = el.getAttribute('role');
    if (role && LANDMARK_ROLES.has(role)) return true;
    return LANDMARK_TAGS.has(el.tagName.toLowerCase());
  }

  // ── Scrollability Detection ────────────────────────────────────────

  function getScrollInfo(el) {
    if (!INCLUDE_SCROLL_INFO || !el) return null;
    const sh = el.scrollHeight, ch = el.clientHeight;
    const sw = el.scrollWidth, cw = el.clientWidth;
    const isV = sh > ch + 5, isH = sw > cw + 5;
    if (!isV && !isH) return null;
    try {
      const cs = getStyle(el);
      const scrollable = ['auto', 'scroll', 'overlay'];
      const tag = el.tagName.toLowerCase();
      const isBody = tag === 'body' || tag === 'html';
      if (isV && !isBody && !scrollable.includes(cs.overflowY)) return null;
      const info = {};
      if (isV) {
        const above = ch > 0 ? +(el.scrollTop / ch).toFixed(1) : 0;
        const below = ch > 0 ? +((sh - ch - el.scrollTop) / ch).toFixed(1) : 0;
        if (above > 0 || below > 0) info.v = { above, below };
      }
      if (isH && scrollable.includes(cs.overflowX)) {
        info.h = { pct: cw > 0 ? Math.round(el.scrollLeft / (sw - cw) * 100) : 0 };
      }
      return Object.keys(info).length > 0 ? info : null;
    } catch { return null; }
  }

  // ── BBox Containment Check ─────────────────────────────────────────

  function isContainedBy(childRect, parentRect, threshold) {
    if (!childRect || !parentRect) return false;
    const cArea = childRect.width * childRect.height;
    if (cArea === 0) return false;
    const xO = Math.max(0, Math.min(childRect.right, parentRect.right) - Math.max(childRect.left, parentRect.left));
    const yO = Math.max(0, Math.min(childRect.bottom, parentRect.bottom) - Math.max(childRect.top, parentRect.top));
    return (xO * yO) / cArea >= threshold;
  }

  // ── Text Helpers ───────────────────────────────────────────────────

  function getDirectText(el) {
    let text = '';
    for (const child of el.childNodes) {
      if (child.nodeType === 3) {
        const t = child.textContent.trim();
        if (t) text += (text ? ' ' : '') + t;
      }
    }
    return text;
  }

  function capText(s) {
    if (!s) return '';
    const t = s.replace(/\\s+/g, ' ').trim();
    return t.length > MAX_TEXT_LEN ? t.slice(0, MAX_TEXT_LEN) + '…' : t;
  }

  // ── Element Hashing (for incremental diff) ─────────────────────────

  function hashElement(el) {
    const tag = el.tagName || '';
    const id = el.id || '';
    const cls = (typeof el.className === 'string' ? el.className : '').slice(0, 50);
    const text = (el.textContent || '').trim().slice(0, 40);
    const s = tag + '|' + id + '|' + cls + '|' + text;
    let h = 0;
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    }
    return '' + (h >>> 0);
  }

  // ── Attribute Serialization ────────────────────────────────────────

  function serializeAttrs(el) {
    const parts = [];
    for (const attr of el.attributes) {
      if (!ATTR_WHITELIST.has(attr.name)) continue;
      let val = attr.value.trim();
      if (!val) continue;
      if (val.length > 120) val = val.slice(0, 100) + '…';
      if (attr.name === 'type' && val.toLowerCase() === el.tagName.toLowerCase()) continue;
      if (attr.name === 'value' && (el.getAttribute('type') || el.type || '').toLowerCase() === 'password') { parts.push('value=••••'); continue; }
      if (attr.name === 'href') {
        if (val.startsWith('javascript:')) continue;
        try {
          const u = new URL(val, location.origin);
          if (u.origin === location.origin) val = u.pathname + u.search + u.hash;
        } catch {}
      }
      parts.push(attr.name + '=' + val);
    }
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      const fmts = { 'date':'YYYY-MM-DD', 'time':'HH:MM', 'datetime-local':'YYYY-MM-DDTHH:MM', 'month':'YYYY-MM', 'week':'YYYY-W##' };
      if (fmts[type]) parts.push('format=' + fmts[type]);
      if (['text','email','tel','url','search','number','date','time','datetime-local','month','week'].includes(type)) {
        if (el.value && !parts.some(p => p.startsWith('value='))) parts.push('value=' + capText(el.value));
      }
      if (type === 'password' && el.value && !parts.some(p => p.startsWith('value='))) parts.push('value=••••');
      if ((type === 'checkbox' || type === 'radio') && el.checked && !parts.some(p => p.startsWith('checked'))) parts.push('checked');
      if (type === 'file' && el.files && el.files.length > 0) parts.push('files=' + Array.from(el.files).map(f => f.name).join(','));
    }
    if (tag === 'TEXTAREA' && el.value && !parts.some(p => p.startsWith('value='))) parts.push('value=' + capText(el.value));
    if (tag === 'SELECT') {
      const sel = el.options?.[el.selectedIndex];
      if (sel && !parts.some(p => p.startsWith('value='))) parts.push('value=' + capText(sel.textContent));
      const optEls = Array.from(el.options || []).slice(0, 6);
      if (optEls.length > 0) {
        const ot = optEls.map(o => capText(o.textContent).slice(0, 30));
        if (el.options.length > 6) ot.push('…' + (el.options.length - 6) + ' more');
        parts.push('options=[' + ot.join('|') + ']');
      }
    }
    return parts.join(' ');
  }

  // ── Table → Markdown Serialization ─────────────────────────────────

  function serializeTable(table, depth) {
    if (!MARKDOWN_TABLES) return false;
    try {
      const rows = table.querySelectorAll('tr');
      if (rows.length === 0 || rows.length > 50 || table.querySelector('table') || isInteractive(table)) return false;
      for (const node of table.querySelectorAll('*')) {
        if (isInteractive(node) || node.shadowRoot) return false;
      }
      const grid = [];
      let maxCols = 0;
      for (const row of rows) {
        if (!isRendered(row)) continue;
        const cells = [];
        for (const cell of row.querySelectorAll('th, td')) {
          const text = capText(renderedText(cell));
          cells.push(text.replaceAll('|', '\\\\|'));
        }
        if (cells.length > 0) {
          grid.push(cells);
          if (cells.length > maxCols) maxCols = cells.length;
        }
      }
      if (grid.length < 2 || maxCols === 0) return false;
      for (const row of grid) { while (row.length < maxCols) row.push(''); }
      const widths = [];
      for (let c = 0; c < maxCols; c++) {
        let w = 3;
        for (const row of grid) { if (row[c].length > w) w = Math.min(row[c].length, 40); }
        widths.push(w);
      }
      const indent = '  '.repeat(depth);
      const tableLines = [];
      tableLines.push(indent + '| ' + grid[0].map((c, i) => c.padEnd(widths[i])).join(' | ') + ' |');
      tableLines.push(indent + '| ' + widths.map(w => '-'.repeat(w)).join(' | ') + ' |');
      for (let r = 1; r < grid.length; r++) {
        tableLines.push(indent + '| ' + grid[r].map((c, i) => c.padEnd(widths[i])).join(' | ') + ' |');
      }
      return tableLines;
    } catch { return false; }
  }

  // ── Main Tree Walk ─────────────────────────────────────────────────

  let interactiveIndex = 0;
  const lines = [];
  const hiddenInteractives = [];
  const currentHashes = [];
  ${REF_FINGERPRINT_JS}
  const refIdentity = {};
  function annotate(el, frameChain) {
    interactiveIndex++;
    const ref = String(interactiveIndex);
    if (ANNOTATE_REFS) el.setAttribute('data-opencli-ref', ref);
    refIdentity[ref] = bindRef(el, undefined, frameChain);
  }
  const compoundInfos = {};
  let iframeCount = 0;
  let crossOriginIndex = 0;

  function clearPreviousRefs(root) {
    if (!ANNOTATE_REFS || !root || typeof root.querySelectorAll !== 'function') return;
    for (const el of root.querySelectorAll('[data-opencli-ref]')) el.removeAttribute('data-opencli-ref');
  }

  function walk(el, depth, parentPropagatingRect, frameChain) {
    if (depth > MAX_DEPTH) return false;
    if (el.nodeType !== 1) return false;

    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag) || (tag === 'input' && (el.getAttribute('type') || el.type || '').toLowerCase() === 'hidden')) return false;
    if (!(tag === 'input' && (el.getAttribute('type') || el.type || '').toLowerCase() === 'file') && (el.hidden || !isVisibleByCSS(el))) return false;
    if (isAdElement(el)) return false;

    // SVG: emit tag, collapse children
    if (tag === 'svg') {
      const attrs = serializeAttrs(el);
      const interactive = isInteractive(el);
      let prefix = '';
      if (interactive) {
        annotate(el, frameChain);
        prefix = '[' + interactiveIndex + ']';
      }
      lines.push('  '.repeat(depth) + prefix + '<svg' + (attrs ? ' ' + attrs : '') + ' />');
      return interactive;
    }
    if (SVG_CHILDREN.has(tag)) return false;

    // Table: try markdown serialization before generic walk
    if (tag === 'table' && MARKDOWN_TABLES) {
      const tableLines = serializeTable(el, depth);
      if (tableLines) {
        const indent = '  '.repeat(depth);
        lines.push(indent + '|table|');
        for (const tl of tableLines) lines.push(tl);
        return false;
      }
    }

    // iframe handling
    if (tag === 'iframe' && INCLUDE_IFRAMES && iframeCount < MAX_IFRAMES) {
      return walkIframe(el, depth, frameChain);
    }

    // Visibility check
    let rect;
    try { rect = el.getBoundingClientRect(); } catch { return false; }
    const hasArea = rect.width > 0 && rect.height > 0;

    let interactive = isInteractive(el);

    // Viewport threshold pruning
    if (hasArea && !isInExpandedViewport(rect, el)) {
      if (interactive && REPORT_HIDDEN) {
        const view = el.ownerDocument?.defaultView || window;
        const frameH = view.innerHeight || vh || 1;
        const scrollDist = rect.top > frameH ? rect.top - frameH : -rect.bottom;
        const pagesAway = Math.abs(scrollDist / frameH).toFixed(1);
        const direction = rect.top > frameH ? 'below' : 'above';
        const text = capText(getDirectText(el) || el.getAttribute('aria-label') || el.getAttribute('title') || '');
        hiddenInteractives.push({ tag, text, direction, pagesAway });
      }
      return false;
    }

    // Paint order occlusion
    if (interactive && hasArea && isOccludedByOverlay(el)) return false;

    const landmark = isLandmark(el);
    const scrollInfo = getScrollInfo(el);
    const isScrollable = scrollInfo !== null;

    // BBox dedup — tier 1 (non-interactive descendants, 0.95 threshold)
    let excludedByParent = false;
    if (BBOX_DEDUP && parentPropagatingRect && !interactive) {
      if (hasArea && isContainedBy(rect, parentPropagatingRect, 0.95)) {
        const hasSemantic = el.hasAttribute('aria-label') ||
          (el.getAttribute('role') && INTERACTIVE_ROLES.has(el.getAttribute('role')));
        if (!hasSemantic && !['input','select','textarea','label'].includes(tag)) {
          excludedByParent = true;
        }
      }
    }

    // BBox dedup — tier 2 (interactive descendants, 0.99 threshold)
    if (BBOX_DEDUP && parentPropagatingRect && interactive && hasArea) {
      if (isContainedBy(rect, parentPropagatingRect, 0.99) && !isDistinctivelyInteractive(el)) {
        interactive = false;
      }
    }

    let propagateRect = parentPropagatingRect;
    if (BBOX_DEDUP && hasArea && isBboxPropagator(el, tag)) propagateRect = rect;

    // Process children
    const origLen = lines.length;
    let hasInteractiveDescendant = false;

    for (const child of el.children) {
      const r = walk(child, depth + 1, propagateRect, frameChain);
      if (r) hasInteractiveDescendant = true;
    }

    // Shadow DOM
    if (INCLUDE_SHADOW_DOM && el.shadowRoot) {
      clearPreviousRefs(el.shadowRoot);
      const shadowOrigLen = lines.length;
      for (const child of el.shadowRoot.children) {
        const r = walk(child, depth + 1, propagateRect, frameChain);
        if (r) hasInteractiveDescendant = true;
      }
      if (lines.length > shadowOrigLen) {
        lines.splice(shadowOrigLen, 0, '  '.repeat(depth + 1) + '|shadow|');
      }
    }

    const childLinesCount = lines.length - origLen;
    const text = capText(getDirectText(el));

    // Decide whether to emit
    if (INTERACTIVE_ONLY && !interactive && !landmark && !hasInteractiveDescendant && !text) {
      lines.length = origLen;
      return false;
    }
    if (excludedByParent && !interactive && !isScrollable) return hasInteractiveDescendant;
    if (!interactive && !isScrollable && !text && childLinesCount === 0 && !landmark) return false;

    // ── Emit node ────────────────────────────────────────────────────
    const indent = '  '.repeat(depth);
    let line = indent;

    if (PREV_HASHES) {
      const h = hashElement(el);
      currentHashes.push(h);
      if (!PREV_HASHES.has(h)) line += '*';
    } else {
      currentHashes.push(hashElement(el));
    }

    if (isScrollable && !interactive) line += '|scroll|';

    if (interactive) {
      annotate(el, frameChain);
      line += isScrollable ? '|scroll[' + interactiveIndex + ']|' : '[' + interactiveIndex + ']';
      const compound = compoundInfoOf(el);
      if (compound) compoundInfos['' + interactiveIndex] = compound;
    }

    const attrs = serializeAttrs(el);
    line += '<' + tag;
    if (attrs) line += ' ' + attrs;

    if (isScrollable && scrollInfo) {
      const parts = [];
      if (scrollInfo.v) parts.push(scrollInfo.v.above + '↑ ' + scrollInfo.v.below + '↓');
      if (scrollInfo.h) parts.push('h:' + scrollInfo.h.pct + '%');
      line += ' /> (' + parts.join(', ') + ')';
    } else if (text && childLinesCount === 0) {
      line += '>' + text + '</' + tag + '>';
    } else {
      line += ' />';
    }

    lines.splice(origLen, 0, line);
    if (text && childLinesCount > 0) lines.splice(origLen + 1, 0, indent + '  ' + text);

    return interactive || hasInteractiveDescendant;
  }

  // ── iframe Processing ──────────────────────────────────────────────

  function walkIframe(el, depth, parentFrameChain) {
    const indent = '  '.repeat(depth);
    try {
      const doc = el.contentDocument;
      if (!doc || !doc.body) {
        const attrs = serializeAttrs(el);
        const frameLabel = '[F' + crossOriginIndex + ']';
        lines.push(indent + '|iframe|' + frameLabel + '<iframe' + (attrs ? ' ' + attrs : '') + ' /> (cross-origin, use: opencli browser frames + browser eval --frame <index>)');
        crossOriginIndex++;
        return false;
      }
      iframeCount++;
      const attrs = serializeAttrs(el);
      lines.push(indent + '|iframe|<iframe' + (attrs ? ' ' + attrs : '') + ' />');
      let has = false;
      clearPreviousRefs(doc);
      const nextChain = parentFrameChain.concat([el]);
      for (const child of doc.body.children) {
        if (walk(child, depth + 1, null, nextChain)) has = true;
      }
      return has;
    } catch {
      const attrs = serializeAttrs(el);
      const frameLabel = '[F' + crossOriginIndex + ']';
      lines.push(indent + '|iframe|' + frameLabel + '<iframe' + (attrs ? ' ' + attrs : '') + ' /> (blocked, use: opencli browser frames + browser eval --frame <index>)');
      crossOriginIndex++;
      return false;
    }
  }

  // ── Entry Point ────────────────────────────────────────────────────

  lines.push('url: ' + location.href);
  lines.push('title: ' + document.title);
  lines.push('viewport: ' + vw + 'x' + vh);
  if (TARGET_SCOPE !== null) {
    lines.push('target: ' + TARGET_SCOPE);
  }
  const pageScrollInfo = getScrollInfo(document.documentElement) || getScrollInfo(document.body);
  if (pageScrollInfo && pageScrollInfo.v) {
    lines.push('page_scroll: ' + pageScrollInfo.v.above + '↑ ' + pageScrollInfo.v.below + '↓');
  }
  lines.push('---');

  const root = scopedRoot || document.body || document.documentElement;
  clearPreviousRefs(scopedRoot ? scopedRoot.ownerDocument : document);
  if (root) walk(root, 0, null, scopedFrameChain);

  // Hidden interactive elements hint
  if (REPORT_HIDDEN && hiddenInteractives.length > 0) {
    lines.push('---');
    lines.push('hidden_interactive (' + hiddenInteractives.length + '):');
    const shown = hiddenInteractives.slice(0, 10);
    for (const h of shown) {
      const label = h.text ? ' "' + h.text + '"' : '';
      lines.push('  <' + h.tag + '>' + label + ' ~' + h.pagesAway + ' pages ' + h.direction);
    }
    if (hiddenInteractives.length > 10) lines.push('  …' + (hiddenInteractives.length - 10) + ' more');
  }

  // Compound sidecar
  const compoundRefs = Object.keys(compoundInfos);
  if (compoundRefs.length > 0) {
    lines.push('---');
    lines.push('compounds (' + compoundRefs.length + '):');
    compoundRefs.sort(function (a, b) { return parseInt(a, 10) - parseInt(b, 10); });
    for (const ref of compoundRefs) {
      try {
        lines.push('  [' + ref + '] ' + JSON.stringify(compoundInfos[ref]));
      } catch {}
    }
  }

  // Footer
  lines.push('---');
  lines.push('interactive: ' + interactiveIndex + ' | iframes: ' + iframeCount);

  try { window.__opencli_prev_hashes = JSON.stringify(currentHashes); } catch {}
  window.__opencli_ref_identity = refIdentity;

  const fullOutput = lines.join('\\n');
  const totalChars = fullOutput.length;

  if (MAX_CHARS !== null && totalChars > MAX_CHARS) {
    const notice = '\\n… [truncated to ' + MAX_CHARS + ' of ' + totalChars + ' chars; narrow with target or maxDepth]';
    let capped;
    if (MAX_CHARS <= notice.length + 16) {
      capped = fullOutput.slice(0, MAX_CHARS);
    } else {
      const headLimit = MAX_CHARS - notice.length;
      let head = fullOutput.slice(0, headLimit);
      const lastNl = head.lastIndexOf('\\n');
      if (lastNl >= Math.floor(headLimit * 0.5)) {
        head = head.slice(0, lastNl);
      }
      capped = head + notice;
    }
    window.__opencli_snapshot_meta = { truncated: true, totalChars };
    return { text: capped, truncated: true, totalChars };
  }

  window.__opencli_snapshot_meta = { truncated: false, totalChars };
  if (RETURN_META) {
    return { text: fullOutput, truncated: false, totalChars };
  }
  return fullOutput;
})()
  `.trim();
}
