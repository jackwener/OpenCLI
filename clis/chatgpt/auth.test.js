import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import './auth.js';

const openDoms = [];

afterEach(() => {
  while (openDoms.length > 0) openDoms.pop().window.close();
});

function createChatgptPage({ url = 'https://example.com/', session = { user: { id: 'user-1', name: 'Alice' } }, status = 200 } = {}) {
  const dom = new JSDOM('', { url, runScripts: 'outside-only' });
  openDoms.push(dom);
  const fetch = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => session,
  }));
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

const cmd = (name = 'whoami') => getRegistry().get(`chatgpt/${name}`);

describe('chatgpt auth probe', () => {
  it.each([
    'https://chatgpt.com/c/abc',
    'https://www.chatgpt.com/c/abc',
  ])('reuses an open %s tab without navigating or waiting', async (url) => {
    const page = createChatgptPage({ url });

    await expect(cmd('whoami').func(page, {})).resolves.toEqual({
      logged_in: true,
      site: 'chatgpt',
      user_id: 'user-1',
      name: 'Alice',
    });
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.wait).not.toHaveBeenCalled();
  });

  it.each([
    'http://chatgpt.com/c/abc',
    'http://www.chatgpt.com/c/abc',
    'https://chatgpt.com:8443/c/abc',
    'https://example.com/',
  ])('navigates to https://chatgpt.com/ instead of trusting %s', async (url) => {
    const page = createChatgptPage({ url });

    await expect(cmd('whoami').func(page, {})).resolves.toMatchObject({
      logged_in: true,
      site: 'chatgpt',
      user_id: 'user-1',
    });
    expect(page.goto).toHaveBeenCalledWith('https://chatgpt.com/');
    expect(page.wait).toHaveBeenCalledWith(2);
  });

  it.each([
    'https://chatgpt.com/',
    'https://www.chatgpt.com/',
  ])('login poll completes after returning to %s', async (returnUrl) => {
    const page = createChatgptPage({ url: 'https://example.com/', session: {} });
    let pollStep = 0;
    page.wait.mockImplementation(async () => {
      if (page.dom.window.location.origin !== 'https://auth.openai.com') return;
      pollStep++;
      if (pollStep === 1) {
        page.dom.reconfigure({ url: returnUrl });
        page.fetch.mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ user: { id: 'user-2', name: 'Bob' } }),
        });
      }
    });

    await expect(cmd('login').func(page, { timeout: 0.2 })).resolves.toEqual({
      status: 'login_complete',
      logged_in: true,
      site: 'chatgpt',
      user_id: 'user-2',
      name: 'Bob',
    });
  });

  it('login poll does not accept insecure http://chatgpt.com and waits for https origin', async () => {
    const page = createChatgptPage({ url: 'https://example.com/', session: {} });
    let pollStep = 0;
    page.wait.mockImplementation(async () => {
      if (page.dom.window.location.origin === 'https://chatgpt.com') return;
      pollStep++;
      if (pollStep === 1) {
        page.dom.reconfigure({ url: 'http://chatgpt.com/' });
        page.fetch.mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ user: { id: 'user-2', name: 'Bob' } }),
        });
      } else if (pollStep === 2) {
        page.dom.reconfigure({ url: 'https://chatgpt.com/' });
      }
    });

    await expect(cmd('login').func(page, { timeout: 0.2 })).resolves.toMatchObject({
      status: 'login_complete',
      logged_in: true,
      user_id: 'user-2',
    });
    expect(pollStep).toBe(2);
    // Once during initial verify (anonymous on https://chatgpt.com/), once after returning to https://chatgpt.com/
    expect(page.fetch).toHaveBeenCalledTimes(2);
  });
});
