import * as os from 'node:os';
import * as path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
const { mockHttpDownload, mockMkdirSync, logSpy } = vi.hoisted(() => ({
    mockHttpDownload: vi.fn(),
    mockMkdirSync: vi.fn(),
    logSpy: vi.spyOn(console, 'error').mockImplementation(() => undefined),
}));
vi.mock('@jackwener/opencli/download', async () => {
    const actual = await vi.importActual('@jackwener/opencli/download');
    return { ...actual, httpDownload: mockHttpDownload };
});
vi.mock('node:fs', () => ({
    mkdirSync: mockMkdirSync,
}));
const { buildInstagramDownloadItems, buildInstagramFetchScript, parseInstagramMediaTarget, resolveOutputDir, shortcodeToMediaId, } = await import('./download.js');
let cmd;
beforeAll(() => {
    cmd = getRegistry().get('instagram/download');
    expect(cmd?.func).toBeTypeOf('function');
});
function createPageMock(evaluateResult) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(evaluateResult),
    };
}
describe('instagram download helpers', () => {
    it('parses canonical and username-prefixed Instagram media URLs', () => {
        expect(parseInstagramMediaTarget('https://www.instagram.com/reel/DWg8NuZEj9p/?utm_source=ig_web_copy_link')).toEqual({
            kind: 'reel',
            shortcode: 'DWg8NuZEj9p',
            canonicalUrl: 'https://www.instagram.com/reel/DWg8NuZEj9p/',
        });
        expect(parseInstagramMediaTarget('https://www.instagram.com/nasa/p/DWUR_azCWbN/?img_index=1')).toEqual({
            kind: 'p',
            shortcode: 'DWUR_azCWbN',
            canonicalUrl: 'https://www.instagram.com/p/DWUR_azCWbN/',
        });
    });
    it('rejects unsupported URLs early', () => {
        expect(() => parseInstagramMediaTarget('https://example.com/p/abc')).toThrow(ArgumentError);
        for (const pathname of ['stories/', 'stories/highlights/123/', 'stories/abc/xyz', 'stories/abc/123/extra', 'stories/abc%2Fxyz/']) {
            expect(() => parseInstagramMediaTarget('https://www.instagram.com/' + pathname)).toThrow(ArgumentError);
        }
    });
    it('parses story URLs without treating usernames or numeric IDs as shortcodes', () => {
        expect(parseInstagramMediaTarget('https://instagram.com/stories/Test.user_1/')).toMatchObject({
            kind: 'stories', username: 'test.user_1', storyId: undefined,
        });
        expect(parseInstagramMediaTarget('https://instagram.com/stories/nasa/3956304333007795302?igsh=abc')).toEqual({
            kind: 'stories', username: 'nasa', storyId: '3956304333007795302',
            canonicalUrl: 'https://www.instagram.com/stories/nasa/3956304333007795302/',
        });
    });
    it('builds padded filenames and preserves known file extensions', () => {
        expect(buildInstagramDownloadItems('DWUR_azCWbN', [
            { type: 'image', url: 'https://fixture.cdninstagram.com/photo.webp?foo=1' },
            { type: 'video', url: 'https://fixture.cdninstagram.com/video.mp4?bar=2' },
        ])).toEqual([
            { type: 'image', url: 'https://fixture.cdninstagram.com/photo.webp?foo=1', filename: 'DWUR_azCWbN_01.webp' },
            { type: 'video', url: 'https://fixture.cdninstagram.com/video.mp4?bar=2', filename: 'DWUR_azCWbN_02.mp4' },
        ]);
    });
    it('typed-fails malformed download items instead of passing them to the downloader', () => {
        expect(() => buildInstagramDownloadItems('DWUR_azCWbN', [{ type: 'image', url: 'not-a-valid-url' }]))
            .toThrow('invalid download URL');
        expect(() => buildInstagramDownloadItems('DWUR_azCWbN', [{ type: 'image', url: 'file:///tmp/photo.jpg' }]))
            .toThrow('unsupported download URL');
        expect(() => buildInstagramDownloadItems('DWUR_azCWbN', [{ type: 'cover', url: 'https://fixture.cdninstagram.com/photo.jpg' }]))
            .toThrow('malformed media item');
    });
    it('decodes a shortcode into the media id the info endpoint takes', () => {
        expect(shortcodeToMediaId('DbnndRYRLRm')).toBe('3956304333007795302');
        expect(shortcodeToMediaId('')).toBe('');
        expect(shortcodeToMediaId('not a shortcode')).toBe('');
        expect(shortcodeToMediaId('A')).toBe('');
        expect(shortcodeToMediaId('___________')).toBe('');
    });
    it('requests the media info endpoint instead of a persisted query', () => {
        const script = buildInstagramFetchScript('DbnndRYRLRm');

        expect(script).toContain('/api/v1/media/');
        expect(script).toContain('"3956304333007795302"');
        expect(script).not.toContain('doc_id');
    });
    it('reads media from the info payload, including carousels and videos', async () => {
        const calls = [];
        const read = (payload) => new Function('calls', `return (async () => {
      const fetch = (url, init) => { calls.push([url, init]); return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(${JSON.stringify(JSON.stringify(payload))}) }); };
      return await ${buildInstagramFetchScript('DbnndRYRLRm')};
    })()`)(calls);

        await expect(read({
            items: [
                {
                    code: 'DbnndRYRLRm',
                    media_type: 2,
                    user: { username: 'instagram' },
                    video_versions: [{ url: 'https://fixture.cdninstagram.com/small.mp4', width: 480 }, { url: 'https://fixture.cdninstagram.com/full.mp4', width: 1080 }],
                    image_versions2: { candidates: [{ url: 'https://fixture.cdninstagram.com/cover.jpg', width: 1080 }] },
                },
                { code: 'SecondItem', media_type: 1, image_versions2: { candidates: [{ url: 'https://fixture.cdninstagram.com/other.jpg', width: 1080 }] } },
            ],
        })).resolves.toEqual({
            ok: true,
            shortcode: 'DbnndRYRLRm',
            owner: 'instagram',
            items: [{ type: 'video', url: 'https://fixture.cdninstagram.com/full.mp4' }],
        });
        expect(calls[0][0]).toBe('https://www.instagram.com/api/v1/media/3956304333007795302/info/');
        expect(calls[0][1]).toMatchObject({ credentials: 'include', headers: { 'X-IG-App-ID': '936619743392459' } });

        await expect(read({
            items: [{
                code: 'DbnndRYRLRm',
                media_type: 8,
                user: { username: 'instagram' },
                carousel_media: [
                    { media_type: 1, image_versions2: { candidates: [{ url: 'https://fixture.cdninstagram.com/thumb.jpg', width: 320 }, { url: 'https://fixture.cdninstagram.com/one.jpg', width: 1080 }] } },
                    { media_type: 2, video_versions: [{ url: 'https://fixture.cdninstagram.com/two.mp4', width: 1080 }] },
                ],
            }],
        })).resolves.toMatchObject({
            items: [
                { type: 'image', url: 'https://fixture.cdninstagram.com/one.jpg' },
                { type: 'video', url: 'https://fixture.cdninstagram.com/two.mp4' },
            ],
        });
    });
    it('typed-fails instead of using a cover image when a video carries no renditions', async () => {
        const read = (payload) => new Function(`return (async () => {
      const fetch = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(${JSON.stringify(JSON.stringify(payload))}) });
      return await ${buildInstagramFetchScript('DbnndRYRLRm')};
    })()`)();

        await expect(read({
            items: [{
                code: 'DbnndRYRLRm',
                media_type: 2,
                video_versions: [],
                image_versions2: { candidates: [{ url: 'https://fixture.cdninstagram.com/cover.jpg', width: 1080 }] },
            }],
        })).resolves.toMatchObject({ ok: false, errorCode: 'COMMAND_EXEC', error: expect.stringContaining('video renditions') });

        await expect(read({ items: [] })).resolves.toMatchObject({ ok: false, errorCode: 'PRIVATE_OR_UNAVAILABLE' });
    });
    it('typed-fails malformed media info payloads and wrong shortcode identity', async () => {
        const read = (payload) => new Function(`return (async () => {
      const fetch = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(${JSON.stringify(JSON.stringify(payload))}) });
      return await ${buildInstagramFetchScript('DbnndRYRLRm')};
    })()`)();

        await expect(read({ status: 'ok' })).resolves.toMatchObject({ ok: false, errorCode: 'COMMAND_EXEC', error: expect.stringContaining('malformed items') });
        await expect(read({ status: 'fail', message: 'temporary parser drift' })).resolves.toMatchObject({ ok: false, errorCode: 'COMMAND_EXEC' });
        await expect(read({ items: [{ code: 'DifferentCode', media_type: 1, image_versions2: { candidates: [{ url: 'https://fixture.cdninstagram.com/photo.jpg', width: 1 }] } }] }))
            .resolves.toMatchObject({ ok: false, errorCode: 'COMMAND_EXEC', error: expect.stringContaining('different shortcode') });
        await expect(read({ items: [{ code: 'DbnndRYRLRm', media_type: 8, carousel_media: [] }] }))
            .resolves.toMatchObject({ ok: false, errorCode: 'COMMAND_EXEC', error: expect.stringContaining('carousel metadata returned no media items') });
        await expect(read({ items: [{ code: 'DbnndRYRLRm', media_type: 8, carousel_media: [{ media_type: 1, image_versions2: { candidates: [{ url: 'https://fixture.cdninstagram.com/one.jpg', width: 1 }] } }, { media_type: 2, video_versions: [] }] }] }))
            .resolves.toMatchObject({ ok: false, errorCode: 'COMMAND_EXEC', error: expect.stringContaining('video renditions') });
    });
    it('normalizes fetch failures into typed command errors', async () => {
        const read = () => new Function(`return (async () => {
      const fetch = () => Promise.reject(new Error('network down'));
      return await ${buildInstagramFetchScript('DbnndRYRLRm')};
    })()`)();

        await expect(read()).resolves.toMatchObject({ ok: false, errorCode: 'COMMAND_EXEC', error: expect.stringContaining('request failed') });
    });
    it('treats a status:fail error body as private or unavailable', async () => {
        const read = (payload) => new Function(`return (async () => {
      const fetch = () => Promise.resolve({ ok: false, status: 400, text: () => Promise.resolve(${JSON.stringify(JSON.stringify(payload))}) });
      return await ${buildInstagramFetchScript('DbnndRYRLRm')};
    })()`)();

        await expect(read({ status: 'fail', message: 'Media not found or unavailable' })).resolves.toEqual({ ok: false, errorCode: 'PRIVATE_OR_UNAVAILABLE', error: 'Media not found or unavailable' });
    });
    it('rejects a shortcode that is not in the media id alphabet', () => {
        expect(() => parseInstagramMediaTarget('https://www.instagram.com/p/DWUR%5FazCWbN/')).toThrow(ArgumentError);
        expect(() => parseInstagramMediaTarget('https://www.instagram.com/p/___________/')).toThrow(ArgumentError);
    });
    it('expands a leading ~ in the download path', () => {
        expect(resolveOutputDir('~/Downloads/Instagram')).toBe(path.join(os.homedir(), 'Downloads', 'Instagram'));
        expect(resolveOutputDir('~')).toBe(os.homedir());
        expect(resolveOutputDir('instagram-test')).toBe(path.resolve('instagram-test'));
        expect(resolveOutputDir('')).toBe(path.join(os.homedir(), 'Downloads', 'Instagram'));
    });
});
describe('instagram download command', () => {
    beforeEach(() => {
        mockHttpDownload.mockReset();
        mockMkdirSync.mockClear();
        logSpy.mockClear();
    });
    describe('stories', () => {
        const url = 'https://www.instagram.com/stories/nasa/';
        const photo = {
            pk: '3956304333007795301', media_type: 1,
            image_versions2: { candidates: [
                { width: 320, url: 'https://fixture.cdninstagram.com/thumb.jpg' },
                { width: 1080, url: 'https://fixture.cdninstagram.com/photo.jpg?signature=abc' },
            ] },
        };
        const video = {
            pk: '3956304333007795302', media_type: 2,
            video_versions: [{ url: 'https://fixture.cdninstagram.com/video.mp4' }],
            image_versions2: photo.image_versions2,
        };
        const reel = { user: { username: 'NASA' }, items: [photo, video] };
        const other = { user: { username: 'other' }, items: [photo] };
        function storyPage(data, status = 200, errors, responseUrl = url) {
            // Serve the video PK as an unquoted integer, one higher than the photo PK.
            const json = JSON.stringify({ require: [{ data, errors }] }).replace('"' + video.pk + '"', video.pk);
            const html = `<script>var x = 1;</script><script type="application/json">${json}</script>`;
            const fetch = vi.fn().mockResolvedValue({ status, ok: status === 200, url: responseUrl, text: async () => html });
            const page = createPageMock();
            const window = { location: new URL('https://www.instagram.com/') };
            page.evaluate.mockImplementation(script => new Function('fetch', 'window', 'return ' + script)(fetch, window));
            return { page, fetch };
        }
        it('downloads the requested account in order, without navigating to the player', async () => {
            const { page, fetch } = storyPage({ xdt_api__v1__feed__reels_media: { reels_media: [other, reel] } });
            mockHttpDownload.mockResolvedValue({ success: true, size: 100 });
            await expect(cmd.func(page, { url, path: './downloads' })).resolves.toBeNull();
            expect(page.goto.mock.calls).toEqual([['https://www.instagram.com/']]);
            expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'same-origin' }));
            const dir = path.resolve('downloads', 'stories', 'nasa');
            expect(mockHttpDownload.mock.calls).toEqual([
                ['https://fixture.cdninstagram.com/photo.jpg?signature=abc', path.join(dir, photo.pk + '.jpg'), expect.objectContaining({ timeout: 60000 })],
                ['https://fixture.cdninstagram.com/video.mp4', path.join(dir, video.pk + '.mp4'), expect.objectContaining({ timeout: 120000 })],
            ]);
            expect(logSpy).toHaveBeenCalledWith(`📁 saved: ${dir.replace(os.homedir(), '~')}`);
        });
        it('ignores a failed preload for another account when the requested account loaded', async () => {
            const { page } = storyPage({ preloads: [
                { data: { xdt_api__v1__feed__reels_media: { reels_media: [other] } }, errors: [{ message: 'failed' }] },
                { data: { xdt_api__v1__feed__reels_media: { reels_media: [reel] } } },
            ] });
            mockHttpDownload.mockResolvedValue({ success: true, size: 100 });
            await cmd.func(page, { url });
            expect(mockHttpDownload.mock.calls.map(([src]) => src)).toEqual([
                photo.image_versions2.candidates[1].url, video.video_versions[0].url,
            ]);
        });
        it('matches only the exact 64-bit ID from a connection response', async () => {
            const node = { ...reel, items: [{ ...photo, pk: null }, video] };
            const { page } = storyPage({ xdt_api__v1__feed__reels_media__connection: { edges: [{ node }] } });
            mockHttpDownload.mockResolvedValue({ success: true, size: 100 });
            await cmd.func(page, { url: url + video.pk + '/?igsh=abc' });
            expect(mockHttpDownload).toHaveBeenCalledTimes(1);
            expect(mockHttpDownload.mock.calls[0][1]).toBe(path.join(os.homedir(), 'Downloads', 'Instagram', 'stories', 'nasa', video.pk + '.mp4'));
        });
        it('does not invoke private modules if a page contains only an owner id', async () => {
            const { page, fetch } = storyPage({ props: { user_id: '12345', preload: [] } });
            await expect(cmd.func(page, { url })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(fetch).toHaveBeenCalledTimes(1);
            expect(mockHttpDownload).not.toHaveBeenCalled();
        });
        it('rejects an unrelated final page even when the markup looks like a matching story', async () => {
            const { page } = storyPage({ xdt_api__v1__feed__reels_media: { reels_media: [reel] } }, 200, null, 'https://unrelated.test/stories/nasa/');
            await expect(cmd.func(page, { url })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(mockHttpDownload).not.toHaveBeenCalled();
        });
        it('keeps the exact id when the web client supplies only a composite id', async () => {
            const item = { ...video, pk: null, id: video.pk + '_12345' };
            const { page } = storyPage({ xdt_api__v1__feed__reels_media: { reels_media: [{ ...reel, items: [item] }] } });
            mockHttpDownload.mockResolvedValue({ success: true, size: 100 });
            await cmd.func(page, { url: url + video.pk + '/' });
            expect(path.basename(mockHttpDownload.mock.calls[0][1])).toBe(video.pk + '.mp4');
        });
        it.each([
            ['missing story ID', { reels_media: [reel] }, 'EMPTY_RESULT', '999/'],
            ['empty stories', { reels_media: [] }, 'EMPTY_RESULT'],
            ['conflicting ids', { reels_media: [{ ...reel, items: [{ ...photo, id: video.pk + '_8' }] }] }, 'COMMAND_EXEC'],
            ['duplicate media', { reels_media: [{ ...reel, items: [photo, photo] }] }, 'COMMAND_EXEC'],
            ['unknown media host', { reels_media: [{ ...reel, items: [{ ...video, video_versions: [{ url: 'https://unrelated.test/clip.mp4' }] }] }] }, 'COMMAND_EXEC'],
            ['wrong account', { reels_media: [other] }, 'COMMAND_EXEC'],
            ['wrong item owner', { reels_media: [{ ...reel, items: [{ ...photo, user: other.user }] }] }, 'COMMAND_EXEC'],
            ['video with only a cover', { reels_media: [{ ...reel, items: [{ ...video, video_versions: [] }] }] }, 'COMMAND_EXEC'],
            ['malformed data', { unexpected: [] }, 'COMMAND_EXEC'],
            ['invalid story ID', { reels_media: [{ ...reel, items: [{ ...photo, pk: '../outside' }] }] }, 'COMMAND_EXEC'],
            ['login required', {}, 'AUTH_REQUIRED', '', 403],
            ['rate limit', {}, 'RATE_LIMITED', '', 429],
            ['in-band query error', { reels_media: [] }, 'COMMAND_EXEC', '', 200, [{ message: 'execution error' }]],
            ['partial data from a failed query', { reels_media: [reel] }, 'COMMAND_EXEC', '', 200, [{ message: 'execution error' }]],
        ])('fails before downloading for %s', async (_, data, code, suffix = '', status = 200, errors) => {
            const { page } = storyPage({ xdt_api__v1__feed__reels_media: data }, status, errors);
            await expect(cmd.func(page, { url: url + suffix })).rejects.toMatchObject({ code });
            expect(mockHttpDownload).not.toHaveBeenCalled();
            expect(mockMkdirSync).not.toHaveBeenCalled();
        });
    });
    it('rejects invalid URLs before browser work', async () => {
        const page = createPageMock({ ok: true, items: [] });
        await expect(cmd.func(page, { url: 'https://example.com/not-instagram' })).rejects.toThrow(ArgumentError);
        expect(page.goto.mock.calls).toHaveLength(0);
    });
    it('maps auth failures to AuthRequiredError', async () => {
        const page = createPageMock({ ok: false, errorCode: 'AUTH_REQUIRED', error: 'Instagram login required' });
        await expect(cmd.func(page, { url: 'https://www.instagram.com/p/DWUR_azCWbN/' })).rejects.toThrow(AuthRequiredError);
        expect(mockHttpDownload).not.toHaveBeenCalled();
    });
    it('maps rate limit failures to CliError with RATE_LIMITED code', async () => {
        const page = createPageMock({ ok: false, errorCode: 'RATE_LIMITED', error: 'Please wait a few minutes' });
        await expect(cmd.func(page, { url: 'https://www.instagram.com/p/DWUR_azCWbN/' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
        expect(mockHttpDownload).not.toHaveBeenCalled();
    });
    it('maps private/unavailable failures to CommandExecutionError', async () => {
        const page = createPageMock({ ok: false, errorCode: 'PRIVATE_OR_UNAVAILABLE', error: 'Post may be private' });
        await expect(cmd.func(page, { url: 'https://www.instagram.com/p/DWUR_azCWbN/' })).rejects.toThrow(CommandExecutionError);
        expect(mockHttpDownload).not.toHaveBeenCalled();
    });
    it('throws when no downloadable media is found', async () => {
        const page = createPageMock({ ok: true, shortcode: 'DWUR_azCWbN', items: [] });
        await expect(cmd.func(page, { url: 'https://www.instagram.com/p/DWUR_azCWbN/' })).rejects.toThrow(CommandExecutionError);
        expect(mockHttpDownload).not.toHaveBeenCalled();
    });
    it('unwraps Browser Bridge envelopes before validating metadata', async () => {
        mockHttpDownload.mockResolvedValueOnce({ success: true, size: 120_000 });
        const page = createPageMock({
            session: 'site:instagram',
            data: {
                ok: true,
                shortcode: 'DWUR_azCWbN',
                items: [{ type: 'image', url: 'https://fixture.cdninstagram.com/photo.webp?foo=1' }],
            },
        });

        await expect(cmd.func(page, { url: 'https://www.instagram.com/p/DWUR_azCWbN/', path: './instagram-test' })).resolves.toBeNull();
        expect(mockHttpDownload).toHaveBeenCalledTimes(1);
    });
    it('typed-fails malformed Browser Bridge envelopes and zero-byte downloads', async () => {
        await expect(cmd.func(createPageMock({ session: 'site:instagram' }), { url: 'https://www.instagram.com/p/DWUR_azCWbN/' }))
            .rejects.toThrow('malformed result');

        mockHttpDownload.mockResolvedValueOnce({ success: true, size: 0 });
        await expect(cmd.func(createPageMock({
            ok: true,
            shortcode: 'DWUR_azCWbN',
            items: [{ type: 'image', url: 'https://fixture.cdninstagram.com/photo.webp?foo=1' }],
        }), { url: 'https://www.instagram.com/p/DWUR_azCWbN/' }))
            .rejects.toThrow('Failed to verify downloaded bytes');
    });
    it('downloads media and prints saved directory', async () => {
        mockHttpDownload
            .mockResolvedValueOnce({ success: true, size: 120_000 })
            .mockResolvedValueOnce({ success: true, size: 8_200_000 });
        const page = createPageMock({
            ok: true,
            shortcode: 'DWUR_azCWbN',
            items: [
                { type: 'image', url: 'https://fixture.cdninstagram.com/photo.webp?foo=1' },
                { type: 'video', url: 'https://fixture.cdninstagram.com/video.mp4?bar=2' },
            ],
        });
        const result = await cmd.func(page, {
            url: 'https://www.instagram.com/nasa/p/DWUR_azCWbN/?img_index=1',
            path: './instagram-test',
        });
        expect(result).toBeNull();
        expect(page.goto.mock.calls[0]?.[0]).toBe('https://www.instagram.com/p/DWUR_azCWbN/');
        expect(mockHttpDownload).toHaveBeenNthCalledWith(1, 'https://fixture.cdninstagram.com/photo.webp?foo=1', expect.stringContaining('instagram-test/DWUR_azCWbN/DWUR_azCWbN_01.webp'), expect.objectContaining({ timeout: 60000 }));
        expect(mockHttpDownload).toHaveBeenNthCalledWith(2, 'https://fixture.cdninstagram.com/video.mp4?bar=2', expect.stringContaining('instagram-test/DWUR_azCWbN/DWUR_azCWbN_02.mp4'), expect.objectContaining({ timeout: 120000 }));
        const savedDir = path.join(path.resolve('instagram-test'), 'DWUR_azCWbN');
        const displayed = savedDir.startsWith(os.homedir()) ? `~${savedDir.slice(os.homedir().length)}` : savedDir;
        expect(logSpy).toHaveBeenCalledWith(`📁 saved: ${displayed}`);
    });
    it('expands the home shorthand the path default carries', async () => {
        mockHttpDownload.mockResolvedValueOnce({ success: true, size: 120_000 });
        const page = createPageMock({
            ok: true,
            shortcode: 'DWUR_azCWbN',
            items: [
                { type: 'image', url: 'https://fixture.cdninstagram.com/photo.webp?foo=1' },
            ],
        });
        await cmd.func(page, { url: 'https://www.instagram.com/p/DWUR_azCWbN/', path: '~/Downloads/Instagram' });
        expect(mockHttpDownload).toHaveBeenCalledWith('https://fixture.cdninstagram.com/photo.webp?foo=1', expect.stringContaining(`${os.homedir()}/Downloads/Instagram/DWUR_azCWbN/DWUR_azCWbN_01.webp`), expect.objectContaining({ timeout: 60000 }));
    });
});

describe('Instagram download boundaries', () => {
    it.each(['stories/.../', 'stories/a./', 'stories/name/999999999999999999999999/', 'stories/highlights/123/'])('validates %s before loading a page', pathname => {
        expect(() => parseInstagramMediaTarget('https://www.instagram.com/' + pathname)).toThrow(ArgumentError);
    });
    it('restricts direct and redirected downloads, and uses a media extension', async () => {
        const photo = { type: 'image', url: 'https://fixture.cdninstagram.com/photo.html' };
        expect(buildInstagramDownloadItems('abc', [photo])[0].filename).toBe('abc_01.jpg');
        const page = createPageMock({ ok: true, shortcode: 'abc', items: [photo] });
        mockHttpDownload.mockReset().mockResolvedValue({ success: true, size: 15 });
        await cmd.func(page, { url: 'https://www.instagram.com/p/abc/' });
        const allowed = mockHttpDownload.mock.calls[0][2].allowHttpUrl;
        expect(allowed('https://fixture.fbcdn.net/file.jpg')).toBe(true);
        expect(allowed('https://cdninstagram.com.other.test/file.jpg')).toBe(false);
        expect(allowed('http://fixture.fbcdn.net/file.jpg')).toBe(false);
    });
    it('rejects an unexpected account or item before creating files', async () => {
        mockMkdirSync.mockClear();
        mockHttpDownload.mockReset();
        const page = createPageMock({ ok: true, shortcode: 'other', items: [{ type: 'image', url: 'https://fixture.cdninstagram.com/file.jpg' }] });
        await expect(cmd.func(page, { url: 'https://www.instagram.com/p/abc/' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(mockMkdirSync).not.toHaveBeenCalled();
    });
});

it.each([[429, 'RATE_LIMITED'], [403, 'AUTH_REQUIRED'], [401, 'AUTH_REQUIRED']])(
    'classifies HTTP %d before parsing a non-JSON media response', async (status, errorCode) => {
        const fetch = vi.fn(async () => new Response('<html>private detail</html>', { status }));
        const run = new Function('fetch', 'return ' + buildInstagramFetchScript('abc').trim());
        await expect(run(fetch)).resolves.toMatchObject({ ok: false, errorCode });
        expect(fetch).toHaveBeenCalledTimes(1);
    },
);
it('keeps arbitrary media response details out of the result', async () => {
    const run = new Function('fetch', 'return ' + buildInstagramFetchScript('abc').trim());
    const result = await run(async () => Response.json({ status: 'fail', message: 'private detail' }));
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('private detail');
});
