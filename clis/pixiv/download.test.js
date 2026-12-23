import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { createPageMock } from '../test-utils.js';
// Mock download dependencies before importing the adapter
const { mockHttpDownload, mockMkdirSync } = vi.hoisted(() => ({
    mockHttpDownload: vi.fn(),
    mockMkdirSync: vi.fn(),
}));
vi.mock('@jackwener/opencli/download', () => ({
    httpDownload: mockHttpDownload,
}));
vi.mock('node:fs', () => ({
    mkdirSync: mockMkdirSync,
}));
// Now import the adapter (after mocks are set up)
await import('./download.js');
let cmd;
beforeAll(() => {
    cmd = getRegistry().get('pixiv/download');
    expect(cmd?.func).toBeTypeOf('function');
});
describe('pixiv download', () => {
    beforeEach(() => {
        mockHttpDownload.mockReset();
        mockMkdirSync.mockReset();
    });
    it.each(['abc', 'https://evil.example/artworks/12345', 'https://pixiv.net.evil.example/artworks/12345', 'https://user:pass@www.pixiv.net/artworks/12345'])('rejects invalid artwork reference %s before I/O', async (reference) => {
        const page = createPageMock([]);
        await expect(cmd.func(page, { 'illust-id': reference, output: '/tmp/test' })).rejects.toThrow(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
        expect(mockMkdirSync).not.toHaveBeenCalled();
    });
    it('throws AuthRequiredError on 403', async () => {
        const page = createPageMock([{ __httpError: 403 }]);
        await expect(cmd.func(page, { 'illust-id': '12345', output: '/tmp/test' })).rejects.toThrow(AuthRequiredError);
    });
    it('throws CommandExecutionError on 404', async () => {
        const page = createPageMock([{ __httpError: 404 }]);
        await expect(cmd.func(page, { 'illust-id': '12345', output: '/tmp/test' })).rejects.toThrow(CommandExecutionError);
    });
    it('throws CommandExecutionError on non-auth HTTP failure', async () => {
        const page = createPageMock([{ __httpError: 500 }]);
        await expect(cmd.func(page, { 'illust-id': '12345', output: '/tmp/test' })).rejects.toThrow(CommandExecutionError);
    });
    it('throws EmptyResultError when no images found', async () => {
        const page = createPageMock([{ body: [] }]);
        await expect(cmd.func(page, { 'illust-id': '12345', output: '/tmp/test' }))
            .rejects.toThrow(EmptyResultError);
    });
    it('throws CommandExecutionError when pages payload is malformed', async () => {
        const page = createPageMock([{ body: { pages: [] } }]);
        await expect(cmd.func(page, { 'illust-id': '12345', output: '/tmp/test' }))
            .rejects.toThrow(CommandExecutionError);
    });
    it('throws CommandExecutionError when pages payload is null', async () => {
        const page = createPageMock([{ body: null }]);
        await expect(cmd.func(page, { 'illust-id': '12345', output: '/tmp/test' }))
            .rejects.toThrow(CommandExecutionError);
    });
    it.each(['12345', 'https://www.pixiv.net/artworks/12345', 'https://www.pixiv.net/en/artworks/12345?from=search'])('downloads %s with normalized paths and Referer', async (reference) => {
        mockHttpDownload.mockResolvedValue({ success: true, size: 1024000 });
        const page = createPageMock([
            {
                body: [
                    { urls: { original: 'https://i.pximg.net/img-original/img/2025/01/01/00/00/00/12345_p0.png' } },
                    { urls: { original: 'https://i.pximg.net/img-original/img/2025/01/01/00/00/00/12345_p1.jpg' } },
                ],
            },
        ]);
        const result = (await cmd.func(page, { 'illust-id': reference, output: '/tmp/test' }));
        expect(page.evaluate.mock.calls[0][0]).toContain('/ajax/illust/12345/pages');
        expect(result).toHaveLength(2);
        expect(result[0]).toMatchObject({ index: 1, type: 'image', status: 'success' });
        expect(result[1]).toMatchObject({ index: 2, type: 'image', status: 'success' });
        expect(mockMkdirSync).toHaveBeenCalledWith(expect.stringMatching(/12345$/), { recursive: true });
        // Verify Referer header was passed
        expect(mockHttpDownload).toHaveBeenCalledTimes(2);
        const firstCallOpts = mockHttpDownload.mock.calls[0][2];
        expect(firstCallOpts).not.toHaveProperty('cookies');
        expect(firstCallOpts.headers).toEqual({ Referer: 'https://www.pixiv.net/' });
    });
    it('rejects a non-Pixiv image before sending a request', async () => {
        const page = createPageMock([{ body: [{ urls: { original: 'https://i.pximg.net.example.test/a.jpg' } }] }]);
        const rows = await cmd.func(page, { 'illust-id': '12345', output: '/tmp/test' });
        expect(rows[0].status).toBe('failed');
        expect(mockHttpDownload).not.toHaveBeenCalled();
    });
    it('handles individual download failures gracefully', async () => {
        mockHttpDownload
            .mockResolvedValueOnce({ success: true, size: 512000 })
            .mockRejectedValueOnce(new Error('Connection timeout'));
        const page = createPageMock([
            {
                body: [
                    { urls: { original: 'https://i.pximg.net/img/12345_p0.png' } },
                    { urls: { original: 'https://i.pximg.net/img/12345_p1.png' } },
                ],
            },
        ]);
        const result = (await cmd.func(page, { 'illust-id': '12345', output: '/tmp/test' }));
        expect(result).toHaveLength(2);
        expect(result[0].status).toBe('success');
        expect(result[1].status).toBe('failed');
        expect(result[1].size).toBe('Connection timeout');
    });
});
