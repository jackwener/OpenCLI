/**
 * Extension-side Playwright-grade atomic locator & interaction helpers.
 *
 * Runs inside the same `chrome.debugger` session as input dispatch so hydration
 * races, Shadow DOM piercing, W3C ACCNAME precedence, visible-first uniqueness,
 * and 2-rAF bounding-box stability settle in one round-trip.
 */

import type { ProtocolLocator, WaitState } from './protocol';

export type LocatorSpec = ProtocolLocator;

export type LocatorWaitOptions = {
  /** Require target not to be `:disabled` / `[aria-disabled="true"]` / `[inert]` and pass hit-testing. */
  forClick?: boolean;
  /** Target wait state (`visible` default). */
  state?: WaitState;
  /** Require 2-rAF bounding-box stability before returning a pointer target. */
  checkStability?: boolean;
  /** Native browser input cannot be delivered to a hidden document. */
  requireVisibleDocument?: boolean;
  /** Perform pointer hit-test (`deepElementFromPoint`). Defaults to `forClick`. */
  hitTest?: boolean;
};

export function hasLocatorCriteria(locator: LocatorSpec | undefined | null): locator is LocatorSpec {
  if (!locator) return false;
  if (Array.isArray(locator.chain) && locator.chain.length > 0) return true;
  return Boolean(
    locator.css
    || locator.role
    || locator.name
    || locator.nameRegex
    || locator.label
    || locator.text
    || locator.textRegex
    || locator.testid
    || locator.placeholder
    || locator.alt
    || locator.title
    || locator.ref
    || locator.hasText
    || locator.hasNotText,
  );
}

export function locatorWaitExpression(
  locator: LocatorSpec,
  timeoutMs: number,
  forClickOrOpts: boolean | LocatorWaitOptions = true,
): string {
  const timeout = Math.max(200, Math.min(timeoutMs, 120_000));
  const opts: LocatorWaitOptions = typeof forClickOrOpts === 'boolean'
    ? { forClick: forClickOrOpts, state: 'visible', checkStability: forClickOrOpts, hitTest: forClickOrOpts }
    : forClickOrOpts;
  const waitState: WaitState = opts.state ?? 'visible';
  const forClick = opts.forClick === true;
  const hitTest = opts.hitTest ?? forClick;
  const checkStability = opts.checkStability ?? forClick;

  const spec = JSON.stringify({
    css: locator.css ?? '',
    role: locator.role ?? '',
    name: locator.name ?? '',
    label: locator.label ?? '',
    text: locator.text ?? '',
    testid: locator.testid ?? '',
    placeholder: locator.placeholder ?? '',
    alt: locator.alt ?? '',
    title: locator.title ?? '',
    exact: typeof locator.exact === 'boolean' ? locator.exact : null,
    nth: typeof locator.nth === 'number' && Number.isFinite(locator.nth) ? Math.trunc(locator.nth) : null,
    ref: locator.ref ?? '',
    hasText: locator.hasText ?? '',
    hasNotText: locator.hasNotText ?? '',
    nameRegex: locator.nameRegex ?? null,
    textRegex: locator.textRegex ?? null,
    chain: Array.isArray(locator.chain) ? locator.chain : [],
  });

  return `
    (async () => {
      const SPEC = ${spec};
      const WAIT_STATE = ${JSON.stringify(waitState)};
      const FOR_CLICK = ${forClick};
      const HIT_TEST = ${hitTest};
      const CHECK_STABILITY = ${checkStability};
      const REQUIRE_VISIBLE = ${opts.requireVisibleDocument === true};
      const hiddenInput = { error: { code: 'native_input_hidden' } };
      const deadline = Date.now() + ${timeout};
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      // A tab can become hidden between the two animation frames. Chrome then
      // suspends rAF, so the polling deadline alone cannot end this wait.
      const nextFrame = () => new Promise((resolve) => {
        if (typeof requestAnimationFrame !== 'function') return setTimeout(resolve, 16);
        if (!REQUIRE_VISIBLE) return requestAnimationFrame(() => resolve());
        const done = () => {
          document.removeEventListener('visibilitychange', onHide);
          resolve();
        };
        const onHide = () => {
          if (document.visibilityState === 'visible') return;
          cancelAnimationFrame(frame);
          done();
        };
        const frame = requestAnimationFrame(done);
        document.addEventListener('visibilitychange', onHide);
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
        if (REQUIRE_VISIBLE && document.visibilityState !== 'visible') return hiddenInput;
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
            if (REQUIRE_VISIBLE && document.visibilityState !== 'visible') return hiddenInput;
            await nextFrame();
            if (REQUIRE_VISIBLE && document.visibilityState !== 'visible') return hiddenInput;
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

/** Verify the resolved node at the actual point (Shadow-DOM aware). Only a hidden adapter uses DOM dispatch. */
export function locatorConfirmExpression(x: number, y: number, click: boolean): string {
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

export function locatorFocusExpression(): string {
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

/**
 * Prepare `window.__resolved` for atomic `fill`:
 * - Validates editable control (`input` including `number`/`date`/`time`/`datetime-local`/`month`/`week`,
 *   `textarea`, or `contenteditable`).
 * - Focuses and selects existing contents.
 * - For structured date/time inputs where `Input.insertText` does not set `.value` reliably,
 *   applies the native HTMLInputElement value setter + `input` + `change` events directly.
 */
export function locatorPrepareFillExpression(value: string): string {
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

export function locatorDomFillFallbackExpression(value: string): string {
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

export function locatorVerifyFillExpression(expected: string): string {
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

export function locatorReadCheckableExpression(): string {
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

export function locatorSelectOptionExpression(values: string[]): string {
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

export function cursorOverlayExpression(x: number, y: number): string {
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

// ─── US keyboard layout & chord parser for atomic CDP key dispatch ───

interface LayoutEntry {
  code: string;
  keyCode: number;
  key: string;
  shiftKey?: string;
  text?: string;
  location?: number;
}

const KEY_MODIFIER_FLAGS = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 } as const;

const KEY_LAYOUT: LayoutEntry[] = [
  { code: 'Enter', keyCode: 13, key: 'Enter', text: '\r' },
  { code: 'Tab', keyCode: 9, key: 'Tab' },
  { code: 'Backspace', keyCode: 8, key: 'Backspace' },
  { code: 'Escape', keyCode: 27, key: 'Escape' },
  { code: 'Space', keyCode: 32, key: ' ' },
  { code: 'Delete', keyCode: 46, key: 'Delete' },
  { code: 'Insert', keyCode: 45, key: 'Insert' },
  { code: 'Home', keyCode: 36, key: 'Home' },
  { code: 'End', keyCode: 35, key: 'End' },
  { code: 'PageUp', keyCode: 33, key: 'PageUp' },
  { code: 'PageDown', keyCode: 34, key: 'PageDown' },
  { code: 'ArrowLeft', keyCode: 37, key: 'ArrowLeft' },
  { code: 'ArrowUp', keyCode: 38, key: 'ArrowUp' },
  { code: 'ArrowRight', keyCode: 39, key: 'ArrowRight' },
  { code: 'ArrowDown', keyCode: 40, key: 'ArrowDown' },
  { code: 'CapsLock', keyCode: 20, key: 'CapsLock' },
  { code: 'ContextMenu', keyCode: 93, key: 'ContextMenu' },
  { code: 'ShiftLeft', keyCode: 16, key: 'Shift', location: 1 },
  { code: 'ControlLeft', keyCode: 17, key: 'Control', location: 1 },
  { code: 'AltLeft', keyCode: 18, key: 'Alt', location: 1 },
  { code: 'MetaLeft', keyCode: 91, key: 'Meta', location: 1 },
  { code: 'Minus', keyCode: 189, key: '-', shiftKey: '_' },
  { code: 'Equal', keyCode: 187, key: '=', shiftKey: '+' },
  { code: 'BracketLeft', keyCode: 219, key: '[', shiftKey: '{' },
  { code: 'BracketRight', keyCode: 221, key: ']', shiftKey: '}' },
  { code: 'Backslash', keyCode: 220, key: '\\', shiftKey: '|' },
  { code: 'Semicolon', keyCode: 186, key: ';', shiftKey: ':' },
  { code: 'Quote', keyCode: 222, key: '\'', shiftKey: '"' },
  { code: 'Comma', keyCode: 188, key: ',', shiftKey: '<' },
  { code: 'Period', keyCode: 190, key: '.', shiftKey: '>' },
  { code: 'Slash', keyCode: 191, key: '/', shiftKey: '?' },
  { code: 'Backquote', keyCode: 192, key: '`', shiftKey: '~' },
];

for (let n = 1; n <= 12; n++) KEY_LAYOUT.push({ code: `F${n}`, keyCode: 111 + n, key: `F${n}` });
[...')!@#$%^&*('].forEach((shiftKey, n) => {
  KEY_LAYOUT.push({ code: `Digit${n}`, keyCode: 48 + n, key: String(n), shiftKey });
});
for (let c = 65; c <= 90; c++) {
  const upper = String.fromCharCode(c);
  KEY_LAYOUT.push({ code: `Key${upper}`, keyCode: c, key: upper.toLowerCase(), shiftKey: upper });
}

const KEY_BY_NAME = new Map<string, { entry: LayoutEntry; shifted: boolean }>();
for (const entry of KEY_LAYOUT) {
  KEY_BY_NAME.set(entry.key, { entry, shifted: false });
  if (entry.shiftKey) KEY_BY_NAME.set(entry.shiftKey, { entry, shifted: true });
  if (!KEY_BY_NAME.has(entry.code)) KEY_BY_NAME.set(entry.code, { entry, shifted: false });
}

const KEY_ALIASES: Record<string, string> = {
  return: 'Enter',
  esc: 'Escape',
  space: ' ',
  del: 'Delete',
  ctrl: 'Control',
  cmd: 'Meta',
  command: 'Meta',
  controlorMeta: 'Meta',
  option: 'Alt',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};

const KEY_BY_LOWER = new Map<string, string>();
for (const name of KEY_BY_NAME.keys()) {
  if (name.length > 1 && !KEY_BY_LOWER.has(name.toLowerCase())) KEY_BY_LOWER.set(name.toLowerCase(), name);
}

function lookupKey(name: string): { entry: LayoutEntry; shifted: boolean } | undefined {
  const exact = KEY_BY_NAME.get(name);
  if (exact) return exact;
  if (name.length <= 1) return undefined;
  const lower = name.toLowerCase();
  const canonical = KEY_ALIASES[lower] ?? KEY_BY_LOWER.get(lower);
  return canonical === undefined ? undefined : KEY_BY_NAME.get(canonical);
}

export function parseKeyChord(rawKey: string): { key: string; modifiers: string[] } {
  if (rawKey.length <= 1) return { key: rawKey, modifiers: [] };
  // Handle chords ending in '+' such as 'Control++'
  const endsWithPlus = rawKey.endsWith('++');
  const head = endsWithPlus ? rawKey.slice(0, -2) : rawKey;
  const rawParts = endsWithPlus
    ? [...head.split('+').map((p) => p.trim()).filter(Boolean), '+']
    : rawKey.split('+').map((p) => p.trim()).filter(Boolean);
  if (rawParts.length <= 1) return { key: rawKey, modifiers: [] };

  const modifiers: string[] = [];
  for (const token of rawParts.slice(0, -1)) {
    const normalized = token.toLowerCase();
    if (normalized === 'ctrl' || normalized === 'control') modifiers.push('Ctrl');
    else if (normalized === 'cmd' || normalized === 'command' || normalized === 'meta' || normalized === 'controlormeta') modifiers.push('Meta');
    else if (normalized === 'option' || normalized === 'alt') modifiers.push('Alt');
    else if (normalized === 'shift') modifiers.push('Shift');
    else return { key: rawKey, modifiers: [] };
  }
  const key = rawParts.at(-1);
  return key ? { key, modifiers } : { key: rawKey, modifiers: [] };
}

export function keyModifierFlags(modifiers: string[]): number {
  let flags = 0;
  for (const mod of modifiers) {
    if (mod === 'Alt') flags |= KEY_MODIFIER_FLAGS.Alt;
    if (mod === 'Ctrl' || mod === 'Control') flags |= KEY_MODIFIER_FLAGS.Ctrl;
    if (mod === 'Meta') flags |= KEY_MODIFIER_FLAGS.Meta;
    if (mod === 'Shift') flags |= KEY_MODIFIER_FLAGS.Shift;
  }
  return flags;
}

export function cdpKeyPressEvents(name: string, modifiers = 0): {
  keyDown: Record<string, unknown>;
  keyUp: Record<string, unknown>;
} {
  const found = lookupKey(name);
  let key = name;
  let code: string | undefined;
  let keyCode: number | undefined;
  let text: string | undefined;
  let location: number | undefined;

  if (found) {
    const { entry } = found;
    const shifted = found.shifted || ((modifiers & KEY_MODIFIER_FLAGS.Shift) !== 0 && entry.shiftKey !== undefined);
    key = shifted && entry.shiftKey ? entry.shiftKey : entry.key;
    code = entry.code;
    keyCode = entry.keyCode;
    text = entry.text ?? (key.length === 1 ? key : undefined);
    location = entry.location;
  } else if ([...name].length === 1) {
    text = name;
  }

  if (modifiers & ~KEY_MODIFIER_FLAGS.Shift) text = undefined;

  const fields: Record<string, unknown> = { key };
  if (code !== undefined) {
    fields.code = code;
    fields.windowsVirtualKeyCode = keyCode;
    fields.nativeVirtualKeyCode = keyCode;
  }
  if (location !== undefined) fields.location = location;
  fields.modifiers = modifiers;

  return {
    keyDown: text !== undefined
      ? { type: 'keyDown', ...fields, text, unmodifiedText: text }
      : { type: 'rawKeyDown', ...fields },
    keyUp: { type: 'keyUp', ...fields },
  };
}
