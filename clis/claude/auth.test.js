import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './auth.js';

const openDoms = [];

afterEach(() => {
  while (openDoms.length > 0) openDoms.pop().window.close();
});

function createClaudePage({ url = 'https://example.com/', handlers = {} } = {}) {
  const dom = new JSDOM('', { url, runScripts: 'outside-only' });
  openDoms.push(dom);
  const fetch = vi.fn(async (input) => {
    const path = String(input);
    const entry = handlers[path] ?? { status: 200, body: path.includes('/api/account') ? { uuid: 'user-1' } : [{ uuid: 'org-1', name: 'Personal' }] };
    const status = entry.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => entry.body,
    };
  });
  dom.window.fetch = fetch;
  return {
    dom,
    fetch,
    getCookies: vi.fn(async () => []),
    goto: vi.fn(async (nextUrl) => dom.reconfigure({ url: nextUrl })),
    wait: vi.fn(async () => {}),
    evaluate: vi.fn(async (code) => {
      const value = dom.window.eval(code);
      return typeof value === 'function' ? value() : value;
    }),
  };
}

const whoami = () => getRegistry().get('claude/whoami');

describe('claude auth probe', () => {
  it.each([401, 403])('maps HTTP %i from /api/account to AuthRequiredError', async (status) => {
    const page = createClaudePage({
      url: 'https://claude.ai/chat/active',
      handlers: {
        '/api/organizations': { status: 200, body: [{ uuid: 'org-1', name: 'Personal' }] },
        '/api/account': { status, body: { error: 'unauthorized' } },
      },
    });

    const err = await whoami().func(page, {}).catch(e => e);
    expect(err).toBeInstanceOf(AuthRequiredError);
    expect(err.message).toContain(`/api/account HTTP ${status}`);
  });

  it('preserves non-auth HTTP errors from /api/account as CommandExecutionError', async () => {
    const page = createClaudePage({
      url: 'https://claude.ai/chat/active',
      handlers: {
        '/api/organizations': { status: 200, body: [{ uuid: 'org-1', name: 'Personal' }] },
        '/api/account': { status: 503, body: {} },
      },
    });

    const err = await whoami().func(page, {}).catch(e => e);
    expect(err).toBeInstanceOf(CommandExecutionError);
    expect(err.message).toContain('HTTP 503 from /api/account');
  });

  it('reuses an already-open https://claude.ai tab without navigating or waiting', async () => {
    const page = createClaudePage({
      url: 'https://claude.ai/chat/active-thread',
      handlers: {
        '/api/organizations': { status: 200, body: [{ uuid: 'org-1', name: 'Personal' }] },
        '/api/account': { status: 200, body: { uuid: 'user-123' } },
      },
    });

    await expect(whoami().func(page, {})).resolves.toEqual({
      logged_in: true,
      site: 'claude',
      user_id: 'user-123',
      org_name: 'Personal',
      org_uuid: 'org-1',
    });
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.wait).not.toHaveBeenCalled();
  });

  it.each([
    'https://example.com/',
    'http://claude.ai/chat/active-thread',
    'https://evil.claude.ai/',
  ])('navigates to https://claude.ai/ when starting on %s', async (url) => {
    const page = createClaudePage({ url });

    await expect(whoami().func(page, {})).resolves.toMatchObject({
      logged_in: true,
      site: 'claude',
      user_id: 'user-1',
      org_uuid: 'org-1',
    });
    expect(page.goto).toHaveBeenCalledWith('https://claude.ai/');
    expect(page.wait).toHaveBeenCalledWith(2);
  });

  it('falls back to navigating when reading location.origin throws', async () => {
    const page = createClaudePage({ url: 'https://claude.ai/chat/active-thread' });
    const realEval = page.evaluate.getMockImplementation();
    page.evaluate
      .mockRejectedValueOnce(new Error('execution context destroyed'))
      .mockImplementation(realEval);

    await expect(whoami().func(page, {})).resolves.toMatchObject({
      logged_in: true,
      site: 'claude',
      user_id: 'user-1',
    });
    expect(page.goto).toHaveBeenCalledWith('https://claude.ai/');
    expect(page.wait).toHaveBeenCalledWith(2);
  });
});
