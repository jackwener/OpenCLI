/**
 * Pipeline step: tap — declarative Store Action Bridge.
 *
 * Generates a self-contained IIFE that:
 * 1. Injects fetch + XHR dual interception proxy
 * 2. Finds the Pinia/Vuex store and calls the action
 * 3. Captures the response matching the URL pattern
 * 4. Auto-cleans up interception in finally block
 * 5. Returns the captured data (optionally sub-selected)
 *
 * The IIFE resolves to `{ ok: true, data }` or `{ ok: false, error, hint }`;
 * failures are thrown here so they never reach later steps as data.
 */

import { evaluateOnce } from '../../browser/utils.js';
import type { IPage } from '../../types.js';
import { render } from '../template.js';
import { generateTapInterceptorJs } from '../../interceptor.js';
import { ArgumentError, CliError, CommandExecutionError } from '../../errors.js';

interface TapParams {
  store?: string;
  action?: string;
  capture?: string;
  timeout?: number;
  select?: string;
  framework?: string | null;
  args?: unknown[];
}

export async function stepTap(
  page: IPage | null,
  params: unknown,
  data: unknown,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!page) throw new ArgumentError('tap requires a browser page.');
  const cfg: TapParams = typeof params === 'object' && params !== null ? (params as TapParams) : {};
  const storeName = String(render(cfg.store ?? '', { args, data }));
  const actionName = String(render(cfg.action ?? '', { args, data }));
  const capturePattern = String(render(cfg.capture ?? '', { args, data }));
  const timeout = cfg.timeout ?? 5;
  const selectPath = cfg.select ? String(render(cfg.select, { args, data })) : null;
  const framework = cfg.framework ?? null;
  const actionArgs = cfg.args ?? [];
  if (!Array.isArray(actionArgs)) throw new ArgumentError('tap: args must be an array.');

  if (!storeName || !actionName || !capturePattern) throw new CliError('TAP_MISSING_PARAMS', 'tap: store, action and capture are required');
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647) {
    throw new ArgumentError('tap: timeout must be a positive number of seconds within the timer range.');
  }

  // Build select chain for the captured response
  const selectChain = selectPath
    ? selectPath.split('.').map((p: string) => `?.[${JSON.stringify(p)}]`).join('')
    : '';

  const values = actionArgs.map(value => render(value, { args, data }));

  // Use shared interceptor generator for fetch/XHR patching
  const tap = generateTapInterceptorJs(JSON.stringify(capturePattern));

  const js = `
    async () => {
      // ── 1. Setup capture proxy (fetch + XHR dual interception) ──
      ${tap.setupVar}
      ${tap.fetchPatch}
      ${tap.xhrPatch}

      try {
        // ── 2. Find store ──
        let store = null;
        const storeName = ${JSON.stringify(storeName)};
        const fw = ${JSON.stringify(framework)};

        const app = document.querySelector('#app');
        if (!fw || fw === 'pinia') {
          try {
            const pinia = app?.__vue_app__?.config?.globalProperties?.$pinia;
            if (pinia?._s) store = pinia._s.get(storeName);
          } catch {}
        }
        if (!store && (!fw || fw === 'vuex')) {
          try {
            const vuexStore = app?.__vue_app__?.config?.globalProperties?.$store
              ?? app?.__vue__?.$store;
            if (vuexStore) {
              store = { [${JSON.stringify(actionName)}]: (...a) => vuexStore.dispatch(storeName + '/' + ${JSON.stringify(actionName)}, ...a) };
            }
          } catch {}
        }

        if (!store) return { ok: false, error: 'Store not found: ' + storeName, hint: 'Page may not be fully loaded or store name may be incorrect' };
        if (typeof store[${JSON.stringify(actionName)}] !== 'function') {
          return { ok: false, error: 'Action not found: ' + ${JSON.stringify(actionName)} + ' on store ' + storeName,
            hint: 'Available: ' + Object.keys(store).filter(k => typeof store[k] === 'function' && !k.startsWith('$') && !k.startsWith('_')).join(', ') };
        }

        // One deadline covers both the action and capture. A pending action
        // cannot be cancelled, so a timeout must not suggest retrying it.
        let timer;
        let actionDone = false;
        const deadline = new Promise(r => { timer = setTimeout(r, ${Math.ceil(timeout * 1000)}); });
        try {
          const action = store[${JSON.stringify(actionName)}](...JSON.parse(${JSON.stringify(JSON.stringify(values))}));
          const ready = Promise.resolve(action).then(() => { actionDone = true; return ${tap.promiseVar}; });
          await Promise.race([ready, deadline]);
          if (!actionDone) return { ok: false, unknownOutcome: true, error: 'Store action timed out. Its outcome is unknown.',
            hint: 'Do not retry until you verify the result on the page.' };
        } finally { clearTimeout(timer); }
      } finally {
        // ── 5. Always restore originals ──
        ${tap.restorePatch}
      }

      if (${tap.capturedVar} === undefined) return { ok: false, error: 'No matching response captured for pattern: ' + capturePattern,
        hint: 'Check the response URL pattern and the page session.' };
      const data = ${tap.capturedVar}${selectChain};
      if (data === undefined) return { ok: false, error: 'Missing response field: ' + ${JSON.stringify(selectPath)},
        hint: 'Check the tap select path against the current response.' };
      return { ok: true, data };
    }
  `;

  const result = await evaluateOnce<{ ok: boolean; data?: unknown; error?: string; hint?: string; unknownOutcome?: boolean }>(page, js);
  if (result?.unknownOutcome) throw new CliError('command_result_unknown', `tap: ${result.error}`, result.hint);
  if (!result?.ok) {
    throw new CommandExecutionError(`tap: ${result?.error ?? 'store action returned no result'}`, result?.hint);
  }
  return result.data;
}
