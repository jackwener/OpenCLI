/**
 * Shared DOM operation JS generators.
 *
 * Used by both Page (daemon mode) and CDPPage (direct CDP mode)
 * to eliminate code duplication for click, type, press, wait, scroll, etc.
 */

import { describeKey, keyModifierFlags } from './key-definitions.js';
import { LOCATOR_ENGINE_JS } from './locator-engine.js';
import { REF_MATCH_JS } from './ref-identity.js';
import { parseTargetInput } from './target-syntax.js';

/**
 * Generate JS to press a keyboard key. Fallback for pages without native CDP
 * input; uses the same key table as `nativeKeyPress` so listeners that read
 * `code` / `keyCode` / `which` or wait for `keypress` see real values (#2751).
 */
export function pressKeyJs(key: string, modifiers: string[] = []): string {
  const hasCtrl = modifiers.includes('Ctrl') || modifiers.includes('Control');
  const hasAlt = modifiers.includes('Alt');
  const hasMeta = modifiers.includes('Meta');
  const hasShift = modifiers.includes('Shift');
  const desc = describeKey(key, keyModifierFlags(modifiers));
  const keyCode = desc.keyCode ?? 0;
  const charCode = desc.text ? desc.text.codePointAt(0) ?? 0 : 0;
  return `
    (() => {
      const el = document.activeElement || document.body;
      const init = {
        key: ${JSON.stringify(desc.key)},
        code: ${JSON.stringify(desc.code ?? '')},
        location: ${desc.location ?? 0},
        bubbles: true,
        cancelable: true,
        ctrlKey: ${hasCtrl},
        altKey: ${hasAlt},
        metaKey: ${hasMeta},
        shiftKey: ${hasShift},
      };
      const fire = (type, code) => el.dispatchEvent(new KeyboardEvent(type, { ...init, keyCode: code, which: code }));
      if (fire('keydown', ${keyCode}) && ${charCode}) {
        el.dispatchEvent(new KeyboardEvent('keypress', { ...init, keyCode: ${charCode}, which: ${charCode}, charCode: ${charCode} }));
      }
      fire('keyup', ${keyCode});
      return 'pressed';
    })()
  `;
}

/** Generate JS to wait for text to appear in the page */
export function waitForTextJs(text: string, timeoutMs: number): string {
  return `
    new Promise((resolve, reject) => {
      const deadline = Date.now() + ${timeoutMs};
      const check = () => {
        if (document.body.innerText.includes(${JSON.stringify(text)})) return resolve('found');
        if (Date.now() > deadline) return reject(new Error('Text not found: ' + ${JSON.stringify(text)}));
        setTimeout(check, 200);
      };
      check();
    })
  `;
}

/** Generate JS for scroll */
export function scrollJs(direction: string, amount: number): string {
  const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
  const dy = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
  return `window.scrollBy(${dx}, ${dy})`;
}

/** Generate JS for auto-scroll with lazy-load detection */
export function autoScrollJs(times: number, delayMs: number): string {
  return `
    (async () => {
      if (!document.body) return;
      for (let i = 0; i < ${times}; i++) {
        const lastHeight = document.body.scrollHeight;
        window.scrollTo(0, lastHeight);
        await new Promise(resolve => {
          let timeoutId;
          const observer = new MutationObserver(() => {
            if (document.body.scrollHeight > lastHeight) {
              clearTimeout(timeoutId);
              observer.disconnect();
              setTimeout(resolve, 100);
            }
          });
          observer.observe(document.body, { childList: true, subtree: true });
          timeoutId = setTimeout(() => { observer.disconnect(); resolve(null); }, ${delayMs});
        });
      }
    })()
  `;
}

/** Generate JS to read performance resource entries as network requests */
export function networkRequestsJs(includeStatic: boolean): string {
  return `
    (() => {
      const entries = performance.getEntriesByType('resource');
      return entries
        ${includeStatic ? '' : '.filter(e => !["img", "font", "css", "script"].some(t => e.initiatorType === t))'}
        .map(e => ({
          url: e.name,
          type: e.initiatorType,
          duration: Math.round(e.duration),
          size: e.transferSize || 0,
        }));
    })()
  `;
}

/**
 * Generate JS to wait until the DOM stabilizes (no mutations for `quietMs`),
 * with a hard cap at `maxMs`. Uses MutationObserver in the browser.
 *
 * Returns as soon as the page stops changing, avoiding unnecessary fixed waits.
 * If document.body is not available, falls back to a fixed sleep of maxMs.
 */
export function waitForDomStableJs(maxMs: number, quietMs: number): string {
  return `
    new Promise(resolve => {
      if (!document.body) {
        setTimeout(() => resolve('nobody'), ${maxMs});
        return;
      }
      let timer = null;
      let cap = null;
      const done = (reason) => {
        clearTimeout(timer);
        clearTimeout(cap);
        obs.disconnect();
        resolve(reason);
      };
      const resetQuiet = () => {
        clearTimeout(timer);
        timer = setTimeout(() => done('quiet'), ${quietMs});
      };
      const obs = new MutationObserver(resetQuiet);
      obs.observe(document.body, { childList: true, subtree: true, attributes: true });
      resetQuiet();
      cap = setTimeout(() => done('capped'), ${maxMs});
    })
  `;
}

/**
 * Generate JS to wait until window.__opencli_xhr has ≥1 captured response.
 * Return a value on expiry so the host can distinguish it from a transport failure.
 * Wait after a same-document trigger. Full navigation discards the hook.
 */
export function waitForCaptureJs(maxMs: number): string {
  return `
    new Promise(resolve => {
      const deadline = Date.now() + ${maxMs};
      const check = () => {
        if ((window.__opencli_xhr || []).length > 0) return resolve('captured');
        const remaining = deadline - Date.now();
        if (remaining <= 0) return resolve('empty');
        setTimeout(check, Math.min(100, remaining));
      };
      check();
    })
  `;
}

export type WaitForSelectorState = 'visible' | 'hidden' | 'attached' | 'detached';

export interface WaitForSelectorOptions {
  state?: WaitForSelectorState;
}

/**
 * Generate JS to wait until a selector (CSS, Playwright locator, or ref) reaches
 * the requested `state` (`'attached'` by default for legacy `wait({ selector })`,
 * or `'visible' | 'hidden' | 'attached' | 'detached'`).
 *
 * Pierces open `shadowRoot`s and uses MutationObserver + lightweight polling
 * so shadow-root and CSS visibility transitions resolve promptly.
 */
export function waitForSelectorJs(
  selector: string,
  timeoutMs: number,
  opts?: WaitForSelectorState | WaitForSelectorOptions,
): string {
  const state: WaitForSelectorState = typeof opts === 'string'
    ? opts
    : (opts?.state ?? 'attached');
  const parsed = parseTargetInput(selector);
  const safeSel = JSON.stringify(selector);
  const safeState = JSON.stringify(state);
  const parsedKind = JSON.stringify(parsed.kind);
  const parsedRef = parsed.kind === 'ref' ? JSON.stringify(parsed.ref) : 'null';
  const parsedLocator = parsed.kind === 'locator' ? JSON.stringify(parsed.locator) : 'null';

  return `
    new Promise((resolve, reject) => {
      const sel = ${safeSel};
      const STATE = ${safeState};
      const KIND = ${parsedKind};
      const REF_ID = ${parsedRef};
      const LOCATOR = ${parsedLocator};

      ${REF_MATCH_JS}
      ${LOCATOR_ENGINE_JS}

      function findMatches() {
        if (KIND === 'ref') {
          const identity = (typeof window !== 'undefined' && window.__opencli_ref_identity) || {};
          const fp = identity[REF_ID];
          const el = liveElement(fp);
          if (el && (!fp || classifyMatch(fp, fingerprintOf(el)) !== 'mismatch')) return [el];
          if (!fp?.element && typeof document.querySelectorAll === 'function') {
            return queryCssDeep(document, '[data-opencli-ref="' + cssEscapeSafe(REF_ID) + '"], [data-ref="' + cssEscapeSafe(REF_ID) + '"]', false);
          }
          return [];
        }
        if (KIND === 'locator') {
          const identity = (typeof window !== 'undefined' && window.__opencli_ref_identity) || {};
          const res = evaluateLocatorSpec(LOCATOR, document, {
            resolveRefFn: (id) => {
              const fp = identity[id];
              const el = liveElement(fp);
              return el && (!fp || classifyMatch(fp, fingerprintOf(el)) !== 'mismatch') ? el : null;
            },
          });
          if (res.error) throw new Error(res.error.message);
          return res.matches || [];
        }
        if (typeof document.querySelectorAll === 'function') {
          return queryCssDeep(document, sel, false);
        }
        if (typeof document.querySelector === 'function') {
          const single = document.querySelector(sel);
          return single ? [single] : [];
        }
        return [];
      }

      function isVisibleNode(el) {
        if (!el) return false;
        if (typeof el.getBoundingClientRect !== 'function') return true;
        if (!isRendered(el) || isInertBehindModal(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }

      function isSatisfied() {
        const matches = findMatches();
        if (STATE === 'attached') return matches.length > 0;
        if (STATE === 'detached') return matches.length === 0;
        if (STATE === 'visible') return matches.some(isVisibleNode);
        if (STATE === 'hidden') return matches.length === 0 || matches.every(el => !isVisibleNode(el));
        return matches.length > 0;
      }

      try {
        if (isSatisfied()) return resolve('found');
      } catch (err) {
        return reject(err);
      }

      let settled = false;
      let obs = null;
      let poll = null;
      let cap = null;

      function cleanup() {
        if (cap !== null) clearTimeout(cap);
        if (poll !== null) clearInterval(poll);
        if (obs) {
          try { obs.disconnect(); } catch (_) {}
        }
      }

      function check() {
        if (settled) return;
        try {
          if (isSatisfied()) {
            settled = true;
            cleanup();
            resolve('found');
          }
        } catch (err) {
          settled = true;
          cleanup();
          reject(err);
        }
      }

      cap = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const msg = STATE === 'attached'
          ? 'Selector not found: ' + sel
          : 'Timeout waiting for selector "' + sel + '" to become ' + STATE;
        reject(new Error(msg));
      }, ${timeoutMs});

      if (typeof MutationObserver === 'function') {
        obs = new MutationObserver(check);
        const root = document.body || document.documentElement;
        if (root) {
          try {
            obs.observe(root, { childList: true, subtree: true, attributes: true });
          } catch (_) {
            try { obs.observe(root, { childList: true, subtree: true }); } catch (_) {}
          }
        }
      }
      poll = setInterval(check, Math.min(100, Math.max(20, ${timeoutMs})));
    })
  `;
}
