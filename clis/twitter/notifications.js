import { ArgumentError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { assertRequestsAnswered, readTwitterResponse, twitterApiError, unwrapBrowserResult } from './shared.js';
import { HIDDEN_WINDOW_HINT, timelineEntry, timelineInstructions } from './web-timeline.js';

const CAPTURE_TIMEOUT_SECONDS = 10;

const tweetOf = result => result?.tweet ?? result;
const screenName = user => user?.core?.screen_name || user?.legacy?.screen_name || '';
const tweetAuthor = tweet => screenName(tweet?.core?.user_results?.result);
const tweetText = tweet => tweet?.note_tweet?.note_tweet_results?.result?.text || tweet?.legacy?.full_text || tweet?.details?.full_text || '';
const tweetUrl = tweet => (tweet?.rest_id ? `https://x.com/i/status/${tweet.rest_id}` : '');

/** A notification row, or null for entries that are not notifications (cursors, prompts). */
function parseNotification(content, entryId) {
    const item = content?.notification_results?.result || tweetOf(content?.tweet_results?.result) || content;
    const row = (action, author, text, url) => ({
        id: item.id && item !== content ? item.id : item.rest_id || entryId,
        action, author, text, url: url || 'https://x.com/notifications',
    });
    switch (item?.__typename) {
        case 'TimelineNotification': {
            const user = item.template?.from_users?.[0];
            const target = item.template?.target_objects?.[0];
            const tweet = tweetOf((target?.tweet_results ?? target?.id_results)?.result);
            return row(
                item.notification_icon || item.icon || 'Activity',
                screenName((user?.user_results ?? user?.id_results)?.result),
                [item.rich_message?.text || item.message?.text, tweetText(tweet)].filter(Boolean).join(' | '),
                (item.notification_url ?? item.url)?.url || tweetUrl(tweet),
            );
        }
        case 'TweetNotification': {
            const tweet = tweetOf(item.tweet_result?.result);
            return row('Mention/Reply', tweetAuthor(tweet), tweetText(tweet) || item.message?.text || '', tweetUrl(tweet));
        }
        case 'Tweet':
            return row('Mention', tweetAuthor(item), tweetText(item), tweetUrl(item));
    }
    return null;
}

/** Rows of one captured response, with null for each unreadable notification, or null when it is not a timeline. */
function parseNotifications(payload) {
    const instructions = timelineInstructions(unwrapBrowserResult(payload));
    if (!instructions) return null;
    return instructions.flatMap(instruction => instruction.entries || []).flatMap((raw) => {
        const entry = timelineEntry(raw);
        const contents = entry.items.length
            ? entry.items.map(sub => [sub.item?.itemContent, sub.entryId ?? sub.entry_id])
            : [[entry.item, entry.id]];
        const rows = contents.map(([content, id]) => parseNotification(content, id)).filter(Boolean);
        return rows.length || !entry.id.startsWith('notification-') ? rows : [null];
    });
}

cli({
    site: 'twitter',
    name: 'notifications',
    access: 'read',
    description: 'Get your Twitter/X notifications (the logged-in user\'s likes/replies/follows feed, newest first)',
    domain: 'x.com',
    strategy: Strategy.INTERCEPT,
    browser: true,
    args: [
        { name: 'limit', type: 'int', default: 20, help: 'Maximum number of notifications to return (default 20).' },
    ],
    columns: ['id', 'action', 'author', 'text', 'url'],
    func: async (page, kwargs) => {
        const limit = kwargs.limit;
        if (!Number.isInteger(limit) || limit <= 0) throw new ArgumentError('limit must be a positive integer');
        // Load the app first: the interceptor must be in place before it requests the timeline.
        await page.goto('https://x.com/home');
        await page.wait({ selector: 'main' });
        await page.installInterceptor('NotificationsTimeline');
        // The interceptor keeps only JSON bodies. This also sees the refusals.
        await page.startNetworkCapture?.('NotificationsTimeline');
        await page.evaluate(`() => {
        window.history.pushState({}, '', '/notifications');
        window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    }`);
        try {
            await page.waitForCapture(CAPTURE_TIMEOUT_SECONDS);
        }
        catch {
            await assertRequestsAnswered(page);
            throw new TimeoutError('twitter notifications API capture', CAPTURE_TIMEOUT_SECONDS, `No NotificationsTimeline response was observed after opening notifications. ${HIDDEN_WINDOW_HINT}`);
        }
        const currentPath = unwrapBrowserResult(await page.evaluate('() => window.location.pathname'));
        if (currentPath !== '/notifications') {
            throw new CommandExecutionError('SPA navigation to notifications failed. Twitter may have changed its routing.');
        }
        const batches = [];
        const readCaptured = async () => {
            for (const payload of await page.getInterceptedRequests()) {
                const answer = await readTwitterResponse(Response.json(unwrapBrowserResult(payload)));
                if (answer?.error) throw twitterApiError('NotificationsTimeline', answer);
                const batch = parseNotifications(payload);
                if (batch) batches.push(batch);
            }
        };
        await readCaptured();
        // Scroll for older notifications only when the first response does not fill the limit.
        if (new Set(batches.flat().filter(Boolean).map(row => row.id)).size < limit) {
            await page.autoScroll({ times: 2, delayMs: 2000 });
            await readCaptured();
            // The interceptor drops a refusal that is not JSON.
            await assertRequestsAnswered(page, entry => entry.responseStatus >= 400);
        }
        if (!batches.length) {
            throw new CommandExecutionError('Twitter notifications returned a response without a timeline.', 'X may have changed its response format.');
        }
        const rows = new Map();
        const parsed = batches.flat();
        for (const row of parsed) if (row && !rows.has(row.id)) rows.set(row.id, row);
        if (!rows.size && parsed.length) {
            throw new CommandExecutionError('Twitter notifications could not be read.', 'X may have changed its response format.');
        }
        const unread = parsed.filter(row => !row).length;
        if (unread) log.warn(`Twitter notifications skipped ${unread} entries it could not read.`);
        if (!rows.size) throw new EmptyResultError('twitter notifications', 'X returned no notifications for this account.');
        return [...rows.values()].slice(0, limit);
    },
});

export const __test__ = { parseNotifications };
