import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import {
  ArgumentError, AuthRequiredError, CommandExecutionError, ConfigError, EmptyResultError, TimeoutError,
} from '@jackwener/opencli/errors';
import './search.js';

const search = (args = {}) => getRegistry().get('contextdev/search').func({ query: 'webhooks', ...args });
const result = {
  title: 'Receive events',
  url: 'https://docs.example.org/webhooks',
  description: 'Handle webhook deliveries.',
  published_at: '2026-11-18T14:05:00Z',
};

beforeEach(() => {
  vi.stubEnv('CONTEXT_DEV_API_KEY', '  test-only  ');
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('contextdev search', () => {
  it('sends one scoped search and preserves rank without following a cursor', async () => {
    const second = { ...result, url: 'https://example.net/guide', published_at: '2026-11-02T00:00:00Z' };
    fetch.mockResolvedValue(Response.json({ results: [result, second], next_cursor: 'more' }));
    const rows = await search({
      query: ' webhooks ', domains: 'example.org, example.net', language: 'en',
      from: '2026-11-01', to: '2026-11-30', limit: 5,
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://api.context.dev/v1/search');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer test-only');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({
      query: 'webhooks', limit: 5,
      index: {
        id: 'web', includeDomains: ['example.org', 'example.net'], languages: ['en'],
        date: { from: '2026-11-01', to: '2026-11-30' },
      },
    });
    expect(rows).toEqual([
      { rank: 1, title: result.title, url: result.url, snippet: result.description, published_at: result.published_at },
      { rank: 2, title: second.title, url: second.url, snippet: second.description, published_at: second.published_at },
    ]);
  });

  it('keeps unknown dates null and strips terminal escapes from page text', async () => {
    fetch.mockResolvedValue(Response.json({ results: [{
      ...result, title: '\x1b[2JExample', description: 'First\nline', published_at: null,
    }] }));
    await expect(search()).resolves.toMatchObject([{ title: 'Example', snippet: 'First line', published_at: null }]);
  });

  it('accepts a single date bound and enforces the requested limit', async () => {
    fetch.mockResolvedValue(Response.json({ results: [result, result] }));
    await expect(search({ from: '2024-02-29', limit: 1 })).resolves.toHaveLength(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body).index.date).toEqual({ from: '2024-02-29' });
  });

  it('omits unused filters and distinguishes no matches from a broken response', async () => {
    fetch.mockResolvedValue(Response.json({ results: [] }));
    await expect(search()).rejects.toThrow(EmptyResultError);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ query: 'webhooks', index: { id: 'web' }, limit: 10 });
  });

  it('requires an explicit key before making any request', async () => {
    vi.stubEnv('CONTEXT_DEV_API_KEY', ' ');
    await expect(search()).rejects.toThrow(ConfigError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { query: ' ' }, { query: 'x'.repeat(501) }, { limit: 0 }, { limit: 101 }, { limit: 1.5 },
    { domains: true }, { domains: 'https://example.org' }, { domains: 'example.org,' },
    { domains: 'example.org,'.repeat(100) + 'example.net' },
    { language: 'english' }, { from: '2026-02-29' }, { to: 'not-a-date' },
    { from: '2026-02-01', to: '2026-01-31' },
  ])('rejects invalid filters before sending a query (%#)', async (args) => {
    await expect(search(args)).rejects.toThrow(ArgumentError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([401, 403, 429, 503])('does not retry or expose response text on HTTP %i', async (status) => {
    fetch.mockResolvedValue(new Response('test-only', { status }));
    const request = search();
    await expect(request).rejects.toThrow([401, 403].includes(status) ? AuthRequiredError : CommandExecutionError);
    await expect(request).rejects.not.toThrow('test-only');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports a timeout without retrying', async () => {
    fetch.mockRejectedValue(new DOMException('test-only', 'TimeoutError'));
    await expect(search()).rejects.toThrow(TimeoutError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not expose failed fetch details or retry redirects', async () => {
    fetch.mockRejectedValue(new TypeError('redirect rejected: test-only'));
    const request = search();
    await expect(request).rejects.toThrow(CommandExecutionError);
    await expect(request).rejects.not.toThrow('test-only');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    'not JSON', '{}', '{"results":{}}', '{"results":[null]}',
    JSON.stringify({ results: [{ ...result, url: 'javascript:alert(1)' }] }),
    JSON.stringify({ results: [{ ...result, published_at: 5 }] }),
    JSON.stringify({ results: [{ ...result, published_at: 'unknown' }] }),
  ])('rejects malformed search data (%#)', async (payload) => {
    fetch.mockResolvedValue(new Response(payload));
    await expect(search()).rejects.toThrow(CommandExecutionError);
  });
});
