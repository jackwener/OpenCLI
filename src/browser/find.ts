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

import { REF_MATCH_JS } from './ref-identity.js';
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

const PICK_ATTRS_JS = `
  function pickAttrs(el) {
    const out = {};
    for (const key of ATTR_WHITELIST) {
      if (key === 'value' && (el.type === 'password' || el.type === 'hidden' || !isRendered(el))) continue;
      const v = el.getAttribute(key);
      if (v != null && v !== '') out[key] = v;
    }
    return out;
  }
`;

const FIND_RESULTS_JS = `
  ${COMPOUND_INFO_JS}
  ${RENDERED_TEXT_JS}
  ${PICK_ATTRS_JS}
  ${REF_MATCH_JS}

  function findResults(matches, roleOf) {
    const identity = (window.__opencli_ref_identity = window.__opencli_ref_identity || {});
    const tagged = new Map();
    const reserved = new Set(Object.keys(identity));
    for (const el of document.querySelectorAll('[data-opencli-ref], [data-ref]')) {
      const legacy = el.getAttribute('data-ref');
      if (legacy) reserved.add(legacy);
      const key = el.getAttribute('data-opencli-ref');
      if (!key) continue;
      reserved.add(key);
      // A clone can carry its source's annotation. Neither copy can claim
      // the old number merely by appearing first in document order.
      tagged.set(key, tagged.has(key) ? null : el);
    }
    let maxRef = 0;
    for (const key of reserved) {
      const n = Number(key);
      if (Number.isSafeInteger(n) && String(n) === key && n > maxRef) maxRef = n;
    }
    function refFor(el) {
      const key = el.getAttribute('data-opencli-ref');
      const n = Number(key);
      const fp = fingerprintOf(el);
      if (Number.isSafeInteger(n) && n > 0 && String(n) === key && tagged.get(key) === el
          && (!identity[key] || classifyMatch(identity[key], fp) !== 'mismatch')) {
        identity[key] ??= fp;
        return n;
      }
      do {
        maxRef = maxRef === Number.MAX_SAFE_INTEGER ? 1 : maxRef + 1;
      } while (reserved.has(String(maxRef)));
      el.setAttribute('data-opencli-ref', String(maxRef));
      identity[maxRef] = fp;
      return maxRef;
    }
    const entries = [];
    const take = Math.min(matches.length, LIMIT);
    for (let nth = 0; nth < take; nth++) {
      const el = matches[nth];
      const rect = el.getBoundingClientRect();
      const entry = {
        nth,
        ref: refFor(el),
        tag: el.tagName.toLowerCase(),
        role: roleOf(el),
        text: renderedText(el).slice(0, TEXT_MAX),
        attrs: pickAttrs(el),
        visible: rect.width > 0 && rect.height > 0 && isRendered(el),
      };
      const compound = compoundInfoOf(el);
      if (compound) entry.compound = compound;
      entries.push(entry);
    }
    return { matches_n: matches.length, entries };
  }
`;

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

      ${FIND_RESULTS_JS}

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

      return findResults(matches, el => el.getAttribute('role') || '');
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

      ${FIND_RESULTS_JS}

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
          el.type === 'password' || el.type === 'hidden' ? '' : el.getAttribute('value') || '',
          el.textContent || '',
        ].filter(Boolean).join(' ');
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

      return findResults(matchesList, nativeRole);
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
