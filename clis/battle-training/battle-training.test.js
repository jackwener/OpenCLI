import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './ladder.js';
import './matches.js';

const ladder = getRegistry().get('battle-training/ladder');
const matches = getRegistry().get('battle-training/matches');
const bot = 'blue-1';
const blue = { bot, rating_before: 996, rating_after: 1011 };
const red = { bot: 'red' };
const set = { id: 'm_1', a: red, b: blue, status: 'done', winner: 1 };

afterEach(() => vi.unstubAllGlobals());

describe('battle.training public data', () => {
    it('passes a standings name into matches and scores sets from either side', async () => {
        const request = vi.fn()
            .mockResolvedValueOnce(Response.json({ entries: [{ rank: 3, bot, draws: 0 }, { rank: 4, bot: 'red' }] }))
            .mockResolvedValueOnce(Response.json({ name: bot, matches: [
                set,
                { ...set, id: 'm_2', a: { bot }, b: red },
                { ...set, id: 'm_3', winner: null },
                { ...set, id: 'm_4', status: 'running', winner: null },
            ] }));
        vi.stubGlobal('fetch', request);
        const standings = await ladder.func({ limit: 1 });
        expect(standings).toHaveLength(1);
        expect(standings[0]).toMatchObject({ rank: 3, bot, draws: 0, rating: null });
        const rows = await matches.func({ bot: standings[0].bot });
        expect(request.mock.calls.map(([url]) => url)).toEqual([
            'https://api.battle.training/api/ladder',
            'https://api.battle.training/api/bots/blue-1',
        ]);
        expect(rows.map(row => row.result)).toEqual(['win', 'loss', 'draw', null]);
        expect(rows[0]).toMatchObject({ opponent: 'red', rating_change: 15, url: 'https://battle.training/watch?match=m_1' });
        expect(rows[1].rating_change).toBeNull();
    });

    it('rejects unsafe paths and out-of-range limits before fetching', async () => {
        vi.stubGlobal('fetch', vi.fn());
        await expect(matches.func({ bot: '../me' })).rejects.toMatchObject({ code: 'ARGUMENT' });
        await expect(matches.func({ bot, limit: 51 })).rejects.toMatchObject({ code: 'ARGUMENT' });
        await expect(ladder.func({ limit: 0 })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('distinguishes an empty history from incomplete data and throttling', async () => {
        vi.stubGlobal('fetch', vi.fn()
            .mockResolvedValueOnce(Response.json({ name: bot, matches: [] }))
            .mockResolvedValueOnce(Response.json({ name: bot, matches: [{ ...set, winner: undefined }] }))
            .mockResolvedValueOnce(Response.json({ name: bot, matches: [{ ...set, b: red }] }))
            .mockResolvedValueOnce(new Response(null, { status: 429 })));
        await expect(matches.func({ bot })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
        await expect(matches.func({ bot })).rejects.toThrow(/winner/);
        await expect(matches.func({ bot })).rejects.toThrow(/unrelated/);
        await expect(ladder.func({})).rejects.toThrow(/429/);
    });
});
