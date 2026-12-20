import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import {
    ArgumentError,
    AuthRequiredError,
    CommandExecutionError,
    EmptyResultError,
    TimeoutError,
} from '@jackwener/opencli/errors';
import './search.js';

function response(payload, { status = 200, jsonError } = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: jsonError
            ? vi.fn().mockRejectedValue(jsonError)
            : vi.fn().mockResolvedValue(payload),
    };
}

function makePage({ initialData, responses = [], cookies, loggedIn = true, fetchImpl } = {}) {
    const fetchMock = fetchImpl || vi.fn().mockImplementation(async () => responses.shift());
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        getCookies: vi.fn().mockResolvedValue(cookies ?? [{ name: '__Secure-3PAPISID', value: 'secret-cookie' }]),
        evaluate: vi.fn(async (script) => {
            const previousWindow = globalThis.window;
            const previousFetch = globalThis.fetch;
            globalThis.window = {
                ytInitialData: initialData ?? payload([]),
                ytcfg: {
                    data_: {
                        INNERTUBE_API_KEY: 'test-key',
                        INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '1.0' } },
                        LOGGED_IN: loggedIn,
                    },
                    get: (key) => key === 'LOGGED_IN' ? loggedIn : undefined,
                },
            };
            globalThis.fetch = fetchMock;
            try {
                return await eval(script);
            }
            finally {
                globalThis.window = previousWindow;
                globalThis.fetch = previousFetch;
            }
        }),
        __fetchMock: fetchMock,
    };
}

function text(value) {
    return { runs: [{ text: value }] };
}

function video(id, {
    title = 'First video',
    channel = 'First channel',
    views = '1K views',
    duration = '10:00',
    published = '1 day ago',
    url = `/watch?v=${id}`,
    avatars = null,
} = {}) {
    const renderer = {
        videoId: id,
        title: text(title),
        ownerText: text(channel),
        viewCountText: { simpleText: views },
        lengthText: { simpleText: duration },
        publishedTimeText: { simpleText: published },
        navigationEndpoint: { commandMetadata: { webCommandMetadata: { url } } },
    };
    if (avatars) {
        renderer.channelThumbnailSupportedRenderers = {
            channelThumbnailWithLinkRenderer: { thumbnail: { thumbnails: avatars } },
        };
    }
    return { videoRenderer: renderer };
}

function channel(id = 'channel-id') {
    return {
        channelRenderer: {
            channelId: id,
            title: { simpleText: 'OpenAI' },
            subscriberCountText: { simpleText: '@OpenAI' },
            videoCountText: { simpleText: '2M subscribers' },
            navigationEndpoint: {
                browseEndpoint: { browseId: id, canonicalBaseUrl: '/@OpenAI' },
                commandMetadata: { webCommandMetadata: { url: '/@OpenAI' } },
            },
        },
    };
}

function playlistLockup(id = 'playlist-id') {
    return {
        lockupViewModel: {
            contentId: id,
            contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
            metadata: {
                lockupMetadataViewModel: {
                    title: { content: 'OpenAI for Business' },
                    metadata: {
                        contentMetadataViewModel: {
                            metadataRows: [{
                                metadataParts: [
                                    { text: { content: 'OpenAI' } },
                                    { text: { content: 'Playlist' } },
                                ],
                            }],
                        },
                    },
                },
            },
        },
    };
}

function shortLockup(id = 'short-id') {
    return {
        shortsLockupViewModel: {
            onTap: {
                innertubeCommand: {
                    commandMetadata: { webCommandMetadata: { url: `/shorts/${id}` } },
                    reelWatchEndpoint: { videoId: id },
                },
            },
            overlayMetadata: {
                primaryText: { content: 'OpenAI short' },
                secondaryText: { content: '1.1K views' },
            },
        },
    };
}

function continuation(token) {
    return {
        continuationItemRenderer: {
            continuationEndpoint: { continuationCommand: { token } },
        },
    };
}

function message(value) {
    return { messageRenderer: { text: text(value) } };
}

function payload(items, { loggedOut = false } = {}) {
    return {
        responseContext: { mainAppWebResponseContext: { loggedOut } },
        contents: { items },
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('youtube search', () => {
    it('paginates authenticated continuations and preserves the column contract', async () => {
        const page = makePage({
            initialData: payload([
                video('first', { url: '/watch?v=first&t=1s' }),
                continuation('next-token'),
            ]),
            responses: [response(payload([
                video('second', {
                    title: 'Second video',
                    channel: 'Second channel',
                    views: '2K views',
                    duration: '11:00',
                    published: '2 days ago',
                }),
                continuation('unused-token'),
            ]))],
        });

        await expect(getRegistry().get('youtube/search').func(page, {
            query: 'open cli',
            limit: 2,
        })).resolves.toEqual([
            {
                rank: 1,
                title: 'First video',
                channel: 'First channel',
                channel_avatar: '',
                video_id: 'first',
                views: '1K views',
                duration: '10:00',
                published: '1 day ago',
                url: 'https://www.youtube.com/watch?v=first&t=1s',
            },
            {
                rank: 2,
                title: 'Second video',
                channel: 'Second channel',
                channel_avatar: '',
                video_id: 'second',
                views: '2K views',
                duration: '11:00',
                published: '2 days ago',
                url: 'https://www.youtube.com/watch?v=second',
            },
        ]);

        expect(page.goto).toHaveBeenCalledWith('https://www.youtube.com/results?search_query=open%20cli');
        expect(page.wait).toHaveBeenCalledWith(3);
        expect(page.__fetchMock).toHaveBeenCalledTimes(1);
        const request = page.__fetchMock.mock.calls[0][1];
        expect(JSON.parse(request.body)).toMatchObject({ continuation: 'next-token' });
        expect(request.headers.Authorization).toMatch(/^SAPISIDHASH \d+_[a-f0-9]{40}$/);
        expect(request.headers['X-Origin']).toBe('https://www.youtube.com');
    });

    it('does not fetch an unused cursor after satisfying the limit', async () => {
        const page = makePage({ initialData: payload([video('first'), continuation('unused')]) });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 1 }))
            .resolves.toHaveLength(1);
        expect(page.__fetchMock).not.toHaveBeenCalled();
    });

    it('supports a signed-out public continuation without an Authorization header', async () => {
        const page = makePage({
            loggedIn: false,
            cookies: [],
            initialData: payload([video('first'), continuation('next')], { loggedOut: true }),
            responses: [response(payload([video('second')], { loggedOut: true }))],
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .resolves.toHaveLength(2);
        expect(page.__fetchMock.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
    });

    it('requires SAPISID only when a signed-in result needs a continuation', async () => {
        const page = makePage({
            cookies: [],
            initialData: payload([video('first'), continuation('next')]),
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(AuthRequiredError);
        expect(page.__fetchMock).not.toHaveBeenCalled();
    });

    it('maps a logged-out continuation from a signed-in page to AuthRequiredError', async () => {
        const page = makePage({
            initialData: payload([video('first'), continuation('next')]),
            responses: [response(payload([video('second')], { loggedOut: true }))],
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(AuthRequiredError);
    });

    it.each([0, -1, 1.5, 51, 'bad'])('rejects invalid limit %s before navigation', async (limit) => {
        const page = makePage();
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit }))
            .rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it.each([
        { query: '' },
        { query: 'test', type: 'movie' },
        { query: 'test', upload: 'decade' },
        { query: 'test', sort: 'popular' },
    ])('rejects invalid args before navigation: %o', async (kwargs) => {
        const page = makePage();
        await expect(getRegistry().get('youtube/search').func(page, kwargs))
            .rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('preserves type > upload > sort filter priority', async () => {
        const page = makePage({ initialData: payload([shortLockup()]) });
        await getRegistry().get('youtube/search').func(page, {
            query: 'test',
            type: 'shorts',
            upload: 'today',
            sort: 'views',
            limit: 1,
        });
        expect(page.goto).toHaveBeenCalledWith(
            'https://www.youtube.com/results?search_query=test&sp=EgIQCQ%3D%3D',
        );
    });

    it('exposes the channel avatar (largest thumbnail) and video_id from videoRenderer', async () => {
        const page = makePage({
            initialData: payload([video('first', {
                avatars: [
                    { url: 'https://yt3.ggpht.com/small=s48', width: 48, height: 48 },
                    { url: 'https://yt3.ggpht.com/large=s68', width: 68, height: 68 },
                ],
            })]),
        });
        const [row] = await getRegistry().get('youtube/search').func(page, { query: 'test', limit: 1 });
        expect(row.channel_avatar).toBe('https://yt3.ggpht.com/large=s68');
        expect(row.video_id).toBe('first');
    });

    it('normalizes current channel renderer results', async () => {
        const page = makePage({ initialData: payload([channel()]) });
        await expect(getRegistry().get('youtube/search').func(page, {
            query: 'OpenAI', type: 'channel', limit: 1,
        })).resolves.toEqual([{
            rank: 1,
            title: 'OpenAI',
            channel: '@OpenAI',
            channel_avatar: '',
            video_id: '',
            views: '2M subscribers',
            duration: 'CHANNEL',
            published: '',
            url: 'https://www.youtube.com/@OpenAI',
            // Ids and numeric counts alongside the display text.
            channel_id: 'channel-id',
            handle: '@OpenAI',
            subscribers: '2M subscribers',
            subscribers_count: 2000000,
            video_count: null,
            description: null,
        }]);
    });

    it('does not copy videoCountText into subscribers when subscriberCountText holds the handle', async () => {
        const item = {
            channelRenderer: {
                channelId: 'UCvideoonly',
                title: { simpleText: 'Handle Channel' },
                subscriberCountText: { simpleText: '@handle' },
                videoCountText: { simpleText: '345 videos' },
                navigationEndpoint: {
                    browseEndpoint: { browseId: 'UCvideoonly', canonicalBaseUrl: '/@handle' },
                    commandMetadata: { webCommandMetadata: { url: '/@handle' } },
                },
            },
        };
        const page = makePage({ initialData: payload([item]) });
        const [row] = await getRegistry().get('youtube/search').func(page, {
            query: 'handle', type: 'channel', limit: 1,
        });
        expect(row).toMatchObject({
            channel_id: 'UCvideoonly',
            handle: '@handle',
            subscribers: null,
            subscribers_count: null,
            video_count: 345,
            views: '345 videos',
        });
    });

    it('normalizes current playlist lockup results', async () => {
        const page = makePage({ initialData: payload([playlistLockup()]) });
        await expect(getRegistry().get('youtube/search').func(page, {
            query: 'OpenAI', type: 'playlist', limit: 1,
        })).resolves.toEqual([{
            rank: 1,
            title: 'OpenAI for Business',
            channel: 'OpenAI',
            channel_avatar: '',
            video_id: '',
            views: '',
            duration: 'PLAYLIST',
            published: '',
            url: 'https://www.youtube.com/playlist?list=playlist-id',
        }]);
    });

    it('normalizes current shorts lockup results', async () => {
        const page = makePage({ initialData: payload([shortLockup()]) });
        await expect(getRegistry().get('youtube/search').func(page, {
            query: 'OpenAI', type: 'shorts', limit: 1,
        })).resolves.toEqual([{
            rank: 1,
            title: 'OpenAI short',
            channel: '',
            channel_avatar: '',
            video_id: 'short-id',
            views: '1.1K views',
            duration: 'SHORT',
            published: '',
            url: 'https://www.youtube.com/shorts/short-id',
        }]);
    });

    it.each([
        [response({}, { status: 500 })],
        [response(null, { jsonError: new SyntaxError('bad json') })],
        [response({ error: { code: 400, status: 'INVALID_ARGUMENT' } })],
    ])('maps HTTP, JSON, and upstream failures to CommandExecutionError', async (nextResponse) => {
        const page = makePage({
            initialData: payload([video('first'), continuation('next')]),
            responses: [nextResponse],
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('maps continuation transport failure to CommandExecutionError', async () => {
        const page = makePage({
            initialData: payload([video('first'), continuation('next')]),
            fetchImpl: vi.fn().mockRejectedValue(new Error('network down')),
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('maps a signed-out HTTP 403 to CommandExecutionError instead of an auth failure', async () => {
        const page = makePage({
            loggedIn: false,
            cookies: [],
            initialData: payload([video('first'), continuation('next')], { loggedOut: true }),
            responses: [response({}, { status: 403 })],
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(CommandExecutionError);
    });

    it.each([401, 403])('maps signed-in HTTP %s to AuthRequiredError', async (status) => {
        const page = makePage({
            initialData: payload([video('first'), continuation('next')]),
            responses: [response({}, { status })],
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('maps request timeout to TimeoutError', async () => {
        const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        const page = makePage({
            initialData: payload([video('first'), continuation('next')]),
            fetchImpl: vi.fn().mockRejectedValue(timeout),
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(TimeoutError);
    });

    it('rejects a repeated continuation cursor instead of returning partial rows', async () => {
        const page = makePage({
            initialData: payload([video('first'), continuation('same')]),
            responses: [response(payload([video('first'), continuation('same')]))],
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('rejects the page cap instead of returning accumulated partial rows', async () => {
        const responses = Array.from({ length: 10 }, (_, index) =>
            response(payload([continuation(`cursor-${index + 1}`)])));
        const page = makePage({
            initialData: payload([video('first'), continuation('cursor-0')]),
            responses,
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2 }))
            .rejects.toBeInstanceOf(CommandExecutionError);
        expect(page.__fetchMock).toHaveBeenCalledTimes(10);
    });

    it.each([false, true])('reads the last fetched page in both modes (partial=%s)', async (partial) => {
        const responses = Array.from({ length: 10 }, (_, index) =>
            response(payload(index === 9
                ? [video('last'), continuation('cursor-10')]
                : [continuation(`cursor-${index + 1}`)])));
        const page = makePage({
            initialData: payload([video('first'), continuation('cursor-0')]),
            responses,
        });
        const rows = await getRegistry().get('youtube/search').func(page, { query: 'test', limit: partial ? 5 : 2, partial });
        expect(rows.map(row => row.video_id)).toEqual(['first', 'last']);
        expect(rows.map(row => row.rank)).toEqual([1, 2]);
        expect(page.__fetchMock).toHaveBeenCalledTimes(10);
    });

    it('still rejects the page cap with --partial when no rows were found', async () => {
        const responses = Array.from({ length: 10 }, (_, index) =>
            response(payload([continuation(`cursor-${index + 1}`)])));
        const page = makePage({
            initialData: payload([continuation('cursor-0')]),
            responses,
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 2, partial: true }))
            .rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('returns accumulated rows on a repeated cursor when --partial is set', async () => {
        const page = makePage({
            initialData: payload([video('first'), continuation('same')]),
            responses: [response(payload([video('second'), continuation('same')]))],
        });
        const rows = await getRegistry().get('youtube/search').func(page, { query: 'test', limit: 5, partial: true });
        expect(rows.map(row => row.video_id)).toEqual(['first', 'second']);
    });

    it('keeps continuation failures as errors even with --partial', async () => {
        const page = makePage({
            initialData: payload([video('first'), continuation('next')]),
            responses: [response({}, { status: 500 })],
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 5, partial: true }))
            .rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('rejects malformed rows instead of silently dropping them', async () => {
        const page = makePage({ initialData: payload([video('first', { title: '' })]) });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', limit: 1 }))
            .rejects.toBeInstanceOf(CommandExecutionError);
    });

    it.each([
        null, {}, { contents: { items: 'not an array' } },
        { header: { items: [] } }, payload([{ unrecognizedRenderer: {} }]),
        payload([video('')]), payload([continuation('')]),
        payload([video('second', { url: '/watch?v=other' })]),
    ])('does not call damaged continuation data a natural end with --partial (%#)', async next => {
        const page = makePage({
            initialData: payload([video('first'), continuation('next')]), responses: [response(next)],
        });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', partial: true }))
            .rejects.toBeInstanceOf(CommandExecutionError);
    });

    it('keeps an explicit end of results and distinguishes missing duration from a live broadcast', async () => {
        const live = video('live', { duration: '' });
        live.videoRenderer.badges = [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_LIVE_NOW' } }];
        const page = makePage({
            initialData: payload([video('first', { duration: '' }), live, continuation('next')]),
            responses: [response({ onResponseReceivedCommands: [{ appendContinuationItemsAction: { continuationItems: [] } }] })],
        });
        const rows = await getRegistry().get('youtube/search').func(page, { query: 'test' });
        expect(rows.map(r => r.duration)).toEqual([null, 'LIVE']);
    });

    it.each([
        { fetchImpl: vi.fn().mockRejectedValue(new Error('diagnostic-only')) },
        { responses: [response(null, { jsonError: new SyntaxError('diagnostic-only') })] },
        { responses: [response({ error: { message: 'diagnostic-only' } })] },
    ])('keeps untrusted continuation diagnostics out of the CLI error (%#)', async options => {
        const page = makePage({ initialData: payload([video('first'), continuation('next')]), ...options });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'test', partial: true }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.not.stringContaining('diagnostic-only') });
    });

    it('reports valid empty results as EmptyResultError', async () => {
        const page = makePage({ initialData: payload([message('No results found')]) });
        await expect(getRegistry().get('youtube/search').func(page, { query: 'nothing', limit: 1 }))
            .rejects.toBeInstanceOf(EmptyResultError);
    });
});

it('does not substitute a video cover for the channel avatar', async () => {
    const item = video('first');
    item.videoRenderer.thumbnail = { thumbnails: [{ url: 'https://i.ytimg.com/vi/first/hqdefault.jpg' }] };
    const page = makePage({ initialData: payload([item]) });
    const [row] = await getRegistry().get('youtube/search').func(page, { query: 'test', limit: 1 });
    expect(row.channel_avatar).toBe('');
});

it('does not substitute a reel cover for the channel avatar', async () => {
    const item = { reelItemRenderer: { videoId: 'short-id', headline: text('Short'), thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/short-id/hqdefault.jpg' }] } } };
    const page = makePage({ initialData: payload([item]) });
    const [row] = await getRegistry().get('youtube/search').func(page, { query: 'test', type: 'shorts', limit: 1 });
    expect(row.channel_avatar).toBe('');
    expect(row.video_id).toBe('short-id');
});

it('uses the channel renderer thumbnail as its own avatar', async () => {
    const item = channel();
    item.channelRenderer.thumbnail = { thumbnails: [{ url: 'https://yt3.ggpht.com/channel=s48' }, { url: 'https://yt3.ggpht.com/channel=s88' }] };
    const page = makePage({ initialData: payload([item]) });
    const [row] = await getRegistry().get('youtube/search').func(page, { query: 'test', type: 'channel', limit: 1 });
    expect(row.channel_avatar).toBe('https://yt3.ggpht.com/channel=s88');
});
