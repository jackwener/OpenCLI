import { expect, it, vi } from 'vitest';
import { log } from '@jackwener/opencli/logger';
import { getRegistry } from '@jackwener/opencli/registry';
import './notifications.js';

const user = name => ({ __typename: 'User', core: { screen_name: name } });
const run = (captures, options = {}) => getRegistry().get('twitter/notifications').func({
    goto: vi.fn(), wait: vi.fn(), installInterceptor: vi.fn(), autoScroll: vi.fn(),
    waitForCapture: options.waitForCapture ?? vi.fn(),
    evaluate: async script => script.includes('location.pathname') ? '/notifications' : undefined,
    getInterceptedRequests: async () => captures.splice(0),
    startNetworkCapture: vi.fn(), readNetworkCapture: async () => options.network ?? [],
}, { limit: options.limit ?? 20 });

const timeline = entries => ({ data: { viewer_v2: { user_results: { result: { notification_timeline: { timeline: { instructions: [
    { __typename: 'TimelineClearCache' }, { __typename: 'TimelineAddEntries', entries },
] } } } } } } });
const like = {
    entry_id: 'notification-1',
    content: { __typename: 'TimelineTimelineItem', itemContent: {
        __typename: 'TimelineNotification', icon: 'heart_icon', rich_message: { text: 'Alice liked your reply' },
        template: {
            from_users: [{ id_results: { result: user('alice') } }],
            target_objects: [{ id_results: { result: { __typename: 'Tweet', rest_id: '9', details: { full_text: 'my reply' } } } }],
        },
        url: { url: 'https://twitter.com/me/status/9' },
    } },
};
const mention = {
    entry_id: 'notification-2',
    content: { itemContent: { __typename: 'TimelineTweet', tweet_results: { result: {
        __typename: 'Tweet', rest_id: '10', core: { user_results: { result: user('bob') } }, details: { full_text: '@me hello' },
    } } } },
};
const cursor = { entry_id: 'cursor-bottom-1', content: { __typename: 'TimelineTimelineCursor', cursor_type: 'Bottom', value: 'c' } };

it('reads the 2026 web client response once per notification', async () => {
    expect(await run([timeline([cursor, like, mention]), timeline([like, cursor])])).toEqual([
        { id: 'notification-1', action: 'heart_icon', author: 'alice', text: 'Alice liked your reply | my reply', url: 'https://twitter.com/me/status/9' },
        { id: '10', action: 'Mention', author: 'bob', text: '@me hello', url: 'https://x.com/i/status/10' },
    ]);
});

it('still reads the previous response shape', async () => {
    const rows = await run([{ data: { viewer: { timeline_response: { timeline: { instructions: [{ type: 'TimelineAddEntries', entries: [{
        entryId: 'notification-3',
        content: { itemContent: { notification_results: { result: {
            __typename: 'TimelineNotification', id: 'n3', notification_icon: 'person_icon', message: { text: 'Carol followed you' },
            template: { from_users: [{ user_results: { result: { legacy: { screen_name: 'carol' } } } }] }, notification_url: { url: 'https://x.com/carol' },
        } } } },
    }] }] } } } } }]);
    expect(rows).toEqual([{ id: 'n3', action: 'person_icon', author: 'carol', text: 'Carol followed you', url: 'https://x.com/carol' }]);
});

it.each([
    [{ responseStatus: 429, responsePreview: 'Rate limit exceeded' }, { code: 'RATE_LIMITED', exitCode: 75 }],
    [{ responseStatus: 200, responsePreview: '<!doctype html><title>Log in</title>' }, { code: 'LOGIN_WALL' }],
    [{}, { code: 'FETCH_ERROR' }],
    [{ captureComplete: false }, { code: 'TIMEOUT' }],
])('says why X gave no notifications instead of blaming the window (%#)', async (entry, error) => {
    const network = [{ url: 'https://x.com/i/api/graphql/q/NotificationsTimeline?variables=1', method: 'GET', captureComplete: true, ...entry }];
    await expect(run([], { network, waitForCapture: vi.fn().mockRejectedValue(new Error('none')) })).rejects.toMatchObject(error);
});

it('tells a missing or changed response from an account without notifications', async () => {
    await expect(run([], { waitForCapture: vi.fn().mockRejectedValue(new Error('none')) })).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(run([{ data: { viewer_v2: {} } }])).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    await expect(run([timeline([cursor])])).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    await expect(run([timeline([like]), { errors: [{ code: 88 }] }])).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    const renamed = { ...like, content: { itemContent: { __typename: 'TimelineNotificationV3' } } };
    await expect(run([timeline([cursor, renamed])])).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(await run([timeline([like, renamed])])).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith('Twitter notifications skipped 1 entries it could not read.');
});

it('does not pass off a list cut by a refusal as complete', async () => {
    const network = [{ url: 'https://x.com/i/api/graphql/q/NotificationsTimeline', method: 'GET', captureComplete: true, responseStatus: 429, responsePreview: 'Rate limit exceeded' }];
    await expect(run([timeline([like])], { network })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
});

it('scrolls for older notifications only when the first response does not fill the limit', async () => {
    const reads = async (limit) => {
        const captures = [[timeline([like, mention])], [timeline([cursor])]];
        const autoScroll = vi.fn();
        const rows = await getRegistry().get('twitter/notifications').func({
            goto: vi.fn(), wait: vi.fn(), installInterceptor: vi.fn(), autoScroll, waitForCapture: vi.fn(),
            evaluate: async script => script.includes('location.pathname') ? '/notifications' : undefined,
            getInterceptedRequests: async () => captures.shift(),
        }, { limit });
        return [rows.map(row => row.id), autoScroll.mock.calls.length];
    };
    expect(await reads(2)).toEqual([['notification-1', '10'], 0]);
    expect(await reads(3)).toEqual([['notification-1', '10'], 1]);
});
