import { beforeEach, describe, expect, it, vi } from 'vitest';
const { mockDownloadMedia } = vi.hoisted(() => ({
    mockDownloadMedia: vi.fn(),
}));
vi.mock('@jackwener/opencli/download/media-download', () => ({
    downloadMedia: mockDownloadMedia,
}));
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { JSDOM } from 'jsdom';
import { __test__ } from './download.js';

const {
    buildUserMediaUrl,
    buildUserByScreenNameUrl,
    buildTweetDetailUrl,
    parseTweetDetailMedia,
    parseUserMedia,
    classifyMediaUrl,
    requireLimit,
    nextUserMediaFetchCount,
} = __test__;

function createPageMock(evaluateResults = []) {
    const evaluate = vi.fn();
    for (const result of evaluateResults) evaluate.mockResolvedValueOnce(result);
    evaluate.mockResolvedValue(undefined);
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate,
        getCookies: vi.fn().mockResolvedValue([{ name: 'ct0', value: 'token', domain: '.x.com' }]),
    };
}

function userLookupPayload(userId = '42') {
    return {
        ok: true,
        payload: {
            data: {
                user: {
                    result: { rest_id: userId },
                },
            },
        },
    };
}

function userMediaPayload(entries) {
    return {
        ok: true,
        payload: {
            data: {
                user: {
                    result: {
                        timeline_v2: {
                            timeline: {
                                instructions: [{ entries }],
                            },
                        },
                    },
                },
            },
        },
    };
}

function tweetEntry(id, url = `https://pbs.twimg.com/media/${id}.jpg`) {
    return {
        content: {
            itemContent: {
                tweet_results: {
                    result: {
                        rest_id: id,
                        legacy: {
                            extended_entities: {
                                media: [{ type: 'photo', media_url_https: url }],
                            },
                        },
                    },
                },
            },
        },
    };
}

describe('twitter download helpers', () => {
    beforeEach(() => {
        mockDownloadMedia.mockReset();
        mockDownloadMedia.mockResolvedValue([{ index: 1, type: 'image', status: 'success', size: '1 KB' }]);
    });

    it('builds a UserMedia URL with userId, count and cursor', () => {
        const url = buildUserMediaUrl(
            { queryId: 'QID', features: { fa: true }, fieldToggles: { fb: true } },
            '42',
            50,
            'cursor-xyz',
        );
        expect(url.startsWith('/i/api/graphql/QID/UserMedia?')).toBe(true);
        const vars = JSON.parse(decodeURIComponent(url.match(/variables=([^&]+)/)[1]));
        expect(vars.userId).toBe('42');
        expect(vars.count).toBe(50);
        expect(vars.cursor).toBe('cursor-xyz');
        expect(vars.includePromotedContent).toBe(false);
    });

    it('omits cursor variable when not paging', () => {
        const url = buildUserMediaUrl({ queryId: 'QID', features: {}, fieldToggles: {} }, '42', 10, null);
        const vars = JSON.parse(decodeURIComponent(url.match(/variables=([^&]+)/)[1]));
        expect(vars.cursor).toBeUndefined();
    });

    it('builds a UserByScreenName URL with the screen_name variable', () => {
        const url = buildUserByScreenNameUrl(
            { queryId: 'UBSN', features: {}, fieldToggles: {} },
            'jack',
        );
        expect(url.startsWith('/i/api/graphql/UBSN/UserByScreenName?')).toBe(true);
        expect(decodeURIComponent(url)).toContain('"screen_name":"jack"');
    });

    it('classifies twimg video URLs as video and pbs URLs as image', () => {
        expect(classifyMediaUrl('https://video.twimg.com/amplify_video/123/vid/avc1/720x1280/abc.mp4?tag=27')).toBe('video');
        expect(classifyMediaUrl('https://pbs.twimg.com/media/AbCdEf.jpg')).toBe('image');
        expect(classifyMediaUrl('https://example.com/clip.m3u8')).toBe('video');
        expect(classifyMediaUrl(null)).toBe('unknown');
    });

    it('strictly validates profile download limit', () => {
        expect(requireLimit(undefined)).toBe(10);
        expect(requireLimit(1)).toBe(1);
        for (const value of [0, -1, 1.5, 'abc', 1001]) {
            expect(() => requireLimit(value)).toThrow(ArgumentError);
        }
    });

    it('calculates profile media page sizes without silently clamping user input', () => {
        expect(nextUserMediaFetchCount(1, 0)).toBe(11);
        expect(nextUserMediaFetchCount(1000, 0)).toBe(100);
        expect(nextUserMediaFetchCount(1000, 950)).toBe(60);
        expect(nextUserMediaFetchCount(10, 10)).toBe(0);
    });

    it('extracts media urls and the bottom cursor from a UserMedia payload', () => {
        const payload = {
            data: {
                user: {
                    result: {
                        timeline_v2: {
                            timeline: {
                                instructions: [
                                    {
                                        entries: [
                                            {
                                                content: {
                                                    itemContent: {
                                                        tweet_results: {
                                                            result: {
                                                                rest_id: 'tweet-1',
                                                                legacy: {
                                                                    extended_entities: {
                                                                        media: [
                                                                            { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/IMG1.jpg' },
                                                                            { type: 'video', video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/v/1.mp4' }] } },
                                                                        ],
                                                                    },
                                                                },
                                                            },
                                                        },
                                                    },
                                                },
                                            },
                                            {
                                                content: {
                                                    entryType: 'TimelineTimelineCursor',
                                                    cursorType: 'Bottom',
                                                    value: 'next-cursor-abc',
                                                },
                                            },
                                        ],
                                    },
                                ],
                            },
                        },
                    },
                },
            },
        };
        const seen = new Set();
        const { items, nextCursor } = parseUserMedia(payload, seen);
        expect(nextCursor).toBe('next-cursor-abc');
        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({ tweet_id: 'tweet-1', url: 'https://pbs.twimg.com/media/IMG1.jpg', type: 'image' });
        expect(items[1]).toMatchObject({ tweet_id: 'tweet-1', url: 'https://video.twimg.com/v/1.mp4', type: 'video' });
        expect(seen.has('tweet-1')).toBe(true);
    });

    it('skips already-seen tweets across pages', () => {
        const tweetEntry = (id) => ({
            content: {
                itemContent: {
                    tweet_results: {
                        result: {
                            rest_id: id,
                            legacy: {
                                extended_entities: {
                                    media: [{ type: 'photo', media_url_https: `https://pbs.twimg.com/media/${id}.jpg` }],
                                },
                            },
                        },
                    },
                },
            },
        });
        const payload = {
            data: {
                user: {
                    result: {
                        timeline_v2: {
                            timeline: {
                                instructions: [{ entries: [tweetEntry('A'), tweetEntry('A'), tweetEntry('B')] }],
                            },
                        },
                    },
                },
            },
        };
        const seen = new Set();
        const { items } = parseUserMedia(payload, seen);
        expect(items.map((item) => item.tweet_id)).toEqual(['A', 'B']);
    });

    it('treats TweetWithVisibilityResults wrappers as tweets', () => {
        const payload = {
            data: {
                user: {
                    result: {
                        timeline_v2: {
                            timeline: {
                                instructions: [
                                    {
                                        entries: [
                                            {
                                                content: {
                                                    itemContent: {
                                                        tweet_results: {
                                                            result: {
                                                                __typename: 'TweetWithVisibilityResults',
                                                                tweet: {
                                                                    rest_id: 'wrapped-1',
                                                                    legacy: {
                                                                        extended_entities: {
                                                                            media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/W.jpg' }],
                                                                        },
                                                                    },
                                                                },
                                                            },
                                                        },
                                                    },
                                                },
                                            },
                                        ],
                                    },
                                ],
                            },
                        },
                    },
                },
            },
        };
        const { items } = parseUserMedia(payload, new Set());
        expect(items).toHaveLength(1);
        expect(items[0].tweet_id).toBe('wrapped-1');
    });

    it('fails typed when UserMedia payload has no timeline instructions', () => {
        expect(() => parseUserMedia({ data: { user: { result: {} } } }, new Set()))
            .toThrow(CommandExecutionError);
    });

    it('rejects missing, mixed, invalid username and invalid limit before navigation', async () => {
        const cmd = getRegistry().get('twitter/download');
        for (const args of [
            {},
            { username: 'jack', 'tweet-url': 'https://x.com/jack/status/123' },
            { username: 'bad/name' },
            { username: 'jack', limit: 0 },
        ]) {
            const page = createPageMock();
            await expect(cmd.func(page, args)).rejects.toBeInstanceOf(ArgumentError);
            expect(page.goto).not.toHaveBeenCalled();
        }
    });

    it('downloads profile media through UserByScreenName and UserMedia GraphQL payloads', async () => {
        const cmd = getRegistry().get('twitter/download');
        mockDownloadMedia.mockResolvedValueOnce([
            { index: 1, type: 'image', status: 'success', size: '1 KB' },
            { index: 2, type: 'image', status: 'success', size: '2 KB' },
        ]);
        const page = createPageMock([
            { queryId: 'UM', features: { a: true }, fieldToggles: {} },
            { queryId: 'UB', features: {}, fieldToggles: {} },
            userLookupPayload('42'),
            userMediaPayload([
                tweetEntry('A'),
                {
                    content: {
                        entryType: 'TimelineTimelineCursor',
                        cursorType: 'Bottom',
                        value: 'cursor-1',
                    },
                },
            ]),
            userMediaPayload([tweetEntry('B')]),
        ]);
        const rows = await cmd.func(page, { username: '@jack', limit: 2, output: './out' });
        expect(page.goto).toHaveBeenCalledWith('https://x.com/jack');
        expect(page.evaluate).toHaveBeenCalledTimes(5);
        expect(mockDownloadMedia).toHaveBeenCalledWith([
            { tweet_id: 'A', url: 'https://pbs.twimg.com/media/A.jpg', type: 'image' },
            { tweet_id: 'B', url: 'https://pbs.twimg.com/media/B.jpg', type: 'image' },
        ], expect.objectContaining({
            output: './out',
            subdir: 'jack',
            filenamePrefix: 'jack',
            browserCookies: expect.arrayContaining([expect.objectContaining({ domain: '.x.com' })]),
        }));
        expect(mockDownloadMedia.mock.calls[0][1]).not.toHaveProperty('cookies');
        expect(rows).toEqual([
            {
                index: 1,
                tweet_id: 'A',
                url: 'https://pbs.twimg.com/media/A.jpg',
                type: 'image',
                status: 'success',
                size: '1 KB',
            },
            {
                index: 2,
                tweet_id: 'B',
                url: 'https://pbs.twimg.com/media/B.jpg',
                type: 'image',
                status: 'success',
                size: '2 KB',
            },
        ]);
    });

    it('maps missing ct0 and GraphQL auth failures to AuthRequiredError', async () => {
        const cmd = getRegistry().get('twitter/download');
        const noCt0Page = createPageMock();
        noCt0Page.getCookies.mockResolvedValueOnce([]);
        await expect(cmd.func(noCt0Page, { username: 'jack', limit: 1 }))
            .rejects.toBeInstanceOf(AuthRequiredError);

        const authPage = createPageMock([
            { queryId: 'UM', features: {}, fieldToggles: {} },
            { queryId: 'UB', features: {}, fieldToggles: {} },
            { ok: false, status: 401 },
        ]);
        await expect(cmd.func(authPage, { username: 'jack', limit: 1 }))
            .rejects.toBeInstanceOf(AuthRequiredError);
    });

    it('fails typed for malformed UserMedia and fetch failures instead of partial success', async () => {
        const cmd = getRegistry().get('twitter/download');
        const malformedPage = createPageMock([
            { queryId: 'UM', features: {}, fieldToggles: {} },
            { queryId: 'UB', features: {}, fieldToggles: {} },
            userLookupPayload('42'),
            { ok: true, payload: { data: { user: { result: {} } } } },
        ]);
        await expect(cmd.func(malformedPage, { username: 'jack', limit: 1 }))
            .rejects.toBeInstanceOf(CommandExecutionError);

        const partialPage = createPageMock([
            { queryId: 'UM', features: {}, fieldToggles: {} },
            { queryId: 'UB', features: {}, fieldToggles: {} },
            userLookupPayload('42'),
            userMediaPayload([
                tweetEntry('A'),
                {
                    content: {
                        entryType: 'TimelineTimelineCursor',
                        cursorType: 'Bottom',
                        value: 'cursor-1',
                    },
                },
            ]),
            { ok: false, status: 500 },
        ]);
        await expect(cmd.func(partialPage, { username: 'jack', limit: 2 }))
            .rejects.toBeInstanceOf(CommandExecutionError);
        expect(mockDownloadMedia).not.toHaveBeenCalled();

        const repeatedCursorPage = createPageMock([
            { queryId: 'UM', features: {}, fieldToggles: {} },
            { queryId: 'UB', features: {}, fieldToggles: {} },
            userLookupPayload('42'),
            userMediaPayload([
                tweetEntry('A'),
                {
                    content: {
                        entryType: 'TimelineTimelineCursor',
                        cursorType: 'Bottom',
                        value: 'cursor-1',
                    },
                },
            ]),
            userMediaPayload([
                tweetEntry('B'),
                {
                    content: {
                        entryType: 'TimelineTimelineCursor',
                        cursorType: 'Bottom',
                        value: 'cursor-1',
                    },
                },
            ]),
        ]);
        await expect(cmd.func(repeatedCursorPage, { username: 'jack', limit: 3 }))
            .rejects.toThrowError(/same cursor twice/);
        expect(mockDownloadMedia).not.toHaveBeenCalled();
    });

    it('uses typed empty result for profile or tweet media absence', async () => {
        const cmd = getRegistry().get('twitter/download');
        const profilePage = createPageMock([
            { queryId: 'UM', features: {}, fieldToggles: {} },
            { queryId: 'UB', features: {}, fieldToggles: {} },
            userLookupPayload('42'),
            userMediaPayload([]),
        ]);
        await expect(cmd.func(profilePage, { username: 'jack', limit: 1 }))
            .rejects.toBeInstanceOf(EmptyResultError);

        const tweetPage = createPageMock([
            { queryId: 'TD', features: {}, fieldToggles: {} },
            {
                ok: true,
                payload: {
                    data: {
                        threaded_conversation_with_injections_v2: {
                            instructions: [{
                                entries: [{
                                    content: {
                                        itemContent: {
                                            tweet_results: {
                                                result: { rest_id: '123', legacy: {} },
                                            },
                                        },
                                    },
                                }],
                            }],
                        },
                    },
                },
            },
        ]);
        await expect(cmd.func(tweetPage, { 'tweet-url': 'https://x.com/jack/status/123' }))
            .rejects.toBeInstanceOf(EmptyResultError);
        expect(tweetPage.wait).not.toHaveBeenCalled();
    });

    it('parses TweetDetail media only from focal tweet and chooses highest-bitrate MP4', () => {
        const url = buildTweetDetailUrl({ queryId: 'TD1', features: { f: true }, fieldToggles: {} }, '999');
        expect(url.startsWith('/i/api/graphql/TD1/TweetDetail?')).toBe(true);
        expect(decodeURIComponent(url)).toContain('"focalTweetId":"999"');

        const parsed = parseTweetDetailMedia({
            data: {
                threaded_conversation_with_injections_v2: {
                    instructions: [{
                        entries: [
                            {
                                content: {
                                    itemContent: {
                                        tweet_results: {
                                            result: {
                                                __typename: 'TweetWithVisibilityResults',
                                                tweet: {
                                                    rest_id: '999',
                                                    legacy: {
                                                        extended_entities: {
                                                            media: [{
                                                                type: 'video',
                                                                media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/999.jpg',
                                                                video_info: {
                                                                    variants: [
                                                                        { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/999.m3u8' },
                                                                        { content_type: 'video/mp4', bitrate: 632000, url: 'https://video.twimg.com/low.mp4' },
                                                                        { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/high.mp4' },
                                                                    ],
                                                                },
                                                            }],
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                            tweetEntry('1000', 'https://pbs.twimg.com/media/reply-should-be-ignored.jpg'),
                        ],
                    }],
                },
            },
        }, '999');

        expect(parsed).toEqual({
            found: true,
            items: [{ type: 'video', url: 'https://video.twimg.com/high.mp4', tweet_id: '999' }],
        });
    });

    it('downloads single-tweet video via TweetDetail GraphQL and normalizes /video/1 URLs', async () => {
        const cmd = getRegistry().get('twitter/download');
        mockDownloadMedia.mockResolvedValueOnce([{ index: 1, type: 'video', status: 'success', size: '4 MB' }]);
        const page = createPageMock([
            { queryId: 'TDQ', features: {}, fieldToggles: {} },
            {
                ok: true,
                payload: {
                    data: {
                        threaded_conversation_with_injections_v2: {
                            instructions: [{
                                entries: [{
                                    content: {
                                        itemContent: {
                                            tweet_results: {
                                                result: {
                                                    rest_id: '2041362107428593944',
                                                    legacy: {
                                                        extended_entities: {
                                                            media: [{
                                                                type: 'video',
                                                                media_url_https: 'https://pbs.twimg.com/thumb.jpg',
                                                                video_info: {
                                                                    variants: [
                                                                        { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/ext_tw_video/hd.mp4' },
                                                                    ],
                                                                },
                                                            }],
                                                        },
                                                    },
                                                },
                                            },
                                        },
                                    },
                                }],
                            }],
                        },
                    },
                },
            },
        ]);

        const rows = await cmd.func(page, {
            'tweet-url': 'https://x.com/alice/status/2041362107428593944/video/1',
            output: './downloads',
        });

        expect(page.goto).toHaveBeenCalledWith('https://x.com/alice/status/2041362107428593944');
        expect(page.wait).not.toHaveBeenCalled();
        expect(mockDownloadMedia).toHaveBeenCalledWith(
            [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/hd.mp4', tweet_id: '2041362107428593944' }],
            expect.objectContaining({ subdir: 'tweets', filenamePrefix: 'tweet' }),
        );
        expect(rows).toEqual([{
            index: 1,
            tweet_id: '2041362107428593944',
            url: 'https://video.twimg.com/ext_tw_video/hd.mp4',
            type: 'video',
            status: 'success',
            size: '4 MB',
        }]);
    });

    it('surfaces auth and rate-limit errors from TweetDetail instead of silently falling back', async () => {
        const cmd = getRegistry().get('twitter/download');
        const authPage = createPageMock([
            { queryId: 'TDQ', features: {}, fieldToggles: {} },
            { ok: false, status: 401 },
        ]);
        await expect(cmd.func(authPage, { 'tweet-url': 'https://x.com/alice/status/123' }))
            .rejects.toBeInstanceOf(AuthRequiredError);

        const rateLimitedPage = createPageMock([
            { queryId: 'TDQ', features: {}, fieldToggles: {} },
            { ok: false, status: 429 },
        ]);
        const rateLimitErr = await cmd.func(rateLimitedPage, { 'tweet-url': 'https://x.com/alice/status/123' }).catch((err) => err);
        expect(rateLimitErr).toBeInstanceOf(CliError);
        expect(rateLimitErr.code).toBe('RATE_LIMITED');
        expect(rateLimitedPage.wait).not.toHaveBeenCalled();
    });

    it('falls back to article-scoped DOM extraction, skips blob video URLs, and detects videoComponent', async () => {
        const cmd = getRegistry().get('twitter/download');
        const dom = new JSDOM(`
            <article>
                <a href="https://x.com/other/status/999"><time>reply</time></a>
                <img src="https://pbs.twimg.com/media/replyImg?format=jpg&name=small" />
            </article>
            <article>
                <a href="https://x.com/alice/status/555"><time>focal</time></a>
                <img src="https://pbs.twimg.com/media/focalImg?format=jpg&name=small" />
                <div data-testid="videoComponent">
                    <video src="blob:https://x.com/abc-123"></video>
                </div>
            </article>
        `, { url: 'https://x.com/alice/status/555' });

        mockDownloadMedia.mockResolvedValueOnce([
            { index: 1, type: 'image', status: 'success', size: '10 KB' },
            { index: 2, type: 'video-tweet', status: 'success', size: '2 MB' },
        ]);
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            getCookies: vi.fn().mockResolvedValue([]), // no ct0 -> skip GraphQL, run DOM fallback
            evaluate: vi.fn(async (script) => {
                const fn = new Function('window', 'document', `return (${script});`);
                return fn(dom.window, dom.window.document);
            }),
        };

        await cmd.func(page, { 'tweet-url': 'https://x.com/alice/status/555/photo/1', output: './out' });

        expect(page.wait).toHaveBeenCalledWith(3);
        expect(mockDownloadMedia).toHaveBeenCalledWith(
            [
                { type: 'image', url: 'https://pbs.twimg.com/media/focalImg?format=jpg&name=large', tweet_id: '555' },
                { type: 'video-tweet', url: 'https://x.com/alice/status/555', tweet_id: '555' },
            ],
            expect.objectContaining({ subdir: 'tweets' }),
        );

        dom.window.document.querySelectorAll('article')[1].remove();
        await expect(cmd.func(page, { 'tweet-url': 'https://x.com/alice/status/555' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(mockDownloadMedia).toHaveBeenCalledTimes(1);
    });
});
