import { afterEach, describe, expect, it, vi } from 'vitest';
import { executePipeline } from '@jackwener/opencli/pipeline';
import { getRegistry } from '@jackwener/opencli/registry';
import './ask.js';
import './best.js';
import './jobs.js';
import './new.js';
import './show.js';
import './top.js';

const LISTINGS = ['ask', 'best', 'jobs', 'new', 'show', 'top'];

// The Firebase API returns the ids of a whole listing, then one item per id.
function stubListing(total, overrides = {}) {
    const fetchMock = vi.fn(async (url) => {
        const id = Number(/\/item\/(\d+)\.json$/.exec(url)?.[1]);
        const body = id
            ? (id in overrides ? overrides[id] : { id, title: `Story ${id}`, by: 'pg', score: 1, descendants: 0 })
            : Array.from({ length: total }, (_, index) => index + 1);
        return { ok: true, status: 200, statusText: 'OK', json: async () => body };
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

function run(name, limit) {
    return executePipeline(null, getRegistry().get(`hackernews/${name}`).pipeline, { args: { limit } });
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('hackernews listings', () => {
    it.each(LISTINGS)('%s returns as many rows as --limit asks for', async (name) => {
        stubListing(200);

        const rows = await run(name, 120);

        expect(rows).toHaveLength(120);
        expect(rows.at(-1)).toMatchObject({ rank: 120, id: 120, title: 'Story 120' });
    });

    it('fills the places of deleted, dead and missing items', async () => {
        stubListing(200, { 1: null, 2: { id: 2, deleted: true }, 60: { id: 60, title: 'Dead', dead: true } });

        const rows = await run('top', 60);

        expect(rows).toHaveLength(60);
        expect(rows.map((row) => row.id)).not.toContain(60);
        expect(rows.at(-1)).toMatchObject({ rank: 60, id: 63 });
    });

    it('requests only the asked stories plus a small reserve', async () => {
        const fetchMock = stubListing(200);

        await run('top', 5);

        expect(fetchMock).toHaveBeenCalledTimes(1 + 15);
    });
});
