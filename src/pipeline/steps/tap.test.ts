import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { CliError } from '../../errors.js';
import type { IPage } from '../../types.js';
import { executePipeline } from '../index.js';
import { stepTap } from './tap.js';

type PageWindow = { fetch: (url: string) => Promise<unknown> };

/**
 * A page whose evaluate() runs the generated tap IIFE against a minimal
 * Pinia-style app. `makeStores` gets the page window, so a store action can
 * issue a request through the (patched) window.fetch; every request answers
 * with `response`. `null` stores means the page has no Vue app at all.
 */
function fakePage(
  makeStores: ((win: PageWindow) => Record<string, Record<string, unknown>>) | null,
  response: unknown = null,
): IPage {
  const win: Record<string, unknown> = {
    setTimeout,
    clearTimeout,
    Request: class {},
    XMLHttpRequest: class {
      open() {}
      send() {}
    },
    fetch: async () => ({ clone: () => ({ json: async () => response }) }),
  };
  win.window = win;
  const stores = makeStores?.(win as unknown as PageWindow);
  const app = stores
    ? { __vue_app__: { config: { globalProperties: { $pinia: { _s: new Map(Object.entries(stores)) } } } } }
    : null;
  win.document = { querySelector: (selector: string) => (selector === '#app' ? app : null) };
  const context = vm.createContext(win);
  return { evaluate: async (js: string) => vm.runInContext(`(${js})()`, context) } as unknown as IPage;
}

describe('stepTap', () => {
  it.each([null, false, 0, ''])('keeps a captured JSON value of %j', async (value) => {
    const page = fakePage(win => ({ feed: { load: () => win.fetch('/list') } }), value);
    await expect(stepTap(page, { store: 'feed', action: 'load', capture: '/list', timeout: 0.01 }, null, {}))
      .resolves.toBe(value);
  });

  it('does not pass the entire envelope to map if the requested list is missing', async () => {
    const page = fakePage(win => ({ feed: { load: () => win.fetch('/list') } }), { data: {} });
    await expect(stepTap(page, { store: 'feed', action: 'load', capture: '/list', select: 'data.rows' }, null, {}))
      .rejects.toThrow('data.rows');
  });

  it('returns the captured response, narrowed by select', async () => {
    const page = fakePage(
      (win) => ({ notification: { load: () => win.fetch('https://example.com/api/you/mentions') } }),
      { data: { message_list: [{ id: 1 }, { id: 2 }] } },
    );
    await expect(stepTap(page, {
      store: 'notification', action: 'load', capture: '/you/', select: 'data.message_list', timeout: 1,
    }, null, {})).resolves.toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('fails when the store does not exist instead of returning an error object as data', async () => {
    const page = fakePage(null);
    const error = await stepTap(page, { store: 'notification', action: 'load', capture: '/you/', timeout: 0.01 }, null, {})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain('Store not found: notification');
    expect((error as CliError).hint).toContain('store name');
  });

  it('fails when the action does not exist on the store', async () => {
    const page = fakePage(() => ({ notification: { other: () => undefined } }));
    const error = await stepTap(page, { store: 'notification', action: 'load', capture: '/you/', timeout: 0.01 }, null, {})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain('Action not found: load on store notification');
    expect((error as CliError).hint).toContain('other');
  });

  it('bounds the action itself, restores the page and does not replay it', async () => {
    let browser!: PageWindow;
    let original!: PageWindow['fetch'];
    let calls = 0;
    const page = fakePage(win => {
      browser = win;
      original = win.fetch;
      return { feed: { load: () => { calls++; return new Promise(() => {}); } } };
    });
    await expect(stepTap(page, { store: 'feed', action: 'load', capture: '/list', timeout: 0.03 }, null, {}))
      .rejects.toMatchObject({ message: expect.stringMatching(/action.*timed out/i), hint: expect.stringMatching(/do not retry/i) });
    expect(browser.fetch).toBe(original);
    expect(calls).toBe(1);
  }, 1500);

  it('keeps a fetch replacement installed by the page during the action', async () => {
    let browser!: PageWindow;
    const replacement = async () => null;
    const page = fakePage(win => {
      browser = win;
      return { feed: { load: async () => { await win.fetch('/list'); win.fetch = replacement; } } };
    });
    await stepTap(page, { store: 'feed', action: 'load', capture: '/list', timeout: 0.05 }, null, {});
    expect(browser.fetch).toBe(replacement);
  });

  it('fails when no matching response is captured', async () => {
    const page = fakePage(() => ({ notification: { load: () => undefined } }));
    const error = await stepTap(page, { store: 'notification', action: 'load', capture: '/you/', timeout: 0.01 }, null, {})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CliError);
    expect((error as CliError).message).toContain('No matching response captured for pattern: /you/');
  });

  it('passes through a captured response that has its own error field', async () => {
    const page = fakePage(
      (win) => ({ notification: { load: () => win.fetch('https://example.com/api/you/mentions') } }),
      { error: 'rate limited' },
    );
    await expect(stepTap(page, { store: 'notification', action: 'load', capture: '/you/', timeout: 1 }, null, {}))
      .resolves.toEqual({ error: 'rate limited' });
  });

  it('does not turn a tap failure into a one-row pipeline result', async () => {
    const page = fakePage(null);
    await expect(executePipeline(page, [
      { tap: { store: 'notification', action: 'load', capture: '/you/', timeout: 0.01 } },
      { map: { rank: '${{ index + 1 }}', user: '${{ item.user_info.nickname }}' } },
    ])).rejects.toBeInstanceOf(CliError);
  });
});
