import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockApiGet } = vi.hoisted(() => ({ mockApiGet: vi.fn() }));
vi.mock('./utils.js', async (importOriginal) => ({
    ...(await importOriginal()),
    apiGet: mockApiGet,
}));

import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './search.js';

const command = getRegistry().get('bilibili/search');

describe('bilibili search --within-days', () => {
    beforeEach(() => {
        mockApiGet.mockReset();
    });

    it('passes no publish-time window by default', async () => {
        mockApiGet.mockResolvedValue({ code: 0, data: { result: [] } });
        await command.func({}, { query: 'rust', limit: 1 });
        expect(mockApiGet.mock.calls[0][2].params).toEqual({ search_type: 'video', keyword: 'rust', page: 1 });
    });

    it('--within-days asks the API for videos published in the last N days', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-11-15T00:00:00Z'));
        try {
            mockApiGet.mockResolvedValue({ code: 0, data: { result: [{ title: '<em>rust</em> 入门', bvid: 'BV1xx411c7mD' }] } });
            const [row] = await command.func({}, { query: 'rust', limit: 1, 'within-days': 7 });
            const [, path, opts] = mockApiGet.mock.calls[0];
            const now = Math.floor(Date.parse('2026-11-15T00:00:00Z') / 1000);
            expect(path).toBe('/x/web-interface/wbi/search/type');
            expect(opts.signed).toBe(true);
            expect(opts.params).toEqual({
                search_type: 'video',
                keyword: 'rust',
                page: 1,
                pubtime_begin_s: now - 7 * 86400,
                pubtime_end_s: now,
            });
            expect(row.title).toBe('rust 入门');
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([['video', -1], ['video', 1e12], ['user', 7]])(
        'rejects unsupported %s search window %i before querying', async (type, days) => {
            await expect(command.func({}, { query: 'rust', type, 'within-days': days })).rejects.toBeInstanceOf(ArgumentError);
            expect(mockApiGet).not.toHaveBeenCalled();
        },
    );

    it('keeps a failed query distinct from an empty result', async () => {
        mockApiGet.mockResolvedValue({ code: -400, message: 'bad request' });
        await expect(command.func({}, { query: 'rust' })).rejects.toBeInstanceOf(CommandExecutionError);
    });
});


it.each([{ type: 'typo' }, { query: '   ' }, { page: 0 }, { limit: -1 }, { limit: 0 }])('rejects invalid search parameters before I/O (%#)', async args => {
    mockApiGet.mockReset().mockResolvedValue({ code: 0, data: { result: [] } });
    await expect(command.func({}, { query: 'test', ...args })).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(mockApiGet).not.toHaveBeenCalled();
});

it.each([['video', { bvid: 'bad' }], ['user', { mid: 9007199254740992 }]])('rejects invalid %s identities', async (type, item) => {
    mockApiGet.mockResolvedValue({ code: 0, data: { result: [item] } });
    await expect(command.func({}, { type, query: 'test' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});

it('skips paid course entries from video search so --limit still returns videos', async () => {
    mockApiGet.mockResolvedValue({ code: 0, data: { result: [
        { type: 'video', title: 'one', bvid: 'BV1xx411c7mD', play: 10 },
        { type: 'ketang', title: 'course', bvid: '', aid: 138307654 },
        { type: 'video', title: 'two', bvid: 'BV1yy411c7mD', play: 20 },
    ] } });
    const rows = await command.func({}, { query: 'test', limit: 2 });
    expect(rows.map(row => row.bvid)).toEqual(['BV1xx411c7mD', 'BV1yy411c7mD']);
    expect(rows.map(row => row.rank)).toEqual([1, 2]);
});

it('returns an empty list when a page contains only course entries', async () => {
    mockApiGet.mockResolvedValue({ code: 0, data: { result: [{ type: 'ketang', title: 'course', bvid: '' }] } });
    await expect(command.func({}, { query: 'test' })).resolves.toEqual([]);
});

it('still rejects a malformed entry marked as a video', async () => {
    mockApiGet.mockResolvedValue({ code: 0, data: { result: [{ type: 'video', title: 'test', bvid: '' }] } });
    await expect(command.func({}, { query: 'test' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});

it('distinguishes a missing video metric from an explicit zero', async () => {
    mockApiGet.mockResolvedValue({ code: 0, data: { result: [{ title: 'test', bvid: 'BV1xx411c7mD', like: 0 }] } });
    await expect(command.func({}, { query: 'test' })).resolves.toMatchObject([{ plays: null, score: null, likes: 0, pubdate_ts: null }]);
});

it('links a video search row to detail and subtitle by exact BVID', async () => {
    const bvid = 'BV1xx411c7mD';
    mockApiGet.mockResolvedValue({ code: 0, data: { result: [{ title: 'fixture', bvid, play: '1.2万' }] } });
    const [row] = await command.func({}, { query: 'fixture' });
    expect(command.columns).toContain('bvid');
    expect(row).toMatchObject({ bvid, url: 'https://www.bilibili.com/video/' + bvid, plays: 12000 });
});
