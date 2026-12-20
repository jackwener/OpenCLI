import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { __test__ } from './channel-videos.js';
import { extractSelectedRichGridContents, parseVideoItem } from './channel-helpers.js';

const { normalizeChannelInput, collectVideosFromBrowse, MAX_PAGES } = __test__;

function lockup(id, title = `Video ${id}`) {
    return {
        richItemRenderer: {
            content: {
                lockupViewModel: {
                    contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
                    contentId: id,
                    metadata: {
                        lockupMetadataViewModel: {
                            title: { content: title },
                            metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: '12K views' } }, { text: { content: '3 days ago' } }] }] } },
                        },
                    },
                    contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: '10:00' } }] } }] } },
                },
            },
        },
    };
}

function browsePayload(items) {
    return { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { richGridRenderer: { contents: items } } } }] } } };
}

describe('youtube channel-videos', () => {
    it('normalizes channel references and rejects non-YouTube URLs', () => {
        expect(normalizeChannelInput('@veritasium')).toBe('@veritasium');
        expect(normalizeChannelInput('veritasium')).toBe('@veritasium');
        expect(normalizeChannelInput('UCHnyfMqiRRG1u-2MsSQLbXA')).toBe('UCHnyfMqiRRG1u-2MsSQLbXA');
        expect(normalizeChannelInput('https://www.youtube.com/@veritasium/videos')).toBe('@veritasium');
        expect(normalizeChannelInput('https://m.youtube.com/@veritasium')).toBe('@veritasium');
        expect(normalizeChannelInput('https://www.youtube.com/channel/UCHnyfMqiRRG1u-2MsSQLbXA')).toBe('UCHnyfMqiRRG1u-2MsSQLbXA');
        expect(() => normalizeChannelInput('')).toThrow(ArgumentError);
        expect(() => normalizeChannelInput('not a channel ref!!')).toThrow(ArgumentError);
        expect(() => normalizeChannelInput('https://evil.com/@veritasium')).toThrow(ArgumentError);
        expect(() => normalizeChannelInput('https://notyoutube.com/channel/UCHnyfMqiRRG1u-2MsSQLbXA')).toThrow(ArgumentError);
        expect(() => normalizeChannelInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toThrow(ArgumentError);
    });

    it('collects videos plus the continuation token from grid and continuation payloads', () => {
        const grid = browsePayload([lockup('a'), lockup('b'), { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'tok' } } } }]);
        const first = collectVideosFromBrowse(grid, parseVideoItem, extractSelectedRichGridContents);
        expect(first.videos.map((v) => v.video_id)).toEqual(['a', 'b']);
        expect(first.continuation).toBe('tok');
        const cont = { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [lockup('c')] } }] };
        const second = collectVideosFromBrowse(cont, parseVideoItem, extractSelectedRichGridContents);
        expect(second.videos.map((v) => v.video_id)).toEqual(['c']);
        expect(second.continuation).toBeNull();
    });

    it('maps the evaluate payload into ranked rows with numeric views and null for relative timestamps', async () => {
        const command = getRegistry().get('youtube/channel-videos');
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockResolvedValue({
                channelId: 'UCHnyfMqiRRG1u-2MsSQLbXA',
                videos: [
                    { video_id: 'a', title: 'A', duration: '10:00', views: '12K views | 3 days ago', published: '3 days ago', url: 'https://www.youtube.com/watch?v=a' },
                    { video_id: 'b', title: 'B', duration: '1:00', views: '1.2M views | 1 year ago', published: '1 year ago', url: 'https://www.youtube.com/watch?v=b' },
                    { video_id: 'c', title: 'Upcoming', duration: '', views: '2 months ago', published: '', url: 'https://www.youtube.com/watch?v=c' },
                ],
            }),
        };
        const rows = await command.func(page, { id: '@veritasium', limit: 3 });
        expect(rows).toEqual([
            { rank: 1, video_id: 'a', title: 'A', duration: '10:00', views: '12K views | 3 days ago', views_count: 12000, published: '3 days ago', url: 'https://www.youtube.com/watch?v=a', channel_id: 'UCHnyfMqiRRG1u-2MsSQLbXA' },
            { rank: 2, video_id: 'b', title: 'B', duration: '1:00', views: '1.2M views | 1 year ago', views_count: 1200000, published: '1 year ago', url: 'https://www.youtube.com/watch?v=b', channel_id: 'UCHnyfMqiRRG1u-2MsSQLbXA' },
            { rank: 3, video_id: 'c', title: 'Upcoming', duration: '', views: '2 months ago', views_count: null, published: '', url: 'https://www.youtube.com/watch?v=c', channel_id: 'UCHnyfMqiRRG1u-2MsSQLbXA' },
        ]);
        expect(Object.keys(rows[0]).sort()).toEqual([...command.columns].sort());
        expect(String(page.evaluate.mock.calls[0][0])).toContain(JSON.stringify('@veritasium'));
    });

    it('propagates continuation errors and rejects repeated cursors instead of returning partial lists', async () => {
        const command = getRegistry().get('youtube/channel-videos');
        const makeBrowsePage = (responses) => {
            let idx = 0;
            const fetchMock = vi.fn(async () => {
                const next = responses[idx++];
                return { ok: next.ok ?? true, status: next.status ?? 200, json: async () => next.body };
            });
            const mockWindow = { ytcfg: { data_: { INNERTUBE_API_KEY: 'k', INNERTUBE_CONTEXT: {} } } };
            return {
                goto: vi.fn().mockResolvedValue(undefined),
                wait: vi.fn().mockResolvedValue(undefined),
                evaluate: vi.fn(async (script) => new Function('window', 'fetch', `return (${script})`)(mockWindow, fetchMock)),
            };
        };
        const home = {
            body: {
                contents: {
                    twoColumnBrowseResultsRenderer: {
                        tabs: [{ tabRenderer: { tabIdentifier: 'VIDEOS', endpoint: { browseEndpoint: { params: 'p1' } } } }],
                    },
                },
            },
        };
        const page1 = { body: browsePayload([lockup('a'), { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'tok1' } } } }]) };

        const errPage = makeBrowsePage([home, page1, { ok: false, status: 500, body: {} }]);
        await expect(command.func(errPage, { id: 'UCHnyfMqiRRG1u-2MsSQLbXA', limit: 10 })).rejects.toBeInstanceOf(CommandExecutionError);

        const loopPage = makeBrowsePage([home, page1, page1]);
        await expect(command.func(loopPage, { id: 'UCHnyfMqiRRG1u-2MsSQLbXA', limit: 10 })).rejects.toThrow(/repeated a continuation cursor/);
    });

    it('stops on empty continuation pages instead of spinning until MAX_PAGES and reports page cap non-silently', async () => {
        const command = getRegistry().get('youtube/channel-videos');
        const makeBrowsePage = (responses) => {
            let idx = 0;
            const fetchMock = vi.fn(async () => {
                const next = responses[idx++];
                if (next.reject) throw next.reject;
                return { ok: next.ok ?? true, status: next.status ?? 200, json: async () => next.body };
            });
            const mockWindow = { ytcfg: { data_: { INNERTUBE_API_KEY: 'k', INNERTUBE_CONTEXT: {} } } };
            return {
                goto: vi.fn().mockResolvedValue(undefined),
                wait: vi.fn().mockResolvedValue(undefined),
                evaluate: vi.fn(async (script) => new Function('window', 'fetch', `return (${script})`)(mockWindow, fetchMock)),
                __fetchMock: fetchMock,
            };
        };
        const home = {
            body: {
                contents: {
                    twoColumnBrowseResultsRenderer: {
                        tabs: [{ tabRenderer: { tabIdentifier: 'VIDEOS', endpoint: { browseEndpoint: { params: 'p1' } } } }],
                    },
                },
            },
        };
        const contToken = (token) => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } } });
        const contPage = (items) => ({ body: { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: items } }] } });

        // Empty continuation page with a fresh cursor stops immediately (home + page1 + page2 = 3 fetches).
        const emptyContPage = makeBrowsePage([
            home,
            { body: browsePayload([lockup('v1'), contToken('tok1')]) },
            contPage([contToken('tok2')]),
            contPage([lockup('v2')]),
        ]);
        await expect(command.func(emptyContPage, { id: 'UCHnyfMqiRRG1u-2MsSQLbXA', limit: 10 }))
            .rejects.toThrow(/empty continuation page/);
        expect(emptyContPage.__fetchMock).toHaveBeenCalledTimes(3);

        // Hitting MAX_PAGES while a continuation token remains throws instead of silently truncating.
        const capResponses = [
            home,
            { body: browsePayload([lockup('v0'), contToken('tok0')]) },
            ...Array.from({ length: MAX_PAGES - 1 }, (_, i) => contPage([lockup(`v${i + 1}`), contToken(`tok${i + 1}`)])),
        ];
        const capPage = makeBrowsePage(capResponses);
        await expect(command.func(capPage, { id: 'UCHnyfMqiRRG1u-2MsSQLbXA', limit: 50 }))
            .rejects.toThrow(/max page limit/);
        expect(capPage.__fetchMock).toHaveBeenCalledTimes(MAX_PAGES + 1);

        // Natural end on the last page (no continuation token) succeeds cleanly.
        const exactEndResponses = [
            home,
            { body: browsePayload([lockup('v0'), contToken('tok0')]) },
            ...Array.from({ length: MAX_PAGES - 2 }, (_, i) => contPage([lockup(`v${i + 1}`), contToken(`tok${i + 1}`)])),
            contPage([lockup('vLast')]),
        ];
        const exactEndPage = makeBrowsePage(exactEndResponses);
        const rows = await command.func(exactEndPage, { id: 'UCHnyfMqiRRG1u-2MsSQLbXA', limit: 50 });
        expect(rows).toHaveLength(MAX_PAGES);
    });

    it('encodes non-ASCII handles, validates browseId strictly, and wraps timeouts and page read errors', async () => {
        const command = getRegistry().get('youtube/channel-videos');
        const validId = 'UCHnyfMqiRRG1u-2MsSQLbXA';
        const makeBrowsePage = (handler) => {
            const fetchMock = vi.fn(handler);
            const mockWindow = { ytcfg: { data_: { INNERTUBE_API_KEY: 'k', INNERTUBE_CONTEXT: {} } } };
            return {
                goto: vi.fn().mockResolvedValue(undefined),
                wait: vi.fn().mockResolvedValue(undefined),
                evaluate: vi.fn(async (script) => new Function('window', 'fetch', `return (${script})`)(mockWindow, fetchMock)),
                __fetchMock: fetchMock,
            };
        };

        // Non-ASCII handle must be percent-encoded in resolve_url request body.
        const requests = [];
        const unicodePage = makeBrowsePage(async (url, opts) => {
            requests.push({ url, body: JSON.parse(opts.body) });
            if (url.includes('resolve_url')) {
                return { ok: true, status: 200, json: async () => ({ endpoint: { browseEndpoint: { browseId: validId } } }) };
            }
            if (requests.length === 2) {
                return { ok: true, status: 200, json: async () => ({ contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { tabIdentifier: 'VIDEOS', endpoint: { browseEndpoint: { params: 'p1' } } } }] } } }) };
            }
            return { ok: true, status: 200, json: async () => browsePayload([lockup('u1')]) };
        });
        const rows = await command.func(unicodePage, { id: '@频道测试', limit: 1 });
        expect(rows[0].channel_id).toBe(validId);
        expect(requests[0].body.url).toBe('https://www.youtube.com/@' + encodeURIComponent('频道测试'));

        // Non-canonical browseId like "UCshort" must be rejected.
        const badBrowseIdPage = makeBrowsePage(async () => ({
            ok: true, status: 200, json: async () => ({ endpoint: { browseEndpoint: { browseId: 'UCshort' } } }),
        }));
        await expect(command.func(badBrowseIdPage, { id: '@bad', limit: 1 })).rejects.toBeInstanceOf(CommandExecutionError);

        // Fetch timeout maps to TimeoutError.
        const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        const timeoutPage = makeBrowsePage(async () => { throw timeoutErr; });
        await expect(command.func(timeoutPage, { id: validId, limit: 1 })).rejects.toBeInstanceOf(TimeoutError);

        // page.evaluate failure wraps via pageReadError without leaking raw diagnostics.
        const failedEvalPage = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockRejectedValue(new Error('raw-internal-detail')),
        };
        await expect(command.func(failedEvalPage, { id: validId, limit: 1 }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.not.stringContaining('raw-internal-detail') });
    });

    it('maps errors and empty channels', async () => {
        const command = getRegistry().get('youtube/channel-videos');
        const make = (value) => ({ goto: vi.fn(), wait: vi.fn(), evaluate: vi.fn().mockResolvedValue(value) });
        await expect(command.func(make({ error: 'YouTube config not found' }), { id: '@x', limit: 5 })).rejects.toBeInstanceOf(CommandExecutionError);
        await expect(command.func(make({ channelId: 'UC1', videos: [] }), { id: '@x', limit: 5 })).rejects.toBeInstanceOf(EmptyResultError);
        await expect(command.func(make(null), { id: '@x', limit: 0 })).rejects.toBeInstanceOf(ArgumentError);
    });
});
