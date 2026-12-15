import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { apiGet } from './utils.js';
import './subtitle.js';

vi.mock('./utils.js', async (original) => ({ ...(await original()), apiGet: vi.fn() }));

const bvid = 'BV1xx411c7mD';
const command = getRegistry().get('bilibili/subtitle');

function fixture({ view = {}, player = {}, end = 30 } = {}) {
    apiGet.mockReset()
        .mockResolvedValueOnce({ code: 0, data: { bvid, cid: 11, ...view } })
        .mockResolvedValueOnce({ code: 0, data: {
            subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//example.com/sub.json' }] },
            ...player,
        } });
    return { evaluate: vi.fn().mockResolvedValue({
        success: true, data: [{ from: 0, to: end, content: '测试' }],
    }) };
}

describe('bilibili subtitle track identity', () => {
    it.each([{ cid: 22 }, { bvid: 'BV1WtAGzYEBm' }])('rejects mismatched player metadata %j before fetching cues', async (player) => {
        const page = fixture({ player });
        await expect(command.func(page, { bvid })).rejects.toThrow(/不匹配/);
        expect(page.evaluate).not.toHaveBeenCalled();
    });

    it('rejects an unrelated long track even when player IDs match', async () => {
        const page = fixture({ view: { duration: 130 }, player: { bvid, cid: '11' }, end: 3275.72 });
        await expect(command.func(page, { bvid })).rejects.toThrow(/时长/);
    });

    it('checks the selected part duration instead of the combined duration', async () => {
        const view = { duration: 900, pages: [{ page: 1, cid: 11, duration: 800 }, { page: 2, cid: 22, duration: 100 }] };
        const page = fixture({ view, player: { cid: 22 }, end: 200 });
        await expect(command.func(page, { bvid, page: '2' })).rejects.toThrow(/时长/);
    });

    it('uses the default cid for multipart videos', async () => {
        const page = fixture({ view: { duration: 900, pages: [{ cid: '11', duration: 100 }] }, end: 200 });
        await expect(command.func(page, { bvid })).rejects.toThrow(/时长/);
    });

    it.each([[undefined, 60], [130, 132], [600, 20]])('allows missing metadata, small drift and silence (%s, %s)', async (duration, end) => {
        const page = fixture({ view: { duration }, player: { cid: '11' }, end });
        await expect(command.func(page, { bvid })).resolves.toMatchObject([{ content: '测试', language: 'ai-zh' }]);
    });
});
