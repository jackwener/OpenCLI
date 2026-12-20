import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import './watch-later.js';
import './watch-later-add.js';

const bvid = 'BV1xx411c7mD';
const bvid2 = 'BV1Je9EBnEha';
const bvid3 = 'BV1MV9NBtENN';
const url = `https://www.bilibili.com/video/${bvid}`;
const empty = { code: 0, data: { list: null, count: 0 } };
const filled = { code: 0, data: { list: [{ bvid, title: 'Example', owner: { name: 'Creator' } }] } };
const list = getRegistry().get('bilibili/watch-later').func;
const add = getRegistry().get('bilibili/watch-later-add').func;

function responses(...payloads) {
    const evaluate = vi.fn();
    for (const payload of payloads) evaluate.mockResolvedValueOnce(payload);
    return { evaluate };
}

describe('bilibili watch later', () => {
    it('lists the queue in API order with video links', async () => {
        expect(await list(responses(filled))).toEqual([{ bvid, title: 'Example', author: 'Creator', url }]);
    });

    it('respects --limit without silently clamping valid positive integers', async () => {
        const page = responses({
            code: 0,
            data: {
                list: [
                    { bvid, title: 'First', owner: { name: 'A' } },
                    { bvid: bvid2, title: 'Second', owner: { name: 'B' } },
                    { bvid: bvid3, title: 'Third', owner: { name: 'C' } },
                ],
            },
        });
        expect(await list(page, { limit: 2 })).toEqual([
            { bvid, title: 'First', author: 'A', url: `https://www.bilibili.com/video/${bvid}` },
            { bvid: bvid2, title: 'Second', author: 'B', url: `https://www.bilibili.com/video/${bvid2}` },
        ]);
    });

    it('rejects invalid --limit values with ArgumentError before touching the browser', async () => {
        for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0', '-5', '1.5', 'abc', '', true]) {
            const page = responses(filled);
            await expect(list(page, { limit })).rejects.toBeInstanceOf(ArgumentError);
            expect(page.evaluate).not.toHaveBeenCalled();
        }
    });

    it('throws EmptyResultError when the queue is empty', async () => {
        await expect(list(responses(empty))).rejects.toBeInstanceOf(EmptyResultError);
        await expect(list(responses({ code: 0, data: { list: [] } }))).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('skips entries missing bvid instead of emitting undefined video URLs', async () => {
        const page = responses({
            code: 0,
            data: {
                list: [
                    { title: 'Deleted video', owner: { name: 'Ghost' } },
                    null,
                    { bvid: '   ', title: 'Blank bvid', owner: { name: 'Ghost' } },
                    { bvid, title: 'Valid video', owner: { name: 'Creator' } },
                    { bvid: bvid2, title: 'Second valid', owner: { name: 'Creator 2' } },
                ],
            },
        });
        expect(await list(page, { limit: 2 })).toEqual([
            { bvid, title: 'Valid video', author: 'Creator', url },
            { bvid: bvid2, title: 'Second valid', author: 'Creator 2', url: `https://www.bilibili.com/video/${bvid2}` },
        ]);
    });

    it('throws EmptyResultError when all queue entries lack bvid', async () => {
        const page = responses({
            code: 0,
            data: { list: [{ title: 'Deleted video' }, { bvid: '' }] },
        });
        await expect(list(page)).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('skips an existing entry even when given a part URL', async () => {
        const page = responses(filled);
        expect(await add(page, { video: url + '/?p=2' })).toEqual([{ bvid, status: 'already-saved' }]);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
    });

    it('rejects malformed video identifiers before touching the browser', async () => {
        const page = responses(empty);
        await expect(add(page, { video: 'not-a-bvid' })).rejects.toBeInstanceOf(ArgumentError);
        expect(page.evaluate).not.toHaveBeenCalled();
    });

    it('adds by BVID and verifies membership', async () => {
        const page = responses(empty, { code: 0 }, filled);
        expect(await add(page, { video: bvid })).toEqual([{ bvid, status: 'added' }]);
        expect(page.evaluate.mock.calls[1][0]).toContain('/x/v2/history/toview/add');
    });

    it('surfaces missing confirmation and authentication errors', async () => {
        await expect(add(responses(empty, { code: 0 }, empty), { video: bvid })).rejects.toThrow(/readback/);
        await expect(add(responses(empty, { code: -101 }), { video: bvid })).rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('rejects an unexpected list response before writing', async () => {
        const page = responses({ code: 0, data: {} });
        await expect(add(page, { video: bvid })).rejects.toBeInstanceOf(CommandExecutionError);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
    });
});
