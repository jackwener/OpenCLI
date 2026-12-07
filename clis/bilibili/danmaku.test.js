import { describe, expect, it, vi } from 'vitest';
import { command } from './danmaku.js';

const bvid = 'BV1xx411c7mD';
const view = { code: 0, data: { pages: [{ page: 1, cid: 41, duration: 900 }, { page: 2, cid: 42, duration: 900 }] } };
// Segment with an item at 361 s followed by an item at 360 s.
const segment = Buffer.from('0a0b10a884163a056c617465720a0d10c0fc153a076561726c696572', 'hex').toString('base64');

describe('bilibili danmaku', () => {
    it('selects the requested part and segment and returns the earliest matching comment', async () => {
        const page = { evaluate: vi.fn().mockResolvedValueOnce(view).mockResolvedValueOnce({ base64: segment }) };
        const result = await command.func(page, { bvid, page: 2, from: '360', limit: 1 });
        expect(result).toMatchObject([{ time: 360, content: 'earlier' }]);
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(page.evaluate.mock.calls[1][0]).toContain('oid=42&segment_index=2');
    });

    it('rejects invalid time ranges before requesting the video', async () => {
        const page = { evaluate: vi.fn() };
        await expect(command.func(page, { bvid, from: '30', to: '20' })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.evaluate).not.toHaveBeenCalled();
    });
});
