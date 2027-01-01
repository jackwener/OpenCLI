import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { __test__ } from './followers.js';

function followerResult(screenName, overrides = {}) {
    return {
        __typename: 'User',
        core: { screen_name: screenName, name: screenName.toUpperCase() },
        profile_bio: { description: `${screenName} bio` },
        relationship_counts: { followers: 10, following: 5 },
        ...overrides,
    };
}

function followersPayload(users, cursor, { terminateBottom = false } = {}) {
    return {
        data: {
            user: {
                result: {
                    __typename: 'User',
                    timeline: {
                        timeline: {
                            instructions: [
                                ...(terminateBottom ? [{ type: 'TimelineTerminateTimeline', direction: 'Bottom' }] : []),
                                {
                                    entries: [
                                        ...users.map((name) => ({
                                            entryId: `user-${name}`,
                                            content: {
                                                itemContent: {
                                                    user_results: { result: followerResult(name) },
                                                },
                                            },
                                        })),
                                        ...(cursor ? [{
                                            entryId: `cursor-bottom-${cursor}`,
                                            content: {
                                                entryType: 'TimelineTimelineCursor',
                                                cursorType: 'Bottom',
                                                value: cursor,
                                            },
                                        }] : []),
                                    ],
                                },
                            ],
                        },
                    },
                },
            },
        },
    };
}

const capture = (operation, body, overrides = {}) => ({
    url: `https://x.com/i/api/graphql/id/${operation}?variables=%7B%7D`, method: 'GET',
    responseStatus: 200, responsePreview: JSON.stringify(body), captureComplete: true, ...overrides,
});

/** Batches hold response bodies of `operation`, or whole `capture` entries. */
function createFollowersPage(captureBatches, {
    operation = 'Followers',
    ct0 = 'token',
    profileHandle = 'viewer',
    currentPath = '/elonmusk/followers',
} = {}) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        getCookies: vi.fn(async () => (ct0 ? [{ name: 'ct0', value: ct0 }, { name: 'twid', value: 'u%3D42' }] : [])),
        startNetworkCapture: vi.fn().mockResolvedValue(true),
        autoScroll: vi.fn().mockResolvedValue(undefined),
        readNetworkCapture: vi.fn(async () => (captureBatches.shift() || []).map((item) => (item.url ? item : capture(operation, item)))),
        evaluate: vi.fn(async (script) => {
            const text = String(script);
            if (text.includes('placeholder.json')) return null;
            if (text.includes('/UserByRestId')) return { data: { user: { result: { __typename: 'User', core: { screen_name: profileHandle } } } } };
            if (text.includes('window.location.pathname')) return currentPath;
            if (text.includes('history.pushState')) return undefined;
            throw new Error(`Unexpected evaluate: ${text.slice(0, 100)}`);
        }),
    };
}

describe('twitter followers helpers', () => {
    it('normalizes exact profile handles and rejects route-like hrefs', () => {
        expect(__test__.normalizeScreenName('@viewer')).toBe('viewer');
        expect(__test__.normalizeScreenName('/viewer')).toBe('viewer');
        expect(__test__.normalizeScreenName('https://x.com/viewer')).toBe('viewer');
        expect(__test__.normalizeScreenName('/home')).toBe('');
        expect(__test__.normalizeScreenName('/viewer/extra')).toBe('');
    });

    it('extracts modern GraphQL user fields', () => {
        expect(__test__.extractFollower(followerResult('alice'))).toEqual({
            screen_name: 'alice',
            name: 'ALICE',
            bio: 'alice bio',
            verified: false,
        });
    });

    it('reports the blue check from is_blue_verified', () => {
        expect(__test__.extractFollower({ ...followerResult('alice'), is_blue_verified: true }).verified).toBe(true);
    });

    it('falls back to legacy user fields', () => {
        expect(__test__.extractFollower({
            __typename: 'User',
            legacy: { screen_name: 'legacy', name: 'Legacy', description: 'old bio' },
        })).toEqual({ screen_name: 'legacy', name: 'Legacy', bio: 'old bio', verified: false });
    });

    it('typed-fails when a GraphQL user loses its identity field', () => {
        expect(() => __test__.extractFollower({ __typename: 'User', core: { name: 'Missing' } }))
            .toThrow(CommandExecutionError);
    });

    it('parses timeline users and the bottom cursor', () => {
        const parsed = __test__.parseFollowers(followersPayload(['alice', 'bob'], 'cursor-1'));
        expect(parsed.users.map((user) => user.screen_name)).toEqual(['alice', 'bob']);
        expect(parsed.nextCursor).toBe('cursor-1');
    });

    it('treats a bottom termination instruction as authoritative over a decorative cursor', () => {
        const parsed = __test__.parseFollowers(followersPayload(['alice'], 'decorative-cursor', { terminateBottom: true }));
        expect(parsed.users.map((user) => user.screen_name)).toEqual(['alice']);
        expect(parsed.bottomTerminated).toBe(true);
        expect(parsed.nextCursor).toBeNull();
    });

    it('unwraps Browser Bridge envelopes before parsing', () => {
        const parsed = __test__.parseFollowers({ session: 'site:twitter', data: followersPayload(['alice'], null) });
        expect(parsed.users.map((user) => user.screen_name)).toEqual(['alice']);
    });

    it('formats GraphQL error payloads without treating them as empty success', () => {
        expect(__test__.twitterGraphqlError({ errors: [{ code: 88, message: 'Rate limit exceeded' }] }))
            .toBe('Twitter Followers GraphQL error 88: Rate limit exceeded');
        expect(__test__.twitterGraphqlError({ data: {} })).toBeNull();
    });
});

describe('twitter followers command', () => {
    it('paginates, deduplicates, and respects limit', async () => {
        const command = getRegistry().get('twitter/followers');
        const page = createFollowersPage([
            [followersPayload(['alice', 'bob'], 'cursor-1')],
            [followersPayload(['bob', 'carol', 'dave'], null)],
        ]);

        const rows = await command.func(page, { user: '@elonmusk', limit: 3 });

        expect(rows.map((row) => row.screen_name)).toEqual(['alice', 'bob', 'carol']);
        expect(page.autoScroll).toHaveBeenCalledTimes(1);
        const navigation = page.evaluate.mock.calls.find(([script]) => String(script).includes('history.pushState'));
        expect(String(navigation?.[0])).toContain('/elonmusk/followers');
        expect(String(navigation?.[0])).not.toContain('verified_followers');
    });

    it('reads the Verified Followers tab with --verified', async () => {
        const command = getRegistry().get('twitter/followers');
        const page = createFollowersPage([
            [followersPayload(['carrier', 'monkey'], 'cursor-1')],
            [followersPayload(['monkey', 'stephen'], null)],
        ], { operation: 'BlueVerifiedFollowers', currentPath: '/paulg/verified_followers' });

        const rows = await command.func(page, { user: 'paulg', limit: 10, verified: true });

        expect(rows.map((row) => row.screen_name)).toEqual(['carrier', 'monkey', 'stephen']);
        expect(page.autoScroll).toHaveBeenCalledTimes(1);
        const navigation = page.evaluate.mock.calls.find(([script]) => String(script).includes('history.pushState'));
        expect(String(navigation?.[0])).toContain('"/paulg/verified_followers"');
    });

    it('fails when --verified navigation does not land on the Verified Followers tab', async () => {
        const command = getRegistry().get('twitter/followers');
        const page = createFollowersPage([[followersPayload(['carrier'], null)]], { operation: 'BlueVerifiedFollowers', currentPath: '/paulg/followers' });

        await expect(command.func(page, { user: 'paulg', limit: 10, verified: true }))
            .rejects.toThrow('SPA navigation to Twitter verified followers failed');
    });

    it('names the verified list when it comes back empty', async () => {
        const command = getRegistry().get('twitter/followers');
        const page = createFollowersPage([[followersPayload([], null)]], { operation: 'BlueVerifiedFollowers', currentPath: '/nobody/verified_followers' });

        const error = await command.func(page, { user: 'nobody', limit: 10, verified: true }).catch((err) => err);

        expect(error).toBeInstanceOf(EmptyResultError);
        expect(error.hint).toBe('No verified followers found for @nobody');
    });

    it('does not silently return partial rows when a continuation capture times out', async () => {
        const command = getRegistry().get('twitter/followers');
        const page = createFollowersPage([[followersPayload(['alice'], 'cursor-1')]]);

        await expect(command.func(page, { user: 'elonmusk', limit: 10 }))
            .rejects.toBeInstanceOf(TimeoutError);
    });

    it('reads the renamed operation and fields of the 2026 web client', async () => {
        const command = getRegistry().get('twitter/followers');
        const timeline = {
            data: { user_result_by_screen_name: { result: { __typename: 'User', followers_timeline: { timeline: { instructions: [
                { __typename: 'TimelineTerminateTimeline', direction: 'Bottom' },
                { __typename: 'TimelineAddEntries', entries: [
                    { entry_id: 'user-1', content: { __typename: 'TimelineTimelineItem', itemContent: { user_results: { result: {
                        __typename: 'User', core: { screen_name: 'alice', name: 'Alice' }, profile_bio: { description: 'hi' }, verification: { is_blue_verified: true },
                    } } } } },
                    { entry_id: 'cursor-bottom-1', content: { __typename: 'TimelineTimelineCursor', cursor_type: 'Bottom', value: 'next' } },
                ] },
            ] } } } } },
        };
        const page = createFollowersPage([[timeline]], { operation: 'followersQuery' });

        expect(await command.func(page, { user: 'elonmusk', limit: 10 })).toEqual([{ screen_name: 'alice', name: 'Alice', bio: 'hi', verified: true }]);
    });

    it('ignores rows and errors of similarly named operations', async () => {
        const command = getRegistry().get('twitter/followers');
        const page = createFollowersPage([[
            capture('FollowersYouKnow', followersPayload(['mutual'], null)),
            capture('userFollowersQuery', { errors: [{ message: 'Auxiliary failure' }] }),
            capture('BlueVerifiedFollowers', followersPayload(['verified'], null)),
            capture('Followers', null, { captureComplete: undefined, responsePreview: undefined }),
        ], [followersPayload(['alice'], null)]]);

        const rows = await command.func(page, { user: 'elonmusk', limit: 10 });

        expect(rows.map((row) => row.screen_name)).toEqual(['alice']);
    });

    it('fails on an error or unreadable body of the requested operation', async () => {
        const run = (entry) => getRegistry().get('twitter/followers').func(createFollowersPage([[entry]]), { user: 'elonmusk', limit: 10 });
        await expect(run({ errors: [{ code: 88, message: 'Rate limit exceeded' }] })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
        await expect(run(capture('Followers', null, { responseStatus: 429, responsePreview: 'Too many requests' }))).rejects.toMatchObject({ code: 'RATE_LIMITED', exitCode: 75 });
        await expect(run({ data: {} })).rejects.toThrow('without a timeline');
    });
});
