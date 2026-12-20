import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { apiGet } from './utils.js';
import './subtitle.js';

vi.mock('./utils.js', async (original) => ({ ...(await original()), apiGet: vi.fn() }));

const bvid = 'BV1xx411c7mD';
const command = getRegistry().get('bilibili/subtitle');

function fixture({ view = {}, player = {}, start = 0, end = 30 } = {}) {
    apiGet.mockReset()
        .mockResolvedValueOnce({ code: 0, data: { bvid, cid: 11, ...view } })
        .mockResolvedValueOnce({ code: 0, data: {
            subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//example.com/sub.json' }] },
            ...player,
        } });
    return { evaluate: vi.fn().mockResolvedValue({
        success: true, data: [{ from: start, to: end, content: '测试' }],
    }) };
}

describe('bilibili subtitle track identity', () => {
    it.each([{ cid: 22 }, { bvid: 'BV1WtAGzYEBm' }])('rejects mismatched player metadata %j before fetching cues', async (player) => {
        const page = fixture({ player });
        await expect(command.func(page, { bvid })).rejects.toThrow(/不匹配/);
        expect(page.evaluate).not.toHaveBeenCalled();
    });

    it('stops before requesting a player for a conflicting view identity', async () => {
        const page = fixture({ view: { bvid: 'BV1WtAGzYEBm' } });
        await expect(command.func(page, { bvid })).rejects.toThrow(/不匹配/);
        expect(apiGet).toHaveBeenCalledTimes(1);
    });

    it('accepts a lowercase BV prefix without folding the case-sensitive video ID', async () => {
        const page = fixture({ player: { bvid } });
        await expect(command.func(page, { bvid: 'bv1xx411c7mD' })).resolves.toHaveLength(1);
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

    it.each([[null, 5], [0, ' '], [false, 5], [-1, 5], [7, 5], ['0x1', 5]])(
        'rejects invalid cue bounds (%j, %j)', async (start, end) => {
            await expect(command.func(fixture({ start, end }), { bvid })).rejects.toThrow(/时间戳/);
        },
    );

    it('accepts numeric strings and zero timestamps', async () => {
        const page = fixture({ start: '0', end: '1.25' });
        await expect(command.func(page, { bvid })).resolves.toMatchObject([{ from: '0.00s', to: '1.25s' }]);
    });

    it.each([[undefined, 60], [130, 132], [600, 20]])('allows missing metadata, small drift and silence (%s, %s)', async (duration, end) => {
        const page = fixture({ view: { duration }, player: { cid: '11' }, end });
        await expect(command.func(page, { bvid })).resolves.toMatchObject([{ content: '测试', language: 'ai-zh' }]);
    });
});


it('does not substitute another language when the requested track is absent', async () => {
    const page = fixture();
    await expect(command.func(page, { bvid, lang: 'en-US' })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    expect(page.evaluate).not.toHaveBeenCalled();
});

it.each([0, ' ', 'bad', 1.5, 9007199254740992])('rejects invalid default cid before requesting a player (%#)', async cid => {
    const page = fixture({ view: { cid } });
    await expect(command.func(page, { bvid })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(page.evaluate).not.toHaveBeenCalled();
});

it('keeps a transport interruption typed without reflecting request details', async () => {
    const page = fixture();
    page.evaluate.mockRejectedValue(Object.assign(new Error('private diagnostic'), { code: 'command_lost' }));
    const error = await command.func(page, { bvid }).catch(e => e);
    expect(error).toMatchObject({ code: 'command_lost' });
    expect(error.message).not.toContain('private');
});

it.each([['HTML', 200], ['body', 503]])('does not trust or echo error documents (%s)', async (type, status) => {
    const page = fixture();
    const text = type === 'HTML' ? '<html>private text</html>' : JSON.stringify({ body: [{ from: 1, to: 2, content: 'private' }] });
    page.evaluate.mockImplementation(source => new Function('fetch', 'return ' + source.trim())(async () => new Response(text, { status })));
    const error = await command.func(page, { bvid }).catch(e => e);
    expect(error).toMatchObject({ code: 'COMMAND_EXEC' });
    expect(error.message).not.toContain('private');
});

it('does not turn malformed cue content into a string', async () => {
    const page = fixture();
    page.evaluate.mockResolvedValue({ success: true, data: [{ from: 1, to: 2, content: {} }] });
    await expect(command.func(page, { bvid })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});
