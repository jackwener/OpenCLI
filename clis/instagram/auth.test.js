import { JSDOM } from 'jsdom';
import { expect, it } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './auth.js';

async function probe(html, status) {
  const { window } = new JSDOM(html, { url: 'https://www.instagram.com/', runScripts: 'outside-only' });
  window.document.cookie = 'ds_user_id=123';
  window.fetch = async () => ({ ok: false, status });
  const page = {
    getCookies: async () => [{ name: 'sessionid', value: 'fixture' }],
    goto: async () => {}, wait: async () => {},
    evaluate: script => window.eval(script),
  };
  try {
    return await getRegistry().get('instagram/whoami').func(page, {});
  } finally {
    window.close();
  }
}

const avatar = '<a href="/fixture/"><img alt="fixture’s profile picture"><span>Profile</span></a>';
it('uses the signed-in navigation avatar when the user endpoint is throttled', async () => {
  await expect(probe(avatar, 429)).resolves.toMatchObject({ username: 'fixture', user_id: '123' });
});
it('does not infer identity from feed authors or override expired sessions', async () => {
  await expect(probe('<main>' + avatar + '</main>', 429)).rejects.toThrow(/429/);
  await expect(probe(avatar + avatar.replaceAll('fixture', 'other'), 429)).rejects.toThrow(/429/);
  await expect(probe(avatar, 401)).rejects.toThrow();
});
