/**
 * DOM Snapshot Engine — Advanced DOM pruning for LLM consumption.
 *
 * Inspired by browser-use's multi-layer pruning pipeline, adapted for opencli's
 * Chrome Extension + CDP architecture. Runs entirely in-page via Runtime.evaluate.
 *
 * Pipeline:
 *   1. Walk DOM tree, collect visibility + layout + interactivity signals
 *   2. Prune invisible, zero-area, non-content elements
 *   3. SVG & decoration collapse
 *   4. Shadow DOM traversal
 *   5. Same-origin iframe content extraction
 *   6. Bounding-box parent-child dedup (link/button wrapping children)
 *   7. Paint-order occlusion detection (overlay/modal coverage)
 *   8. Attribute whitelist filtering
 *   9. Table-aware serialization (markdown tables)
 *  10. Token-efficient serialization with interactive indices
 *  11. data-ref annotation for click/type targeting
 *  12. Hidden interactive element hints (scroll-to-reveal)
 *  13. Incremental diff (mark new elements with *)
 *
 * Additional tools:
 *   - scrollToRefJs(ref) — scroll to a data-opencli-ref element
 *   - getFormStateJs()  — extract all form fields as structured JSON
 *
 * Compound sidecar:
 *   After the tree, a `compounds:` section lists rich JSON for every
 *   date/select/file ref — format, full option list (up to cap) with
 *   `options_total` reflecting the true count, file `accept` + `multiple`.
 *   This is what the snapshot's inline attr dump cannot express and what
 *   agents kept blowing turns on.
 */

import { RENDERED_TEXT_JS } from './rendered-text.js';
import { COMPOUND_INFO_JS } from './compound.js';

// ─── Types ───────────────────────────────────────────────────────────

export interface DomSnapshotOptions {
  /** Extra pixels beyond viewport to include (default 800) */
  viewportExpand?: number;
  /** Maximum DOM depth to traverse (default 50) */
  maxDepth?: number;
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
  /** Annotate interactive elements with data-opencli-ref (default true) */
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

// ─── Utility JS Generators ───────────────────────────────────────────

/**
 * Generate JS to scroll to an element identified by data-opencli-ref.
 * Completes the snapshot→action loop: snapshot identifies `[3]<button>`,
 * caller can then `scrollToRef('3')` to bring it into view.
 */
export function scrollToRefJs(ref: string): string {
  const safeRef = JSON.stringify(ref);
  return `
    (() => {
      const ref = ${safeRef};
      const el = document.querySelector('[data-opencli-ref="' + ref + '"]')
        || document.querySelector('[data-ref="' + ref + '"]');
      if (!el) throw new Error('Element not found: ref=' + ref);
      el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      ${RENDERED_TEXT_JS}
      return { scrolled: true, tag: el.tagName.toLowerCase(), text: renderedText(el).slice(0, 80) };
    })()
  `.trim();
}

/**
 * Generate JS to extract all form field values from the page.
 * Returns structured JSON: { forms: [{ id, action, fields: [{ tag, type, name, value, ... }] }] }
 */
export function getFormStateJs(): string {
  return `
    (() => {
      ${RENDERED_TEXT_JS}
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
        if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset') return null;
        const name = el.name || el.id || null;
        const ref = el.getAttribute('data-opencli-ref') || null;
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
        // 1. aria-label
        if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
        // 2. associated <label>
        if (el.id) {
          const label = document.querySelector('label[for="' + el.id + '"]');
          if (label) return renderedText(label).slice(0, 80);
        }
        // 3. parent label
        const parentLabel = el.closest('label');
        if (parentLabel) return renderedText(parentLabel).slice(0, 80);
        // 4. placeholder
        return el.placeholder || null;
      }

      return result;
    })()
  `.trim();
}

// ─── Main Snapshot JS Generator ──────────────────────────────────────

/**
 * Generate JavaScript code that, when evaluated in a page context via CDP
 * Runtime.evaluate, returns a pruned DOM snapshot string optimised for LLMs.
 *
 * The snapshot output format:
 *   [42]<button type=submit>Search</button>
 *   |scroll|<div> (0.5↑ 3.2↓)
 *     *[58]<a href=/r/1>Result 1</a>
 *     [59]<a href=/r/2>Result 2</a>
 *
 * - `[id]` — interactive element with backend index for targeting
 * - `*` prefix — newly appeared element (incremental diff)
 * - `|scroll|` — scrollable container with page counts
 * - `|shadow|` — Shadow DOM boundary
 * - `|iframe|` — iframe content
 * - `|table|` — markdown table rendering
 */
export function generateSnapshotJs(opts: DomSnapshotOptions = {}): string {
  const viewportExpand = opts.viewportExpand ?? 800;
  const maxDepth = Math.max(1, Math.min(opts.maxDepth ?? 50, 200));
  const interactiveOnly = opts.interactiveOnly ?? false;
  const maxTextLength = opts.maxTextLength ?? 120;
  const includeScrollInfo = opts.includeScrollInfo ?? true;
  const bboxDedup = opts.bboxDedup ?? true;
  const includeShadowDom = opts.includeShadowDom ?? true;
  const includeIframes = opts.includeIframes ?? true;
  const maxIframes = opts.maxIframes ?? 5;
  const paintOrderCheck = opts.paintOrderCheck ?? true;
  const annotateRefs = opts.annotateRefs ?? true;
  const reportHidden = opts.reportHidden ?? true;
  const filterAds = opts.filterAds ?? true;
  const markdownTables = opts.markdownTables ?? true;
  const previousHashes = opts.previousHashes ?? null;

  return `
(() => {
  'use strict';

  ${COMPOUND_INFO_JS}
  ${RENDERED_TEXT_JS}

  // ── Config ─────────────────────────────────────────────────────────
  const VIEWPORT_EXPAND = ${viewportExpand};
  const MAX_DEPTH = ${maxDepth};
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

  // Roles whose element wraps its own interactive descendants (icon spans
  // inside a role=button, chevron inside role=link). When we see one of these,
  // we propagate its bbox to children so we can suppress duplicate refs on
  // undistinctive descendants that are ≥99% contained.
  const PROPAGATING_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'option']);

  function isBboxPropagator(el, tag) {
    if (PROPAGATING_TAGS.has(tag)) return true;
    const role = el.getAttribute('role');
    return !!(role && PROPAGATING_ROLES.has(role));
  }

  // True when an interactive element still deserves its own [N] ref even
  // though it's visually subsumed by a propagating ancestor. Anything with
  // an aria-label, aria-labelledby, id, test id, name, or its own form
  // semantics is treated as distinctive — everything else (naked spans /
  // divs / svgs that merely inherit click from the parent button) gets
  // folded into the parent so the snapshot doesn't ship [1]<button>[2]<svg>.
  function isDistinctivelyInteractive(el) {
    if (el.hasAttribute('aria-label')) return true;
    if (el.hasAttribute('aria-labelledby')) return true;
    if (el.id) return true;
    if (el.getAttribute('data-testid') || el.getAttribute('data-test')) return true;
    if (el.hasAttribute('name')) return true;
    const tag = el.tagName.toLowerCase();
    // Real form controls always stand on their own, even when nested in a label/button
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return true;
    // Anchors with their own href are distinct targets
    if (tag === 'a' && el.hasAttribute('href')) return true;
    return false;
  }

  const AD_PATTERNS = [
    'googleadservices.com', 'doubleclick.net', 'googlesyndication.com',
    'facebook.com/tr', 'analytics.google.com', 'connect.facebook.net',
    'ad.doubleclick', 'pagead', 'adsense',
  ];

  const AD_SELECTOR_RE = /\\b(ad[_-]?(?:banner|container|wrapper|slot|unit|block|frame|leaderboard|sidebar)|google[_-]?ad|sponsored|adsbygoogle|banner[_-]?ad)\\b/i;

  // Search element indicators for heuristic detection
  const SEARCH_INDICATORS = new Set([
    'search', 'magnify', 'glass', 'lookup', 'find', 'query',
    'search-icon', 'search-btn', 'search-button', 'searchbox',
    'fa-search', 'icon-search', 'btn-search',
  ]);

  // ── Viewport & Layout Helpers ──────────────────────────────────────

  const vw = window.innerWidth;
  const vh = window.innerHeight;

  function isInExpandedViewport(rect) {
    if (!rect || (rect.width === 0 && rect.height === 0)) return false;
    return rect.bottom > -VIEWPORT_EXPAND && rect.top < vh + VIEWPORT_EXPAND &&
           rect.right > -VIEWPORT_EXPAND && rect.left < vw + VIEWPORT_EXPAND;
  }

  function isVisibleByCSS(el) {
    const style = el.style;
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.opacity === '0') return false;
    try {
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none') return false;
      if (cs.visibility === 'hidden') return false;
      if (parseFloat(cs.opacity) <= 0) return false;
      if (cs.clip === 'rect(0px, 0px, 0px, 0px)' && cs.position === 'absolute') return false;
      if (cs.overflow === 'hidden' && el.offsetWidth === 0 && el.offsetHeight === 0) return false;
    } catch {}
    return true;
  }

  // ── Paint Order Occlusion ──────────────────────────────────────────

  function isOccludedByOverlay(el) {
    if (!PAINT_ORDER_CHECK) return false;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      if (cx < 0 || cy < 0 || cx > vw || cy > vh) return false;
      const topEl = document.elementFromPoint(cx, cy);
      if (!topEl || topEl === el || el.contains(topEl) || topEl.contains(el)) return false;
      const cs = window.getComputedStyle(topEl);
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

  // Check if element contains a form control within limited depth (handles label/span wrappers)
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
    if (INTERACTIVE_TAGS.has(tag)) {
      // Skip labels that proxy via "for" to avoid double-activating external inputs
      if (tag === 'label') {
        if (el.hasAttribute('for')) return false;
        // Detect labels that wrap form controls up to two levels deep (label > span > input)
        if (hasFormControlDescendant(el, 2)) return true;
      }
      // Disabled native form controls are not actionable — exclude button /
      // input / select / textarea alike (previously only button/input, so
      // disabled selects & textareas leaked refs, notably in table cells).
      if (el.disabled && (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea')) return false;
      return true;
    }
    // Span wrappers for UI components - check if they contain form controls
    if (tag === 'span') {
      if (hasFormControlDescendant(el, 2)) return true;
    }
    const role = el.getAttribute('role');
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.hasAttribute('onclick') || el.hasAttribute('onmousedown') || el.hasAttribute('ontouchstart')) return true;
    if (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') return true;
    // Framework event listener detection (React/Vue/Angular onClick)
    if (hasFrameworkListener(el)) return true;
    try { if (window.getComputedStyle(el).cursor === 'pointer') return true; } catch {}
    if (el.isContentEditable && el.getAttribute('contenteditable') !== 'false') return true;
    // Search element heuristic detection
    if (isSearchElement(el)) return true;
    return false;
  }

  function hasFrameworkListener(el) {
    try {
      // React: __reactProps$xxx / __reactEvents$xxx with onClick/onMouseDown
      for (const key of Object.keys(el)) {
        if (key.startsWith('__reactProps$') || key.startsWith('__reactEvents$')) {
          const props = el[key];
          if (props && (props.onClick || props.onMouseDown || props.onPointerDown)) return true;
        }
      }
      // Vue 3: _vei (Vue Event Invoker) with onClick
      if (el._vei && (el._vei.onClick || el._vei.click || el._vei.onMousedown)) return true;
      // Vue 2: __vue__ instance with $listeners
      if (el.__vue__?.$listeners?.click) return true;
      // Angular: ng-reflect-click binding
      if (el.hasAttribute('ng-reflect-click')) return true;
    } catch { /* ignore errors from cross-origin or frozen objects */ }
    return false;
  }

  function isSearchElement(el) {
    // Check class names for search indicators
    // Note: SVG elements have className as SVGAnimatedString (not a string), use baseVal
    const className = (typeof el.className === 'string' ? el.className : el.className?.baseVal || '').toLowerCase();
    const classes = className.split(/\\s+/).filter(Boolean);
    for (const cls of classes) {
      const cleaned = cls.replace(/[^a-z0-9-]/g, '');
      if (SEARCH_INDICATORS.has(cleaned)) return true;
    }
    // Check id for search indicators
    const id = el.id?.toLowerCase() || '';
    const cleanedId = id.replace(/[^a-z0-9-]/g, '');
    if (SEARCH_INDICATORS.has(cleanedId)) return true;
    // Check data-* attributes for search functionality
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
    if (!INCLUDE_SCROLL_INFO) return null;
    const sh = el.scrollHeight, ch = el.clientHeight;
    const sw = el.scrollWidth, cw = el.clientWidth;
    const isV = sh > ch + 5, isH = sw > cw + 5;
    if (!isV && !isH) return null;
    try {
      const cs = window.getComputedStyle(el);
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
    // Simple hash: tag + id + className + textContent prefix
    const tag = el.tagName || '';
    const id = el.id || '';
    const cls = (typeof el.className === 'string' ? el.className : '').slice(0, 50);
    const text = (el.textContent || '').trim().slice(0, 40);
    const s = tag + '|' + id + '|' + cls + '|' + text;
    let h = 0;
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    }
    return '' + (h >>> 0); // unsigned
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
      if (attr.name === 'value' && el.getAttribute('type') === 'password') { parts.push('value=••••'); continue; }
      if (attr.name === 'href') {
        if (val.startsWith('javascript:')) continue;
        try {
          const u = new URL(val, location.origin);
          if (u.origin === location.origin) val = u.pathname + u.search + u.hash;
        } catch {}
      }
      parts.push(attr.name + '=' + val);
    }
    // Synthetic attributes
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
      if (rows.length === 0 || rows.length > 50) return false; // skip huge tables
      const grid = [];
      let maxCols = 0;
      for (const row of rows) {
        const cells = [];
        for (const cell of row.querySelectorAll('th, td')) {
          let text = capText(renderedText(cell));
          // Include interactive elements in cells
          const links = cell.querySelectorAll('a[href]');
          if (links.length === 1 && text) {
            const href = links[0].getAttribute('href');
            if (href && !href.startsWith('javascript:')) {
              try {
                const u = new URL(href, location.origin);
                text = '[' + text + '](' + (u.origin === location.origin ? u.pathname + u.search : href) + ')';
              } catch { text = '[' + text + '](' + href + ')'; }
            }
          }
          // Interactive form controls inside a cell were previously dropped —
          // no ref, so click <N> / --role / --text could not locate them (#2056).
          // Collect the outermost enabled controls now, but DEFER assignRef: it
          // mutates shared ref state, and the gates below can still bail out into
          // the generic walk, which would then re-assign and orphan these refs.
          const controls = [];
          const claimed = [];
          for (const control of cell.querySelectorAll('button, input, select, textarea')) {
            // isInteractive only rejects disabled button/input; guard here so a
            // disabled <select> / <textarea> in a cell is not given a clickable ref.
            if (!isInteractive(control) || control.disabled) continue;
            if (claimed.some(c => c.contains(control))) continue;
            claimed.push(control);
            controls.push(control);
          }
          cells.push({ text, controls });
        }
        if (cells.length > 0) {
          grid.push(cells);
          if (cells.length > maxCols) maxCols = cells.length;
        }
      }
      if (grid.length < 2 || maxCols === 0) return false; // need at least header + 1 row
      // The table is now committed to markdown rendering, so it is safe to claim
      // refs. Walk the grid in document order (top-to-bottom, left-to-right) so
      // the [N] indices stay monotonic with the surrounding tree, then fold the
      // markers into each cell before column widths are measured.
      let claimed = 0;
      for (const row of grid) {
        for (const cell of row) {
          if (!cell.controls.length) continue;
          const refMarks = cell.controls.map(control => '[' + assignRef(control) + ']');
          cell.text = refMarks.join('') + (cell.text ? ' ' + cell.text : '');
          claimed += cell.controls.length;
        }
      }
      // Pad rows to maxCols
      for (const row of grid) { while (row.length < maxCols) row.push({ text: '', controls: [] }); }
      // Compute column widths
      const widths = [];
      for (let c = 0; c < maxCols; c++) {
        let w = 3;
        for (const row of grid) { if (row[c].text.length > w) w = Math.min(row[c].text.length, 40); }
        widths.push(w);
      }
      const indent = '  '.repeat(depth);
      const tableLines = [];
      // Header
      tableLines.push(indent + '| ' + grid[0].map((c, i) => c.text.padEnd(widths[i])).join(' | ') + ' |');
      tableLines.push(indent + '| ' + widths.map(w => '-'.repeat(w)).join(' | ') + ' |');
      // Body
      for (let r = 1; r < grid.length; r++) {
        tableLines.push(indent + '| ' + grid[r].map((c, i) => c.text.padEnd(widths[i])).join(' | ') + ' |');
      }
      // Report interactivity so INTERACTIVE_ONLY ancestors don't prune these
      // lines and orphan the refs we just claimed (#2056).
      return { lines: tableLines, interactive: claimed > 0 };
    } catch { return false; }
  }

  // ── Main Tree Walk ─────────────────────────────────────────────────

  let interactiveIndex = 0;
  const lines = [];
  const hiddenInteractives = [];
  const currentHashes = [];
  const refIdentity = {};
  const compoundInfos = {};
  let iframeCount = 0;
  let crossOriginIndex = 0;

  // Assign the next interactive ref to an element: annotate data-opencli-ref,
  // record its fingerprint (stale-ref detection) and any compound contract,
  // and return the index. Shared by the main walk and serializeTable so that
  // interactive controls inside <table> cells get real, clickable refs.
  function assignRef(el) {
    interactiveIndex++;
    if (ANNOTATE_REFS) el.setAttribute('data-opencli-ref', '' + interactiveIndex);
    refIdentity['' + interactiveIndex] = {
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      text: (el.textContent || '').trim().slice(0, 30),
      ariaLabel: el.getAttribute('aria-label') || '',
      id: el.id || '',
      testId: el.getAttribute('data-testid') || el.getAttribute('data-test') || '',
    };
    const compound = compoundInfoOf(el);
    if (compound) compoundInfos['' + interactiveIndex] = compound;
    return interactiveIndex;
  }

  function walk(el, depth, parentPropagatingRect) {
    if (depth > MAX_DEPTH) return false;
    if (el.nodeType !== 1) return false;

    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return false;
    if (isAdElement(el)) return false;

    // SVG: emit tag, collapse children
    if (tag === 'svg') {
      const attrs = serializeAttrs(el);
      const interactive = isInteractive(el);
      let prefix = '';
      if (interactive) {
        interactiveIndex++;
        if (ANNOTATE_REFS) el.setAttribute('data-opencli-ref', '' + interactiveIndex);
        prefix = '[' + interactiveIndex + ']';
      }
      lines.push('  '.repeat(depth) + prefix + '<svg' + (attrs ? ' ' + attrs : '') + ' />');
      return interactive;
    }
    if (SVG_CHILDREN.has(tag)) return false;

    // Table: try markdown serialization before generic walk
    if (tag === 'table' && MARKDOWN_TABLES) {
      const table = serializeTable(el, depth);
      if (table) {
        const indent = '  '.repeat(depth);
        lines.push(indent + '|table|');
        for (const tl of table.lines) lines.push(tl);
        // Return the table's interactivity WITHOUT re-descending into it: when
        // cells claimed refs, ancestors must treat the subtree as interactive so
        // INTERACTIVE_ONLY does not prune these lines and orphan those refs.
        return table.interactive;
      }
      // Fall through to generic walk if markdown failed
    }

    // iframe handling
    if (tag === 'iframe' && INCLUDE_IFRAMES && iframeCount < MAX_IFRAMES) {
      return walkIframe(el, depth);
    }

    // Visibility check
    let rect;
    try { rect = el.getBoundingClientRect(); } catch { return false; }
    const hasArea = rect.width > 0 && rect.height > 0;
    if (hasArea && !isVisibleByCSS(el)) {
      if (!(tag === 'input' && el.type === 'file')) return false;
    }

    // \`interactive\` gets demoted below if bbox containment folds this node
    // into a propagating ancestor — using \`let\` so the dedup pass can mutate it.
    let interactive = isInteractive(el);

    // Viewport threshold pruning
    if (hasArea && !isInExpandedViewport(rect)) {
      if (interactive && REPORT_HIDDEN) {
        const scrollDist = rect.top > vh ? rect.top - vh : -rect.bottom;
        const pagesAway = Math.abs(scrollDist / vh).toFixed(1);
        const direction = rect.top > vh ? 'below' : 'above';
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

    // BBox dedup — tier 2 (interactive descendants, 0.99 threshold, browser-use style).
    // This kills the "[1]<button> [2]<svg> [3]<span>" noise on icon-buttons by
    // folding the icon / chevron into the button's ref. The 0.99 threshold + the
    // isDistinctivelyInteractive gate together ensure we only drop nodes that
    // add no new actionable surface — a nested <input> or <a href> stays.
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
      const r = walk(child, depth + 1, propagateRect);
      if (r) hasInteractiveDescendant = true;
    }

    // Shadow DOM
    if (INCLUDE_SHADOW_DOM && el.shadowRoot) {
      const shadowOrigLen = lines.length;
      for (const child of el.shadowRoot.children) {
        const r = walk(child, depth + 1, propagateRect);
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

    // Incremental diff: mark new elements with *
    if (PREV_HASHES) {
      const h = hashElement(el);
      currentHashes.push(h);
      if (!PREV_HASHES.has(h)) line += '*';
    } else {
      currentHashes.push(hashElement(el));
    }

    // Scroll marker
    if (isScrollable && !interactive) line += '|scroll|';

    // Interactive index + data-ref + fingerprint
    if (interactive) {
      const idx = assignRef(el);
      line += isScrollable ? '|scroll[' + idx + ']|' : '[' + idx + ']';
    }

    // Tag + attributes
    const attrs = serializeAttrs(el);
    line += '<' + tag;
    if (attrs) line += ' ' + attrs;

    // Scroll info suffix, inline text, or self-close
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

  function walkIframe(el, depth) {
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
      for (const child of doc.body.children) {
        if (walk(child, depth + 1, null)) has = true;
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
  const pageScrollInfo = getScrollInfo(document.documentElement) || getScrollInfo(document.body);
  if (pageScrollInfo && pageScrollInfo.v) {
    lines.push('page_scroll: ' + pageScrollInfo.v.above + '↑ ' + pageScrollInfo.v.below + '↓');
  }
  lines.push('---');

  const root = document.body || document.documentElement;
  if (root) walk(root, 0, null);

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

  // Compound sidecar — rich JSON for date/select/file refs. Keys align with [N] tokens in the tree.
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

  // Store hashes on window for next diff snapshot
  try { window.__opencli_prev_hashes = JSON.stringify(currentHashes); } catch {}
  // Store ref identity map for stale-ref detection by target resolver
  try { window.__opencli_ref_identity = refIdentity; } catch {}

  return lines.join('\\n');
})()
  `.trim();
}
