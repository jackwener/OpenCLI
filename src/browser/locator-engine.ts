/**
 * Unified single-source in-page JS locator & actionability engine.
 *
 * Shared by `find.ts`, `target-resolver.ts`, `dom-helpers.ts`, and Wave 2's
 * Playwright-compatible `Locator` / Direct CDP execution paths.
 *
 * Features:
 *   - W3C ACCNAME 1.2 accessible name computation with strict precedence
 *   - Complete HTML-AAM implicit ARIA role mapping
 *   - Open Shadow DOM piercing (`queryCssDeep`, `collectCandidatesDeep`,
 *     `deepContains`, `deepElementFromPoint`)
 *   - `exact`, regex (`nameRegex`/`textRegex`/...), `placeholder`, `alt`,
 *     `title`, `hasText`, `hasNotText`, `nth` (`0`-based and negative `-1`),
 *     and `chain` (`>>` parent-to-child scoping)
 *   - Innermost matching element preference for `text` queries without `role`/`css`
 *   - Visible-first disambiguation (filtering out hidden / zero-bbox / modal-inert
 *     elements behind `<dialog open>` before checking strict uniqueness)
 */

import { REF_FRAME_OFFSET_JS, REF_INDEX_JS } from './ref-identity.js';
import { RENDERED_TEXT_JS } from './rendered-text.js';
import type { LocatorSpec } from './target-syntax.js';

/**
 * Shadow-DOM-piercing hit-test & containment primitives.
 * Safe to inline standalone in `target-resolver.ts` and `locator-engine.ts`.
 */
export const DEEP_DOM_JS = `
  function parentOrShadowHost(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    if (node.parentNode && node.parentNode.nodeType === 1) return node.parentNode;
    const root = typeof node.getRootNode === 'function' ? node.getRootNode() : node.parentNode;
    return root && root.host ? root.host : null;
  }

  function deepContains(container, target) {
    if (!container || !target) return false;
    if (container === target) return true;
    if (typeof container.contains === 'function' && container.contains(target)) return true;
    let cur = target;
    let guard = 0;
    while (cur && guard++ < 256) {
      if (cur === container) return true;
      cur = parentOrShadowHost(cur);
    }
    return false;
  }

  function deepElementFromPoint(doc, x, y) {
    if (!doc || typeof doc.elementFromPoint !== 'function') return null;
    let current = doc.elementFromPoint(x, y);
    const seen = new Set();
    while (
      current
      && current.shadowRoot
      && typeof current.shadowRoot.elementFromPoint === 'function'
      && !seen.has(current)
    ) {
      seen.add(current);
      const inner = current.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === current) break;
      current = inner;
    }
    return current;
  }

  function queryCssDeep(scope, selector, includeSelf = false) {
    const doc = scope?.nodeType === 9 ? scope : (scope?.ownerDocument || document);
    // Validate selector syntax up front so invalid CSS always throws SyntaxError.
    doc.querySelectorAll(selector);

    const out = [];
    const seen = new Set();
    function visitScope(root, allowSelf) {
      if (!root) return;
      let localMatches = null;
      if (typeof root.querySelectorAll === 'function') {
        localMatches = new Set(root.querySelectorAll(selector));
      }
      if (allowSelf && root.nodeType === 1 && typeof root.matches === 'function') {
        try {
          if (root.matches(selector) && !seen.has(root)) {
            seen.add(root);
            out.push(root);
          }
        } catch (_) {}
      }
      function walkTree(parent) {
        const children = parent?.children;
        if (!children) return;
        for (let i = 0; i < children.length; i++) {
          const el = children[i];
          if (localMatches && localMatches.has(el) && !seen.has(el)) {
            seen.add(el);
            out.push(el);
          }
          if (el.shadowRoot) {
            visitScope(el.shadowRoot, false);
          }
          walkTree(el);
        }
      }
      walkTree(root);
    }

    visitScope(scope, includeSelf);
    return out;
  }

  const SKIP_CANDIDATE_TAGS = new Set([
    'html', 'head', 'script', 'style', 'noscript', 'template', 'meta', 'link',
  ]);

  function collectAllElementsDeep(scope, includeSelf = false) {
    const out = [];
    const seen = new Set();
    function walk(node, isRoot) {
      if (!node) return;
      if (node.nodeType === 1) {
        const tag = node.tagName.toLowerCase();
        if (SKIP_CANDIDATE_TAGS.has(tag)) {
          if (tag !== 'html') return;
        } else if (!isRoot || includeSelf) {
          if (!seen.has(node)) {
            seen.add(node);
            out.push(node);
          }
        }
        if (node.shadowRoot) walk(node.shadowRoot, false);
      }
      const children = node.children;
      if (!children) return;
      for (let i = 0; i < children.length; i++) {
        walk(children[i], false);
      }
    }
    walk(scope, true);
    return out;
  }
`;

/**
 * Core W3C ACCNAME + HTML-AAM role + visibility + locator evaluation runtime.
 * Exposes in-page functions:
 *   - `implicitRole(el)`
 *   - `accessibleName(el)`
 *   - `labelTextOf(el)`
 *   - `isLocatorVisible(el, opts)`
 *   - `isInertBehindModal(el)`
 *   - `evaluateLocatorSpec(spec, rootScope)` -> `{ matches, error? }`
 *   - `formatAmbiguousCandidates(elements, identityRefs, limit)`
 *   - `buildAmbiguousHint(candidateLabels)`
 */
export const LOCATOR_ENGINE_JS = `
  ${RENDERED_TEXT_JS}
  ${DEEP_DOM_JS}

  function normalizeSpace(value) {
    return String(value || '').replace(/\\s+/g, ' ').trim();
  }

  const NAME_FROM_CONTENT_ROLES = new Set([
    'button',
    'link',
    'heading',
    'checkbox',
    'radio',
    'switch',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'treeitem',
    'cell',
    'gridcell',
    'columnheader',
    'rowheader',
    'row',
    'tooltip',
  ]);

  const LABELABLE_TAGS = new Set([
    'input',
    'textarea',
    'select',
    'button',
    'output',
    'progress',
    'meter',
  ]);

  function implicitRole(el) {
    if (!el || el.nodeType !== 1) return '';
    const explicit = el.getAttribute('role');
    if (explicit && explicit.trim()) {
      return explicit.trim().split(/\\s+/)[0].toLowerCase();
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'summary') return 'button';
    if ((tag === 'a' || tag === 'area') && el.hasAttribute('href')) return 'link';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'hidden') return '';
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'search') return 'searchbox';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      return 'textbox';
    }
    if (tag === 'select') {
      const size = Number.parseInt(el.getAttribute('size') || '0', 10);
      return el.hasAttribute('multiple') || size > 1 ? 'listbox' : 'combobox';
    }
    if (tag === 'option') return 'option';
    if (tag === 'optgroup') return 'group';
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') return 'heading';
    if (tag === 'img') return 'img';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'header') return 'banner';
    if (tag === 'footer') return 'contentinfo';
    if (tag === 'aside') return 'complementary';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'ul' || tag === 'ol' || tag === 'menu') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
    if (tag === 'th') {
      const scope = (el.getAttribute('scope') || '').toLowerCase();
      return scope === 'row' || scope === 'rowgroup' ? 'rowheader' : 'columnheader';
    }
    if (tag === 'td') return 'cell';
    if (tag === 'progress') return 'progressbar';
    if (tag === 'meter') return 'meter';
    if (tag === 'article') return 'article';
    if (tag === 'search') return 'search';
    if (tag === 'hr') return 'separator';
    if (tag === 'form' && (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') || el.hasAttribute('name'))) {
      return 'form';
    }
    if (tag === 'section' && (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby'))) {
      return 'region';
    }
    const ce = el.getAttribute('contenteditable');
    if (el.isContentEditable || (ce !== null && ce.toLowerCase() !== 'false')) {
      return 'textbox';
    }
    return '';
  }

  function headingLevelOf(el) {
    const ariaLevel = Number.parseInt(el.getAttribute('aria-level') || '', 10);
    if (Number.isInteger(ariaLevel) && ariaLevel > 0) return ariaLevel;
    const m = /^h([1-6])$/i.exec(el.tagName || '');
    return m ? Number.parseInt(m[1], 10) : null;
  }

  function cssEscapeSafe(value) {
    try {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
    } catch (_) {}
    return String(value).replace(/(["\\\\#.:\\[\\]()>+~*^$|])/g, '\\\\$1');
  }

  function textExcludingNode(root, excludedEl, allowHidden = false) {
    if (!root) return '';
    let acc = '';
    function visit(node) {
      if (!node || node === excludedEl) return;
      if (node.nodeType === 3) {
        if (allowHidden || (node.parentElement && isRendered(node.parentElement))) {
          acc += node.nodeValue || '';
        }
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
      if (!allowHidden && (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' || !isRendered(node))) return;
      if (tag === 'img' || tag === 'area') {
        const alt = node.getAttribute('alt');
        if (alt) acc += ' ' + alt + ' ';
        return;
      }
      if (tag === 'svg') {
        const svgLabel = node.getAttribute('aria-label');
        if (svgLabel) {
          acc += ' ' + svgLabel + ' ';
          return;
        }
      }
      for (let i = 0; i < node.childNodes.length; i++) {
        visit(node.childNodes[i]);
      }
    }
    visit(root);
    return normalizeSpace(acc);
  }

  function lookupByIdInScope(el, id) {
    if (!id) return null;
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : el.ownerDocument;
    if (root && typeof root.getElementById === 'function') {
      const found = root.getElementById(id);
      if (found) return found;
    }
    return el.ownerDocument ? el.ownerDocument.getElementById(id) : null;
  }

  function ariaLabelledByText(el) {
    const ids = el.getAttribute('aria-labelledby');
    if (!ids || !ids.trim()) return '';
    const parts = [];
    for (const id of ids.trim().split(/\\s+/)) {
      if (!id) continue;
      const refEl = lookupByIdInScope(el, id);
      if (!refEl) continue;
      const ownAria = refEl !== el ? normalizeSpace(refEl.getAttribute('aria-label')) : '';
      // W3C ACCNAME 2B: aria-labelledby includes text of hidden referenced nodes.
      const txt = ownAria || textExcludingNode(refEl, null, true);
      if (txt) parts.push(txt);
    }
    return normalizeSpace(parts.join(' '));
  }

  function labelTextOf(el) {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName.toLowerCase();
    const parts = [];
    const seenLabels = new Set();
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : el.ownerDocument;
    const queryScope = root && typeof root.querySelectorAll === 'function' ? root : el.ownerDocument;

    if (el.id && queryScope) {
      try {
        const labels = queryScope.querySelectorAll('label[for="' + cssEscapeSafe(el.id) + '"]');
        for (const lbl of labels) {
          seenLabels.add(lbl);
          const t = textExcludingNode(lbl, el, true);
          if (t) parts.push(t);
        }
      } catch (_) {}
    }

    // Ancestor <label> applies to labelable form controls (excluding buttons which get name from content).
    const isInputBtn = tag === 'input' && ['button', 'submit', 'reset', 'image'].includes((el.getAttribute('type') || '').toLowerCase());
    if (LABELABLE_TAGS.has(tag) && tag !== 'button' && !isInputBtn) {
      const parentLabel = el.closest ? el.closest('label') : null;
      if (parentLabel && !seenLabels.has(parentLabel)) {
        const forAttr = parentLabel.getAttribute('for');
        if (!forAttr || forAttr === el.id) {
          const t = textExcludingNode(parentLabel, el, true);
          if (t) parts.push(t);
        }
      }
    }

    return normalizeSpace(parts.join(' '));
  }

  function contentAccessibleText(el) {
    return textExcludingNode(el, null, false);
  }

  /**
   * W3C ACCNAME 1.2 strict precedence:
   *   1. aria-labelledby
   *   2. aria-label
   *   3. <label for> / ancestor <label>
   *   4. alt
   *   5. placeholder / input button value
   *   6. visible textContent (for roles supporting name-from-content)
   *   7. title
   */
  function accessibleName(el) {
    if (!el || el.nodeType !== 1) return '';

    const byId = ariaLabelledByText(el);
    if (byId) return byId;

    const ariaLabel = normalizeSpace(el.getAttribute('aria-label'));
    if (ariaLabel) return ariaLabel;

    const lbl = labelTextOf(el);
    if (lbl) return lbl;

    if (el.hasAttribute('alt')) {
      const alt = normalizeSpace(el.getAttribute('alt'));
      if (alt) return alt;
    }

    const tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'button' || type === 'submit' || type === 'reset') {
        const rawVal = el.value || el.getAttribute('value') || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
        const btnVal = normalizeSpace(rawVal);
        if (btnVal) return btnVal;
      } else if (type !== 'hidden' && type !== 'password') {
        const ph = normalizeSpace(el.getAttribute('placeholder'));
        if (ph) return ph;
      }
    } else if (tag === 'textarea') {
      const ph = normalizeSpace(el.getAttribute('placeholder'));
      if (ph) return ph;
    }

    const role = implicitRole(el);
    if (role && NAME_FROM_CONTENT_ROLES.has(role)) {
      const content = contentAccessibleText(el);
      if (content) return content;
    }

    const title = normalizeSpace(el.getAttribute('title'));
    if (title) return title;

    return '';
  }

  function hasInertAncestor(el) {
    let cur = el;
    let guard = 0;
    while (cur && guard++ < 256) {
      if (cur.nodeType === 1) {
        if (cur.inert === true || (cur.hasAttribute && cur.hasAttribute('inert'))) return true;
      }
      cur = parentOrShadowHost(cur);
    }
    return false;
  }

  function findActiveModalDialog(doc) {
    if (!doc) return null;
    const modals = queryCssDeep(
      doc,
      'dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
      false,
    );
    let active = null;
    for (const d of modals) {
      if (d.getAttribute('aria-hidden') === 'true') continue;
      if (d.tagName.toLowerCase() === 'dialog' && d.getAttribute('aria-modal') === 'false') continue;
      if (!isRendered(d)) continue;
      active = d;
    }
    return active;
  }

  function isInertBehindModal(el) {
    if (!el || el.nodeType !== 1) return false;
    if (hasInertAncestor(el)) return true;
    const doc = el.ownerDocument || document;
    const modal = findActiveModalDialog(doc);
    if (!modal) return false;
    return !deepContains(modal, el);
  }

  function isLocatorVisible(el, requireBox = true) {
    if (!el || el.nodeType !== 1) return false;
    if (!isRendered(el)) return false;
    if (isInertBehindModal(el)) return false;
    if (!requireBox) return true;
    if (typeof el.getBoundingClientRect !== 'function') return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function matchTextOrRegex(actual, expectedStr, expectedRegex, exact, caseSensitive) {
    if (expectedRegex) {
      const safeFlags = String(expectedRegex.flags || '').replace(/g/g, '');
      const re = new RegExp(expectedRegex.source, safeFlags);
      if (exact === true) {
        const norm = normalizeSpace(actual);
        const m = re.exec(norm);
        return !!m && m[0] === norm;
      }
      const rawStr = String(actual || '');
      return re.test(rawStr) || re.test(normalizeSpace(rawStr));
    }
    if (expectedStr !== undefined && expectedStr !== '') {
      const normActual = normalizeSpace(actual);
      const normExpected = normalizeSpace(expectedStr);
      if (exact === true) {
        if (caseSensitive === false) {
          return normActual.toLowerCase() === normExpected.toLowerCase();
        }
        return normActual === normExpected;
      }
      return normActual.toLowerCase().includes(normExpected.toLowerCase());
    }
    return true;
  }

  function readAriaBoolState(el, kind) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (kind === 'checked') {
      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) return !!el.checked;
      if (tag === 'option') return !!el.selected;
      const aria = (el.getAttribute('aria-checked') || '').toLowerCase();
      return aria === 'true' || aria === 'mixed';
    }
    if (kind === 'disabled') {
      return !!(el.matches?.(':disabled') || el.getAttribute('aria-disabled') === 'true');
    }
    if (kind === 'expanded') {
      if (tag === 'details') return el.hasAttribute('open');
      return (el.getAttribute('aria-expanded') || '').toLowerCase() === 'true';
    }
    if (kind === 'selected') {
      if (tag === 'option') return !!el.selected;
      return (el.getAttribute('aria-selected') || '').toLowerCase() === 'true';
    }
    if (kind === 'pressed') {
      return (el.getAttribute('aria-pressed') || '').toLowerCase() === 'true';
    }
    return false;
  }

  function hasSearchCriteria(step) {
    return Boolean(
      step.css
      || step.role
      || step.name
      || step.nameRegex
      || step.label
      || step.labelRegex
      || step.text
      || step.textRegex
      || step.placeholder
      || step.placeholderRegex
      || step.alt
      || step.altRegex
      || step.title
      || step.titleRegex
      || step.testid
      || step.testidRegex
      || step.ref,
    );
  }

  function matchesStepPredicates(el, step) {
    if (step.role) {
      if (normalizeSpace(implicitRole(el)).toLowerCase() !== normalizeSpace(step.role).toLowerCase()) {
        return false;
      }
    }
    if (step.level !== undefined && step.level !== null) {
      if (headingLevelOf(el) !== step.level) return false;
    }
    if (step.checked !== undefined && readAriaBoolState(el, 'checked') !== step.checked) return false;
    if (step.disabled !== undefined && readAriaBoolState(el, 'disabled') !== step.disabled) return false;
    if (step.expanded !== undefined && readAriaBoolState(el, 'expanded') !== step.expanded) return false;
    if (step.selected !== undefined && readAriaBoolState(el, 'selected') !== step.selected) return false;
    if (step.pressed !== undefined && readAriaBoolState(el, 'pressed') !== step.pressed) return false;

    if (step.name || step.nameRegex) {
      if (!matchTextOrRegex(accessibleName(el), step.name, step.nameRegex, step.exact, step.caseSensitive)) {
        return false;
      }
    }
    if (step.label || step.labelRegex) {
      const lbl = labelTextOf(el) || ariaLabelledByText(el) || normalizeSpace(el.getAttribute('aria-label'));
      if (!lbl || !matchTextOrRegex(lbl, step.label, step.labelRegex, step.exact, step.caseSensitive)) {
        return false;
      }
    }
    if (step.placeholder || step.placeholderRegex) {
      const ph = el.getAttribute('placeholder') || '';
      if (!ph && !step.placeholderRegex) return false;
      if (!matchTextOrRegex(ph, step.placeholder, step.placeholderRegex, step.exact, step.caseSensitive)) {
        return false;
      }
    }
    if (step.alt || step.altRegex) {
      if (!el.hasAttribute('alt')) return false;
      const alt = el.getAttribute('alt') || '';
      if (!matchTextOrRegex(alt, step.alt, step.altRegex, step.exact, step.caseSensitive)) {
        return false;
      }
    }
    if (step.title || step.titleRegex) {
      const title = el.getAttribute('title') || '';
      if (!title && !step.titleRegex) return false;
      if (!matchTextOrRegex(title, step.title, step.titleRegex, step.exact, step.caseSensitive)) {
        return false;
      }
    }
    if (step.testid || step.testidRegex) {
      const tid = el.getAttribute('data-testid')
        || el.getAttribute('data-test-id')
        || el.getAttribute('data-test')
        || el.getAttribute('test-id')
        || '';
      if (!tid) return false;
      if (!matchTextOrRegex(tid, step.testid, step.testidRegex, step.exact, step.caseSensitive)) {
        return false;
      }
    }
    if (step.text || step.textRegex) {
      const txt = renderedText(el);
      if (!matchTextOrRegex(txt, step.text, step.textRegex, step.exact, step.caseSensitive)) {
        return false;
      }
    }
    if (step.hasText || step.hasTextRegex) {
      const txt = renderedText(el);
      if (!matchTextOrRegex(txt, step.hasText, step.hasTextRegex, false, undefined)) {
        return false;
      }
    }
    if (step.hasNotText || step.hasNotTextRegex) {
      const txt = renderedText(el);
      if (matchTextOrRegex(txt, step.hasNotText, step.hasNotTextRegex, false, undefined)) {
        return false;
      }
    }
    return true;
  }

  function preferInnermostElements(elements) {
    if (elements.length <= 1) return elements;
    return elements.filter((candidate, i) => {
      for (let j = 0; j < elements.length; j++) {
        if (i === j) continue;
        if (deepContains(candidate, elements[j])) return false;
      }
      return true;
    });
  }

  function resolveRefElementInScope(refKey, scopes, resolveRefFn) {
    if (typeof resolveRefFn !== 'function') return [];
    const el = resolveRefFn(String(refKey));
    if (!el) return [];
    for (const sc of scopes) {
      if (sc.nodeType === 9 || sc === document || deepContains(sc, el)) return [el];
    }
    return [];
  }

  function evaluateSingleStep(step, scopes, opts) {
    const applyNth = opts?.applyNth !== false;
    const resolveRefFn = opts?.resolveRefFn;

    let candidates = [];
    if (!hasSearchCriteria(step)) {
      // Pure filter step (e.g. filter({ hasText }) or >> nth=0)
      candidates = scopes.filter(s => s && s.nodeType === 1);
    } else if (step.ref) {
      candidates = resolveRefElementInScope(step.ref, scopes, resolveRefFn);
    } else if (step.css) {
      const seen = new Set();
      for (const sc of scopes) {
        let found;
        try {
          found = queryCssDeep(sc, step.css, false);
        } catch (e) {
          return {
            error: {
              code: 'invalid_selector',
              message: 'Invalid CSS selector: ' + step.css + ' (' + ((e && e.message) || String(e)) + ')',
              hint: 'Check the selector syntax.',
            },
          };
        }
        for (const el of found) {
          if (!seen.has(el)) {
            seen.add(el);
            candidates.push(el);
          }
        }
      }
    } else {
      const seen = new Set();
      for (const sc of scopes) {
        const all = collectAllElementsDeep(sc, false);
        for (const el of all) {
          if (!seen.has(el)) {
            seen.add(el);
            candidates.push(el);
          }
        }
      }
    }

    let matched = candidates.filter(el => matchesStepPredicates(el, step));

    // When querying text without role or css, prefer innermost matching elements
    // so <div><span>Continue</span></div> yields only <span>.
    if ((step.text || step.textRegex) && !step.role && !step.css) {
      matched = preferInnermostElements(matched);
    }

    const totalBeforeNth = matched.length;
    if (applyNth && step.nth !== undefined && step.nth !== null) {
      const idx = step.nth < 0 ? matched.length + step.nth : step.nth;
      if (idx < 0 || idx >= matched.length) {
        return { matches: [], totalBeforeNth, nthOutOfRange: true, requestedNth: step.nth };
      }
      matched = [matched[idx]];
    }

    return { matches: matched, totalBeforeNth };
  }

  function evaluateLocatorSpec(spec, rootScope = document, opts = {}) {
    const steps = Array.isArray(spec?.chain) && spec.chain.length > 0 ? spec.chain : [spec];
    let currentScopes = [rootScope];
    let lastResult = { matches: [], totalBeforeNth: 0 };

    for (let i = 0; i < steps.length; i++) {
      const isLast = i === steps.length - 1;
      const stepRes = evaluateSingleStep(steps[i], currentScopes, {
        ...opts,
        applyNth: isLast ? opts.applyNth !== false : true,
      });
      if (stepRes.error) return stepRes;
      lastResult = stepRes;
      currentScopes = stepRes.matches;
      if (currentScopes.length === 0) break;
    }

    return lastResult;
  }

  function disambiguateVisibleFirst(elements) {
    if (elements.length <= 1) return elements;
    const withBox = elements.filter(el => isLocatorVisible(el, true));
    if (withBox.length > 0) return withBox;
    // In headless/JSDOM environments without layout boxes (all rects 0x0),
    // still filter out CSS-hidden / [hidden] / modal-inert duplicates.
    const rendered = elements.filter(el => isLocatorVisible(el, false));
    if (rendered.length > 0) return rendered;
    return elements;
  }

  function formatAmbiguousCandidates(elements, refLookupFn, limit = 5) {
    const list = [];
    const cap = Math.min(elements.length, limit);
    for (let i = 0; i < cap; i++) {
      const el = elements[i];
      const role = implicitRole(el) || el.tagName.toLowerCase();
      const name = (accessibleName(el) || renderedText(el)).slice(0, 48);
      const ref = typeof refLookupFn === 'function' ? refLookupFn(el) : null;
      const refPrefix = ref != null ? '[ref=' + ref + '] ' : '';
      list.push(refPrefix + role + (name ? ' "' + name + '"' : ''));
    }
    return list;
  }

  function buildAmbiguousHint(candidates) {
    const summary = Array.isArray(candidates) && candidates.length > 0
      ? 'Colliding candidates: ' + candidates.join(', ') + '. '
      : '';
    return summary + 'Pass --exact / { exact: true } for an exact match, or --nth <n> (0-based) to pick one.';
  }
`;

export interface LocatorEvaluateOptions {
  /** Filter to visible elements before uniqueness check (default false for find, true for action/wait). */
  visibleOnly?: boolean;
  /** Require a single unique match (default false for find, true for write actions). */
  requireUnique?: boolean;
  /** Timeout in ms when polling with `buildLocatorWaitJs` (default 8000). */
  timeoutMs?: number;
  /** Max entries returned in entries list (default 50). */
  limit?: number;
  /** Max text length per entry (default 120). */
  textMax?: number;
}

/**
 * Build a standalone in-page async wait + actionability evaluation script for
 * any `LocatorSpec` (used by `find.ts` and Wave 2's `Locator` / `CDPPage`).
 */
export function buildLocatorEvaluateJs(
  spec: LocatorSpec,
  opts: LocatorEvaluateOptions = {},
): string {
  const serializedSpec = JSON.stringify(spec);
  const visibleOnly = opts.visibleOnly === true;
  const requireUnique = opts.requireUnique === true;

  return `
    (() => {
      const SPEC = ${serializedSpec};
      const VISIBLE_ONLY = ${JSON.stringify(visibleOnly)};
      const REQUIRE_UNIQUE = ${JSON.stringify(requireUnique)};
      ${REF_INDEX_JS}
      ${REF_FRAME_OFFSET_JS}
      ${LOCATOR_ENGINE_JS}

      const identity = (window.__opencli_ref_identity = window.__opencli_ref_identity || {});
      const refs = liveRefs(identity);
      function resolveRefById(id) {
        const fp = identity[id];
        const el = liveElement(fp);
        if (el && (!fp || classifyMatch(fp, fingerprintOf(el)) !== 'mismatch')) return el;
        if (!fp?.element) {
          const tagged = queryCssDeep(document, '[data-opencli-ref="' + cssEscapeSafe(id) + '"], [data-ref="' + cssEscapeSafe(id) + '"]', false);
          if (tagged.length === 1) return tagged[0];
        }
        return null;
      }

      const res = evaluateLocatorSpec(SPEC, document, { resolveRefFn: resolveRefById });
      if (res.error) return res;

      const rawMatches = res.matches || [];
      const activeMatches = VISIBLE_ONLY
        ? rawMatches.filter(el => isLocatorVisible(el, true))
        : (REQUIRE_UNIQUE ? disambiguateVisibleFirst(rawMatches) : rawMatches);

      if (activeMatches.length === 0) {
        return {
          error: {
            code: SPEC.css && !SPEC.role && !SPEC.name && !SPEC.text ? 'selector_not_found' : 'semantic_not_found',
            message: 'Locator matched 0' + (VISIBLE_ONLY && rawMatches.length > 0 ? ' visible' : '') + ' elements',
            hint: 'Try browser state, --source ax, or relax the locator criteria.',
          },
          raw_matches_n: rawMatches.length,
        };
      }

      if (REQUIRE_UNIQUE && activeMatches.length > 1) {
        const candidates = formatAmbiguousCandidates(activeMatches, el => refs.get(el));
        return {
          error: {
            code: 'semantic_ambiguous',
            message: 'Locator matched ' + activeMatches.length + ' elements; write actions require a unique target.',
            hint: buildAmbiguousHint(candidates),
          },
          candidates,
          matches_n: activeMatches.length,
        };
      }

      const el = activeMatches[0];
      window.__resolved = el;
      window.__resolved_frames = liveFrameChain(el, refs.has(el) ? identity[refs.get(el)] : null);
      const offset = frameOffsetOf(window.__resolved_frames);
      const r = el.getBoundingClientRect();
      return {
        matches_n: activeMatches.length,
        match_level: 'exact',
        rect: {
          x: r.left + offset.x + r.width / 2,
          y: r.top + offset.y + r.height / 2,
          w: r.width,
          h: r.height,
        },
        tag: el.tagName.toLowerCase(),
        role: implicitRole(el),
        visible: isLocatorVisible(el, true),
      };
    })()
  `;
}
