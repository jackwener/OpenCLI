import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import './watch-later.js';
import './watch-later-add.js';

const bvid = 'BV1xx411c7mD';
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
    it('skips an existing entry even when given a part URL', async () => {
        const page = responses(filled);
        expect(await add(page, { video: url + '/?p=2' })).toEqual([{ bvid, status: 'already-saved' }]);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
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
