/**
 * Unified target resolver for browser actions.
 *
 * Resolution pipeline:
 *
 * 1. Input classification via `parseTargetInput(raw)`:
 *    - Normalized snapshot refs (`12`, `[12]`, `@12`, `[@12]`, `e12`, `@e12`,
 *      `[e12]`, `ax12`, `ref=e12`, `[ref=e12]`, `aria-ref=e12`, ...) -> ref path
 *    - Playwright selector strings (`role=button[name="Save"i]`, `text=Sign in`,
 *      `label=Email`, `placeholder=...`, `testid=...`, `button:has-text("Save")`,
 *      `dialog >> role=button`, ...) -> unified `LOCATOR_ENGINE_JS` path
 *    - Plain CSS selectors -> Shadow-DOM-piercing `queryCssDeep` path
 * 2. Ref path: cascading match levels (`exact` -> `stable` -> `reidentified`),
 *    supporting same-origin `|iframe|` `frameChain` WeakRefs without DOM mutation.
 * 3. Locator / CSS path: open Shadow DOM piercing + visible-first disambiguation
 *    + match-count policy (see `ResolveOptions`).
 * 4. Geometry & hit-testing (`boundingRectResolvedJs`): cumulative iframe client
 *    offsets (`frameRect.left + frame.clientLeft`, `frameRect.top + frame.clientTop`)
 *    and `deepElementFromPoint` Shadow DOM descent.
 */

import { REF_FRAME_OFFSET_JS, REF_INDEX_JS, REF_MATCH_JS } from './ref-identity.js';
import { DEEP_DOM_JS, LOCATOR_ENGINE_JS } from './locator-engine.js';
import { RENDERED_TEXT_JS } from './rendered-text.js';
import { parseTargetInput, type LocatorSpec } from './target-syntax.js';

export interface ResolveOptions {
  /**
   * When CSS or a locator matches multiple elements, pick the element at this
   * 0-based index (or negative index such as `-1` for last) instead of raising
   * `selector_ambiguous` / `semantic_ambiguous`. Raises `selector_nth_out_of_range`
   * if out of bounds.
   */
  nth?: number;
  /**
   * When CSS or a locator matches multiple elements, pick the first match instead
   * of raising ambiguity. Used by read commands (get text / value / attributes).
   * Ignored when `nth` is also set (`nth` wins).
   */
  firstOnMulti?: boolean;
}

/** Tier the resolver traversed to land the target. Callers may surface this to agents. */
export type TargetMatchLevel = 'exact' | 'stable' | 'reidentified';

/** HTML `<input>` types accepted by `fill` / `prepareNativeTypeResolvedJs`. */
export const EDITABLE_INPUT_TYPES = [
  '',
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
] as const;

function isCssOnlyLocator(spec: LocatorSpec): boolean {
  if (spec.chain) return spec.chain.every(isCssOnlyLocator);
  return Boolean(
    spec.css
    && !spec.role
    && !spec.name
    && !spec.nameRegex
    && !spec.label
    && !spec.labelRegex
    && !spec.text
    && !spec.textRegex
    && !spec.placeholder
    && !spec.placeholderRegex
    && !spec.alt
    && !spec.altRegex
    && !spec.title
    && !spec.titleRegex
    && !spec.testid
    && !spec.testidRegex
    && !spec.ref,
  );
}

/**
 * Generate JS that resolves a target to a single DOM element.
 *
 * Returns a JS expression that evaluates to:
 *   { ok: true, matches_n, match_level }            — success (el stored in `__resolved`)
 *   { ok: false, code, message, hint, candidates?, matches_n? } — structured error
 */
export function resolveTargetJs(rawTarget: string, opts: ResolveOptions = {}): string {
  const parsed = parseTargetInput(rawTarget);
  const safeRaw = JSON.stringify(rawTarget);
  const nthJs = opts.nth !== undefined ? String(opts.nth | 0) : 'null';
  const firstOnMulti = opts.firstOnMulti === true ? 'true' : 'false';

  if (parsed.kind === 'ref') {
    const safeRef = JSON.stringify(parsed.ref);
    return `
      (() => {
        const rawRef = ${safeRaw};
        const ref = ${safeRef};
        window.__resolved = null;
        window.__resolved_frames = [];
        const identity = window.__opencli_ref_identity || {};
        ${REF_MATCH_JS}
        ${DEEP_DOM_JS}

        function cssEsc(v) {
          try {
            if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(v);
          } catch (_) {}
          return String(v).replace(/(["\\\\])/g, '\\\\$1');
        }

        const fp = identity[ref];
        let el = liveElement(fp);
        // A detached binding cannot be reclaimed by a matching page attribute.
        if (!fp?.element) {
          let tagged = queryCssDeep(document, '[data-opencli-ref="' + cssEsc(ref) + '"]', false);
          if (!tagged.length) tagged = queryCssDeep(document, '[data-ref="' + cssEsc(ref) + '"]', false);
          if (tagged.length > 1) {
            return {
              ok: false, code: 'stale_ref', matches_n: tagged.length,
              message: 'ref=' + ref + ' appears on multiple elements.',
              hint: 'Re-run opencli browser state to refresh the page references.',
            };
          }
          el = tagged[0] || null;
        }
        if (el) {
          const level = fp ? classifyMatch(fp, fingerprintOf(el)) : 'exact';
          if (level !== 'mismatch') {
            window.__resolved = el;
            window.__resolved_frames = liveFrameChain(el, fp);
            return { ok: true, matches_n: 1, match_level: level };
          }
        }

        function targetDocForReidentify() {
          if (Array.isArray(fp?.frameChain) && fp.frameChain.length > 0) {
            for (const fRef of fp.frameChain) {
              const f = fRef?.deref?.();
              if (!f || !f.isConnected) return null;
            }
            const leaf = fp.frameChain[fp.frameChain.length - 1]?.deref?.();
            return leaf?.contentDocument || null;
          }
          return document;
        }

        function reidentify() {
          if (!fp) return null;
          const selector = fp.id ? '[id]' : fp.testId ? '[data-testid], [data-test]' : fp.ariaLabel ? '[aria-label]' : '';
          if (!selector) return null;
          const searchDoc = targetDocForReidentify();
          if (!searchDoc) return null;
          let match = null;
          for (const node of queryCssDeep(searchDoc, selector, false)) {
            if (fp.id && node.id !== fp.id) continue;
            if (fp.testId && (node.getAttribute('data-testid') || node.getAttribute('data-test')) !== fp.testId) continue;
            if (!fp.id && !fp.testId && node.getAttribute('aria-label') !== fp.ariaLabel) continue;
            if (classifyMatch(fp, fingerprintOf(node)) === 'mismatch') continue;
            if (match) return null;
            match = node;
          }
          return match;
        }

        const recovered = reidentify();
        if (recovered) {
          const frames = Array.isArray(fp?.frameChain)
            ? fp.frameChain.map(r => r?.deref?.()).filter(Boolean)
            : null;
          identity[ref] = bindRef(recovered, undefined, frames);
          window.__resolved = recovered;
          window.__resolved_frames = liveFrameChain(recovered, identity[ref]);
          return { ok: true, matches_n: 1, match_level: 'reidentified' };
        }
        return {
          ok: false,
          code: fp ? 'stale_ref' : 'not_found',
          message: fp ? 'ref=' + rawRef + ' no longer identifies the original <' + fp.tag + '> element.'
            : 'ref=' + rawRef + ' not found in DOM',
          hint: 'The page may have changed. Re-run opencli browser state to get a fresh snapshot.',
        };
      })()
    `;
  }

  if (parsed.kind === 'locator') {
    const spec = parsed.locator;
    const isCssLike = isCssOnlyLocator(spec);
    const hasExplicitOptNth = opts.nth !== undefined;
    // Defer outer nth application to resolver so out-of-range produces structured `selector_nth_out_of_range`
    const specNth = !hasExplicitOptNth && spec.nth !== undefined ? spec.nth : null;
    const specWithoutOuterNth: LocatorSpec = specNth !== null ? { ...spec, nth: undefined } : spec;
    const effectiveNthJs = hasExplicitOptNth
      ? String(opts.nth! | 0)
      : (specNth !== null ? String(specNth | 0) : 'null');

    return `
      (() => {
        const rawTarget = ${safeRaw};
        const SPEC = ${JSON.stringify(specWithoutOuterNth)};
        const nth = ${effectiveNthJs};
        const firstOnMulti = ${firstOnMulti};
        const IS_CSS_LIKE = ${JSON.stringify(isCssLike)};
        window.__resolved = null;
        window.__resolved_frames = [];

        ${REF_INDEX_JS}
        ${LOCATOR_ENGINE_JS}

        const identity = window.__opencli_ref_identity || {};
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

        const evaluated = evaluateLocatorSpec(SPEC, document, {
          resolveRefFn: resolveRefById,
          applyNth: nth === null,
        });
        if (evaluated.error) {
          return {
            ok: false,
            code: evaluated.error.code,
            message: evaluated.error.message,
            hint: evaluated.error.hint || 'Check the selector syntax.',
          };
        }

        if (evaluated.nthOutOfRange) {
          const total = evaluated.totalBeforeNth || 0;
          return {
            ok: false,
            code: 'selector_nth_out_of_range',
            message: 'Locator "' + rawTarget + '" matched ' + total + ' elements, but nth=' + evaluated.requestedNth + ' is out of range',
            hint: total > 0
              ? 'Use --nth between 0 and ' + (total - 1) + ' (or -1 for the last match).'
              : 'Locator matched 0 elements.',
            matches_n: total,
          };
        }

        const matches = evaluated.matches || [];
        if (matches.length === 0) {
          return {
            ok: false,
            code: IS_CSS_LIKE ? 'selector_not_found' : 'semantic_not_found',
            message: 'Locator "' + rawTarget + '" matched 0 elements',
            hint: 'The element may not exist or may not have rendered yet. Run \`opencli browser state\` or \`opencli browser find\` to inspect candidates.',
            matches_n: 0,
          };
        }

        if (nth !== null) {
          const idx = nth < 0 ? matches.length + nth : nth;
          if (idx < 0 || idx >= matches.length) {
            return {
              ok: false,
              code: 'selector_nth_out_of_range',
              message: 'Locator "' + rawTarget + '" matched ' + matches.length + ' elements, but --nth=' + nth + ' is out of range',
              hint: 'Use --nth between 0 and ' + (matches.length - 1) + ' (or -1 for last).',
              matches_n: matches.length,
            };
          }
          const chosen = matches[idx];
          window.__resolved = chosen;
          window.__resolved_frames = liveFrameChain(chosen, refs.has(chosen) ? identity[refs.get(chosen)] : null);
          return { ok: true, matches_n: matches.length, match_level: 'exact' };
        }

        if (matches.length > 1 && !firstOnMulti) {
          const active = disambiguateVisibleFirst(matches);
          if (active.length === 1) {
            const chosen = active[0];
            window.__resolved = chosen;
            window.__resolved_frames = liveFrameChain(chosen, refs.has(chosen) ? identity[refs.get(chosen)] : null);
            return { ok: true, matches_n: 1, match_level: 'exact' };
          }
          const candidates = formatAmbiguousCandidates(active, el => refs.get(el));
          return {
            ok: false,
            code: IS_CSS_LIKE ? 'selector_ambiguous' : 'semantic_ambiguous',
            message: 'Locator "' + rawTarget + '" matched ' + active.length + ' elements',
            hint: buildAmbiguousHint(candidates),
            candidates,
            matches_n: active.length,
          };
        }

        const chosen = matches[0];
        window.__resolved = chosen;
        window.__resolved_frames = liveFrameChain(chosen, refs.has(chosen) ? identity[refs.get(chosen)] : null);
        return { ok: true, matches_n: matches.length, match_level: 'exact' };
      })()
    `;
  }

  // ── Plain CSS selector path (pierces open Shadow DOMs) ──
  return `
    (() => {
      const ref = ${safeRaw};
      const nth = ${nthJs};
      const firstOnMulti = ${firstOnMulti};
      window.__resolved = null;
      window.__resolved_frames = [];

      ${LOCATOR_ENGINE_JS}
      ${REF_MATCH_JS}

      let matches;
      try {
        matches = queryCssDeep(document, ref, false);
      } catch (e) {
        return {
          ok: false,
          code: 'invalid_selector',
          message: 'Invalid CSS selector: ' + ref + ' (' + ((e && e.message) || String(e)) + ')',
          hint: 'Check the selector syntax. Use ref numbers from snapshot for reliable targeting.',
        };
      }

      if (matches.length === 0) {
        return {
          ok: false,
          code: 'selector_not_found',
          message: 'CSS selector "' + ref + '" matched 0 elements',
          hint: 'The element may not exist or may be hidden. Re-run \`opencli browser state\` to check, or use \`opencli browser find --css\` to explore candidates.',
          matches_n: 0,
        };
      }

      if (nth !== null) {
        const idx = nth < 0 ? matches.length + nth : nth;
        if (idx < 0 || idx >= matches.length) {
          return {
            ok: false,
            code: 'selector_nth_out_of_range',
            message: 'CSS selector "' + ref + '" matched ' + matches.length + ' elements, but --nth=' + nth + ' is out of range',
            hint: 'Use --nth between 0 and ' + (matches.length - 1) + ', or omit --nth to target the first match (read ops) or require explicit disambiguation (write ops).',
            matches_n: matches.length,
          };
        }
        window.__resolved = matches[idx];
        window.__resolved_frames = liveFrameChain(matches[idx], null);
        return { ok: true, matches_n: matches.length, match_level: 'exact' };
      }

      if (matches.length > 1 && !firstOnMulti) {
        const active = disambiguateVisibleFirst(matches);
        if (active.length === 1) {
          window.__resolved = active[0];
          window.__resolved_frames = liveFrameChain(active[0], null);
          return { ok: true, matches_n: 1, match_level: 'exact' };
        }
        const candidates = [];
        const limit = Math.min(active.length, 5);
        for (let i = 0; i < limit; i++) {
          const m = active[i];
          const tag = m.tagName.toLowerCase();
          const text = renderedText(m).slice(0, 40);
          const id = m.id ? '#' + m.id : '';
          candidates.push('<' + tag + id + '>' + (text ? ' "' + text + '"' : ''));
        }
        return {
          ok: false,
          code: 'selector_ambiguous',
          message: 'CSS selector "' + ref + '" matched ' + active.length + ' elements',
          hint: 'Pass --nth <n> (0-based) to pick one, or use a more specific selector. Use \`opencli browser find --css\` to list all candidates.',
          candidates: candidates,
          matches_n: active.length,
        };
      }

      // Single match, OR multi-match with firstOnMulti (read path)
      window.__resolved = matches[0];
      window.__resolved_frames = liveFrameChain(matches[0], null);
      return { ok: true, matches_n: matches.length, match_level: 'exact' };
    })()
  `;
}

export const CHECK_CLICK_TARGET_JS = `
  if (el.isConnected === false) throw new Error('The click target left the document');
  if (el.closest?.(':disabled, [aria-disabled="true"], [inert]')) throw new Error('The click target is disabled');
`;

/**
 * Generate JS that scrolls + measures `__resolved` without clicking.
 *
 * Adds cumulative same-origin `|iframe|` client offsets (`frameRect.left + frame.clientLeft`,
 * `frameRect.top + frame.clientTop`) for top-frame CDP coordinates, and descends open
 * `shadowRoot.elementFromPoint(x, y)` during hit-testing.
 */
export function boundingRectResolvedJs(opts: { skipScroll?: boolean; forClick?: boolean } = {}): string {
  const shouldScroll = opts.skipScroll ? 'false' : 'true';
  const forClick = opts.forClick ? 'true' : 'false';
  return `
    (() => {
      const el = window.__resolved;
      if (!el) throw new Error('No resolved element');
      if (${shouldScroll}) el.scrollIntoView({ behavior: 'instant', block: 'center' });

      ${REF_FRAME_OFFSET_JS}

      const frames = (() => {
        if (Array.isArray(window.__resolved_frames) && window.__resolved_frames.length > 0) {
          const leaf = window.__resolved_frames[window.__resolved_frames.length - 1];
          if (!leaf?.contentDocument || el.ownerDocument === leaf.contentDocument) {
            return window.__resolved_frames;
          }
        }
        const derived = [];
        let doc = el.ownerDocument;
        while (doc && typeof document !== 'undefined' && doc !== document) {
          const f = doc.defaultView && doc.defaultView.frameElement;
          if (!f) break;
          derived.unshift(f);
          doc = f.ownerDocument;
        }
        return derived;
      })();
      const frameOffset = frameOffsetOf(frames);

      const FOR_CLICK = ${forClick};
      if (FOR_CLICK) { ${CHECK_CLICK_TARGET_JS} }
      // hover()/dblClick() want the plain element centre (offset into top-frame coordinates).
      if (!FOR_CLICK) {
        const r0 = el.getBoundingClientRect();
        return {
          x: Math.round(r0.left + frameOffset.x + r0.width / 2),
          y: Math.round(r0.top + frameOffset.y + r0.height / 2),
          w: Math.round(r0.width),
          h: Math.round(r0.height),
          visible: Math.round(r0.width) > 0 && Math.round(r0.height) > 0,
        };
      }

      const getStyle = (node) => {
        const view = (node && node.ownerDocument && node.ownerDocument.defaultView) || window;
        return view.getComputedStyle(node);
      };

      // Does this node OWN a click handler? Deliberately excludes cursor:pointer (#2071).
      const ownsClickHandler = (node) => {
        if (!node || node.nodeType !== 1) return false;
        const tag = node.tagName.toLowerCase();
        if (['a','button','input','select','textarea','label','summary'].includes(tag)) return true;
        const role = node.getAttribute && node.getAttribute('role');
        if (role && ['button','link','menuitem','menuitemcheckbox','menuitemradio','tab','option','checkbox','radio','switch'].includes(role)) return true;
        if (typeof node.onclick === 'function') return true;
        if (node.hasAttribute && (node.hasAttribute('onclick') || node.hasAttribute('jsaction'))) return true;
        try {
          for (const k in node) {
            if (k.charCodeAt(0) === 95 && (k.indexOf('__reactProps$') === 0 || k.indexOf('__reactEventHandlers$') === 0)) {
              const p = node[k];
              if (p && (p.onClick || p.onMouseDown || p.onMouseUp)) return true;
            }
          }
        } catch (e) {}
        return false;
      };
      const isClickableAncestor = (node) => {
        if (ownsClickHandler(node)) return true;
        try { return getStyle(node).cursor === 'pointer'; } catch (e) { return false; }
      };

      const nextParent = (node) => {
        if (!node) return null;
        if (node.parentElement) return node.parentElement;
        const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
        return root && root.host ? root.host : null;
      };

      let target = el;
      let retargeted = false;
      if (!ownsClickHandler(el)) {
        let a = nextParent(el), hops = 0;
        while (a && hops < 4) {
          if (isClickableAncestor(a)) { target = a; retargeted = true; break; }
          a = nextParent(a); hops++;
        }
      }

      const rect = target.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      const selfRect = retargeted ? el.getBoundingClientRect() : rect;
      const aim = (selfRect.width > 0 && selfRect.height > 0) ? selfRect : rect;
      const hitTarget = aim === selfRect ? el : target;
      let x = aim.left + aim.width / 2;
      let y = aim.top + aim.height / 2;
      const visible = w > 0 && h > 0;

      const deepAt = (doc, px, py) => {
        if (!doc || typeof doc.elementFromPoint !== 'function') return null;
        let cur = doc.elementFromPoint(px, py);
        const seen = new Set();
        while (
          cur
          && cur.shadowRoot
          && typeof cur.shadowRoot.elementFromPoint === 'function'
          && !seen.has(cur)
        ) {
          seen.add(cur);
          const inner = cur.shadowRoot.elementFromPoint(px, py);
          if (!inner || inner === cur) break;
          cur = inner;
        }
        return cur;
      };

      const containsDeep = (container, node) => {
        if (!container || !node) return false;
        if (container === node) return true;
        if (typeof container.contains === 'function' && container.contains(node)) return true;
        let cur = node;
        let guard = 0;
        while (cur && guard++ < 128) {
          if (cur === container) return true;
          cur = nextParent(cur);
        }
        return false;
      };

      const hitDoc = el.ownerDocument || document;
      const hitClass = (px, py) => {
        let at = null;
        try { at = deepAt(hitDoc, px, py); } catch (e) { return 'none'; }
        if (!at) return 'none';
        if (frames.length > 0 && typeof document !== 'undefined' && hitDoc !== document && typeof document.elementFromPoint === 'function') {
          try {
            const topAt = deepAt(document, px + frameOffset.x, py + frameOffset.y);
            if (topAt && topAt !== frames[0] && !containsDeep(frames[0], topAt) && !containsDeep(topAt, frames[0])) {
              return 'other';
            }
          } catch (_) {}
        }
        if (at === hitTarget || containsDeep(hitTarget, at)) return 'target';
        if (containsDeep(at, hitTarget)) return 'ancestor';
        return 'other';
      };

      let hit = visible ? hitClass(x, y) : 'none';
      if (visible && hit !== 'target' && hit !== 'ancestor') {
        const cands = [
          [aim.left + aim.width * 0.5, aim.top + aim.height * 0.25],
          [aim.left + aim.width * 0.25, aim.top + aim.height * 0.5],
          [aim.left + aim.width * 0.75, aim.top + aim.height * 0.5],
          [aim.left + aim.width * 0.5, aim.top + aim.height * 0.75],
          [aim.left + Math.min(3, aim.width / 2), aim.top + Math.min(3, aim.height / 2)],
          [aim.right - Math.min(3, aim.width / 2), aim.bottom - Math.min(3, aim.height / 2)],
        ];
        for (const c of cands) {
          const px = c[0], py = c[1];
          const hc = hitClass(px, py);
          if (hc === 'target' || hc === 'ancestor') { x = px; y = py; hit = hc; break; }
        }
      }
      return {
        x: x + frameOffset.x,
        y: y + frameOffset.y,
        w,
        h,
        visible,
        hit,
        retargeted,
      };
    })()
  `;
}

/**
 * Generate JS for click that uses the unified resolver.
 * Assumes resolveTargetJs has been called and __resolved is set.
 */
export function clickResolvedJs(opts: { skipScroll?: boolean } = {}): string {
  const shouldScroll = opts.skipScroll ? 'false' : 'true';
  return `
    (() => {
      const el = window.__resolved;
      if (!el) throw new Error('No resolved element');
      if (${shouldScroll}) el.scrollIntoView({ behavior: 'instant', block: 'center' });
      ${CHECK_CLICK_TARGET_JS}
      el.click();
      return { status: 'clicked' };
    })()
  `;
}

/**
 * Generate JS for type / DOM fill fallback that uses the unified resolver.
 * Supports empty-string clear (`""`), cross-frame prototype setters, and contenteditable.
 */
export function typeResolvedJs(text: string): string {
  const safeText = JSON.stringify(text);
  return `
    (() => {
      const el = window.__resolved;
      if (!el) throw new Error('No resolved element');
      const doc = el.ownerDocument || document;
      const view = doc.defaultView || window;
      el.focus();
      if (el.isContentEditable) {
        const sel = view.getSelection ? view.getSelection() : window.getSelection();
        const range = doc.createRange();
        range.selectNodeContents(el);
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        if (typeof doc.execCommand === 'function') {
          doc.execCommand('delete', false);
          if (${safeText}) doc.execCommand('insertText', false, ${safeText});
        } else if (typeof document.execCommand === 'function') {
          document.execCommand('delete', false);
          if (${safeText}) document.execCommand('insertText', false, ${safeText});
        } else {
          range.deleteContents();
          if (${safeText}) el.textContent = ${safeText};
        }
        if (${safeText} === '' && (el.innerText || el.textContent)) {
          el.textContent = '';
        }
        el.dispatchEvent(new view.Event('input', { bubbles: true }));
      } else {
        const tag = el.tagName ? el.tagName.toLowerCase() : '';
        const proto = tag === 'textarea'
          ? (view.HTMLTextAreaElement || HTMLTextAreaElement).prototype
          : (view.HTMLInputElement || HTMLInputElement).prototype;
        const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (nativeSetter) {
          nativeSetter.call(el, ${safeText});
        } else {
          el.value = ${safeText};
        }
        el.dispatchEvent(new view.Event('input', { bubbles: true }));
        el.dispatchEvent(new view.Event('change', { bubbles: true }));
      }
      return 'typed';
    })()
  `;
}

export type FillResolvedResult =
  | { ok: true; actual: string; expected: string; length: number; mode: 'input' | 'textarea' | 'contenteditable' }
  | { ok: false; actual: string; expected: string; length: number; mode: 'input' | 'textarea' | 'contenteditable' }
  | { ok: false; reason: string; tag?: string; type?: string; role?: string };

/**
 * Prepare the resolved element for native CDP Input.insertText.
 *
 * Focuses the editable target, clears any existing value/selection so both
 * non-empty `insertText(text)` AND empty-string `fill(ref, '')` leave the
 * exact requested value, and supports `number` / `date` / `time` /
 * `datetime-local` / `month` / `week` inputs where `setSelectionRange` throws.
 */
export function prepareNativeTypeResolvedJs(
  opts: { skipScroll?: boolean; skipFocus?: boolean; clear?: boolean } = {},
): string {
  const shouldScroll = opts.skipScroll ? 'false' : 'true';
  const shouldFocus = opts.skipFocus ? 'false' : 'true';
  const shouldClear = opts.clear === false ? 'false' : 'true';
  const allowedTypes = JSON.stringify(EDITABLE_INPUT_TYPES);
  return `
    (() => {
      const original = window.__resolved;
      if (!original) throw new Error('No resolved element');

      function nearestContentEditableHost(el) {
        let current = el;
        while (current && current.nodeType === 1) {
          if (current.hasAttribute && current.hasAttribute('contenteditable')) {
            return current.getAttribute('contenteditable') === 'false' ? null : current;
          }
          current = current.parentElement;
        }
        return el.isContentEditable ? el : null;
      }

      const ceAttr = original.getAttribute ? original.getAttribute('contenteditable') : null;
      const isCe = original.isContentEditable || (ceAttr !== null && ceAttr.toLowerCase() !== 'false');
      const rawHost = isCe ? nearestContentEditableHost(original) : null;
      const editableHost = rawHost
        && rawHost.getAttribute?.('aria-readonly') !== 'true'
        && !rawHost.closest?.(':disabled, [aria-disabled="true"], [inert]')
        ? rawHost
        : null;
      const inputTypes = new Set(${allowedTypes});
      const origTag = original.tagName ? original.tagName.toLowerCase() : '';
      const isInput = origTag === 'input';
      const isTextarea = origTag === 'textarea';
      const inputType = isInput ? (original.getAttribute('type') || original.type || '').toLowerCase() : '';
      const isBlockedControl = Boolean(
        original.disabled
        || original.readOnly
        || original.hasAttribute?.('disabled')
        || original.hasAttribute?.('readonly')
        || original.getAttribute?.('aria-readonly') === 'true'
        || original.closest?.(':disabled, [aria-disabled="true"], [inert]'),
      );
      const isTextControl = (isTextarea || (isInput && inputTypes.has(inputType))) && !isBlockedControl;
      const el = editableHost || (isTextControl ? original : null);

      if (!el) {
        return {
          ok: false,
          reason: 'not_editable',
          tag: origTag,
          ...(isInput ? { type: inputType } : {}),
        };
      }

      const doc = el.ownerDocument || document;
      const view = doc.defaultView || window;

      window.__resolved = el;
      if (${shouldScroll}) el.scrollIntoView?.({ behavior: 'instant', block: 'center', inline: 'nearest' });
      if (${shouldFocus}) {
        try {
          el.focus({ preventScroll: true });
        } catch (_) {
          el.focus();
        }
      }

      if (editableHost) {
        const sel = view.getSelection ? view.getSelection() : window.getSelection();
        if (!sel) return { ok: false, reason: 'selection_unavailable', mode: 'contenteditable' };
        const range = doc.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        if (${shouldClear} && (el.innerText || el.textContent)) {
          let deleted = false;
          try {
            if (typeof doc.execCommand === 'function') {
              deleted = doc.execCommand('delete', false);
            }
          } catch (_) {}
          if (!deleted || (typeof el.innerText === 'string' ? el.innerText : (el.textContent || '')) !== '') {
            range.deleteContents();
            el.dispatchEvent(new view.Event('input', { bubbles: true }));
          }
        }
        return { ok: true, mode: 'contenteditable' };
      }

      let selected = false;
      try {
        if (typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(0, String(el.value || '').length);
          selected = true;
        }
      } catch (_) {}
      try {
        if (!selected && typeof el.select === 'function') {
          el.select();
          selected = true;
        }
      } catch (_) {}

      let cleared = false;
      if (${shouldClear}) {
        try {
          if (String(el.value || '') !== '') {
            const proto = isTextarea
              ? (view.HTMLTextAreaElement || HTMLTextAreaElement).prototype
              : (view.HTMLInputElement || HTMLInputElement).prototype;
            const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (nativeSetter) nativeSetter.call(el, '');
            else el.value = '';
            el.dispatchEvent(new view.Event('input', { bubbles: true }));
            el.dispatchEvent(new view.Event('change', { bubbles: true }));
          }
          cleared = String(el.value || '') === '';
        } catch (_) {}
      }

      return (selected || cleared)
        ? { ok: true, mode: isTextarea ? 'textarea' : 'input' }
        : { ok: false, reason: 'selection_unavailable', mode: isTextarea ? 'textarea' : 'input' };
    })()
  `;
}

/**
 * Verify the exact value/text currently held by the resolved editable target.
 */
export function verifyFilledResolvedJs(expected: string): string {
  const safeText = JSON.stringify(expected);
  return `
    (() => {
      const el = window.__resolved;
      if (!el) return { ok: false, reason: 'no_resolved_element' };

      const tag = el.tagName ? el.tagName.toLowerCase() : '';
      const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
      const isCe = el.isContentEditable || (ceAttr !== null && ceAttr.toLowerCase() !== 'false');
      const isInput = tag === 'input';
      const isTextarea = tag === 'textarea';
      const mode = isCe
        ? 'contenteditable'
        : isTextarea
          ? 'textarea'
          : isInput
            ? 'input'
            : '';

      if (!mode) {
        return {
          ok: false,
          reason: 'not_editable',
          tag,
          role: el.getAttribute ? (el.getAttribute('role') || '') : '',
        };
      }

      const actual = mode === 'contenteditable'
        ? (typeof el.innerText === 'string' ? el.innerText : (el.textContent || ''))
        : String(el.value ?? '');
      return {
        ok: actual === ${safeText},
        actual,
        expected: ${safeText},
        length: actual.length,
        mode,
      };
    })()
  `;
}

/**
 * Generate JS for scrollTo that uses the unified resolver.
 */
export function scrollResolvedJs(opts: { skipScroll?: boolean } = {}): string {
  const shouldScroll = opts.skipScroll ? 'false' : 'true';
  return `
    (() => {
      const el = window.__resolved;
      if (!el) throw new Error('No resolved element');
      if (${shouldScroll}) el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      ${RENDERED_TEXT_JS}
      return { scrolled: true, tag: el.tagName.toLowerCase(), text: renderedText(el).slice(0, 80) };
    })()
  `;
}

export function getTextResolvedJs(opts: { raw?: boolean } = {}): string {
  return `
    (() => {
      const el = window.__resolved;
      if (!el) throw new Error('No resolved element');
      ${opts.raw ? '' : RENDERED_TEXT_JS}
      return ${opts.raw ? 'el.textContent?.trim() ?? null' : 'renderedText(el)'};
    })()
  `;
}

/**
 * Generate JS to get value of resolved input/textarea element.
 */
export function getValueResolvedJs(): string {
  return `
    (() => {
      const el = window.__resolved;
      if (!el) throw new Error('No resolved element');
      return el.value ?? null;
    })()
  `;
}

/**
 * Generate JS to get all attributes of resolved element.
 */
export function getAttributesResolvedJs(): string {
  return `
    (() => {
      const el = window.__resolved;
      if (!el) throw new Error('No resolved element');
      return JSON.stringify(Object.fromEntries([...el.attributes].map(a => [a.name, a.value])));
    })()
  `;
}

/**
 * Generate JS to select an option on a resolved <select> element.
 */
export function selectResolvedJs(option: string): string {
  const safeOption = JSON.stringify(option);
  return `
    (() => {
      const el = window.__resolved;
      if (!el) throw new Error('No resolved element');
      if (!el.tagName || el.tagName.toUpperCase() !== 'SELECT') return { error: 'Not a <select>' };
      const doc = el.ownerDocument || document;
      const view = doc.defaultView || window;
      const match = Array.from(el.options).find(o => o.text.trim() === ${safeOption} || o.value === ${safeOption});
      if (!match) return { error: 'Option not found', available: Array.from(el.options).map(o => o.text.trim()) };
      const proto = (view.HTMLSelectElement || HTMLSelectElement).prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, match.value); else el.value = match.value;
      el.dispatchEvent(new view.Event('input', { bubbles: true }));
      el.dispatchEvent(new view.Event('change', { bubbles: true }));
      return { selected: match.text };
    })()
  `;
}

/**
 * Generate JS to check if resolved element is an autocomplete/combobox field.
 */
export function isAutocompleteResolvedJs(): string {
  return `
    (() => {
      const el = window.__resolved;
      if (!el) return false;
      const role = el.getAttribute('role');
      const ac = el.getAttribute('aria-autocomplete');
      const list = el.getAttribute('list');
      return role === 'combobox' || ac === 'list' || ac === 'both' || !!list;
    })()
  `;
}
