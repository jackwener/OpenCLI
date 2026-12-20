/**
 * Chainable Playwright-compatible `Locator` & `FrameLocator` runtime.
 *
 * Zero external runtime dependencies: backed by Wave 1's `target-syntax.ts` +
 * `locator-engine.ts`, atomic extension `'interact'` on `Page` (with seamless
 * fallback for older extensions and extended predicates), and native CDP / DOM
 * execution on `CDPPage` and `BasePage`.
 */

import { ArgumentError, CliError } from '../errors.js';
import type { IPage } from '../types.js';
import { buildAxSnapshot } from './ax-snapshot.js';
import { BrowserCommandError, type DaemonLocatorSpec, type PageMeta } from './daemon-client.js';
import { pressKeyJs } from './dom-helpers.js';
import { recoverProbe } from './errors.js';
import { LOCATOR_ENGINE_JS } from './locator-engine.js';
import { REF_FRAME_OFFSET_JS, REF_INDEX_JS } from './ref-identity.js';
import { RENDERED_TEXT_JS } from './rendered-text.js';
import { TargetError, type TargetErrorCode } from './target-errors.js';
import {
  boundingRectResolvedJs,
  clickResolvedJs,
  prepareNativeTypeResolvedJs,
  typeResolvedJs,
  verifyFilledResolvedJs,
  type FillResolvedResult,
  type TargetMatchLevel,
} from './target-resolver.js';
import {
  normalizeRefId,
  parseTargetInput,
  type LocatorSpec,
  type SerializedRegex,
} from './target-syntax.js';
import { evaluateOnce, isUnsupportedBrowserAction, tryNativeInput } from './utils.js';

export const DEFAULT_LOCATOR_TIMEOUT_MS = 8_000;

export type LocatorWaitState = 'visible' | 'hidden' | 'attached' | 'detached';

export interface LocatorActionOptions {
  timeout?: number;
  force?: boolean;
}

export interface LocatorTypeOptions {
  delay?: number;
  timeout?: number;
}

export interface LocatorWaitOptions {
  state?: LocatorWaitState;
  timeout?: number;
}

export interface LocatorFilterOptions {
  hasText?: string | RegExp;
  hasNotText?: string | RegExp;
  has?: Locator;
  hasNot?: Locator;
}

export interface LocatorByRoleOptions {
  name?: string | RegExp;
  exact?: boolean;
  level?: number;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  pressed?: boolean;
  selected?: boolean;
  includeHidden?: boolean;
}

export interface LocatorTextOptions {
  exact?: boolean;
}

export interface SelectOptionItem {
  value?: string;
  label?: string;
  index?: number;
}

export type SelectOptionValues =
  | string
  | string[]
  | SelectOptionItem
  | Array<string | SelectOptionItem>;

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AriaSnapshotOptions {
  target?: string;
  maxDepth?: number;
  maxChars?: number;
  interactiveOnly?: boolean;
  timeout?: number;
}

export interface LocatorStep extends Omit<LocatorSpec, 'chain'> {
  has?: LocatorStep[];
  hasNot?: LocatorStep[];
}

export type FrameScopeSegment =
  | { kind: 'index'; frameIndex: number }
  | { kind: 'selector'; steps: readonly LocatorStep[] };

export type LocatorInteractOp =
  | 'click'
  | 'hover'
  | 'dblclick'
  | 'resolve'
  | 'focus'
  | 'fill'
  | 'type'
  | 'press'
  | 'check'
  | 'uncheck'
  | 'select-option'
  | 'wait';

export interface LocatorInteractPayload {
  value?: string;
  values?: string[];
  key?: string;
  delayMs?: number;
  state?: LocatorWaitState;
  timeoutMs?: number;
  frameIndex?: number;
}

/** Internal bridge hooks implemented by `BasePage` / `Page` when available. */
export interface InternalLocatorHost {
  locatorInteract?(
    op: LocatorInteractOp,
    locator?: DaemonLocatorSpec,
    payload?: LocatorInteractPayload,
  ): Promise<{ data: unknown; pageMeta?: PageMeta }>;
  hasInMemoryAxRef?(ref: string): boolean;
  hasOrLoadAxRef?(ref: string): Promise<boolean>;
  clickAxRefIfPresent?(ref: string): Promise<{ matches_n: number; match_level: TargetMatchLevel; click_method: 'ax' } | null>;
  materializeAxRefInPage?(ref: string): Promise<{ matches_n: number; match_level: TargetMatchLevel } | null>;
  collectAxTreesForLocator?(): Promise<Array<{ tree: unknown; frame?: { frameId?: string; sessionId?: string; url?: string; targetUrl?: string } }>>;
  describeResolvedBackendNodeId?(): Promise<number | null>;
}

const TARGET_ERROR_CODES = new Set<string>([
  'not_found',
  'stale_ref',
  'invalid_selector',
  'selector_not_found',
  'selector_ambiguous',
  'selector_nth_out_of_range',
  'semantic_not_found',
  'semantic_ambiguous',
  'locator_timeout',
  'not_editable',
  'not_checkable',
  'not_file_input',
]);

function serializeRegex(re: RegExp): SerializedRegex {
  return {
    source: re.source,
    flags: re.flags.replace(/g/g, ''),
  };
}

function parseSelectorToSteps(selector: string): LocatorStep[] {
  if (typeof selector !== 'string' || !selector.trim()) {
    throw new ArgumentError('Locator selector must be a non-empty string.');
  }
  const parsed = parseTargetInput(selector);
  if (parsed.kind === 'ref') {
    return [{
      ref: parsed.ref,
      ...(parsed.source === 'ax' ? { refSource: 'ax' } : {}),
    }];
  }
  if (parsed.kind === 'locator') {
    if (Array.isArray(parsed.locator.chain) && parsed.locator.chain.length > 0) {
      return parsed.locator.chain.map((step) => ({ ...step }));
    }
    return [{ ...parsed.locator }];
  }
  return [{ css: parsed.selector }];
}

function buildRoleStep(role: string, opts?: LocatorByRoleOptions): LocatorStep {
  if (typeof role !== 'string' || !role.trim()) {
    throw new ArgumentError('getByRole requires a non-empty ARIA role name.');
  }
  const step: LocatorStep = { role: role.trim().toLowerCase() };
  if (opts?.name !== undefined) {
    if (opts.name instanceof RegExp) step.nameRegex = serializeRegex(opts.name);
    else step.name = String(opts.name);
  }
  if (opts?.exact !== undefined) step.exact = opts.exact;
  if (opts?.level !== undefined) step.level = opts.level;
  if (opts?.checked !== undefined) step.checked = opts.checked;
  if (opts?.disabled !== undefined) step.disabled = opts.disabled;
  if (opts?.expanded !== undefined) step.expanded = opts.expanded;
  if (opts?.pressed !== undefined) step.pressed = opts.pressed;
  if (opts?.selected !== undefined) step.selected = opts.selected;
  return step;
}

function buildTextFieldStep(
  field: 'text' | 'label' | 'placeholder' | 'alt' | 'title',
  value: string | RegExp,
  opts?: LocatorTextOptions,
): LocatorStep {
  const regexField = `${field}Regex` as
    | 'textRegex'
    | 'labelRegex'
    | 'placeholderRegex'
    | 'altRegex'
    | 'titleRegex';
  const step: LocatorStep = value instanceof RegExp
    ? { [regexField]: serializeRegex(value) }
    : { [field]: String(value) };
  if (opts?.exact !== undefined) step.exact = opts.exact;
  return step;
}

function buildTestIdStep(testId: string | RegExp): LocatorStep {
  if (testId instanceof RegExp) {
    return { testidRegex: serializeRegex(testId) };
  }
  return { testid: String(testId), exact: true };
}

function buildRefStep(ref: string | number): LocatorStep {
  if (typeof ref === 'number') {
    if (!Number.isInteger(ref) || ref < 0) {
      throw new ArgumentError(`getByRef requires a positive integer or snapshot ref token, got ${ref}.`);
    }
    return { ref: String(ref) };
  }
  const norm = normalizeRefId(String(ref));
  if (!norm) {
    throw new ArgumentError(
      `Invalid snapshot ref "${ref}".`,
      'Pass a snapshot ref token such as 12, e12, [12], or [ref=e12].',
    );
  }
  return {
    ref: norm.ref,
    ...(norm.source === 'ax' ? { refSource: 'ax' } : {}),
  };
}

function normalizeTimeoutMs(timeout?: number): number {
  if (timeout === undefined) return DEFAULT_LOCATOR_TIMEOUT_MS;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
    throw new ArgumentError(`Locator timeout must be a non-negative number of milliseconds, got ${String(timeout)}.`);
  }
  return Math.max(1, Math.min(Math.round(timeout), 120_000));
}

function isCssOnlySteps(steps: readonly LocatorStep[]): boolean {
  return steps.every((step) =>
    Boolean(step.css)
    && !step.role
    && !step.name
    && !step.nameRegex
    && !step.label
    && !step.labelRegex
    && !step.text
    && !step.textRegex
    && !step.placeholder
    && !step.placeholderRegex
    && !step.alt
    && !step.altRegex
    && !step.title
    && !step.titleRegex
    && !step.testid
    && !step.testidRegex
    && !step.ref
    && !step.has
    && !step.hasNot,
  );
}

function stepToDaemonStep(step: LocatorStep): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (step.css !== undefined) out.css = step.css;
  if (step.role !== undefined) out.role = step.role;
  if (step.name !== undefined) out.name = step.name;
  if (step.nameRegex !== undefined) out.nameRegex = step.nameRegex;
  if (step.label !== undefined) out.label = step.label;
  if (step.text !== undefined) out.text = step.text;
  if (step.textRegex !== undefined) out.textRegex = step.textRegex;
  if (step.placeholder !== undefined) out.placeholder = step.placeholder;
  if (step.alt !== undefined) out.alt = step.alt;
  if (step.title !== undefined) out.title = step.title;
  if (step.testid !== undefined) out.testid = step.testid;
  if (step.exact !== undefined) out.exact = step.exact;
  if (step.nth !== undefined) out.nth = step.nth;
  if (step.ref !== undefined) out.ref = step.ref;
  if (step.hasText !== undefined) out.hasText = step.hasText;
  if (step.hasNotText !== undefined) out.hasNotText = step.hasNotText;
  return out;
}

export function stepsToDaemonLocatorSpec(steps: readonly LocatorStep[]): DaemonLocatorSpec {
  if (steps.length === 1) {
    return stepToDaemonStep(steps[0]) as DaemonLocatorSpec;
  }
  return {
    chain: steps.map(stepToDaemonStep),
  };
}

function canStepsUseExtensionInteract(page: IPage, steps: readonly LocatorStep[]): boolean {
  const host = page as IPage & InternalLocatorHost;
  if (typeof host.locatorInteract !== 'function' || steps.length === 0) return false;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.has || s.hasNot) return false;
    if (
      s.level !== undefined
      || s.checked !== undefined
      || s.disabled !== undefined
      || s.expanded !== undefined
      || s.selected !== undefined
      || s.pressed !== undefined
    ) {
      return false;
    }
    if (
      s.labelRegex
      || s.placeholderRegex
      || s.altRegex
      || s.titleRegex
      || s.testidRegex
      || s.hasTextRegex
      || s.hasNotTextRegex
    ) {
      return false;
    }
    if ((s.caseSensitive === true && !s.exact) || (s.caseSensitive === false && s.exact === true)) {
      return false;
    }
    if (s.testid && s.exact === false) {
      // Extension checks `step.exact === false`, supported; keep allowed.
    }
    if (s.refSource === 'ax') return false;
    if (s.ref && host.hasInMemoryAxRef?.(s.ref)) return false;
    // Extension's buildSteps treats step 0 without a query field (e.g. filter-only step 0) differently
    if (
      i === 0
      && !s.css
      && !s.role
      && !s.name
      && !s.nameRegex
      && !s.label
      && !s.text
      && !s.textRegex
      && !s.testid
      && !s.placeholder
      && !s.alt
      && !s.title
      && !s.ref
    ) {
      return false;
    }
  }
  return true;
}

function unconfirmedLocatorAction(verb: string): CliError {
  return new CliError(
    'command_result_unknown',
    `The browser did not confirm the locator ${verb}.`,
    'Inspect the page before retrying.',
  );
}

function normalizeBridgeError(err: unknown): unknown {
  if (err instanceof TargetError || err instanceof CliError) return err;
  if (err instanceof BrowserCommandError && err.code) {
    if (err.code === 'native_input_hidden') {
      return new CliError(
        'COMMAND_EXEC',
        err.message || 'Native input requires a visible browser page; input was not dispatched.',
        err.hint ?? 'Select the target tab and restore/uncover its browser window, then retry.',
      );
    }
    if (TARGET_ERROR_CODES.has(err.code)) {
      return new TargetError({
        code: err.code as TargetErrorCode,
        message: err.message,
        hint: err.hint ?? 'Inspect the page with `opencli browser state` or adjust the locator.',
      });
    }
    return new CliError(err.code, err.message, err.hint);
  }
  return err;
}

/**
 * Shared in-page evaluation runtime supporting `LocatorStep[]` (including nested
 * `.filter({ has, hasNot })` and same-origin `FrameLocator` chains).
 */
const LOCATOR_STEP_RUNNER_JS = `
  ${REF_INDEX_JS}
  ${REF_FRAME_OFFSET_JS}
  ${LOCATOR_ENGINE_JS}

  function makeRefResolver(identity, axResolvedRefId) {
    return function resolveRefById(id) {
      if (axResolvedRefId && String(id) === String(axResolvedRefId) && window.__resolved && window.__resolved.isConnected !== false) {
        return window.__resolved;
      }
      const fp = identity[id];
      const el = liveElement(fp);
      if (el && (!fp || classifyMatch(fp, fingerprintOf(el)) !== 'mismatch')) return el;
      if (!fp?.element) {
        const tagged = queryCssDeep(document, '[data-opencli-ref="' + cssEscapeSafe(id) + '"], [data-ref="' + cssEscapeSafe(id) + '"]', false);
        if (tagged.length === 1) return tagged[0];
      }
      return null;
    };
  }

  function runStepsInScopes(steps, initialScopes, resolveRefFn, applyFinalNth = true) {
    let currentScopes = initialScopes;
    let lastRes = { matches: [], totalBeforeNth: 0 };
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const isLast = i === steps.length - 1;
      const baseStep = (step.has || step.hasNot)
        ? { ...step, nth: undefined }
        : step;
      const res = evaluateSingleStep(baseStep, currentScopes, {
        resolveRefFn,
        applyNth: (step.has || step.hasNot) ? false : (isLast ? applyFinalNth : true),
      });
      if (res.error) return res;
      let matches = res.matches || [];

      if (Array.isArray(step.has) && step.has.length > 0) {
        matches = matches.filter((candidate) => {
          const sub = runStepsInScopes(step.has, [candidate], resolveRefFn, true);
          return !sub.error && Array.isArray(sub.matches) && sub.matches.length > 0;
        });
      }
      if (Array.isArray(step.hasNot) && step.hasNot.length > 0) {
        matches = matches.filter((candidate) => {
          const sub = runStepsInScopes(step.hasNot, [candidate], resolveRefFn, true);
          return !sub.error && (!Array.isArray(sub.matches) || sub.matches.length === 0);
        });
      }

      let totalBeforeNth = (step.has || step.hasNot) ? matches.length : res.totalBeforeNth;
      let nthOutOfRange = res.nthOutOfRange || false;
      let requestedNth = res.requestedNth;
      if ((step.has || step.hasNot) && (isLast ? applyFinalNth : true) && step.nth !== undefined && step.nth !== null) {
        const idx = step.nth < 0 ? matches.length + step.nth : step.nth;
        if (idx < 0 || idx >= matches.length) {
          matches = [];
          nthOutOfRange = true;
          requestedNth = step.nth;
        } else {
          matches = [matches[idx]];
        }
      }

      lastRes = { matches, totalBeforeNth, nthOutOfRange, requestedNth };
      currentScopes = matches;
      if (currentScopes.length === 0) break;
    }
    return lastRes;
  }

  function resolveSameOriginFrameScopes(frameSelectorChains, resolveRefFn) {
    let docScope = document;
    const frameElements = [];
    for (let f = 0; f < frameSelectorChains.length; f++) {
      const chainSteps = frameSelectorChains[f];
      const res = runStepsInScopes(chainSteps, [docScope], resolveRefFn, true);
      if (res.error) return { error: res.error };
      const matches = res.matches || [];
      const chosen = matches.length > 1 ? disambiguateVisibleFirst(matches) : matches;
      if (chosen.length === 0) {
        return { notFound: true };
      }
      if (chosen.length > 1) {
        return {
          error: {
            code: 'selector_ambiguous',
            message: 'frameLocator matched ' + chosen.length + ' frame elements; disambiguate the frame selector.',
            hint: 'Use a more specific iframe selector or .nth(n).',
          },
        };
      }
      const frameEl = chosen[0];
      const tag = frameEl.tagName ? frameEl.tagName.toLowerCase() : '';
      if (tag !== 'iframe' && tag !== 'frame') {
        return {
          error: {
            code: 'invalid_selector',
            message: 'frameLocator target <' + tag + '> is not an <iframe> or <frame>.',
            hint: 'Target an <iframe> element with frameLocator.',
          },
        };
      }
      let contentDoc = null;
      try { contentDoc = frameEl.contentDocument; } catch (_) { contentDoc = null; }
      if (!contentDoc) {
        // Compute cross-origin ordinal among blocked iframes in current docScope
        let crossIdx = -1;
        if (f === 0) {
          const allIframes = queryCssDeep(document, 'iframe', false);
          let blockedOrdinal = 0;
          for (const candidate of allIframes) {
            let cDoc = null;
            try { cDoc = candidate.contentDocument; } catch (_) { cDoc = null; }
            if (!cDoc) {
              if (candidate === frameEl) {
                crossIdx = blockedOrdinal;
                break;
              }
              blockedOrdinal++;
            }
          }
        }
        return {
          crossOrigin: true,
          crossOriginIndex: crossIdx,
          src: frameEl.getAttribute('src') || frameEl.src || '',
          name: frameEl.getAttribute('name') || frameEl.name || '',
        };
      }
      frameElements.push(frameEl);
      docScope = contentDoc;
    }
    return { docScope, frameElements };
  }
`;

export function buildLocatorWaitAndResolveJs(
  steps: readonly LocatorStep[],
  frameSelectorChains: ReadonlyArray<readonly LocatorStep[]>,
  opts: {
    timeoutMs: number;
    state: LocatorWaitState;
    requireUnique: boolean;
    requireEnabled?: boolean;
    scrollIntoView?: boolean;
  },
): string {
  const isCssLike = isCssOnlySteps(steps);
  return `
    (async () => {
      const STEPS = ${JSON.stringify(steps)};
      const FRAME_CHAINS = ${JSON.stringify(frameSelectorChains)};
      const TIMEOUT_MS = ${JSON.stringify(opts.timeoutMs)};
      const WAIT_STATE = ${JSON.stringify(opts.state)};
      const REQUIRE_UNIQUE = ${JSON.stringify(opts.requireUnique)};
      const REQUIRE_ENABLED = ${JSON.stringify(opts.requireEnabled === true)};
      const SCROLL_INTO_VIEW = ${JSON.stringify(opts.scrollIntoView === true)};
      const IS_CSS_LIKE = ${JSON.stringify(isCssLike)};

      ${LOCATOR_STEP_RUNNER_JS}

      const deadline = Date.now() + TIMEOUT_MS;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const pollMs = Math.min(50, Math.max(10, Math.floor(TIMEOUT_MS / 4) || 10));

      function isNodeDisabledOrInert(el) {
        if (!el || el.nodeType !== 1) return true;
        if (isInertBehindModal(el)) return true;
        let cur = el;
        let guard = 0;
        while (cur && cur.nodeType === 1 && guard++ < 128) {
          try { if (cur.matches && cur.matches(':disabled')) return true; } catch (_) {}
          if (cur.getAttribute && (cur.getAttribute('aria-disabled') === 'true' || cur.hasAttribute('inert'))) return true;
          cur = parentOrShadowHost(cur);
        }
        return false;
      }

      function hasExplicitFinalNth() {
        const last = STEPS[STEPS.length - 1];
        return last && last.nth !== undefined && last.nth !== null;
      }

      let lastRawCount = 0;
      let lastNthOutOfRange = false;
      let lastRequestedNth = null;

      while (true) {
        const identity = (window.__opencli_ref_identity = window.__opencli_ref_identity || {});
        const refs = liveRefs(identity);
        const resolveRefFn = makeRefResolver(identity);

        let rootScope = document;
        let frameChain = [];
        if (FRAME_CHAINS.length > 0) {
          const frameRes = resolveSameOriginFrameScopes(FRAME_CHAINS, resolveRefFn);
          if (frameRes.error) return { ok: false, ...frameRes.error };
          if (frameRes.crossOrigin) {
            return {
              ok: false,
              crossOrigin: true,
              crossOriginIndex: frameRes.crossOriginIndex,
              src: frameRes.src,
              name: frameRes.name,
            };
          }
          if (frameRes.notFound) {
            if (WAIT_STATE === 'detached' || WAIT_STATE === 'hidden') {
              return { ok: true, state: WAIT_STATE, matches_n: 0, match_level: 'exact' };
            }
            if (Date.now() >= deadline) {
              return {
                ok: false,
                code: 'locator_timeout',
                message: 'Timed out after ' + TIMEOUT_MS + 'ms waiting for frameLocator iframe to appear',
                hint: 'Check the iframe selector or run opencli browser frames.',
              };
            }
            await sleep(pollMs);
            continue;
          }
          rootScope = frameRes.docScope;
          frameChain = frameRes.frameElements;
        }

        const explicitFinalNth = hasExplicitFinalNth();
        // When waiting for 'visible' without explicit nth, defer final nth so visible-first
        // disambiguation runs across all matches before uniqueness checks.
        const evaluated = runStepsInScopes(STEPS, [rootScope], resolveRefFn, true);
        if (evaluated.error) {
          return {
            ok: false,
            code: evaluated.error.code || 'invalid_selector',
            message: evaluated.error.message || 'Invalid locator',
            hint: evaluated.error.hint || 'Check the selector syntax.',
          };
        }

        const rawMatches = evaluated.matches || [];
        lastRawCount = evaluated.totalBeforeNth ?? rawMatches.length;
        lastNthOutOfRange = Boolean(evaluated.nthOutOfRange);
        lastRequestedNth = evaluated.requestedNth ?? null;

        if (WAIT_STATE === 'detached') {
          if (rawMatches.length === 0) {
            return { ok: true, state: 'detached', matches_n: 0, match_level: 'exact' };
          }
        } else if (WAIT_STATE === 'hidden') {
          if (rawMatches.length === 0 || rawMatches.every((el) => !isLocatorVisible(el, true))) {
            return { ok: true, state: 'hidden', matches_n: rawMatches.length, match_level: 'exact' };
          }
        } else if (WAIT_STATE === 'attached') {
          if (REQUIRE_UNIQUE && !explicitFinalNth && rawMatches.length > 1) {
            const disambiguated = disambiguateVisibleFirst(rawMatches);
            if (disambiguated.length > 1) {
              const candidates = formatAmbiguousCandidates(disambiguated, (el) => refs.get(el));
              return {
                ok: false,
                code: IS_CSS_LIKE ? 'selector_ambiguous' : 'semantic_ambiguous',
                message: 'Locator matched ' + disambiguated.length + ' elements; strict mode requires a unique target.',
                hint: buildAmbiguousHint(candidates),
                candidates,
                matches_n: disambiguated.length,
              };
            }
            if (disambiguated.length === 1) {
              const el = disambiguated[0];
              if (!REQUIRE_ENABLED || !isNodeDisabledOrInert(el)) {
                const fullChain = frameChain.length > 0
                  ? frameChain
                  : liveFrameChain(el, refs.has(el) ? identity[refs.get(el)] : null);
                window.__resolved = el;
                window.__resolved_frames = fullChain;
                if (SCROLL_INTO_VIEW) {
                  try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' }); } catch (_) {}
                }
                const offset = frameOffsetOf(fullChain);
                const r = el.getBoundingClientRect();
                return {
                  ok: true,
                  state: 'attached',
                  matches_n: 1,
                  match_level: 'exact',
                  rect: { x: r.left + offset.x + r.width / 2, y: r.top + offset.y + r.height / 2, left: r.left + offset.x, top: r.top + offset.y, w: r.width, h: r.height },
                  tag: el.tagName.toLowerCase(),
                  role: implicitRole(el),
                  visible: isLocatorVisible(el, true),
                };
              }
            }
          } else if (rawMatches.length >= 1) {
            const el = rawMatches[0];
            if (!REQUIRE_ENABLED || !isNodeDisabledOrInert(el)) {
              const fullChain = frameChain.length > 0
                ? frameChain
                : liveFrameChain(el, refs.has(el) ? identity[refs.get(el)] : null);
              window.__resolved = el;
              window.__resolved_frames = fullChain;
              if (SCROLL_INTO_VIEW) {
                try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' }); } catch (_) {}
              }
              const offset = frameOffsetOf(fullChain);
              const r = el.getBoundingClientRect();
              return {
                ok: true,
                state: 'attached',
                matches_n: rawMatches.length,
                match_level: 'exact',
                rect: { x: r.left + offset.x + r.width / 2, y: r.top + offset.y + r.height / 2, left: r.left + offset.x, top: r.top + offset.y, w: r.width, h: r.height },
                tag: el.tagName.toLowerCase(),
                role: implicitRole(el),
                visible: isLocatorVisible(el, true),
              };
            }
          }
        } else {
          // WAIT_STATE === 'visible'
          const visibleMatches = rawMatches.filter((el) => isLocatorVisible(el, true));
          if (REQUIRE_UNIQUE && !explicitFinalNth && visibleMatches.length > 1) {
            const candidates = formatAmbiguousCandidates(visibleMatches, (el) => refs.get(el));
            return {
              ok: false,
              code: IS_CSS_LIKE ? 'selector_ambiguous' : 'semantic_ambiguous',
              message: 'Locator matched ' + visibleMatches.length + ' visible elements; strict mode requires a unique target.',
              hint: buildAmbiguousHint(candidates),
              candidates,
              matches_n: visibleMatches.length,
            };
          }
          if (visibleMatches.length >= 1) {
            const el = visibleMatches[0];
            if (!REQUIRE_ENABLED || !isNodeDisabledOrInert(el)) {
              if (SCROLL_INTO_VIEW) {
                try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' }); } catch (_) {}
              }
              const fullChain = frameChain.length > 0
                ? frameChain
                : liveFrameChain(el, refs.has(el) ? identity[refs.get(el)] : null);
              window.__resolved = el;
              window.__resolved_frames = fullChain;
              const offset = frameOffsetOf(fullChain);
              const r = el.getBoundingClientRect();
              return {
                ok: true,
                state: 'visible',
                matches_n: 1,
                match_level: 'exact',
                rect: { x: r.left + offset.x + r.width / 2, y: r.top + offset.y + r.height / 2, left: r.left + offset.x, top: r.top + offset.y, w: r.width, h: r.height },
                tag: el.tagName.toLowerCase(),
                role: implicitRole(el),
                visible: true,
              };
            }
          }
        }

        if (Date.now() >= deadline) {
          const nthNote = lastNthOutOfRange && lastRequestedNth !== null
            ? ' (nth=' + lastRequestedNth + ' out of range for ' + lastRawCount + ' matched elements)'
            : '';
          return {
            ok: false,
            code: 'locator_timeout',
            message: WAIT_STATE !== 'visible'
              ? 'Locator did not reach state "' + WAIT_STATE + '" within ' + TIMEOUT_MS + 'ms' + nthNote
              : (lastRawCount === 0
                ? 'Locator did not match a visible element within ' + TIMEOUT_MS + 'ms'
                : 'Locator matched ' + lastRawCount + ' element(s) that stayed hidden or disabled for ' + TIMEOUT_MS + 'ms' + nthNote),
            hint: 'Run opencli browser state to inspect current elements, or increase { timeout }.',
            matches_n: lastRawCount,
          };
        }
        await sleep(pollMs);
      }
    })()
  `;
}

function buildLocatorInstantQueryJs(
  steps: readonly LocatorStep[],
  frameSelectorChains: ReadonlyArray<readonly LocatorStep[]>,
  mode: 'count' | 'allTextContents' | 'allInnerTexts' | 'isVisible',
  axResolvedRefId?: string,
): string {
  const isCssLike = isCssOnlySteps(steps);
  return `
    (() => {
      const STEPS = ${JSON.stringify(steps)};
      const FRAME_CHAINS = ${JSON.stringify(frameSelectorChains)};
      const MODE = ${JSON.stringify(mode)};
      const IS_CSS_LIKE = ${JSON.stringify(isCssLike)};
      const AX_RESOLVED_REF_ID = ${JSON.stringify(axResolvedRefId ?? null)};

      ${LOCATOR_STEP_RUNNER_JS}

      const identity = (window.__opencli_ref_identity = window.__opencli_ref_identity || {});
      const refs = liveRefs(identity);
      const resolveRefFn = makeRefResolver(identity, AX_RESOLVED_REF_ID);

      let rootScope = document;
      if (FRAME_CHAINS.length > 0) {
        const frameRes = resolveSameOriginFrameScopes(FRAME_CHAINS, resolveRefFn);
        if (frameRes.error) return { ok: false, ...frameRes.error };
        if (frameRes.crossOrigin) {
          return {
            ok: false,
            crossOrigin: true,
            crossOriginIndex: frameRes.crossOriginIndex,
            src: frameRes.src,
            name: frameRes.name,
          };
        }
        if (frameRes.notFound) {
          if (MODE === 'count') return { ok: true, value: 0 };
          if (MODE === 'isVisible') return { ok: true, value: false };
          return { ok: true, value: [] };
        }
        rootScope = frameRes.docScope;
      }

      const evaluated = runStepsInScopes(STEPS, [rootScope], resolveRefFn, true);
      if (evaluated.error) {
        return {
          ok: false,
          code: evaluated.error.code || 'invalid_selector',
          message: evaluated.error.message || 'Invalid locator',
          hint: evaluated.error.hint || 'Check the selector syntax.',
        };
      }

      const matches = evaluated.matches || [];
      if (MODE === 'count') {
        return { ok: true, value: matches.length };
      }
      if (MODE === 'allTextContents') {
        return { ok: true, value: matches.map((el) => el.textContent ?? '') };
      }
      if (MODE === 'allInnerTexts') {
        return {
          ok: true,
          value: matches.map((el) => (typeof el.innerText === 'string' ? el.innerText : renderedText(el))),
        };
      }
      // MODE === 'isVisible'
      if (matches.length === 0) return { ok: true, value: false };
      const last = STEPS[STEPS.length - 1];
      const explicitNth = last && last.nth !== undefined && last.nth !== null;
      if (!explicitNth && matches.length > 1) {
        const visibleMatches = matches.filter((el) => isLocatorVisible(el, true));
        if (visibleMatches.length > 1) {
          const candidates = formatAmbiguousCandidates(visibleMatches, (el) => refs.get(el));
          return {
            ok: false,
            code: IS_CSS_LIKE ? 'selector_ambiguous' : 'semantic_ambiguous',
            message: 'Locator matched ' + visibleMatches.length + ' visible elements; strict mode requires a unique target.',
            hint: buildAmbiguousHint(candidates),
            candidates,
            matches_n: visibleMatches.length,
          };
        }
        return { ok: true, value: visibleMatches.length === 1 };
      }
      return { ok: true, value: isLocatorVisible(matches[0], true) };
    })()
  `;
}

function normalizeSelectSpecs(values: SelectOptionValues): SelectOptionItem[] {
  const rawList = Array.isArray(values) ? values : [values];
  return rawList.map((entry) => {
    if (typeof entry === 'string') {
      return { value: entry, label: entry };
    }
    if (entry && typeof entry === 'object') {
      const hasAny = entry.value !== undefined || entry.label !== undefined || entry.index !== undefined;
      if (!hasAny) {
        throw new ArgumentError('selectOption item object must specify value, label, or index.');
      }
      return entry;
    }
    throw new ArgumentError(`Invalid selectOption value: ${String(entry)}`);
  });
}

function canSelectSpecsUseExtensionInteract(values: SelectOptionValues): string[] | null {
  const rawList = Array.isArray(values) ? values : [values];
  const out: string[] = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      out.push(item);
    } else if (item && typeof item === 'object' && item.index === undefined) {
      if (item.value !== undefined && item.label === undefined) out.push(String(item.value));
      else if (item.label !== undefined && item.value === undefined) out.push(String(item.label));
      else return null;
    } else {
      return null;
    }
  }
  return out;
}

function buildSelectOptionOnResolvedJs(specs: SelectOptionItem[]): string {
  return `
    (() => {
      const SPECS = ${JSON.stringify(specs)};
      const el = window.__resolved;
      if (!el || !el.isConnected) {
        return { ok: false, code: 'locator_timeout', message: 'Select element is detached.' };
      }
      if (!el.tagName || el.tagName.toLowerCase() !== 'select') {
        return {
          ok: false,
          code: 'not_selectable',
          message: 'Target <' + (el.tagName ? el.tagName.toLowerCase() : 'element') + '> is not a <select> element.',
          hint: 'For custom ARIA combobox/listbox controls, click the trigger then click the option by role="option".',
        };
      }
      if (el.disabled || (el.closest && el.closest(':disabled, [aria-disabled="true"], [inert]'))) {
        return {
          ok: false,
          code: 'not_selectable',
          message: 'Target <select> is disabled.',
        };
      }
      const options = Array.from(el.options || []);
      const doc = el.ownerDocument || document;
      const view = doc.defaultView || window;

      if (SPECS.length === 0) {
        if (el.multiple) {
          for (const opt of options) opt.selected = false;
          el.dispatchEvent(new view.Event('input', { bubbles: true }));
          el.dispatchEvent(new view.Event('change', { bubbles: true }));
          return { ok: true, values: [] };
        }
        return {
          ok: false,
          code: 'invalid_interaction',
          message: 'selectOption requires at least one option for a single <select>.',
        };
      }

      const matched = [];
      for (const spec of SPECS) {
        let found = null;
        if (typeof spec.index === 'number') {
          if (Number.isInteger(spec.index) && spec.index >= 0 && spec.index < options.length) {
            found = options[spec.index];
          }
        } else if (spec.value !== undefined && spec.label !== undefined && spec.value === spec.label) {
          const needle = String(spec.value);
          const trimmed = needle.trim();
          found = options.find((o) => o.value === needle)
            || options.find((o) => (o.label || '').trim() === trimmed || (o.text || '').trim() === trimmed);
        } else {
          found = options.find((o) => {
            if (spec.value !== undefined && o.value !== String(spec.value)) return false;
            if (spec.label !== undefined) {
              const t = String(spec.label).trim();
              if ((o.label || '').trim() !== t && (o.text || '').trim() !== t) return false;
            }
            return true;
          });
        }

        if (!found) {
          const available = options.slice(0, 10).map((o) => o.value + ' (' + (o.text || '').trim() + ')').join(', ');
          return {
            ok: false,
            code: 'option_not_found',
            message: 'Requested option ' + JSON.stringify(spec) + ' not found in <select>.',
            hint: available ? 'Available options: ' + available : 'The <select> has no <option> elements.',
          };
        }
        if (found.disabled) {
          return {
            ok: false,
            code: 'not_selectable',
            message: 'Requested option is disabled.',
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
        const proto = (view.HTMLSelectElement || HTMLSelectElement).prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, targetOpt.value);
        else el.value = targetOpt.value;
        targetOpt.selected = true;
      }
      el.dispatchEvent(new view.Event('input', { bubbles: true }));
      el.dispatchEvent(new view.Event('change', { bubbles: true }));
      return {
        ok: true,
        values: matched.map((o) => o.value),
      };
    })()
  `;
}

export class FrameLocator {
  constructor(
    public readonly page: IPage,
    public readonly frameSegments: readonly FrameScopeSegment[],
  ) {}

  frameLocator(selectorOrIndex: string | number): FrameLocator {
    return new FrameLocator(this.page, [...this.frameSegments, parseFrameSegment(selectorOrIndex)]);
  }

  locator(selector: string, opts?: LocatorFilterOptions): Locator {
    const loc = new Locator(this.page, parseSelectorToSteps(selector), this.frameSegments);
    return opts ? loc.filter(opts) : loc;
  }

  getByRole(role: string, opts?: LocatorByRoleOptions): Locator {
    return new Locator(this.page, [buildRoleStep(role, opts)], this.frameSegments);
  }

  getByText(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [buildTextFieldStep('text', text, opts)], this.frameSegments);
  }

  getByLabel(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [buildTextFieldStep('label', text, opts)], this.frameSegments);
  }

  getByPlaceholder(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [buildTextFieldStep('placeholder', text, opts)], this.frameSegments);
  }

  getByAltText(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [buildTextFieldStep('alt', text, opts)], this.frameSegments);
  }

  getByTitle(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [buildTextFieldStep('title', text, opts)], this.frameSegments);
  }

  getByTestId(testId: string | RegExp): Locator {
    return new Locator(this.page, [buildTestIdStep(testId)], this.frameSegments);
  }

  getByRef(ref: string | number): Locator {
    return new Locator(this.page, [buildRefStep(ref)], this.frameSegments);
  }
}

export function parseFrameSegment(selectorOrIndex: string | number): FrameScopeSegment {
  if (typeof selectorOrIndex === 'number') {
    if (!Number.isInteger(selectorOrIndex) || selectorOrIndex < 0) {
      throw new ArgumentError(`frameLocator numeric index must be a non-negative integer, got ${selectorOrIndex}.`);
    }
    return { kind: 'index', frameIndex: selectorOrIndex };
  }
  return { kind: 'selector', steps: parseSelectorToSteps(selectorOrIndex) };
}

export class Locator {
  constructor(
    public readonly page: IPage,
    public readonly steps: readonly LocatorStep[],
    public readonly frameSegments: readonly FrameScopeSegment[] = [],
  ) {}

  // ── Static factory helpers for `BasePage` ──

  static fromSelector(page: IPage, selector: string, opts?: LocatorFilterOptions): Locator {
    const loc = new Locator(page, parseSelectorToSteps(selector));
    return opts ? loc.filter(opts) : loc;
  }

  static fromRole(page: IPage, role: string, opts?: LocatorByRoleOptions): Locator {
    return new Locator(page, [buildRoleStep(role, opts)]);
  }

  static fromText(page: IPage, text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(page, [buildTextFieldStep('text', text, opts)]);
  }

  static fromLabel(page: IPage, text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(page, [buildTextFieldStep('label', text, opts)]);
  }

  static fromPlaceholder(page: IPage, text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(page, [buildTextFieldStep('placeholder', text, opts)]);
  }

  static fromAltText(page: IPage, text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(page, [buildTextFieldStep('alt', text, opts)]);
  }

  static fromTitle(page: IPage, text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(page, [buildTextFieldStep('title', text, opts)]);
  }

  static fromTestId(page: IPage, testId: string | RegExp): Locator {
    return new Locator(page, [buildTestIdStep(testId)]);
  }

  static fromRef(page: IPage, ref: string | number): Locator {
    return new Locator(page, [buildRefStep(ref)]);
  }

  // ── Chainable Sub-Locators ──

  locator(selector: string, opts?: LocatorFilterOptions): Locator {
    const childSteps = parseSelectorToSteps(selector);
    const next = new Locator(this.page, [...this.steps, ...childSteps], this.frameSegments);
    return opts ? next.filter(opts) : next;
  }

  getByRole(role: string, opts?: LocatorByRoleOptions): Locator {
    return new Locator(this.page, [...this.steps, buildRoleStep(role, opts)], this.frameSegments);
  }

  getByText(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [...this.steps, buildTextFieldStep('text', text, opts)], this.frameSegments);
  }

  getByLabel(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [...this.steps, buildTextFieldStep('label', text, opts)], this.frameSegments);
  }

  getByPlaceholder(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [...this.steps, buildTextFieldStep('placeholder', text, opts)], this.frameSegments);
  }

  getByAltText(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [...this.steps, buildTextFieldStep('alt', text, opts)], this.frameSegments);
  }

  getByTitle(text: string | RegExp, opts?: LocatorTextOptions): Locator {
    return new Locator(this.page, [...this.steps, buildTextFieldStep('title', text, opts)], this.frameSegments);
  }

  getByTestId(testId: string | RegExp): Locator {
    return new Locator(this.page, [...this.steps, buildTestIdStep(testId)], this.frameSegments);
  }

  getByRef(ref: string | number): Locator {
    return new Locator(this.page, [...this.steps, buildRefStep(ref)], this.frameSegments);
  }

  filter(opts: LocatorFilterOptions): Locator {
    if (!opts) return this;
    const filterStep: LocatorStep = {};
    if (opts.hasText !== undefined) {
      if (opts.hasText instanceof RegExp) filterStep.hasTextRegex = serializeRegex(opts.hasText);
      else filterStep.hasText = String(opts.hasText);
    }
    if (opts.hasNotText !== undefined) {
      if (opts.hasNotText instanceof RegExp) filterStep.hasNotTextRegex = serializeRegex(opts.hasNotText);
      else filterStep.hasNotText = String(opts.hasNotText);
    }
    if (opts.has) filterStep.has = [...opts.has.steps];
    if (opts.hasNot) filterStep.hasNot = [...opts.hasNot.steps];

    if (Object.keys(filterStep).length === 0) return this;

    // Merge clean string/regex hasText/hasNotText onto the single un-indexed step when unambiguous
    if (
      this.steps.length === 1
      && this.steps[0].nth === undefined
      && !filterStep.has
      && !filterStep.hasNot
      && this.steps[0].hasText === undefined
      && this.steps[0].hasTextRegex === undefined
      && this.steps[0].hasNotText === undefined
      && this.steps[0].hasNotTextRegex === undefined
    ) {
      return new Locator(this.page, [{ ...this.steps[0], ...filterStep }], this.frameSegments);
    }

    return new Locator(this.page, [...this.steps, filterStep], this.frameSegments);
  }

  nth(index: number): Locator {
    if (typeof index !== 'number' || !Number.isInteger(index)) {
      throw new ArgumentError(`Locator.nth(index) requires an integer index, got ${String(index)}.`);
    }
    if (this.steps.length > 0 && this.steps[this.steps.length - 1].nth === undefined) {
      const next = this.steps.slice(0, -1);
      next.push({ ...this.steps[this.steps.length - 1], nth: index });
      return new Locator(this.page, next, this.frameSegments);
    }
    return new Locator(this.page, [...this.steps, { nth: index }], this.frameSegments);
  }

  first(): Locator {
    return this.nth(0);
  }

  last(): Locator {
    return this.nth(-1);
  }

  // ── Internal Frame & Dispatch Helpers ──

  private _directFrameIndex(): number | undefined {
    if (this.frameSegments.length === 0) return undefined;
    if (this.frameSegments.length === 1 && this.frameSegments[0].kind === 'index') {
      return this.frameSegments[0].frameIndex;
    }
    return undefined;
  }

  private _frameSelectorChains(): ReadonlyArray<readonly LocatorStep[]> | null {
    if (this.frameSegments.length === 0) return [];
    if (this.frameSegments.every((seg) => seg.kind === 'selector')) {
      return this.frameSegments.map((seg) => (seg as { kind: 'selector'; steps: readonly LocatorStep[] }).steps);
    }
    return null;
  }

  private async _evalInContext<T = unknown>(js: string, frameIndex?: number, once = false): Promise<T> {
    if (frameIndex !== undefined) {
      if (typeof this.page.evaluateInFrame !== 'function') {
        throw new CliError(
          'COMMAND_EXEC',
          'Cross-origin frame evaluation is not supported by this page backend.',
          'Use Page or CDPPage with cross-origin iframe support.',
        );
      }
      return await this.page.evaluateInFrame<T>(js, frameIndex);
    }
    return once ? await evaluateOnce<T>(this.page, js) : await this.page.evaluate<T>(js);
  }

  private async _resolveCrossOriginFrameIndex(
    crossOriginIndex: number | undefined,
    src: string | undefined,
    name: string | undefined,
  ): Promise<number> {
    const frames = typeof this.page.frames === 'function' ? await this.page.frames() : [];
    if (typeof crossOriginIndex === 'number' && crossOriginIndex >= 0 && crossOriginIndex < frames.length) {
      return crossOriginIndex;
    }
    if (src) {
      const bySrc = frames.find((f) => f.url === src || f.url.endsWith(src));
      if (bySrc) return bySrc.index;
    }
    if (name) {
      const byName = frames.find((f) => f.name === name);
      if (byName) return byName.index;
    }
    throw new TargetError({
      code: 'selector_not_found',
      message: `Unable to match cross-origin frameLocator (${src || name || 'iframe'}) to an attached frame target.`,
      hint: 'Run `opencli browser frames` to inspect cross-origin frame indices and use `page.frameLocator(index)`.',
    });
  }

  private _singleRefId(): string | null {
    if (this.frameSegments.length === 0 && this.steps.length === 1) {
      const step = this.steps[0];
      if (
        step.ref
        && (step.nth === undefined || step.nth === null || step.nth === 0 || step.nth === -1)
        && !step.css
        && !step.role
        && !step.hasText
        && !step.hasTextRegex
        && !step.hasNotText
        && !step.hasNotTextRegex
        && !step.has
        && !step.hasNot
      ) {
        return step.ref;
      }
    }
    return null;
  }

  private async _tryExtensionInteract(
    op: LocatorInteractOp,
    payload: LocatorInteractPayload,
  ): Promise<{ handled: true; data: unknown } | { handled: false }> {
    const directFrameIdx = this._directFrameIndex();
    if (this.frameSegments.length > 0 && directFrameIdx === undefined) {
      return { handled: false };
    }
    if (!canStepsUseExtensionInteract(this.page, this.steps)) {
      return { handled: false };
    }
    const host = this.page as IPage & InternalLocatorHost;
    try {
      const res = await host.locatorInteract!(
        op,
        stepsToDaemonLocatorSpec(this.steps),
        {
          ...payload,
          ...(directFrameIdx !== undefined ? { frameIndex: directFrameIdx } : {}),
        },
      );
      return { handled: true, data: res.data };
    } catch (err) {
      if (isUnsupportedBrowserAction(err, 'interact')) {
        return { handled: false };
      }
      const refId = this._singleRefId();
      if (
        refId
        && err instanceof BrowserCommandError
        && err.code === 'not_found'
        && await host.hasOrLoadAxRef?.(refId)
      ) {
        return { handled: false };
      }
      throw normalizeBridgeError(err);
    }
  }

  /**
   * Wait for the locator in-page (or inside a cross-origin frame) and bind
   * `window.__resolved` on the target document.
   */
  private async _waitAndResolveInPage(opts: {
    timeoutMs: number;
    state: LocatorWaitState;
    requireUnique: boolean;
    requireEnabled?: boolean;
    scrollIntoView?: boolean;
  }): Promise<{
    frameIndex?: number;
    matches_n: number;
    match_level: TargetMatchLevel;
    rect?: { x: number; y: number; left: number; top: number; w: number; h: number };
    tag?: string;
    role?: string;
    visible?: boolean;
  }> {
    const host = this.page as IPage & InternalLocatorHost;
    const singleRef = this._singleRefId();
    const isExplicitAxRef = singleRef !== null && this.steps[0].refSource === 'ax';

    if (singleRef && (isExplicitAxRef || host.hasInMemoryAxRef?.(singleRef))) {
      const materialized = await host.materializeAxRefInPage?.(singleRef);
      if (materialized) {
        return { matches_n: materialized.matches_n, match_level: materialized.match_level };
      }
    }

    const directFrameIdx = this._directFrameIndex();
    const selectorChains = this._frameSelectorChains();
    if (this.frameSegments.length > 0 && directFrameIdx === undefined && selectorChains === null) {
      throw new ArgumentError('Mixing numeric frame indices with nested CSS frameLocators is not supported.');
    }

    let targetFrameIndex = directFrameIdx;
    let res = await this._evalInContext<Record<string, unknown>>(
      buildLocatorWaitAndResolveJs(this.steps, targetFrameIndex !== undefined ? [] : (selectorChains ?? []), opts),
      targetFrameIndex,
    );

    if (res && res.ok === false && res.crossOrigin === true && targetFrameIndex === undefined) {
      targetFrameIndex = await this._resolveCrossOriginFrameIndex(
        res.crossOriginIndex as number | undefined,
        res.src as string | undefined,
        res.name as string | undefined,
      );
      // After resolving a cross-origin CSS frameLocator to its numeric `frameIndex`, retry there.
      res = await this._evalInContext<Record<string, unknown>>(
        buildLocatorWaitAndResolveJs(this.steps, [], opts),
        targetFrameIndex,
      );
    }

    if (!res || res.ok !== true) {
      // Cross-process AX ref recovery when DOM identity has no matching ref
      if (singleRef && await host.hasOrLoadAxRef?.(singleRef)) {
        const materialized = await host.materializeAxRefInPage?.(singleRef);
        if (materialized) {
          return { matches_n: materialized.matches_n, match_level: materialized.match_level };
        }
      }
      const code = (typeof res?.code === 'string' && TARGET_ERROR_CODES.has(res.code)
        ? res.code
        : 'locator_timeout') as TargetErrorCode;
      throw new TargetError({
        code,
        message: typeof res?.message === 'string' ? res.message : 'Locator did not resolve',
        hint: typeof res?.hint === 'string' ? res.hint : 'Inspect the page with `opencli browser state`.',
        ...(Array.isArray(res?.candidates) ? { candidates: res.candidates as string[] } : {}),
        ...(typeof res?.matches_n === 'number' ? { matches_n: res.matches_n } : {}),
      });
    }

    return {
      frameIndex: targetFrameIndex,
      matches_n: typeof res.matches_n === 'number' ? res.matches_n : 1,
      match_level: (res.match_level as TargetMatchLevel) ?? 'exact',
      ...(res.rect ? { rect: res.rect as { x: number; y: number; left: number; top: number; w: number; h: number } } : {}),
      ...(typeof res.tag === 'string' ? { tag: res.tag } : {}),
      ...(typeof res.role === 'string' ? { role: res.role } : {}),
      ...(typeof res.visible === 'boolean' ? { visible: res.visible } : {}),
    };
  }

  private async _crossOriginFrameOffset(frameIndex: number | undefined): Promise<{ x: number; y: number }> {
    if (frameIndex === undefined || typeof this.page.cdp !== 'function' || typeof this.page.frames !== 'function') {
      return { x: 0, y: 0 };
    }
    try {
      const frames = await this.page.frames();
      const frame = frames[frameIndex];
      if (!frame?.frameId) return { x: 0, y: 0 };
      const owner = await this.page.cdp('DOM.getFrameOwner', { frameId: frame.frameId }) as { backendNodeId?: number } | null;
      if (typeof owner?.backendNodeId !== 'number') return { x: 0, y: 0 };
      const box = await this.page.cdp('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }) as { model?: { content?: number[] } } | null;
      const content = box?.model?.content;
      if (Array.isArray(content) && content.length >= 2 && Number.isFinite(content[0]) && Number.isFinite(content[1])) {
        return { x: content[0], y: content[1] };
      }
    } catch (err) {
      recoverProbe(err);
    }
    return { x: 0, y: 0 };
  }

  private async _clickResolved(frameIndex?: number, force = false): Promise<{
    click_method: 'cdp' | 'js';
    hit?: 'target' | 'ancestor' | 'other' | 'none';
    retargeted?: boolean;
  }> {
    const rect = await this._evalInContext<{
      x: number;
      y: number;
      w: number;
      h: number;
      visible: boolean;
      hit?: 'target' | 'ancestor' | 'other' | 'none';
      retargeted?: boolean;
    } | null>(boundingRectResolvedJs({ skipScroll: false, forClick: !force }), frameIndex);

    const frameOffset = await this._crossOriginFrameOffset(frameIndex);
    if (
      rect?.visible === true
      && (force || rect.hit === 'target' || rect.hit === 'ancestor')
      && typeof this.page.nativeClick === 'function'
    ) {
      const clickedNatively = await tryNativeInput(
        () => this.page.nativeClick!(rect.x + frameOffset.x, rect.y + frameOffset.y),
      );
      if (clickedNatively) {
        return { click_method: 'cdp', hit: rect.hit, retargeted: rect.retargeted };
      }
    }

    const receipt = await this._evalInContext<{ status?: string } | null>(
      clickResolvedJs({ skipScroll: true }),
      frameIndex,
      true,
    );
    if (receipt?.status !== 'clicked') {
      throw new CliError(
        'command_result_unknown',
        'The browser did not confirm the DOM click.',
        'Inspect the page before retrying.',
      );
    }
    return { click_method: 'js', hit: rect?.hit, retargeted: rect?.retargeted };
  }

  // ── Terminal Actions ──

  /** Internal helper returning full click receipt (also used by `CDPPage.locatorClick`). */
  async clickWithReceipt(opts?: LocatorActionOptions): Promise<{
    matches_n: number;
    match_level: TargetMatchLevel;
    click_method: 'cdp' | 'js' | 'ax';
  }> {
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    const host = this.page as IPage & InternalLocatorHost;
    const singleRef = this._singleRefId();

    if (singleRef && (this.steps[0].refSource === 'ax' || host.hasInMemoryAxRef?.(singleRef))) {
      const axClicked = await host.clickAxRefIfPresent?.(singleRef);
      if (axClicked) return axClicked;
    }

    if (!opts?.force) {
      const ext = await this._tryExtensionInteract('click', { timeoutMs });
      if (ext.handled) {
        const data = ext.data as {
          clicked?: unknown;
          matches_n?: unknown;
          match_level?: unknown;
          click_method?: unknown;
        } | null;
        if (
          data?.clicked !== true
          || data.matches_n !== 1
          || (data.match_level !== 'exact' && data.match_level !== 'stable' && data.match_level !== 'reidentified')
          || (data.click_method !== 'cdp' && data.click_method !== 'js' && data.click_method !== 'ax')
        ) {
          throw new CliError(
            'command_result_unknown',
            'The browser did not confirm the locator click.',
            'Inspect the page before retrying.',
          );
        }
        return {
          matches_n: 1,
          match_level: data.match_level,
          click_method: data.click_method,
        };
      }
    }

    // Cross-process AX ref click check before full DOM wait when ref is not in DOM
    if (singleRef && await host.hasOrLoadAxRef?.(singleRef)) {
      const axClicked = await host.clickAxRefIfPresent?.(singleRef);
      if (axClicked) return axClicked;
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: opts?.force ? 'attached' : 'visible',
      requireUnique: true,
      requireEnabled: !opts?.force,
      scrollIntoView: true,
    });
    const outcome = await this._clickResolved(resolved.frameIndex, opts?.force === true);
    return {
      matches_n: 1,
      match_level: resolved.match_level,
      click_method: outcome.click_method,
    };
  }

  async click(opts?: LocatorActionOptions): Promise<void> {
    await this.clickWithReceipt(opts);
  }

  async dblclick(opts?: LocatorActionOptions): Promise<void> {
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    if (!opts?.force) {
      const ext = await this._tryExtensionInteract('dblclick', { timeoutMs });
      if (ext.handled) {
        const data = ext.data as {
          clicked?: unknown;
          matches_n?: unknown;
          match_level?: unknown;
          click_method?: unknown;
        } | null;
        if (
          data?.clicked !== true
          || data.matches_n !== 1
          || (data.match_level !== 'exact' && data.match_level !== 'stable' && data.match_level !== 'reidentified')
          || (data.click_method !== 'cdp' && data.click_method !== 'js')
        ) {
          throw unconfirmedLocatorAction('double-click');
        }
        return;
      }
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: opts?.force ? 'attached' : 'visible',
      requireUnique: true,
      requireEnabled: !opts?.force,
      scrollIntoView: true,
    });
    const rect = await this._evalInContext<{ x: number; y: number; visible: boolean } | null>(
      boundingRectResolvedJs({ skipScroll: true }),
      resolved.frameIndex,
    );
    const frameOffset = await this._crossOriginFrameOffset(resolved.frameIndex);
    if (rect?.visible === true && this.page.mouse) {
      try {
        await this.page.mouse.dblclick(rect.x + frameOffset.x, rect.y + frameOffset.y);
        return;
      } catch (err) {
        if (!isUnsupportedBrowserAction(err, 'cdp')) throw err;
      }
    }

    await this._evalInContext(
      `(() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved element');
        const rect = el.getBoundingClientRect();
        const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        el.dispatchEvent(new view.MouseEvent('dblclick', {
          bubbles: true,
          cancelable: true,
          view,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.top + rect.height / 2),
          button: 0,
          detail: 2,
        }));
      })()`,
      resolved.frameIndex,
      true,
    );
  }

  async hover(opts?: LocatorActionOptions): Promise<void> {
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    if (!opts?.force) {
      const ext = await this._tryExtensionInteract('hover', { timeoutMs });
      if (ext.handled) {
        const data = ext.data as { hovered?: unknown; matches_n?: unknown } | null;
        if (data?.hovered !== true || data.matches_n !== 1) {
          throw unconfirmedLocatorAction('hover');
        }
        return;
      }
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: opts?.force ? 'attached' : 'visible',
      requireUnique: true,
      scrollIntoView: true,
    });
    const rect = await this._evalInContext<{ x: number; y: number; visible: boolean } | null>(
      boundingRectResolvedJs({ skipScroll: true }),
      resolved.frameIndex,
    );
    const frameOffset = await this._crossOriginFrameOffset(resolved.frameIndex);
    if (rect?.visible === true && this.page.mouse) {
      try {
        await this.page.mouse.move(rect.x + frameOffset.x, rect.y + frameOffset.y);
        return;
      } catch (err) {
        if (!isUnsupportedBrowserAction(err, 'cdp')) throw err;
      }
    }

    await this._evalInContext(
      `(() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved element');
        const rect = el.getBoundingClientRect();
        const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const init = {
          bubbles: true,
          cancelable: true,
          view,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.top + rect.height / 2),
        };
        try { el.dispatchEvent(new view.PointerEvent('pointerover', init)); } catch (_) {}
        try { el.dispatchEvent(new view.PointerEvent('pointermove', init)); } catch (_) {}
        el.dispatchEvent(new view.MouseEvent('mouseover', init));
        el.dispatchEvent(new view.MouseEvent('mousemove', init));
      })()`,
      resolved.frameIndex,
      true,
    );
  }

  async focus(opts?: LocatorActionOptions): Promise<void> {
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    const ext = await this._tryExtensionInteract('focus', { timeoutMs });
    if (ext.handled) {
      const data = ext.data as { focused?: unknown; matches_n?: unknown } | null;
      if (data?.focused !== true || data.matches_n !== 1) {
        throw unconfirmedLocatorAction('focus');
      }
      return;
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: 'attached',
      requireUnique: true,
    });
    const ok = await this._evalInContext<{ ok?: boolean } | null>(
      `(() => {
        const el = window.__resolved;
        if (!el || !el.isConnected || typeof el.focus !== 'function') return { ok: false };
        try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
        return { ok: true };
      })()`,
      resolved.frameIndex,
      true,
    );
    if (!ok?.ok) {
      throw new CliError('not_focusable', 'Target element is detached or does not support focus.');
    }
  }

  async fill(value: string, opts?: LocatorActionOptions): Promise<void> {
    if (typeof value !== 'string') {
      throw new ArgumentError(`Locator.fill(value) requires a string value, got ${typeof value}.`);
    }
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    if (!opts?.force) {
      const ext = await this._tryExtensionInteract('fill', { value, timeoutMs });
      if (ext.handled) {
        const data = ext.data as { filled?: unknown; matches_n?: unknown } | null;
        if (data?.filled !== true || data.matches_n !== 1) {
          throw unconfirmedLocatorAction('fill');
        }
        return;
      }
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: opts?.force ? 'attached' : 'visible',
      requireUnique: true,
      requireEnabled: !opts?.force,
      scrollIntoView: true,
    });

    const prep = await this._evalInContext<{ ok?: boolean } | null>(
      prepareNativeTypeResolvedJs({ skipScroll: true, skipFocus: false, clear: true }),
      resolved.frameIndex,
      true,
    );
    if (prep?.ok !== true) {
      throw new TargetError({
        code: 'not_editable',
        message: 'Target element is not a fillable input, textarea, or contenteditable element (or is disabled/readonly).',
        hint: 'Use `opencli browser state` to pick an editable target, or use `.press()` for keyboard shortcuts.',
      });
    }

    let usedNative = false;
    if (resolved.frameIndex === undefined) {
      if (value === '') {
        // prepareNativeTypeResolvedJs({ clear: true }) already cleared the field; verify below.
        usedNative = true;
      } else if (typeof this.page.nativeType === 'function') {
        usedNative = await tryNativeInput(() => this.page.nativeType!(value));
      } else if (typeof this.page.insertText === 'function') {
        usedNative = await tryNativeInput(() => this.page.insertText!(value), 'insert-text');
      }
    }

    if (!usedNative) {
      await this._evalInContext(typeResolvedJs(value), resolved.frameIndex, true);
    }

    const verification = await this._evalInContext<FillResolvedResult | null>(
      verifyFilledResolvedJs(value),
      resolved.frameIndex,
    );
    if (
      usedNative
      && verification?.ok === false
      && 'actual' in verification
      && ((value !== '' && verification.actual === '') || (value === '' && verification.actual !== ''))
    ) {
      await this._evalInContext(typeResolvedJs(value), resolved.frameIndex, true);
    }
  }

  async clear(opts?: LocatorActionOptions): Promise<void> {
    await this.fill('', opts);
  }

  async press(key: string, opts?: LocatorActionOptions): Promise<void> {
    if (typeof key !== 'string' || !key) {
      throw new ArgumentError('Locator.press(key) requires a non-empty key string.');
    }
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    const ext = await this._tryExtensionInteract('press', { key, timeoutMs });
    if (ext.handled) {
      const data = ext.data as { pressed?: unknown } | null;
      if (data?.pressed !== true) {
        throw unconfirmedLocatorAction('key press');
      }
      return;
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: 'visible',
      requireUnique: true,
      scrollIntoView: true,
    });
    await this._evalInContext(
      `(() => {
        const el = window.__resolved;
        if (el && typeof el.focus === 'function') {
          try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
        }
      })()`,
      resolved.frameIndex,
      true,
    );
    if (resolved.frameIndex === undefined) {
      await this.page.pressKey(key);
    } else {
      const receipt = await this._evalInContext(pressKeyJs(key), resolved.frameIndex, true);
      if (receipt !== 'pressed') {
        throw new CliError('command_result_unknown', 'The browser did not confirm the key press.');
      }
    }
  }

  async pressSequentially(text: string, opts?: LocatorTypeOptions): Promise<void> {
    if (typeof text !== 'string') {
      throw new ArgumentError(`Locator.pressSequentially(text) requires a string, got ${typeof text}.`);
    }
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    const delayMs = opts?.delay && opts.delay > 0 ? Math.round(opts.delay) : undefined;
    const ext = await this._tryExtensionInteract('type', {
      value: text,
      ...(delayMs !== undefined ? { delayMs } : {}),
      timeoutMs,
    });
    if (ext.handled) {
      const data = ext.data as { typed?: unknown; matches_n?: unknown } | null;
      if (data?.typed !== true || data.matches_n !== 1) {
        throw unconfirmedLocatorAction('type');
      }
      return;
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: 'visible',
      requireUnique: true,
      requireEnabled: true,
      scrollIntoView: true,
    });
    await this._evalInContext(
      `(() => {
        const el = window.__resolved;
        if (el && typeof el.focus === 'function') {
          try { el.focus({ preventScroll: true }); } catch (_) { try { el.focus(); } catch (_) {} }
        }
      })()`,
      resolved.frameIndex,
      true,
    );

    if (text === '') return;

    if (resolved.frameIndex === undefined && this.page.keyboard) {
      await this.page.keyboard.type(text, delayMs !== undefined ? { delay: delayMs } : undefined);
      return;
    }

    if (delayMs && delayMs > 0 && resolved.frameIndex === undefined && typeof this.page.nativeType === 'function') {
      for (const ch of [...text]) {
        await this.page.nativeType(ch);
        await new Promise((r) => setTimeout(r, delayMs));
      }
      return;
    }

    if (resolved.frameIndex === undefined) {
      if (typeof this.page.nativeType === 'function' && await tryNativeInput(() => this.page.nativeType!(text))) {
        return;
      }
      if (typeof this.page.insertText === 'function' && await tryNativeInput(() => this.page.insertText!(text), 'insert-text')) {
        return;
      }
    }

    const chars = delayMs && delayMs > 0 ? [...text] : [text];
    for (let i = 0; i < chars.length; i++) {
      const chunk = chars[i];
      await this._evalInContext(
        `(() => {
          const TXT = ${JSON.stringify(chunk)};
          const el = window.__resolved;
          if (!el) throw new Error('No resolved element');
          const doc = el.ownerDocument || document;
          const view = doc.defaultView || window;
          const tag = el.tagName ? el.tagName.toLowerCase() : '';
          const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
          if (el.isContentEditable || (ceAttr !== null && ceAttr.toLowerCase() !== 'false')) {
            el.textContent = String(el.textContent || '') + TXT;
            el.dispatchEvent(new view.Event('input', { bubbles: true }));
            return;
          }
          if (tag === 'input' || tag === 'textarea') {
            const cur = String(el.value ?? '');
            let start = cur.length;
            let end = cur.length;
            try {
              if (typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
                start = el.selectionStart;
                end = el.selectionEnd;
              }
            } catch (_) {}
            const next = cur.slice(0, start) + TXT + cur.slice(end);
            const proto = tag === 'textarea'
              ? (view.HTMLTextAreaElement || HTMLTextAreaElement).prototype
              : (view.HTMLInputElement || HTMLInputElement).prototype;
            const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (nativeSetter) nativeSetter.call(el, next);
            else el.value = next;
            try {
              if (typeof el.setSelectionRange === 'function') {
                const caret = start + TXT.length;
                el.setSelectionRange(caret, caret);
              }
            } catch (_) {}
            el.dispatchEvent(new view.Event('input', { bubbles: true }));
            el.dispatchEvent(new view.Event('change', { bubbles: true }));
          }
        })()`,
        resolved.frameIndex,
        true,
      );
      if (delayMs && delayMs > 0 && i < chars.length - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  async type(text: string, opts?: LocatorTypeOptions): Promise<void> {
    await this.pressSequentially(text, opts);
  }

  async check(opts?: LocatorActionOptions): Promise<void> {
    await this.setChecked(true, opts);
  }

  async uncheck(opts?: LocatorActionOptions): Promise<void> {
    await this.setChecked(false, opts);
  }

  async setChecked(checked: boolean, opts?: LocatorActionOptions): Promise<void> {
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    if (!opts?.force) {
      const ext = await this._tryExtensionInteract(checked ? 'check' : 'uncheck', { timeoutMs });
      if (ext.handled) {
        const data = ext.data as { checked?: unknown; matches_n?: unknown } | null;
        if (data?.checked !== checked || data.matches_n !== 1) {
          throw unconfirmedLocatorAction(checked ? 'check' : 'uncheck');
        }
        return;
      }
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: opts?.force ? 'attached' : 'visible',
      requireUnique: true,
      requireEnabled: !opts?.force,
      scrollIntoView: true,
    });

    const readStateJs = `(() => {
      let el = window.__resolved;
      if (!el || el.nodeType !== 1) return { ok: false, reason: 'not_checkable' };
      let tag = el.tagName.toLowerCase();
      if (tag === 'label') {
        const ctrl = el.control || el.querySelector('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="switch"], [role="radio"]');
        if (ctrl) { el = ctrl; tag = el.tagName.toLowerCase(); }
      }
      const role = (el.getAttribute('role') || '').toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
        return { ok: true, checked: !!el.checked, disabled: !!el.disabled, kind: type };
      }
      if (role === 'checkbox' || role === 'switch' || role === 'menuitemcheckbox' || role === 'radio' || role === 'menuitemradio') {
        const aria = (el.getAttribute('aria-checked') || '').toLowerCase();
        return {
          ok: true,
          checked: aria === 'true' || aria === 'mixed',
          disabled: el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'),
          kind: role,
        };
      }
      return { ok: false, reason: 'not_checkable' };
    })()`;

    const before = await this._evalInContext<{
      ok?: boolean;
      checked?: boolean;
      disabled?: boolean;
      kind?: string;
    } | null>(readStateJs, resolved.frameIndex);

    if (before?.ok !== true) {
      throw new TargetError({
        code: 'not_checkable',
        message: 'Target is not a checkbox, radio, switch, or aria-checked control.',
        hint: 'Pick an input[type=checkbox], input[type=radio], or role=checkbox/switch target.',
      });
    }
    if (before.disabled) {
      throw new TargetError({
        code: 'not_checkable',
        message: `Target is disabled and cannot be ${checked ? 'checked' : 'unchecked'}.`,
        hint: 'Pick an enabled control.',
      });
    }
    if ((before.kind === 'radio' || before.kind === 'menuitemradio') && !checked) {
      throw new TargetError({
        code: 'not_checkable',
        message: 'Radio buttons cannot be unchecked directly.',
        hint: 'Check another radio option in the same group instead.',
      });
    }
    if (before.checked === checked) return;

    await this._clickResolved(resolved.frameIndex, opts?.force === true);
    const after = await this._evalInContext<{ ok?: boolean; checked?: boolean } | null>(
      readStateJs,
      resolved.frameIndex,
    );
    if (after?.ok !== true || after.checked !== checked) {
      throw new TargetError({
        code: 'not_checkable',
        message: `Target did not become ${checked ? 'checked' : 'unchecked'} after click.`,
        hint: 'The control may be prevented by app logic or require clicking its visible label.',
      });
    }
  }

  async selectOption(values: SelectOptionValues, opts?: LocatorActionOptions): Promise<string[]> {
    const specs = normalizeSelectSpecs(values);
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    const extValues = !opts?.force ? canSelectSpecsUseExtensionInteract(values) : null;
    if (extValues !== null) {
      const ext = await this._tryExtensionInteract('select-option', { values: extValues, timeoutMs });
      if (ext.handled) {
        const data = ext.data as { values?: unknown; selected?: unknown; matches_n?: unknown } | null;
        const chosen = Array.isArray(data?.values)
          ? data.values
          : (Array.isArray(data?.selected) ? data.selected : null);
        if (chosen === null || data?.matches_n !== 1) {
          throw unconfirmedLocatorAction('selectOption');
        }
        return chosen.map(String);
      }
    }

    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: opts?.force ? 'attached' : 'visible',
      requireUnique: true,
      requireEnabled: !opts?.force,
      scrollIntoView: true,
    });
    const outcome = await this._evalInContext<{
      ok?: boolean;
      code?: string;
      message?: string;
      hint?: string;
      values?: string[];
    } | null>(buildSelectOptionOnResolvedJs(specs), resolved.frameIndex, true);

    if (!outcome?.ok || !Array.isArray(outcome.values)) {
      throw new CliError(
        outcome?.code ?? 'not_selectable',
        outcome?.message ?? 'Failed to select option',
        outcome?.hint,
      );
    }
    return outcome.values;
  }

  async setInputFiles(files: string | string[], opts?: LocatorActionOptions): Promise<void> {
    const fileList = Array.isArray(files) ? files : [files];
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    // File inputs are frequently visually hidden (`display:none` / `opacity:0`) behind styled triggers.
    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: 'attached',
      requireUnique: true,
    });

    if (fileList.length === 0) {
      const cleared = await this._evalInContext<{ ok?: boolean } | null>(
        `(() => {
          const el = window.__resolved;
          if (!el || el.nodeType !== 1 || el.tagName.toLowerCase() !== 'input' || (el.getAttribute('type') || '').toLowerCase() !== 'file') {
            return { ok: false };
          }
          const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
          el.value = '';
          el.dispatchEvent(new view.Event('input', { bubbles: true }));
          el.dispatchEvent(new view.Event('change', { bubbles: true }));
          return { ok: true };
        })()`,
        resolved.frameIndex,
        true,
      );
      if (!cleared?.ok) {
        throw new TargetError({
          code: 'not_file_input',
          message: 'Target is not an input[type=file].',
          hint: 'Target an <input type="file"> element.',
        });
      }
      return;
    }

    const markerAttr = 'data-opencli-upload-target';
    const markerValue = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const selector = `[${markerAttr}=${JSON.stringify(markerValue)}]`;
    let marked = false;

    try {
      const info = await this._evalInContext<{ ok?: boolean; multiple?: boolean } | null>(
        `(() => {
          const el = window.__resolved;
          if (!el || el.nodeType !== 1) return { ok: false };
          if (el.tagName.toLowerCase() !== 'input' || (el.getAttribute('type') || '').toLowerCase() !== 'file') {
            return { ok: false };
          }
          el.setAttribute(${JSON.stringify(markerAttr)}, ${JSON.stringify(markerValue)});
          return { ok: true, multiple: !!el.multiple };
        })()`,
        resolved.frameIndex,
        true,
      );
      marked = info?.ok === true;
      if (!marked) {
        throw new TargetError({
          code: 'not_file_input',
          message: 'Target is not an input[type=file].',
          hint: 'Use `page.locator("input[type=file]").setInputFiles(...)`.',
        });
      }
      if (fileList.length > 1 && !info?.multiple) {
        throw new TargetError({
          code: 'not_file_input',
          message: `Target input[type=file] does not allow multiple files, but ${fileList.length} files were provided.`,
          hint: 'Pass a single file or target a file input with the `multiple` attribute.',
        });
      }

      if (typeof this.page.setFileInput === 'function') {
        await this.page.setFileInput(fileList, selector);
      } else if (typeof this.page.cdp === 'function') {
        await this.page.cdp('DOM.enable', {}).catch(recoverProbe);
        const doc = await this.page.cdp('DOM.getDocument', {}) as { root?: { nodeId?: unknown } } | null;
        const rootNodeId = doc?.root?.nodeId;
        if (typeof rootNodeId !== 'number') {
          throw new CliError('COMMAND_EXEC', 'DOM.getDocument returned no root node.');
        }
        const query = await this.page.cdp('DOM.querySelector', { nodeId: rootNodeId, selector }) as { nodeId?: unknown } | null;
        if (typeof query?.nodeId !== 'number' || query.nodeId <= 0) {
          throw new TargetError({
            code: 'not_file_input',
            message: 'Marked file input could not be located via CDP DOM.querySelector.',
            hint: 'Ensure the file input is in the top document.',
          });
        }
        await this.page.cdp('DOM.setFileInputFiles', { files: fileList, nodeId: query.nodeId });
      } else {
        throw new CliError('COMMAND_EXEC', 'File upload requires setFileInput or CDP support from the browser backend.');
      }
    } finally {
      if (marked) {
        await this._evalInContext(
          `(() => {
            for (const el of document.querySelectorAll(${JSON.stringify(selector)})) {
              el.removeAttribute(${JSON.stringify(markerAttr)});
            }
          })()`,
          resolved.frameIndex,
          true,
        ).catch(() => undefined);
      }
    }
  }

  async scrollIntoViewIfNeeded(opts?: LocatorActionOptions): Promise<void> {
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);
    const resolved = await this._waitAndResolveInPage({
      timeoutMs,
      state: 'attached',
      requireUnique: true,
      scrollIntoView: true,
    });
    await this._evalInContext(
      `(() => {
        const el = window.__resolved;
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
        }
      })()`,
      resolved.frameIndex,
      true,
    );
  }

  // ── Terminal Reads & State Queries ──

  async textContent(opts?: { timeout?: number }): Promise<string | null> {
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });
    return await this._evalInContext<string | null>(
      `(() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved element');
        return el.textContent;
      })()`,
      resolved.frameIndex,
    );
  }

  async innerText(opts?: { timeout?: number }): Promise<string> {
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });
    const val = await this._evalInContext<string>(
      `(() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved element');
        ${RENDERED_TEXT_JS}
        return typeof el.innerText === 'string' ? el.innerText : renderedText(el);
      })()`,
      resolved.frameIndex,
    );
    return typeof val === 'string' ? val : '';
  }

  async innerHTML(opts?: { timeout?: number }): Promise<string> {
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });
    const val = await this._evalInContext<string>(
      `(() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved element');
        return el.innerHTML ?? '';
      })()`,
      resolved.frameIndex,
    );
    return typeof val === 'string' ? val : '';
  }

  async inputValue(opts?: { timeout?: number }): Promise<string> {
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });
    const res = await this._evalInContext<{ ok: boolean; value?: string; tag?: string }>(
      `(() => {
        const el = window.__resolved;
        if (!el || el.nodeType !== 1) return { ok: false };
        const tag = el.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          return { ok: true, value: String(el.value ?? '') };
        }
        return { ok: false, tag };
      })()`,
      resolved.frameIndex,
    );
    if (!res?.ok) {
      throw new TargetError({
        code: 'not_editable',
        message: `Target <${res?.tag || 'element'}> is not an <input>, <textarea>, or <select> element.`,
        hint: 'Use `.textContent()` or `.innerText()` for non-form elements.',
      });
    }
    return res.value ?? '';
  }

  async getAttribute(name: string, opts?: { timeout?: number }): Promise<string | null> {
    if (typeof name !== 'string' || !name) {
      throw new ArgumentError('Locator.getAttribute(name) requires a non-empty attribute name.');
    }
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });
    return await this._evalInContext<string | null>(
      `(() => {
        const el = window.__resolved;
        if (!el) throw new Error('No resolved element');
        return el.hasAttribute(${JSON.stringify(name)}) ? el.getAttribute(${JSON.stringify(name)}) : null;
      })()`,
      resolved.frameIndex,
    );
  }

  private async _runInstantQuery<T>(
    mode: 'count' | 'allTextContents' | 'allInnerTexts' | 'isVisible',
  ): Promise<T> {
    const directFrameIdx = this._directFrameIndex();
    const selectorChains = this._frameSelectorChains();
    if (this.frameSegments.length > 0 && directFrameIdx === undefined && selectorChains === null) {
      throw new ArgumentError('Mixing numeric frame indices with nested CSS frameLocators is not supported.');
    }

    const host = this.page as IPage & InternalLocatorHost;
    const step0Ref = this.frameSegments.length === 0 ? (this.steps[0]?.ref ?? null) : null;
    const isExplicitAxRef = step0Ref !== null && this.steps[0]?.refSource === 'ax';
    let axResolvedRefId: string | undefined;

    if (step0Ref && (isExplicitAxRef || host.hasInMemoryAxRef?.(step0Ref))) {
      const materialized = await host.materializeAxRefInPage?.(step0Ref);
      if (materialized) {
        axResolvedRefId = step0Ref;
      }
    }

    let targetFrameIndex = directFrameIdx;
    const effectiveChains = () => (targetFrameIndex !== undefined ? [] : (selectorChains ?? []));
    let res = await this._evalInContext<Record<string, unknown>>(
      buildLocatorInstantQueryJs(this.steps, effectiveChains(), mode, axResolvedRefId),
      targetFrameIndex,
    );
    if (res && res.ok === false && res.crossOrigin === true && targetFrameIndex === undefined) {
      targetFrameIndex = await this._resolveCrossOriginFrameIndex(
        res.crossOriginIndex as number | undefined,
        res.src as string | undefined,
        res.name as string | undefined,
      );
      res = await this._evalInContext<Record<string, unknown>>(
        buildLocatorInstantQueryJs(this.steps, [], mode, axResolvedRefId),
        targetFrameIndex,
      );
    }

    const isEmptyValue = (val: unknown): boolean => {
      if (mode === 'count') return val === 0;
      if (mode === 'isVisible') return val === false;
      return Array.isArray(val) && val.length === 0;
    };

    if (
      !axResolvedRefId
      && step0Ref
      && res?.ok === true
      && isEmptyValue(res.value)
      && await host.hasOrLoadAxRef?.(step0Ref)
    ) {
      const materialized = await host.materializeAxRefInPage?.(step0Ref);
      if (materialized) {
        res = await this._evalInContext<Record<string, unknown>>(
          buildLocatorInstantQueryJs(this.steps, effectiveChains(), mode, step0Ref),
          targetFrameIndex,
        );
      }
    }

    if (!res || res.ok !== true) {
      const code = (typeof res?.code === 'string' && TARGET_ERROR_CODES.has(res.code)
        ? res.code
        : 'invalid_selector') as TargetErrorCode;
      throw new TargetError({
        code,
        message: typeof res?.message === 'string' ? res.message : 'Locator query failed',
        hint: typeof res?.hint === 'string' ? res.hint : 'Check the selector syntax.',
        ...(Array.isArray(res?.candidates) ? { candidates: res.candidates as string[] } : {}),
        ...(typeof res?.matches_n === 'number' ? { matches_n: res.matches_n } : {}),
      });
    }
    return res.value as T;
  }

  async isVisible(): Promise<boolean> {
    return await this._runInstantQuery<boolean>('isVisible');
  }

  async isHidden(): Promise<boolean> {
    return !(await this.isVisible());
  }

  async isDisabled(opts?: { timeout?: number }): Promise<boolean> {
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });
    const disabled = await this._evalInContext<boolean>(
      `(() => {
        const el = window.__resolved;
        if (!el) return true;
        return Boolean(
          (typeof el.matches === 'function' && el.matches(':disabled'))
          || el.getAttribute('aria-disabled') === 'true'
          || (typeof el.closest === 'function' && el.closest(':disabled, [aria-disabled="true"], [inert]'))
        );
      })()`,
      resolved.frameIndex,
    );
    return Boolean(disabled);
  }

  async isEnabled(opts?: { timeout?: number }): Promise<boolean> {
    return !(await this.isDisabled(opts));
  }

  async isChecked(opts?: { timeout?: number }): Promise<boolean> {
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });
    const res = await this._evalInContext<{ ok: boolean; checked?: boolean }>(
      `(() => {
        let el = window.__resolved;
        if (!el || el.nodeType !== 1) return { ok: false };
        let tag = el.tagName.toLowerCase();
        if (tag === 'label') {
          const ctrl = el.control || el.querySelector('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="switch"], [role="radio"]');
          if (ctrl) { el = ctrl; tag = el.tagName.toLowerCase(); }
        }
        const role = (el.getAttribute('role') || '').toLowerCase();
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (tag === 'input' && (type === 'checkbox' || type === 'radio')) {
          return { ok: true, checked: !!el.checked };
        }
        if (role === 'checkbox' || role === 'switch' || role === 'menuitemcheckbox' || role === 'radio' || role === 'menuitemradio') {
          const aria = (el.getAttribute('aria-checked') || '').toLowerCase();
          return { ok: true, checked: aria === 'true' || aria === 'mixed' };
        }
        return { ok: false };
      })()`,
      resolved.frameIndex,
    );
    if (!res?.ok) {
      throw new TargetError({
        code: 'not_checkable',
        message: 'Target is not a checkbox, radio, switch, or aria-checked control.',
        hint: 'Call `.isChecked()` only on checkable controls.',
      });
    }
    return Boolean(res.checked);
  }

  async count(): Promise<number> {
    return await this._runInstantQuery<number>('count');
  }

  async all(): Promise<Locator[]> {
    const n = await this.count();
    return Array.from({ length: n }, (_, i) => this.nth(i));
  }

  async allTextContents(): Promise<string[]> {
    return await this._runInstantQuery<string[]>('allTextContents');
  }

  async allInnerTexts(): Promise<string[]> {
    return await this._runInstantQuery<string[]>('allInnerTexts');
  }

  async boundingBox(opts?: { timeout?: number }): Promise<BoundingBox | null> {
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });
    if (!resolved.rect || resolved.rect.w <= 0 || resolved.rect.h <= 0 || resolved.visible === false) {
      return null;
    }
    const frameOffset = await this._crossOriginFrameOffset(resolved.frameIndex);
    return {
      x: resolved.rect.left + frameOffset.x,
      y: resolved.rect.top + frameOffset.y,
      width: resolved.rect.w,
      height: resolved.rect.h,
    };
  }

  async waitFor(opts?: LocatorWaitOptions): Promise<void> {
    const state: LocatorWaitState = opts?.state ?? 'visible';
    if (state !== 'visible' && state !== 'hidden' && state !== 'attached' && state !== 'detached') {
      throw new ArgumentError(`Unsupported waitFor state "${String(state)}". Expected visible, hidden, attached, or detached.`);
    }
    const timeoutMs = normalizeTimeoutMs(opts?.timeout);

    const ext = await this._tryExtensionInteract('wait', { state, timeoutMs });
    if (ext.handled) {
      const data = ext.data as { waited?: unknown } | null;
      if (data?.waited !== true) {
        throw unconfirmedLocatorAction('wait');
      }
      return;
    }

    await this._waitAndResolveInPage({
      timeoutMs,
      state,
      requireUnique: state === 'visible' || state === 'attached',
    });
  }

  async ariaSnapshot(opts?: Omit<AriaSnapshotOptions, 'target'>): Promise<string> {
    const resolved = await this._waitAndResolveInPage({
      timeoutMs: normalizeTimeoutMs(opts?.timeout),
      state: 'attached',
      requireUnique: true,
    });

    const host = this.page as IPage & InternalLocatorHost;
    if (
      resolved.frameIndex === undefined
      && typeof host.describeResolvedBackendNodeId === 'function'
      && typeof host.collectAxTreesForLocator === 'function'
    ) {
      const backendNodeId = await host.describeResolvedBackendNodeId().catch(recoverProbe);
      if (typeof backendNodeId === 'number') {
        const trees = await host.collectAxTreesForLocator();
        const scoped = extractAxSubtreeByBackendNodeId(trees, backendNodeId);
        if (scoped) {
          const built = buildAxSnapshot(scoped, {
            maxDepth: opts?.maxDepth,
            maxChars: opts?.maxChars,
            interactiveOnly: opts?.interactiveOnly,
          });
          return built.text;
        }
      }
    }

    // Fallback: use role/name target or page.ariaSnapshot if available
    const step = this.steps[this.steps.length - 1];
    const fallbackTarget = step?.ref
      ? `e${step.ref}`
      : step?.role
        ? `role=${step.role}${step.name ? `[name=${JSON.stringify(step.name)}${step.exact ? 's' : ''}]` : ''}`
        : step?.css;
    if (typeof this.page.ariaSnapshot === 'function') {
      return await this.page.ariaSnapshot({
        target: fallbackTarget,
        maxDepth: opts?.maxDepth,
        maxChars: opts?.maxChars,
        interactiveOnly: opts?.interactiveOnly,
      });
    }
    const snap = await this.page.snapshot({
      source: 'ax',
      target: fallbackTarget,
      maxDepth: opts?.maxDepth,
      maxChars: opts?.maxChars,
      interactiveOnly: opts?.interactiveOnly,
    });
    return typeof snap === 'string' ? snap : String((snap as { text?: string })?.text ?? '');
  }
}

interface RawAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  childIds?: string[];
  backendDOMNodeId?: number;
}

function extractAxSubtreeByBackendNodeId(
  trees: Array<{ tree: unknown }>,
  backendNodeId: number,
): { nodes: RawAxNode[] } | null {
  for (const entry of trees) {
    const rawNodes = Array.isArray((entry.tree as { nodes?: unknown[] } | null)?.nodes)
      ? ((entry.tree as { nodes: RawAxNode[] }).nodes)
      : [];
    const target = rawNodes.find((n) => n && n.backendDOMNodeId === backendNodeId);
    if (!target || typeof target.nodeId !== 'string') continue;

    const byId = new Map<string, RawAxNode>();
    for (const n of rawNodes) {
      if (n && typeof n.nodeId === 'string') byId.set(n.nodeId, n);
    }

    // Collect reachable unignored descendants (bridging across intermediate ignored containers)
    const collected: RawAxNode[] = [];
    const visited = new Set<string>();

    function collectUnignoredChildren(node: RawAxNode): string[] {
      const outIds: string[] = [];
      for (const cid of node.childIds ?? []) {
        if (visited.has(cid)) continue;
        visited.add(cid);
        const child = byId.get(cid);
        if (!child) continue;
        if (child.ignored) {
          outIds.push(...collectUnignoredChildren(child));
        } else {
          const nextChildIds = collectUnignoredChildren(child);
          collected.push({ ...child, childIds: nextChildIds });
          outIds.push(cid);
        }
      }
      return outIds;
    }

    visited.add(target.nodeId);
    const rootChildren = collectUnignoredChildren(target);
    const rootClone: RawAxNode = {
      ...target,
      ignored: false,
      role: target.ignored ? { value: 'generic' } : target.role,
      childIds: rootChildren,
    };
    return { nodes: [rootClone, ...collected] };
  }
  return null;
}
