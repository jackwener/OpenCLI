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
            mockApiGet.mockResolvedValue({ code: 0, data: { result: [{ title: '<em>rust</em> 入门' }] } });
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
