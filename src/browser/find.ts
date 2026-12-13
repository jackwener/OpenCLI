/**
 * `browser find --css <sel>` — structured CSS query.
 *
 * Returns every match of a selector as a JSON envelope agents can read
 * without parsing free-text snapshot output. Each entry carries two
 * identifiers — a numeric `ref` (matching the snapshot contract) and a
 * stable 0-based `nth` — so the agent can act on a specific result via
 * either path:
 *
 *   browser click <ref>              // when ref is numeric
 *   browser click "<sel>" --nth <n>  // always works
 *
 * Refs are *allocated on the spot* for matched elements that were not
 * tagged by a prior snapshot: `data-opencli-ref` is set on the element
 * and a fingerprint is written into `window.__opencli_ref_identity`
 * (same shape the snapshot uses). That makes `find` a first-class entry
 * point to the ref system — agents can skip running `browser state`
 * when they already know the selector.
 *
 * Attributes are whitelisted to keep output small and high-signal.
 * Invisible elements are still returned so agents can reason about
 * offscreen vs truly-missing targets.
 *
 * When a matched element is a compound form control (date-like input,
 * select, file input), the entry gains a `compound` field with the
 * rich view from `compound.ts`. This is what kills the three biggest
 * agent-fail modes on form pages (wrong date format, guessed options,
 * re-uploaded files) without forcing agents to probe further.
 */

import { RENDERED_TEXT_JS } from './rendered-text.js';
import { COMPOUND_INFO_JS, type CompoundInfo } from './compound.js';

/** Whitelist of attributes surfaced per entry. Keep small; agents do not need full DOM dumps. */
export const FIND_ATTR_WHITELIST = [
  'id',
  'class',
  'name',
  'type',
  'placeholder',
  'aria-label',
  'title',
  'href',
  'value',
  'role',
  'data-testid',
] as const;

export interface FindEntry {
  /** Zero-based position within the match set — pair with `--nth` on downstream commands. */
  nth: number;
  /**
   * Numeric data-opencli-ref. Find assigns one if the element was not
   * tagged by a prior snapshot, so downstream `browser click <ref>` works
   * directly off the find output without requiring `browser state` first.
   */
  ref: number;
  tag: string;
  role: string;
  text: string;
  attrs: Record<string, string>;
  visible: boolean;
  /**
   * Rich view for date / time / datetime-local / month / week / select /
   * file inputs. Omitted (undefined) for all other element types. See
   * `compound.ts` for the shape.
   */
  compound?: CompoundInfo;
}

export interface FindResult {
  matches_n: number;
  entries: FindEntry[];
}

export interface FindError {
  error: {
    code: 'invalid_selector' | 'selector_not_found' | 'semantic_not_found' | 'locator_timeout' | 'semantic_ambiguous';
    message: string;
    hint?: string;
  };
}

export interface FindOptions {
  /** Max entries returned. Default 50 — enough to pick from without flooding context. */
  limit?: number;
  /** Max chars of trimmed text per entry. Default 120. */
  textMax?: number;
}

export interface SemanticFindOptions extends FindOptions {
  role?: string;
  name?: string;
  label?: string;
  text?: string;
  testid?: string;
}

/**
 * Build the browser-side JS that performs the CSS query and emits the
 * FindResult (or FindError) envelope. Evaluated inside `page.evaluate`.
 */
export function buildFindJs(selector: string, opts: FindOptions = {}): string {
  const safeSel = JSON.stringify(selector);
  const limit = opts.limit ?? 50;
  const textMax = opts.textMax ?? 120;
  const whitelist = JSON.stringify(FIND_ATTR_WHITELIST);

  return `
    (() => {
      const sel = ${safeSel};
      const LIMIT = ${limit};
      const TEXT_MAX = ${textMax};
      const ATTR_WHITELIST = ${whitelist};

      ${COMPOUND_INFO_JS}
      ${RENDERED_TEXT_JS}

      let matches;
      try {
        matches = document.querySelectorAll(sel);
      } catch (e) {
        return {
          error: {
            code: 'invalid_selector',
            message: 'Invalid CSS selector: ' + sel + ' (' + ((e && e.message) || String(e)) + ')',
            hint: 'Check the selector syntax.',
          },
        };
      }

      if (matches.length === 0) {
        return {
          error: {
            code: 'selector_not_found',
            message: 'CSS selector ' + sel + ' matched 0 elements',
            hint: 'Use browser state to inspect the page, or try a less specific selector.',
          },
        };
      }

      function pickAttrs(el) {
        const out = {};
        for (const key of ATTR_WHITELIST) {
          const v = el.getAttribute(key);
          if (v != null && v !== '') out[key] = v;
        }
        return out;
      }

      function isVisible(el) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return false;
        try {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          if (parseFloat(style.opacity || '1') === 0) return false;
        } catch (_) {}
        return true;
      }

      // Ref allocation: reuse \`window.__opencli_ref_identity\` (the same map
      // snapshot populates) as the source of truth. For matched elements that
      // don't already carry a \`data-opencli-ref\`, assign the next free numeric
      // ref and write the fingerprint so the target resolver can verify it on
      // downstream click/type/get calls.
      const identity = (window.__opencli_ref_identity = window.__opencli_ref_identity || {});
      let maxRef = 0;
      for (const k in identity) {
        const n = parseInt(k, 10);
        if (!isNaN(n) && n > maxRef) maxRef = n;
      }
      // Also walk any \`data-opencli-ref\` already in the DOM in case the identity
      // map was cleared but annotations remain (e.g. soft navigation without a
      // fresh snapshot). Guarantees allocated refs don't collide.
      try {
        const tagged = document.querySelectorAll('[data-opencli-ref]');
        for (let t = 0; t < tagged.length; t++) {
          const v = tagged[t].getAttribute('data-opencli-ref');
          const n = v != null && /^\\d+$/.test(v) ? parseInt(v, 10) : NaN;
          if (!isNaN(n) && n > maxRef) maxRef = n;
        }
      } catch (_) {}

      function fingerprintOf(el) {
        return {
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || '',
          text: (el.textContent || '').trim().slice(0, 30),
          ariaLabel: el.getAttribute('aria-label') || '',
          id: el.id || '',
          testId: el.getAttribute('data-testid') || el.getAttribute('data-test') || '',
        };
      }

      const take = Math.min(matches.length, LIMIT);
      const entries = [];
      for (let i = 0; i < take; i++) {
        const el = matches[i];
        const refAttr = el.getAttribute('data-opencli-ref');
        let refNum = refAttr != null && /^\\d+$/.test(refAttr) ? parseInt(refAttr, 10) : null;
        if (refNum === null) {
          refNum = ++maxRef;
          try { el.setAttribute('data-opencli-ref', '' + refNum); } catch (_) {}
          identity['' + refNum] = fingerprintOf(el);
        } else if (!identity['' + refNum]) {
          // Ref annotation survived but identity map was cleared — repopulate so the
          // target resolver's fingerprint check passes on downstream calls.
          identity['' + refNum] = fingerprintOf(el);
        }
        const text = renderedText(el);
        const entry = {
          nth: i,
          ref: refNum,
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || '',
          text: text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) : text,
          attrs: pickAttrs(el),
          visible: isVisible(el),
        };
        const compound = compoundInfoOf(el);
        if (compound) entry.compound = compound;
        entries.push(entry);
      }

      return {
        matches_n: matches.length,
        entries,
      };
    })()
  `;
}

export function buildSemanticFindJs(opts: SemanticFindOptions): string {
  const criteria = JSON.stringify({
    role: opts.role ?? '',
    name: opts.name ?? '',
    label: opts.label ?? '',
    text: opts.text ?? '',
    testid: opts.testid ?? '',
  });
  const limit = opts.limit ?? 50;
  const textMax = opts.textMax ?? 120;
  const whitelist = JSON.stringify(FIND_ATTR_WHITELIST);

  return `
    (() => {
      const CRITERIA = ${criteria};
      const LIMIT = ${limit};
      const TEXT_MAX = ${textMax};
      const ATTR_WHITELIST = ${whitelist};

      ${COMPOUND_INFO_JS}
      ${RENDERED_TEXT_JS}

      function normalize(value) {
        return String(value || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      }

      function includesNeedle(value, needle) {
        const n = normalize(needle);
        if (!n) return true;
        return normalize(value).includes(n);
      }

      function nativeRole(el) {
        const explicit = el.getAttribute('role');
        if (explicit) return explicit;
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (tag === 'button') return 'button';
        if (tag === 'a' && el.getAttribute('href')) return 'link';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'select') return 'combobox';
        if (tag === 'option') return 'option';
        if (tag === 'input') {
          if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
          if (type === 'checkbox') return 'checkbox';
          if (type === 'radio') return 'radio';
          if (type === 'range') return 'slider';
          if (type === 'search') return 'searchbox';
          return 'textbox';
        }
        return '';
      }

      function labelText(el) {
        const parts = [];
        function cssEscape(value) {
          try {
            if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
          } catch (_) {}
          return String(value).replace(/["\\\\]/g, '\\\\$&');
        }
        if (el.id) {
          try {
            const label = document.querySelector('label[for="' + cssEscape(el.id) + '"]');
            if (label) parts.push(label.textContent || '');
          } catch (_) {}
        }
        const parentLabel = el.closest?.('label');
        if (parentLabel) parts.push(parentLabel.textContent || '');
        return parts.join(' ');
      }

      function byIdText(ids) {
        if (!ids) return '';
        const parts = [];
        for (const id of String(ids).split(/\\s+/)) {
          if (!id) continue;
          try {
            const el = document.getElementById(id);
            if (el) parts.push(el.textContent || '');
          } catch (_) {}
        }
        return parts.join(' ');
      }

      function accessibleName(el) {
        return [
          el.getAttribute('aria-label') || '',
          byIdText(el.getAttribute('aria-labelledby')),
          labelText(el),
          el.getAttribute('alt') || '',
          el.getAttribute('title') || '',
          el.getAttribute('placeholder') || '',
          el.getAttribute('value') || '',
          el.textContent || '',
        ].filter(Boolean).join(' ');
      }

      function pickAttrs(el) {
        const out = {};
        for (const key of ATTR_WHITELIST) {
          const v = el.getAttribute(key);
          if (v != null && v !== '') out[key] = v;
        }
        return out;
      }

      function isVisible(el) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return false;
        try {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          if (parseFloat(style.opacity || '1') === 0) return false;
        } catch (_) {}
        return true;
      }

      function fingerprintOf(el) {
        return {
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute('role') || '',
          text: (el.textContent || '').trim().slice(0, 30),
          ariaLabel: el.getAttribute('aria-label') || '',
          id: el.id || '',
          testId: el.getAttribute('data-testid') || el.getAttribute('data-test') || '',
        };
      }

      function matches(el) {
        const role = nativeRole(el);
        const name = accessibleName(el);
        const label = labelText(el);
        const text = el.textContent || '';
        const testid = el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('test-id') || '';
        if (CRITERIA.role && normalize(role) !== normalize(CRITERIA.role)) return false;
        if (CRITERIA.name && !includesNeedle(name, CRITERIA.name)) return false;
        if (CRITERIA.label && !includesNeedle(label, CRITERIA.label)) return false;
        if (CRITERIA.text && !includesNeedle(text, CRITERIA.text)) return false;
        if (CRITERIA.testid && !includesNeedle(testid, CRITERIA.testid)) return false;
        return true;
      }

      const candidates = Array.from(document.querySelectorAll([
        'a[href]',
        'button',
        'input',
        'textarea',
        'select',
        'option',
        '[role]',
        '[aria-label]',
        '[aria-labelledby]',
        '[data-testid]',
        '[data-test]',
        '[test-id]',
        'label',
        '[contenteditable="true"]',
      ].join(',')));
      const matchesList = candidates.filter(matches);

      if (matchesList.length === 0) {
        return {
          error: {
            code: 'semantic_not_found',
            message: 'Semantic locator matched 0 elements',
            hint: 'Try browser state, --source ax, or relax --role/--name/--label/--text/--testid.',
          },
        };
      }

      const identity = (window.__opencli_ref_identity = window.__opencli_ref_identity || {});
      let maxRef = 0;
      for (const k in identity) {
        const n = parseInt(k, 10);
        if (!isNaN(n) && n > maxRef) maxRef = n;
      }
      try {
        const tagged = document.querySelectorAll('[data-opencli-ref]');
        for (let t = 0; t < tagged.length; t++) {
          const v = tagged[t].getAttribute('data-opencli-ref');
          const n = v != null && /^\\d+$/.test(v) ? parseInt(v, 10) : NaN;
          if (!isNaN(n) && n > maxRef) maxRef = n;
        }
      } catch (_) {}

      const take = Math.min(matchesList.length, LIMIT);
      const entries = [];
      for (let i = 0; i < take; i++) {
        const el = matchesList[i];
        const refAttr = el.getAttribute('data-opencli-ref');
        let refNum = refAttr != null && /^\\d+$/.test(refAttr) ? parseInt(refAttr, 10) : null;
        if (refNum === null) {
          refNum = ++maxRef;
          try { el.setAttribute('data-opencli-ref', '' + refNum); } catch (_) {}
          identity['' + refNum] = fingerprintOf(el);
        } else if (!identity['' + refNum]) {
          identity['' + refNum] = fingerprintOf(el);
        }
        const text = renderedText(el);
        const entry = {
          nth: i,
          ref: refNum,
          tag: el.tagName.toLowerCase(),
          role: nativeRole(el),
          text: text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) : text,
          attrs: pickAttrs(el),
          visible: isVisible(el),
        };
        const compound = compoundInfoOf(el);
        if (compound) entry.compound = compound;
        entries.push(entry);
      }

      return {
        matches_n: matchesList.length,
        entries,
      };
    })()
  `;
}

export function isFindError(result: unknown): result is FindError {
  return !!result && typeof result === 'object' && 'error' in result;
}

/**
 * Like buildSemanticFindJs, but polls until a matching visible element appears
 * or `timeoutMs` elapses. Codex's playwright_locator_wait_for lives in the
 * extension; this JS is evaluated there via exec/interact so the wait happens
 * on the same debugger session as the click, not in the CLI process.
 */
export function buildSemanticLocatorWaitJs(
  opts: SemanticFindOptions & { timeoutMs?: number; requireUnique?: boolean },
): string {
  const timeoutMs = Math.max(200, Math.min(opts.timeoutMs ?? 8_000, 120_000));
  const requireUnique = opts.requireUnique ?? true;
  const inner = buildSemanticFindJs({ ...opts, limit: opts.limit ?? 6 });
  return `
    (async () => {
      const REQUIRE_UNIQUE = ${JSON.stringify(requireUnique)};
      const deadline = Date.now() + ${timeoutMs};
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      let last = null;
      while (Date.now() < deadline) {
        last = ${inner};
        if (last && last.error && last.error.code && last.error.code !== 'semantic_not_found') return last;
        if (last && !last.error && last.matches_n === 1 && last.entries && last.entries[0] && last.entries[0].visible) {
          const el = document.querySelector('[data-opencli-ref="' + last.entries[0].ref + '"]');
          if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (r && r.width > 0 && r.height > 0) {
            last.rect = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
            last.ref = last.entries[0].ref;
          }
          return last;
        }
        if (last && !last.error && last.matches_n > 1) {
          if (!REQUIRE_UNIQUE) return last;
          return {
            error: {
              code: 'semantic_ambiguous',
              message: 'Semantic locator matched ' + last.matches_n + ' elements; write actions require a unique target.',
              hint: 'Add --name/--label/--text/--testid or use browser find with a narrower locator.',
            },
            matches_n: last.matches_n,
            entries: last.entries,
          };
        }
        await sleep(100);
      }
      if (last && last.error && last.error.code && last.error.code !== 'semantic_not_found') return last;
      if (last && last.matches_n === 1 && last.entries && last.entries[0] && !last.entries[0].visible) {
        return {
          error: {
            code: 'locator_timeout',
            message: 'Semantic locator matched an element that stayed hidden for ${timeoutMs}ms',
            hint: 'Scroll it into view, or wait for the UI to finish rendering.',
          },
        };
      }
      return {
        error: {
          code: 'locator_timeout',
          message: 'Semantic locator did not match a unique visible element within ${timeoutMs}ms',
          hint: 'Try browser state, --source ax, or relax the semantic locator.',
        },
      };
    })()
  `;
}
