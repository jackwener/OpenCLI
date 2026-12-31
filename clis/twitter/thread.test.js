import { describe, expect, it } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { __test__ } from './thread.js';

describe('twitter thread parser', () => {
    it('extracts author bio from tweet user entity', () => {
        const command = getRegistry().get('twitter/thread');
        expect(command?.columns).toEqual(['id', 'author', 'author_avatar', 'bio', 'text', 'likes', 'retweets', 'views', 'url', 'has_media', 'media_urls', 'media_posters', 'media_durations', 'card', 'quoted_tweet', 'author_verified', 'created_at', 'in_reply_to', 'replies', 'bookmarks']);
        const result = __test__.parseTweetDetail({
            data: {
                threaded_conversation_with_injections_v2: {
                    instructions: [
                        {
                            entries: [
                                {
                                    content: {
                                        itemContent: {
                                            tweet_results: {
                                                result: {
                                                    rest_id: '1',
                                                    legacy: {
                                                        full_text: 'thread tweet',
                                                        favorite_count: 3,
                                                        retweet_count: 2,
                                                    },
                                                    core: {
                                                        user_results: {
                                                            result: {
                                                                legacy: {
                                                                    screen_name: 'alice',
                                                                    description: 'Thread author bio',
                                                                },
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
        }, new Set());
        expect(result.tweets).toHaveLength(1);
        expect(result.tweets[0]).toMatchObject({
            id: '1',
            author: 'alice',
            author_verified: false,
            bio: 'Thread author bio',
            text: 'thread tweet',
            likes: 3,
            retweets: 2,
            url: 'https://x.com/alice/status/1',
        });
    });
});

const tweetEntry = (id) => ({
    entryId: `tweet-${id}`,
    content: { itemContent: { tweet_results: { result: {
        rest_id: id,
        legacy: { full_text: `t${id}` },
        core: { user_results: { result: { legacy: { screen_name: 'u' } } } },
    } } } },
});
const cursorEntry = (kind, value) => ({ entryId: `cursor-${kind}-${value}`, content: { itemContent: { value } } });
const pageOf = (...entries) => ({ data: { threaded_conversation_with_injections_v2: { instructions: [{ entries }] } } });

function fakePage(pages) {
    const urls = [];
    return {
        urls,
        getCookies: async () => [{ name: 'ct0', value: 'token' }],
        evaluate: async (src) => {
            urls.push(decodeURIComponent(src.match(/fetchJsonOrLoginWall\("([^"]+)"/)[1]));
            return pages[urls.length - 1] ?? pageOf();
        },
    };
}
const runThread = (page, kwargs = {}) => getRegistry().get('twitter/thread').func(page, {
    'tweet-id': '1', limit: 50, 'top-by-engagement': 0, sort: 'relevance', ...kwargs,
});

describe('twitter thread pagination', () => {
    it('follows the "probable spam" ShowMoreThreads cursor', () => {
        const result = __test__.parseTweetDetail(pageOf(tweetEntry('1'), cursorEntry('showmorethreads', 'more')), new Set());
        expect(result.nextCursor).toBe('more');
    });

    it('reads past five pages and one empty page, and stops after two empty pages in a row', async () => {
        const pages = [];
        for (let i = 1; i <= 6; i++)
            pages.push(pageOf(tweetEntry(String(i)), cursorEntry('bottom', `p${i}`)));
        pages.push(pageOf(cursorEntry('showmorethreads', 'p7')));
        pages.push(pageOf(tweetEntry('7'), cursorEntry('bottom', 'p8')));
        pages.push(pageOf(cursorEntry('bottom', 'p9')));
        pages.push(pageOf(cursorEntry('bottom', 'p10')));
        const page = fakePage(pages);
        const rows = await runThread(page);
        expect(rows.map((r) => r.id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
        expect(page.urls).toHaveLength(10);
        expect(page.urls[0]).toContain('"rankingMode":"Relevance"');
    });

    it('stops paging once --limit is reached', async () => {
        const page = fakePage([
            pageOf(tweetEntry('1'), tweetEntry('2'), cursorEntry('bottom', 'p1')),
            pageOf(tweetEntry('3'), cursorEntry('bottom', 'p2')),
        ]);
        const rows = await runThread(page, { limit: 2 });
        expect(rows.map((r) => r.id)).toEqual(['1', '2']);
        expect(page.urls).toHaveLength(1);
    });

    it('stops when X repeats a cursor', async () => {
        const page = fakePage([
            pageOf(tweetEntry('1'), cursorEntry('bottom', 'same')),
            pageOf(tweetEntry('2'), cursorEntry('bottom', 'same')),
        ]);
        await runThread(page);
        expect(page.urls).toHaveLength(2);
    });

    it('keeps newest-first order available with --sort recency', async () => {
        const page = fakePage([pageOf(tweetEntry('1'))]);
        await runThread(page, { sort: 'recency' });
        expect(page.urls[0]).toContain('"rankingMode":"Recency"');
    });
});

describe('bounded timeline coverage', () => {
    const page = pageOf;
    const run = (pages, args = {}) => runThread(fakePage(pages), { coverage: true, ...args });

    it('keeps recency and arrays by default, accepts a full URL and unwraps the Bridge', async () => {
        const p = fakePage([{ session: 'slot', data: page(tweetEntry('1')) }]);
        const rows = await getRegistry().get('twitter/thread').func(p, { 'tweet-id': 'https://x.com/u/status/1', limit: 2 });
        expect(rows.map(row => row.id)).toEqual(['1']);
        expect(p.urls[0]).toContain('"rankingMode":"Recency"');
    });

    it('distinguishes the exact end of a feed from a cropped last page or a remaining cursor', async () => {
        const last = await run([page(tweetEntry('1'), cursorEntry('bottom', 'opaque')), page(tweetEntry('1'), tweetEntry('2'))], { limit: 2 });
        expect(last.receipt).toMatchObject({
            requested_post_id: '1', pages_fetched: 2, completed: true, stop_reason: 'cursor_exhausted',
            has_remaining_cursor: false, rows_seen: 2, rows_returned: 2, observed_at: expect.any(String),
        });
        const cropped = await run([page(tweetEntry('1'), tweetEntry('2'))], { limit: 1 });
        expect(cropped.receipt).toMatchObject({ completed: false, stop_reason: 'limit_reached', has_remaining_cursor: false, rows_seen: 2, rows_returned: 1 });
        const more = await run([page(tweetEntry('1'), cursorEntry('bottom', 'opaque'))], { limit: 1 });
        expect(more.receipt).toMatchObject({ completed: false, stop_reason: 'limit_reached', has_remaining_cursor: true });
        expect(JSON.stringify(more)).not.toContain('opaque');
    });

    it('does not certify a ranked subset as the full feed', async () => {
        const { posts, receipt } = await run([page(tweetEntry('1'), tweetEntry('2'))], { 'top-by-engagement': 1 });
        expect(posts).toHaveLength(1);
        expect(receipt).toMatchObject({ completed: false, rows_seen: 2, rows_returned: 1, stop_reason: 'cursor_exhausted' });
    });

    it('bounds non-adjacent cycles, sparse responses and the page cap', async () => {
        const rows = ['a', 'b', 'a'].map((c, i) => page(tweetEntry(String(i)), cursorEntry('bottom', c)));
        expect((await run(rows)).receipt).toMatchObject({ stop_reason: 'repeated_cursor', completed: false, pages_fetched: 3 });
        const sparse = await run([page(cursorEntry('bottom', 'a')), page(cursorEntry('bottom', 'b'))]);
        expect(sparse.receipt).toMatchObject({ stop_reason: 'empty_page', completed: false, pages_fetched: 2 });
        const many = Array.from({ length: 51 }, (_, i) => page(tweetEntry(String(i)), cursorEntry('bottom', `p${i}`)));
        expect((await run(many, { limit: 60 })).receipt).toMatchObject({ pages_fetched: 50, stop_reason: 'page_cap', completed: false, has_remaining_cursor: true });
    });

    it('uses the actual cursor type and rejects unrelated prefixes', async () => {
        const cursor = (cursorType) => ({ content: { entryType: 'TimelineTimelineCursor', cursorType, value: 'more' } });
        const next = await run([page(tweetEntry('1'), cursor('ShowMoreThreadsPrompt')), page(tweetEntry('2'))]);
        expect(next.posts.map(row => row.id)).toEqual(['1', '2']);
        for (const entry of [cursor('ShowMoreAds'), cursorEntry('showMoreJunk', 'junk')]) {
            expect(__test__.parseTweetDetail(page(entry), new Set()).nextCursor).toBeNull();
        }
    });

    it('does not silently turn an API failure or schema drift into an empty or complete feed', async () => {
        const first = page(tweetEntry('1'), cursorEntry('bottom', 'more'));
        for (const bad of [{ error: 429 }, { data: {} }, { errors: [{ message: 'private details' }] }]) {
            await expect(run([bad])).rejects.toThrow();
            await expect(runThread(fakePage([first, bad]))).rejects.toThrow();
            const partial = await run([first, bad]);
            expect(partial.receipt).toMatchObject({ stop_reason: 'upstream_error', completed: false, has_remaining_cursor: null });
            expect(JSON.stringify(partial)).not.toContain('private details');
        }
        const withErrors = { ...page(tweetEntry('1')), errors: [{ message: 'private details' }] };
        expect((await run([withErrors])).receipt).toMatchObject({ stop_reason: 'upstream_partial', completed: false });
        await expect(runThread(fakePage([withErrors]))).rejects.toThrow();
    });

    it('rejects non-status inputs and missing post identities before I/O', async () => {
        for (const args of [{ 'tweet-id': 'https://elsewhere.test/u/status/1' }, { limit: 0 }]) {
            const p = fakePage([]);
            await expect(runThread(p, args)).rejects.toThrow();
            expect(p.urls).toHaveLength(0);
        }
    });
});

it('follows the main feed without claiming that other branches were consumed', async () => {
    const p = fakePage([
        pageOf(tweetEntry('1'), cursorEntry('showmore', 'branch'), cursorEntry('bottom', 'main')),
        pageOf(tweetEntry('2')),
    ]);
    const { posts, receipt } = await runThread(p, { coverage: true });
    expect(posts.map(row => row.id)).toEqual(['1', '2']);
    expect(p.urls[1]).toContain('"cursor":"main"');
    expect(receipt).toMatchObject({ completed: false, stop_reason: 'other_cursors', has_remaining_cursor: true });
});

it('does not certify an unrecognized tweet page as empty', async () => {
    await expect(runThread(fakePage([pageOf({ entryId: 'tweet-1', content: {} })]), { coverage: true })).rejects.toThrow();
});

describe('timeline shape boundaries', () => {
    it.each([
        {}, { content: {} }, { entryId: 'module', content: { items: {} } },
        { content: { itemContent: { tweet_results: { result: { rest_id: '1', __typename: 'TweetUnavailable' } } } } },
        tweetEntry(9007199254740992), cursorEntry('bottom', '  '),
    ])('does not certify malformed entries even without a cursor (%#)', async entry => {
        await expect(runThread(fakePage([pageOf(entry)]), { coverage: true })).rejects.toThrow();
    });

    it('retains good rows but leaves cursor state unknown for an unreadable branch', async () => {
        const p = pageOf(tweetEntry('1'), { content: { items: [{}] } });
        const result = await runThread(fakePage([p]), { coverage: true });
        expect(result.posts.map(row => row.id)).toEqual(['1']);
        expect(result.receipt).toMatchObject({ stop_reason: 'upstream_partial', completed: false, has_remaining_cursor: null });
        await expect(runThread(fakePage([p]))).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    const locked = (id) => ({ entryId: `tweet-${id}`, content: { itemContent: { itemType: 'TimelineTweet', tweet_results: { result: {
        __typename: 'TweetPreviewDisplay', cta: { title: 'Subscribe to unlock' }, tweet: { rest_id: id, text: 'preview' },
    } } } } });

    it('pages past subscriber-only previews and reports them as withheld', async () => {
        const pages = [pageOf(tweetEntry('1'), locked('2'), cursorEntry('bottom', 'a')), pageOf(locked('2'), tweetEntry('3'))];
        expect((await runThread(fakePage(pages))).map(row => row.id)).toEqual(['1', '3']);
        const { receipt } = await runThread(fakePage(pages), { coverage: true });
        expect(receipt).toMatchObject({ stop_reason: 'cursor_exhausted', rows_seen: 2, locked_posts: 1, completed: false });
    });

    it('does not report a fully locked feed as empty, and bounds repeated previews', async () => {
        await expect(runThread(fakePage([pageOf(locked('2'))]))).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        await expect(runThread(fakePage([pageOf(locked(undefined))]), { coverage: true })).rejects.toThrow('unrecognized');
        const repeated = Array.from({ length: 9 }, (_, i) => pageOf(locked('2'), cursorEntry('bottom', `c${i}`)));
        const { posts, receipt } = await runThread(fakePage(repeated), { coverage: true });
        expect(posts).toEqual([]);
        expect(receipt).toMatchObject({ stop_reason: 'empty_page', pages_fetched: 3, locked_posts: 1 });
    });

    it('distinguishes a valid empty response and non-post items from missing data', async () => {
        const suggestions = { content: { itemContent: { itemType: 'TimelineUser' } } };
        for (const page of [pageOf(), pageOf(suggestions)]) {
            expect((await runThread(fakePage([page]), { coverage: true })).receipt)
                .toMatchObject({ completed: true, has_remaining_cursor: false, rows_seen: 0 });
        }
    });
});

it.each([{ __typename: 'TimelineTimelineItem' }, { __typename: 'TimelineTimelineModule', items: false },
    { itemContent: { itemType: 'TimelineTweetTombstone' } }])('does not treat a typed container as a non-post (%#)', async content => {
    await expect(runThread(fakePage([pageOf({ content })]), { coverage: true })).rejects.toThrow();
});
