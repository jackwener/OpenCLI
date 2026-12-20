import { afterEach, describe, it, expect, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import '../sinablog/search.js';
import '../substack/search.js';
import '../arxiv/search.js';

afterEach(() => vi.unstubAllGlobals());

describe.each(['sinablog', 'substack'])('%s public search', site => {
    const run = (args = {}) => getRegistry().get(site + '/search').func({ keyword: 'fixture', ...args });

    it('rejects out-of-range limits before doing any work', async () => {
        const fetch = vi.fn(async () => Response.json({ results: [], data: { list: [] } }));
        vi.stubGlobal('fetch', fetch);
        await expect(run({ limit: 51 })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('reports malformed results even when the endpoint returned 200', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'unavailable' })));
        await expect(run()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        if (site === 'substack') await expect(run({ type: 'publications' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it('uses a typed failure for malformed JSON', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('<html/>')));
        await expect(run()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });
});

it.each(['sinablog', 'substack', 'arxiv'])('bounds %s search through body consumption', async site => {
    const fetch = vi.fn(async () => ({
        ok: true,
        text: async () => { throw new DOMException('body timeout', 'TimeoutError'); },
        json: async () => { throw new DOMException('body timeout', 'TimeoutError'); },
    }));
    vi.stubGlobal('fetch', fetch);
    await expect(getRegistry().get(site + '/search').func({ keyword: 'fixture', query: 'fixture' }))
        .rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
});
