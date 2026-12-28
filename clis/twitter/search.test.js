import { describe, expect, it, vi } from 'vitest';
import { ArgumentError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { __test__ } from './search.js';
import { applyTopByEngagement } from './utils.js';

const { buildSearchQuery, resolveSearchFParam, resolveSearchProduct, buildSearchTimelineRequest, parseSearchTimeline, EXCLUDE_CHOICES, PRODUCT_CHOICES, EXCLUDE_TO_OPERATOR, PRODUCT_TO_F_PARAM, FROM_USER_PATTERN } = __test__;
describe('twitter search command', () => {
    it('paginates past the old five-page cap until the requested limit is reached', async () => {
        const command = getRegistry().get('twitter/search');
        let pageIndex = 0;
        const page = {
            getCookies: vi.fn().mockResolvedValue([{ name: 'ct0', value: 'csrf' }]),
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockImplementation(async () => {
                if (pageIndex === 0) {
                    pageIndex += 1;
                    return null;
                }
                const id = String(pageIndex);
                pageIndex += 1;
                return {
                    data: {
                        search_by_raw_query: {
                            search_timeline: {
                                timeline: {
                                    instructions: [
                                        {
                                            entries: [
                                                {
                                                    content: {
                                                        itemContent: {
                                                            tweet_results: {
                                                                result: {
                                                                    rest_id: id,
                                                                    legacy: { full_text: `tweet ${id}`, created_at: 'now' },
                                                                    core: { user_results: { result: { core: { screen_name: 'alice' } } } },
                                                                },
                                                            },
                                                        },
                                                    },
                                                },
                                                {
                                                    content: {
                                                        entryType: 'TimelineTimelineCursor',
                                                        cursorType: 'Bottom',
                                                        value: `cursor-${id}`,
                                                    },
                                                },
                                            ],
                                        },
                                    ],
                                },
                            },
                        },
                    },
                };
            }),
        };
        const result = await command.func(page, { query: 'opencli', limit: 7 });
        expect(result).toHaveLength(7);
        expect(result.map((row) => row.id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
        expect(page.evaluate).toHaveBeenCalledTimes(8);
    });

    it('surfaces empty author when the tweet has no user screen_name', () => {
        const payload = {
            data: {
                search_by_raw_query: {
                    search_timeline: {
                        timeline: {
                            instructions: [{
                                type: 'TimelineAddEntries',
                                entries: [{
                                    entryId: 'tweet-2',
                                    content: {
                                        itemContent: {
                                            tweet_results: {
                                                result: {
                                                    rest_id: '2',
                                                    legacy: { full_text: 'no author here', favorite_count: 0, created_at: '' },
                                                    core: { user_results: { result: {} } },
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
        };
        const { tweets: rows } = parseSearchTimeline(payload, new Set());
        expect(rows).toHaveLength(1);
        expect(rows[0].author).toBe('');
        expect(rows[0].id).toBe('2');
    });

    it('emits retweets and replies so --top-by-engagement weighs them', () => {
        const tweet = (id, legacy) => ({
            entryId: `tweet-${id}`,
            content: { itemContent: { tweet_results: { result: {
                rest_id: id,
                legacy: { full_text: `t${id}`, created_at: '', ...legacy },
                core: { user_results: { result: { core: { screen_name: 'alice' } } } },
            } } } },
        });
        const payload = { data: { search_by_raw_query: { search_timeline: { timeline: { instructions: [{
            type: 'TimelineAddEntries',
            entries: [tweet('1', { favorite_count: 5 }), tweet('2', { favorite_count: 1, retweet_count: 4, reply_count: 3 })],
        }] } } } } };
        const { tweets: rows } = parseSearchTimeline(payload, new Set());
        expect(rows.map(({ id, retweets, replies }) => ({ id, retweets, replies }))).toEqual([
            { id: '1', retweets: 0, replies: 0 },
            { id: '2', retweets: 4, replies: 3 },
        ]);
        expect(applyTopByEngagement(rows, 1).map((row) => row.id)).toEqual(['2']);
    });
});

describe('twitter search filter helpers', () => {
    describe('buildSearchQuery', () => {
        it('returns the trimmed raw query when no filters are set', () => {
            expect(buildSearchQuery('  hello world  ', {})).toBe('hello world');
        });
        it('appends from: with leading @ stripped', () => {
            expect(buildSearchQuery('hello', { from: '@alice' })).toBe('hello from:alice');
        });
        it('preserves from: when caller passes a bare username', () => {
            expect(buildSearchQuery('hello', { from: 'alice' })).toBe('hello from:alice');
        });
        it('strips multiple leading @ characters from --from', () => {
            expect(buildSearchQuery('hi', { from: '@@bob' })).toBe('hi from:bob');
        });
        it('drops --from when it is whitespace-only', () => {
            expect(buildSearchQuery('hi', { from: '   ' })).toBe('hi');
        });
        it('rejects invalid --from usernames instead of injecting raw operators', () => {
            expect(() => buildSearchQuery('hi', { from: 'alice filter:links' })).toThrow(/Invalid --from/);
            expect(() => buildSearchQuery('hi', { from: 'alice/bob' })).toThrow(/Invalid --from/);
            expect(() => buildSearchQuery('hi', { from: '@' + 'a'.repeat(16) })).toThrow(/Invalid --from/);
        });
        it('appends filter:<has> for --has', () => {
            expect(buildSearchQuery('q', { has: 'images' })).toBe('q filter:images');
        });
        it('maps --exclude retweets to -filter:nativeretweets', () => {
            expect(buildSearchQuery('q', { exclude: 'retweets' })).toBe('q -filter:nativeretweets');
        });
        it('maps --exclude replies/media/links to their -filter operators', () => {
            expect(buildSearchQuery('q', { exclude: 'replies' })).toBe('q -filter:replies');
            expect(buildSearchQuery('q', { exclude: 'media' })).toBe('q -filter:media');
            expect(buildSearchQuery('q', { exclude: 'links' })).toBe('q -filter:links');
        });
        it('silently ignores unknown --exclude values', () => {
            // choices: ['replies','retweets','media','links'] — unknowns shouldn't appear
            // in real CLI use because the validator rejects them, but the helper still
            // guards via the EXCLUDE_TO_OPERATOR map lookup.
            expect(buildSearchQuery('q', { exclude: 'bogus' })).toBe('q');
        });
        it('composes multiple filter clauses in stable order: query → from → has → exclude', () => {
            expect(buildSearchQuery('hot take', {
                from: '@alice',
                has: 'media',
                exclude: 'retweets',
            })).toBe('hot take from:alice filter:media -filter:nativeretweets');
        });
        it('allows an empty raw query when filters are present', () => {
            expect(buildSearchQuery('', { from: 'alice' })).toBe('from:alice');
        });
        it('returns empty string when nothing useful is supplied', () => {
            expect(buildSearchQuery('', {})).toBe('');
            expect(buildSearchQuery('   ', {})).toBe('');
        });
        it('coerces nullish raw query into empty string', () => {
            expect(buildSearchQuery(null, { from: 'alice' })).toBe('from:alice');
            expect(buildSearchQuery(undefined, { from: 'alice' })).toBe('from:alice');
        });
    });

    describe('resolveSearchFParam', () => {
        it('defaults to top when neither product nor filter is set', () => {
            expect(resolveSearchFParam({})).toBe('top');
        });
        it('returns top when filter=top', () => {
            expect(resolveSearchFParam({ filter: 'top' })).toBe('top');
        });
        it('returns live when filter=live', () => {
            expect(resolveSearchFParam({ filter: 'live' })).toBe('live');
        });
        it('maps --product photos to image (Twitter URL singular form)', () => {
            expect(resolveSearchFParam({ product: 'photos' })).toBe('image');
        });
        it('maps --product videos to video (Twitter URL singular form)', () => {
            expect(resolveSearchFParam({ product: 'videos' })).toBe('video');
        });
        it('maps --product top|live straight through', () => {
            expect(resolveSearchFParam({ product: 'top' })).toBe('top');
            expect(resolveSearchFParam({ product: 'live' })).toBe('live');
        });
        it('lets --product win when both --product and --filter are set', () => {
            expect(resolveSearchFParam({ product: 'photos', filter: 'live' })).toBe('image');
            expect(resolveSearchFParam({ product: 'top', filter: 'live' })).toBe('top');
        });
        it('falls back to filter when --product is unknown', () => {
            // unknowns are blocked at the CLI validator layer; this is just defence
            expect(resolveSearchFParam({ product: 'bogus', filter: 'live' })).toBe('live');
            expect(resolveSearchFParam({ product: 'bogus' })).toBe('top');
        });
    });

    describe('choice surface', () => {

        it('keeps FROM_USER_PATTERN aligned with X handle syntax', () => {
            expect(FROM_USER_PATTERN.test('alice_123')).toBe(true);
            expect(FROM_USER_PATTERN.test('a'.repeat(15))).toBe(true);
            expect(FROM_USER_PATTERN.test('a'.repeat(16))).toBe(false);
            expect(FROM_USER_PATTERN.test('alice/bob')).toBe(false);
        });
    });

    describe('pagination guards (#2818)', () => {
        function makeSearchPayload(tweetIds, bottomCursor) {
            const entries = tweetIds.map((id) => ({
                entryId: `tweet-${id}`,
                content: {
                    itemContent: {
                        tweet_results: {
                            result: {
                                __typename: 'Tweet',
                                rest_id: id,
                                legacy: {
                                    id_str: id,
                                    full_text: `Tweet ${id}`,
                                    created_at: 'Mon Nov 15 20:00:00 +0000 2026',
                                    favorite_count: 1,
                                    retweet_count: 0,
                                    reply_count: 0,
                                },
                                core: {
                                    user_results: {
                                        result: {
                                            legacy: { screen_name: 'alice', name: 'Alice' },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            }));
            if (bottomCursor) {
                entries.push({
                    entryId: 'cursor-bottom',
                    content: {
                        entryType: 'TimelineTimelineCursor',
                        cursorType: 'Bottom',
                        value: bottomCursor,
                    },
                });
            }
            return {
                data: {
                    search_by_raw_query: {
                        search_timeline: {
                            timeline: {
                                instructions: [{ type: 'TimelineAddEntries', entries }],
                            },
                        },
                    },
                },
            };
        }

        function createSearchPage(pagePayloads) {
            let fetchCalls = 0;
            const page = {
                getCookies: vi.fn().mockResolvedValue([{ name: 'ct0', value: 'csrf-token' }]),
                goto: vi.fn().mockResolvedValue(undefined),
                evaluate: vi.fn(async (script) => {
                    if (typeof script === 'string' && script.includes('/i/api/graphql/')) {
                        const idx = fetchCalls;
                        fetchCalls += 1;
                        return pagePayloads[Math.min(idx, pagePayloads.length - 1)];
                    }
                    return null;
                }),
            };
            return { page, getFetchCalls: () => fetchCalls };
        }

        it('stops immediately on a zero-result page even when X returns rotating Bottom cursors', async () => {
            const cmd = getRegistry().get('twitter/search');
            let n = 0;
            const page = {
                getCookies: vi.fn().mockResolvedValue([{ name: 'ct0', value: 'csrf-token' }]),
                goto: vi.fn().mockResolvedValue(undefined),
                evaluate: vi.fn(async (script) => {
                    if (typeof script === 'string' && script.includes('/i/api/graphql/')) {
                        n += 1;
                        return makeSearchPayload([], `rotating-cursor-${n}`);
                    }
                    return null;
                }),
            };

            const rows = await cmd.func(page, { query: 'zz9q7nothing', limit: 20 });
            expect(rows).toEqual([]);
            expect(n).toBe(1);
        });

        it('stops a sparse query as soon as a follow-up page yields zero new tweets', async () => {
            const cmd = getRegistry().get('twitter/search');
            const { page, getFetchCalls } = createSearchPage([
                makeSearchPayload(['1001', '1002'], 'cursor-1'),
                makeSearchPayload([], 'cursor-2'),
                makeSearchPayload([], 'cursor-3'),
            ]);

            const rows = await cmd.func(page, { query: 'sparse query', limit: 20 });
            expect(rows.map((r) => r.id)).toEqual(['1001', '1002']);
            expect(getFetchCalls()).toBe(2);
        });

        it('breaks on cursor cycles (A -> B -> A) instead of looping to MAX_PAGINATION_PAGES', async () => {
            const cmd = getRegistry().get('twitter/search');
            const { page, getFetchCalls } = createSearchPage([
                makeSearchPayload(['1001'], 'cursor-A'),
                makeSearchPayload(['1002'], 'cursor-B'),
                makeSearchPayload(['1003'], 'cursor-A'),
                makeSearchPayload(['1004'], 'cursor-B'),
            ]);

            const rows = await cmd.func(page, { query: 'cycle query', limit: 20 });
            expect(rows.map((r) => r.id)).toEqual(['1001', '1002', '1003']);
            expect(getFetchCalls()).toBe(3);
        });
    });
});

describe('twitter search --type people', () => {
    const { assertCompatibleSearchArgs, parsePeopleTimeline, userToRow, TYPE_CHOICES } = __test__;

    function peoplePayload(users, cursor, { extraEntries = [], extraInstructions = [] } = {}) {
        const entries = users.map((u) => ({
            entryId: `user-${u.rest_id}`,
            content: { entryType: 'TimelineTimelineItem', itemContent: { itemType: 'TimelineUser', user_results: { result: u } } },
        }));
        entries.push(...extraEntries);
        if (cursor) entries.push({ entryId: `cursor-bottom-${cursor}`, content: { entryType: 'TimelineTimelineCursor', cursorType: 'Bottom', value: cursor } });
        return {
            data: {
                search_by_raw_query: {
                    search_timeline: {
                        timeline: {
                            instructions: [{ type: 'TimelineAddEntries', entries }, ...extraInstructions],
                        },
                    },
                },
            },
        };
    }

    function user(id, screenName, extra = {}) {
        return {
            __typename: 'User',
            rest_id: id,
            core: { screen_name: screenName, name: `Name ${screenName}` },
            legacy: { description: `bio ${screenName}`, followers_count: 42 },
            avatar: { image_url: `https://pbs.twimg.com/profile_images/${id}/p_normal.png` },
            ...extra,
        };
    }

    it('exposes tweets|people as --type choices', () => {
        expect(TYPE_CHOICES).toEqual(['tweets', 'people']);
        expect(resolveSearchProduct({ type: 'people', product: 'live' })).toBe('People');
        expect(resolveSearchProduct({ type: 'tweets', product: 'live' })).toBe('Latest');
    });

    it('maps User nodes into account rows with nullable followers and upscaled avatar', () => {
        expect(userToRow(user('1', 'alice', { is_blue_verified: true }), new Set())).toEqual({
            user_id: '1',
            screen_name: 'alice',
            name: 'Name alice',
            bio: 'bio alice',
            followers: 42,
            verified: true,
            url: 'https://x.com/alice',
            avatar: 'https://pbs.twimg.com/profile_images/1/p_400x400.png',
        });

        // Absent followers count must be null (not fabricated 0), while explicit 0 is preserved.
        expect(userToRow(user('2', 'nodata', { legacy: { description: 'sparse' } }), new Set()).followers).toBeNull();
        expect(userToRow(user('3', 'zero', { legacy: { description: 'new', followers_count: 0 } }), new Set()).followers).toBe(0);
        expect(userToRow(user('4', 'modern', { relationship_counts: { followers: 99 }, legacy: { followers_count: 1 } }), new Set()).followers).toBe(99);

        const seen = new Set(['1']);
        expect(userToRow(user('1', 'alice'), seen)).toBeNull();
        expect(userToRow({ __typename: 'UserUnavailable' }, seen)).toBeNull();
        expect(userToRow({ __typename: 'User', rest_id: '5', core: {} }, seen)).toBeNull();
        expect(seen.has('5')).toBe(false);
    });

    it('walks only timeline containers, skips promoted users, and ignores nested user_results', () => {
        const alice = user('1', 'alice', {
            pinned_tweet: {
                core: { user_results: { result: user('99', 'nested_pinned') } },
            },
        });
        const bob = user('2', 'bob');
        const promoted = {
            entryId: 'promoted-user-77',
            content: {
                entryType: 'TimelineTimelineItem',
                itemContent: {
                    itemType: 'TimelineUser',
                    promotedMetadata: { impressionId: 'ad-1' },
                    user_results: { result: user('77', 'ad_account') },
                },
            },
        };
        const moduleEntry = {
            entryId: 'people-module-1',
            content: {
                entryType: 'TimelineTimelineModule',
                items: [{
                    entryId: 'people-module-1-item-0',
                    item: { itemContent: { itemType: 'TimelineUser', user_results: { result: bob } } },
                }],
            },
        };
        const parsed = parsePeopleTimeline(peoplePayload([alice], 'c1', { extraEntries: [promoted, moduleEntry] }), new Set());
        expect(parsed.tweets.map((r) => r.screen_name)).toEqual(['alice', 'bob']);
        expect(parsed.nextCursor).toBe('c1');
        expect(parsed.partial).toBe(false);
        expect(parsed.otherCursors).toBe(false);
    });

    it('does not extract users nested inside TimelineTweet entries and flags malformed/partial timelines', () => {
        const nestedTweetEntry = {
            entryId: 'tweet-55',
            content: {
                entryType: 'TimelineTimelineItem',
                itemContent: {
                    itemType: 'TimelineTweet',
                    tweet_results: {
                        result: {
                            __typename: 'Tweet',
                            rest_id: '55',
                            core: { user_results: { result: user('88', 'tweet_author') } },
                            legacy: { full_text: 'hi' },
                        },
                    },
                },
            },
        };
        const parsed = parsePeopleTimeline(peoplePayload([user('1', 'alice')], 'c1', { extraEntries: [nestedTweetEntry] }), new Set());
        expect(parsed.tweets.map((r) => r.screen_name)).toEqual(['alice']);
        expect(parsed.partial).toBe(true);

        const unavailable = parsePeopleTimeline(peoplePayload([{ __typename: 'UserUnavailable', rest_id: '2' }], null), new Set());
        expect(unavailable.tweets).toEqual([]);
        expect(unavailable.partial).toBe(true);

        const malformed = parsePeopleTimeline({ data: {} }, new Set());
        expect(malformed.malformed).toBe(true);
    });

    it('honors TimelineTerminateTimeline(Bottom) and reports otherCursors accurately', () => {
        const terminated = parsePeopleTimeline(
            peoplePayload([user('1', 'alice')], 'stale-bottom', {
                extraInstructions: [{ type: 'TimelineTerminateTimeline', direction: 'Bottom' }],
            }),
            new Set(),
        );
        expect(terminated.tweets.map((r) => r.screen_name)).toEqual(['alice']);
        expect(terminated.nextCursor).toBeNull();
        expect(terminated.partial).toBe(false);

        const withBranch = parsePeopleTimeline(
            peoplePayload([user('1', 'alice')], 'bottom-1', {
                extraEntries: [{
                    entryId: 'cursor-showmore-branch',
                    content: { entryType: 'TimelineTimelineCursor', cursorType: 'ShowMore', value: 'branch-1' },
                }],
            }),
            new Set(),
        );
        expect(withBranch.nextCursor).toBe('bottom-1');
        expect(withBranch.otherCursors).toBe(true);
    });

    it('rejects incompatible tweet-only flags with ArgumentError before browser I/O when --type people is set', async () => {
        const command = getRegistry().get('twitter/search');
        const page = {
            getCookies: vi.fn(),
            goto: vi.fn(),
            evaluate: vi.fn(),
        };
        const incompatibleCases = [
            { query: 'ml', type: 'people', product: 'live' },
            { query: 'ml', type: 'people', from: 'alice' },
            { query: 'ml', type: 'people', has: 'media' },
            { query: 'ml', type: 'people', exclude: 'retweets' },
            { query: 'ml', type: 'people', 'top-by-engagement': 5 },
            { query: 'ml', type: 'people', 'top-by-engagement': 0, __opencliOptionSources: { type: 'cli', 'top-by-engagement': 'cli' } },
            { query: 'ml', type: 'people', filter: 'live' },
            { query: 'ml', type: 'people', filter: 'top', __opencliOptionSources: { type: 'cli', filter: 'cli' } },
        ];
        for (const args of incompatibleCases) {
            await expect(command.func(page, args)).rejects.toThrow(ArgumentError);
            await expect(command.func(page, args)).rejects.toMatchObject({
                hint: expect.stringMatching(/--type people/),
            });
        }
        expect(page.getCookies).not.toHaveBeenCalled();
        expect(page.goto).not.toHaveBeenCalled();

        // Default values injected by Commander/prepareCommandArgs are allowed when not explicitly passed on CLI.
        expect(() => assertCompatibleSearchArgs({
            query: 'ml',
            type: 'people',
            filter: 'top',
            'top-by-engagement': 0,
            __opencliOptionSources: { type: 'cli' },
        })).not.toThrow();
    });

    it('sends product=People, paginates via paginateTimeline, and supports --coverage & empty/cycle guards', async () => {
        const command = getRegistry().get('twitter/search');
        const evaluate = vi.fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(peoplePayload([user('1', 'a'), user('2', 'b')], 'c1'))
            .mockResolvedValueOnce(peoplePayload([user('3', 'c')], 'stale', {
                extraInstructions: [{ type: 'TimelineTerminateTimeline', direction: 'Bottom' }],
            }));
        const page = {
            getCookies: vi.fn().mockResolvedValue([{ name: 'ct0', value: 'csrf' }]),
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate,
        };
        const result = await command.func(page, {
            query: 'machine learning',
            type: 'people',
            filter: 'top',
            'top-by-engagement': 0,
            limit: 5,
            coverage: true,
        });
        expect(result.posts.map((r) => r.screen_name)).toEqual(['a', 'b', 'c']);
        expect(result.posts[0]).not.toHaveProperty('engagement_score');
        expect(result.receipt).toMatchObject({
            pages_fetched: 2,
            stop_reason: 'cursor_exhausted',
            has_remaining_cursor: false,
            rows_seen: 3,
            rows_returned: 3,
            completed: true,
        });
        expect(evaluate.mock.calls[1][0]).toContain('\\"product\\":\\"People\\"');

        // Empty-page guard on rotating cursors.
        let calls = 0;
        const emptyPage = {
            getCookies: vi.fn().mockResolvedValue([{ name: 'ct0', value: 'csrf' }]),
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn(async (script) => {
                if (typeof script === 'string' && script.includes('/i/api/graphql/')) {
                    calls += 1;
                    return peoplePayload([], `rot-${calls}`);
                }
                return null;
            }),
        };
        const emptyRows = await command.func(emptyPage, { query: 'nobody99999', type: 'people', limit: 10 });
        expect(emptyRows).toEqual([]);
        expect(calls).toBe(1);
    });
});

describe('twitter search non-post prompt entries', () => {
    const tweet = {
        entryId: 'tweet-1',
        content: { itemContent: { itemType: 'TimelineTweet', tweet_results: { result: { rest_id: '1', legacy: { full_text: 'hi' } } } } },
    };
    const prompt = (entryId, extra = {}) => ({
        entryId,
        content: { itemContent: { itemType: 'TimelinePrompt', ...extra } },
    });
    const payload = (...entries) => ({
        data: { search_by_raw_query: { search_timeline: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries }] } } } },
    });

    it('returns tweets when the timeline includes a TimelinePrompt card', async () => {
        const command = getRegistry().get('twitter/search');
        const page = {
            getCookies: vi.fn().mockResolvedValue([{ name: 'ct0', value: 'csrf' }]),
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn(async (script) => (
                typeof script === 'string' && script.includes('/i/api/graphql/') ? payload(tweet, prompt('prompt-1')) : null
            )),
        };
        const result = await command.func(page, { query: 'opencli', limit: 2 });
        expect(result.map((row) => row.id)).toEqual(['1']);
    });

    it.each([prompt('tweet-2'), prompt('prompt-2', { tweet_results: {} })])('still marks an unreadable post entry partial (%#)', (entry) => {
        expect(parseSearchTimeline(payload(tweet, entry), new Set()).partial).toBe(true);
    });
});
