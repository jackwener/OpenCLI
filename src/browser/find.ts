/**
 * `browser find` — structured CSS and semantic locator query engine.
 *
 * Powered by `locator-engine.ts` (W3C ACCNAME, complete implicit ARIA roles,
 * open Shadow DOM piercing, `exact`, regex, `chain`, and visible-first
 * disambiguation for action waits) and shared WeakRef `ref-identity.ts`.
 */

import { REF_FRAME_OFFSET_JS, REF_INDEX_JS, REF_LIVE_JS } from './ref-identity.js';
import { LOCATOR_ENGINE_JS } from './locator-engine.js';
import { COMPOUND_INFO_JS, type CompoundInfo } from './compound.js';
import { parseTargetInput, type LocatorSpec, type SerializedRegex } from './target-syntax.js';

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
      const type = (el.getAttribute('type') || el.type || '').toLowerCase();
      if (key === 'value' && (type === 'password' || type === 'hidden' || !isRendered(el))) continue;
      const v = el.getAttribute(key);
      if (v != null && v !== '') out[key] = v;
    }
    return out;
  }
`;

const FIND_RESULTS_JS = `
  ${COMPOUND_INFO_JS}
  ${LOCATOR_ENGINE_JS}
  ${PICK_ATTRS_JS}
  ${REF_INDEX_JS}

  function findResults(matches, roleFn) {
    const identity = (window.__opencli_ref_identity = window.__opencli_ref_identity || {});
    const refs = liveRefs(identity);
    const reserved = new Set(Object.keys(identity));
    for (const el of queryCssDeep(document, '[data-opencli-ref], [data-ref]', false)) {
      for (const attr of ['data-opencli-ref', 'data-ref']) {
        const ref = el.getAttribute(attr);
        if (ref) reserved.add(ref);
      }
    }
    let maxRef = 0;
    for (const key of reserved) {
      const n = Number(key);
      if (Number.isSafeInteger(n) && String(n) === key && n > maxRef) maxRef = n;
    }
    function refFor(el) {
      const known = refs.get(el);
      if (known) return Number(known);
      do {
        maxRef = maxRef === Number.MAX_SAFE_INTEGER ? 1 : maxRef + 1;
      } while (reserved.has(String(maxRef)));
      reserved.add(String(maxRef));
      identity[maxRef] = bindRef(el);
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
        role: roleFn(el),
        text: renderedText(el).slice(0, TEXT_MAX),
        attrs: pickAttrs(el),
        visible: rect.width > 0 && rect.height > 0 && isRendered(el) && !isInertBehindModal(el),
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
   * Numeric page reference. Find assigns one if the element was not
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
  candidates?: string[];
  matches_n?: number;
  entries?: FindEntry[];
}

export interface FindOptions {
  /** Max entries returned. Default 50 — enough to pick from without flooding context. */
  limit?: number;
  /** Max chars of trimmed text per entry. Default 120. */
  textMax?: number;
}

export interface SemanticFindOptions extends FindOptions {
  /** Filter matches to visible elements before applying `limit` (used by actionability wait). */
  visibleOnly?: boolean;
  css?: string;
  role?: string;
  name?: string;
  nameRegex?: SerializedRegex;
  label?: string;
  labelRegex?: SerializedRegex;
  text?: string;
  textRegex?: SerializedRegex;
  placeholder?: string;
  placeholderRegex?: SerializedRegex;
  alt?: string;
  altRegex?: SerializedRegex;
  title?: string;
  titleRegex?: SerializedRegex;
  testid?: string;
  testidRegex?: SerializedRegex;
  exact?: boolean;
  caseSensitive?: boolean;
  nth?: number;
  ref?: string;
  hasText?: string;
  hasTextRegex?: SerializedRegex;
  hasNotText?: string;
  hasNotTextRegex?: SerializedRegex;
  chain?: LocatorSpec[];
}

function toLocatorSpec(opts: SemanticFindOptions): LocatorSpec {
  const spec: LocatorSpec = {};
  if (opts.css) spec.css = opts.css;
  if (opts.role) spec.role = opts.role;
  if (opts.name) spec.name = opts.name;
  if (opts.nameRegex) spec.nameRegex = opts.nameRegex;
  if (opts.label) spec.label = opts.label;
  if (opts.labelRegex) spec.labelRegex = opts.labelRegex;
  if (opts.text) spec.text = opts.text;
  if (opts.textRegex) spec.textRegex = opts.textRegex;
  if (opts.placeholder) spec.placeholder = opts.placeholder;
  if (opts.placeholderRegex) spec.placeholderRegex = opts.placeholderRegex;
  if (opts.alt) spec.alt = opts.alt;
  if (opts.altRegex) spec.altRegex = opts.altRegex;
  if (opts.title) spec.title = opts.title;
  if (opts.titleRegex) spec.titleRegex = opts.titleRegex;
  if (opts.testid) spec.testid = opts.testid;
  if (opts.testidRegex) spec.testidRegex = opts.testidRegex;
  if (opts.exact !== undefined) spec.exact = opts.exact;
  if (opts.caseSensitive !== undefined) spec.caseSensitive = opts.caseSensitive;
  if (opts.nth !== undefined) spec.nth = opts.nth;
  if (opts.ref) spec.ref = opts.ref;
  if (opts.hasText) spec.hasText = opts.hasText;
  if (opts.hasTextRegex) spec.hasTextRegex = opts.hasTextRegex;
  if (opts.hasNotText) spec.hasNotText = opts.hasNotText;
  if (opts.hasNotTextRegex) spec.hasNotTextRegex = opts.hasNotTextRegex;
  if (opts.chain) spec.chain = opts.chain;
  return spec;
}

/**
 * Build the browser-side JS that performs the CSS (or Playwright selector) query
 * piercing open Shadow DOMs and emits the FindResult (or FindError) envelope.
 */
export function buildFindJs(selector: string, opts: FindOptions = {}): string {
  const parsed = parseTargetInput(selector);
  if (parsed.kind === 'locator') {
    return buildSemanticFindJs({ ...parsed.locator, ...opts });
  }

  const safeSel = JSON.stringify(selector);
  const limit = opts.limit ?? 50;
  const textMax = opts.textMax ?? 120;
  const whitelist = JSON.stringify(FIND_ATTR_WHITELIST);
  const refId = parsed.kind === 'ref' ? JSON.stringify(parsed.ref) : 'null';

  return `
    (() => {
      const sel = ${safeSel};
      const REF_ID = ${refId};
      const LIMIT = ${limit};
      const TEXT_MAX = ${textMax};
      const ATTR_WHITELIST = ${whitelist};

      ${FIND_RESULTS_JS}

      if (REF_ID !== null) {
        const identity = window.__opencli_ref_identity || {};
        const fp = identity[REF_ID];
        let el = liveElement(fp);
        if (!fp?.element) {
          const tagged = queryCssDeep(document, '[data-opencli-ref="' + cssEscapeSafe(REF_ID) + '"], [data-ref="' + cssEscapeSafe(REF_ID) + '"]', false);
          if (tagged.length === 1) el = tagged[0];
        }
        if (!el || (fp && classifyMatch(fp, fingerprintOf(el)) === 'mismatch')) {
          return {
            error: {
              code: 'selector_not_found',
              message: 'Ref ' + sel + ' matched 0 live elements',
              hint: 'Use browser state to refresh page references.',
            },
          };
        }
        return findResults([el], node => implicitRole(node));
      }

      let matches;
      try {
        matches = queryCssDeep(document, sel, false);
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

      return findResults(matches, node => implicitRole(node));
    })()
  `;
}

export function buildSemanticFindJs(opts: SemanticFindOptions): string {
  const criteria = JSON.stringify(toLocatorSpec(opts));
  const limit = opts.limit ?? 50;
  const textMax = opts.textMax ?? 120;
  const visibleOnly = opts.visibleOnly === true;
  const whitelist = JSON.stringify(FIND_ATTR_WHITELIST);

  return `
    (() => {
      const CRITERIA = ${criteria};
      const LIMIT = ${limit};
      const TEXT_MAX = ${textMax};
      const VISIBLE_ONLY = ${JSON.stringify(visibleOnly)};
      const ATTR_WHITELIST = ${whitelist};

      ${FIND_RESULTS_JS}

      function resolveRefById(id) {
        const identity = window.__opencli_ref_identity || {};
        const fp = identity[id];
        const el = liveElement(fp);
        if (el && (!fp || classifyMatch(fp, fingerprintOf(el)) !== 'mismatch')) return el;
        if (!fp?.element) {
          const tagged = queryCssDeep(document, '[data-opencli-ref="' + cssEscapeSafe(id) + '"], [data-ref="' + cssEscapeSafe(id) + '"]', false);
          if (tagged.length === 1) return tagged[0];
        }
        return null;
      }

      const evaluated = evaluateLocatorSpec(CRITERIA, document, { resolveRefFn: resolveRefById });
      if (evaluated.error) return { error: evaluated.error };

      const rawMatches = evaluated.matches || [];
      if (rawMatches.length === 0) {
        return {
          error: {
            code: 'semantic_not_found',
            message: 'Semantic locator matched 0 elements',
            hint: 'Try browser state, --source ax, or relax --role/--name/--label/--text/--testid.',
          },
        };
      }

      if (VISIBLE_ONLY) {
        const visibleMatches = rawMatches.filter(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && isRendered(el) && !isInertBehindModal(el);
        });
        if (visibleMatches.length === 0) {
          return {
            matches_n: 0,
            hidden_matches_n: rawMatches.length,
            entries: [],
          };
        }
        return findResults(visibleMatches, implicitRole);
      }

      return findResults(rawMatches, implicitRole);
    })()
  `;
}

export function isFindError(result: unknown): result is FindError {
  return !!result && typeof result === 'object' && 'error' in result;
}

/**
 * Polls until a matching visible element appears or `timeoutMs` elapses.
 * Applies visible-first disambiguation BEFORE checking strict uniqueness so
 * hidden responsive mobile duplicates never trigger false `semantic_ambiguous`.
 */
export function buildSemanticLocatorWaitJs(
  opts: SemanticFindOptions & { timeoutMs?: number; requireUnique?: boolean; visibleOnly?: boolean },
): string {
  const timeoutMs = Math.max(200, Math.min(opts.timeoutMs ?? 8_000, 120_000));
  const requireUnique = opts.requireUnique ?? true;
  const visibleOnly = opts.visibleOnly ?? true;
  const inner = buildSemanticFindJs({ ...opts, limit: opts.limit ?? 6, visibleOnly });

  return `
    (async () => {
      ${REF_LIVE_JS}
      ${REF_FRAME_OFFSET_JS}
      const REQUIRE_UNIQUE = ${JSON.stringify(requireUnique)};
      const VISIBLE_ONLY = ${JSON.stringify(visibleOnly)};
      const deadline = Date.now() + ${timeoutMs};
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      let last = null;
      while (Date.now() < deadline) {
        last = ${inner};
        if (last && last.error && last.error.code && last.error.code !== 'semantic_not_found') return last;
        if (last && !last.error && Array.isArray(last.entries)) {
          const active = VISIBLE_ONLY ? last.entries.filter(e => e.visible) : last.entries;
          if (active.length === 1) {
            const chosen = active[0];
            const record = window.__opencli_ref_identity?.[chosen.ref];
            const el = liveElement(record);
            if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
            const offset = frameOffsetOf(liveFrameChain(el, record));
            const out = {
              matches_n: 1,
              entries: [chosen],
              ref: chosen.ref,
            };
            if (r && r.width > 0 && r.height > 0) {
              out.rect = {
                x: r.left + offset.x + r.width / 2,
                y: r.top + offset.y + r.height / 2,
                w: r.width,
                h: r.height,
              };
            }
            return out;
          }
          if (active.length > 1) {
            const totalActive = last.matches_n >= active.length ? last.matches_n : active.length;
            if (!REQUIRE_UNIQUE) {
              return { matches_n: totalActive, entries: active };
            }
            const candidates = active.slice(0, 5).map(e => {
              const label = e.attrs?.['aria-label'] || e.text || e.attrs?.placeholder || e.attrs?.title || '';
              const roleOrTag = e.role || e.tag;
              return '[ref=' + e.ref + '] ' + roleOrTag + (label ? ' ' + JSON.stringify(label.slice(0, 48)) : '');
            });
            return {
              error: {
                code: 'semantic_ambiguous',
                message: 'Semantic locator matched ' + totalActive + ' elements; write actions require a unique target.',
                hint: 'Colliding candidates: ' + candidates.join(', ') + '. Pass --exact / { exact: true } for an exact match, or --nth <n> (0-based) to pick one.',
              },
              candidates,
              matches_n: totalActive,
              entries: active,
            };
          }
        }
        await sleep(100);
      }
      if (last && last.error && last.error.code && last.error.code !== 'semantic_not_found') return last;
      const hiddenCount = (last && !last.error && (last.hidden_matches_n || (Array.isArray(last.entries) ? last.entries.length : 0))) || 0;
      if (hiddenCount > 0) {
        return {
          error: {
            code: 'locator_timeout',
            message: 'Semantic locator matched ' + (hiddenCount === 1 ? 'an element' : hiddenCount + ' elements') + ' that stayed hidden for ${timeoutMs}ms',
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
