import { throwIfLoginWall } from '@jackwener/opencli/utils';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { describeTwitterApiError, normalizeTwitterGraphqlPayload } from './shared.js';
import { applyTopByEngagement } from './utils.js';

export const coverageArg = {
    name: 'coverage', type: 'bool', default: false,
    help: 'Return posts and a bounded pagination receipt. Exhaustion is specific to the feed X served.',
};

export function timelineLimit(value) {
    if (!Number.isSafeInteger(value) || value < 1) throw new ArgumentError('--limit must be a positive integer.');
    return value;
}

const CONTINUATION = /^(?:bottom|showmore(?:threads(?:prompt)?)?)$/i;

// Walk timeline containers only. A quoted post or nested card is not a separate feed entry.
export function timelineEntries(instructions, seen, extract, { skipPinned = false, entryKind = 'tweet' } = {}) {
    const tweets = [];
    let nextCursor = null;
    let nextCursorKind = null;
    let partial = false;
    let locked = 0;
    let otherCursors = false;
    let bottomTerminated = false;
    if (!Array.isArray(instructions)) return { tweets, nextCursor, malformed: true };
    function visit(entry) {
        const content = entry?.content ?? entry?.item ?? entry;
        const item = content?.itemContent ?? content;
        const kind = content?.cursorType ?? item?.cursorType ?? /^cursor-([^-]+)(?:-|$)/i.exec(entry?.entryId)?.[1];
        if (kind) {
            if (CONTINUATION.test(kind)) {
                const value = item?.value ?? content?.value;
                if (typeof value !== 'string' || !value.trim()) partial = true;
                else {
                    if (nextCursor && nextCursor !== value) otherCursors = true;
                    if (!nextCursor || /^bottom$/i.test(kind)) {
                        nextCursor = value;
                        nextCursorKind = kind;
                    }
                }
            } else if (!/^top$/i.test(kind)) otherCursors = true;
            return;
        }
        if (item?.promotedMetadata || content?.promotedMetadata) return;
        if (Array.isArray(content?.items)) {
            content.items.forEach(visit);
            return;
        }
        const type = item?.itemType ?? item?.__typename;
        if (entryKind === 'user') {
            const result = item?.user_results?.result;
            if (!result || (type && type !== 'TimelineUser')) {
                partial = true;
                return;
            }
            const restId = result.rest_id ?? result.id_str;
            const screenName = result.core?.screen_name || result.legacy?.screen_name || '';
            if (typeof restId !== 'string' || !/^\d+$/.test(restId) ||
                (result.__typename && result.__typename !== 'User') || !screenName) {
                partial = true;
                return;
            }
            const row = extract(result, seen);
            if (row) tweets.push(row);
            return;
        }
        const result = item?.tweet_results?.result;
        if (!result) {
            // Suggestions are legitimate non-post rows. Missing or unreadable
            // post containers do not establish that a feed has ended.
            if (type !== 'TimelineUser' || item?.tweet_results || /^tweet-/.test(entry?.entryId)) partial = true;
            return;
        }
        const post = result.tweet ?? result;
        // Known preview shape for a subscriber-only post this account cannot
        // open: keep paging and count it once, apart from readable post ids.
        if (result.__typename === 'TweetPreviewDisplay' && typeof post.rest_id === 'string' && /^\d+$/.test(post.rest_id)) {
            const key = `locked:${post.rest_id}`;
            if (!seen.has(key)) locked++;
            seen.add(key);
            return;
        }
        if (typeof post.rest_id !== 'string' || !/^\d+$/.test(post.rest_id) ||
            (post.__typename && post.__typename !== 'Tweet') || !post.legacy) {
            partial = true;
            return;
        }
        const tweet = extract(result, seen);
        if (tweet) tweets.push(tweet);
    }
    for (const instruction of instructions) {
        if (skipPinned && instruction?.type === 'TimelinePinEntry') continue;
        if (instruction?.type === 'TimelineTerminateTimeline') {
            if (/^bottom$/i.test(instruction.direction ?? '')) bottomTerminated = true;
            continue;
        }
        if (Array.isArray(instruction?.entries)) instruction.entries.forEach(visit);
        else if (Array.isArray(instruction?.moduleItems)) instruction.moduleItems.forEach(visit);
        else if (instruction?.entry) visit(instruction.entry);
        else if (instruction?.type !== 'TimelineClearCache') partial = true;
    }
    if (bottomTerminated && /^bottom$/i.test(nextCursorKind ?? '')) nextCursor = null;
    return { tweets, nextCursor, partial, locked, otherCursors };
}

export async function paginateTimeline(args, {
    operation, limit, fetchPage, parse, maxPages = 100, emptyPages = 1, requestedPostId, rank = true,
}) {
    const seen = new Set();
    const cursors = new Set();
    const rows = [];
    let cursor = null;
    let empty = 0;
    let pages = 0;
    let reason = 'page_cap';
    let remaining = null;
    let locked = 0;
    let otherCursors = false;
    while (pages < maxPages) {
        const payload = normalizeTwitterGraphqlPayload(await fetchPage(cursor, limit - rows.length));
        const data = throwIfLoginWall(payload, { url: `/i/api/graphql/${operation}` });
        pages++;
        const page = parse(data, seen);
        const failed = data?.error || page.malformed;
        const partial = page.partial || (data?.errors != null && (!Array.isArray(data.errors) || data.errors.length > 0));
        if (!failed) rows.push(...page.tweets);
        locked += page.locked ?? 0;
        otherCursors ||= page.otherCursors;
        remaining = failed ? null : Boolean(page.nextCursor || otherCursors);
        if (partial && !remaining) remaining = null;
        if (failed || partial) {
            if (!args.coverage || !rows.length) {
                const message = /^\d{3}$/.test(data?.error)
                    ? describeTwitterApiError(operation, data.error)
                    : `${operation} returned an incomplete or unrecognized timeline.`;
                throw new CommandExecutionError(message, 'Check access to the requested feed. Use --coverage to inspect partial results.');
            }
            reason = failed ? 'upstream_error' : 'upstream_partial';
            break;
        }
        empty = page.tweets.length || page.locked ? 0 : empty + 1;
        if (rows.length > limit || (rows.length === limit && remaining)) { reason = 'limit_reached'; break; }
        if (!page.nextCursor) { reason = otherCursors ? 'other_cursors' : 'cursor_exhausted'; break; }
        if (cursors.has(page.nextCursor)) { reason = 'repeated_cursor'; break; }
        if (empty >= emptyPages) { reason = 'empty_page'; break; }
        cursor = page.nextCursor;
        cursors.add(cursor);
    }
    if (!args.coverage && !rows.length && locked) {
        throw new CommandExecutionError(`${operation} returned only subscriber-only posts (${locked}) that this account cannot open.`,
            'Subscribe to the author on X to read them. Use --coverage to inspect the receipt.');
    }
    const sliced = rows.slice(0, limit);
    const posts = rank ? applyTopByEngagement(sliced, args['top-by-engagement']) : sliced;
    if (!args.coverage) return posts;
    return { posts, receipt: {
        ...(requestedPostId && { requested_post_id: requestedPostId }),
        observed_at: new Date().toISOString(),
        pages_fetched: pages,
        stop_reason: reason,
        has_remaining_cursor: remaining,
        rows_seen: rows.length,
        rows_returned: posts.length,
        ...(locked && { locked_posts: locked }),
        completed: reason === 'cursor_exhausted' && posts.length === rows.length && !locked,
    } };
}
