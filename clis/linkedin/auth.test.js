import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './auth.js';

it('checks the account once per login poll and preserves the complete quoted CSRF value', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ miniProfile: { publicIdentifier: 'fixture' } }));
  const page = {
    getCookies: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{ name: 'li_at', value: 'fixture' }]),
    goto: vi.fn(), wait: vi.fn(),
    evaluate: script => runInNewContext(script, {
      URL, fetch, location: new URL('https://www.linkedin.com/feed/'),
      document: { cookie: 'JSESSIONID="fixture=="; a=1' },
    }),
  };
  const result = await getRegistry().get('linkedin/login').func(page, { timeout: 3 });
  expect(result).toMatchObject({ status: 'login_complete', public_id: 'fixture' });
  expect(page.getCookies).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[0][1].headers['csrf-token']).toBe('fixture==');
});
