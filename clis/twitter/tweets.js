import { coverageArg, paginateTimeline, timelineEntries } from './pagination.js';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, EmptyResultError } from '@jackwener/opencli/errors';
import {
    sanitizeQueryId,
    extractMedia,
    extractQuotedTweet,
    extractRetweetedTweet,
    parseEngagementCount,
    collectTweetUrlMap,
    expandTweetUrls,
} from './shared.js';
import {
    MAX_USER_TWEETS_PAGES,
    USER_TWEETS_PAGE_SIZE,
    MAX_USER_TWEETS_LIMIT,
    DEFAULT_USER_TWEETS_PAGE_DELAY_SECONDS,
    buildUserTweetsUrl,
    buildUserByScreenNameUrl,
    fetchUserTimelinePage,
    resolveUserTimelineContext,
} from './user-timeline.js';

const MAX_TWEETS_LIMIT = MAX_USER_TWEETS_LIMIT;
const DEFAULT_PAGE_DELAY_SECONDS = DEFAULT_USER_TWEETS_PAGE_DELAY_SECONDS;

function extractTweet(result, seen, { expandUrls = false } = {}) {
    if (!result) return null;
    const tw = result.__typename === 'TweetWithVisibilityResults' && result.tweet
        ? result.tweet
        : (result.tweet || result);
    const legacy = tw.legacy || {};
    if (!tw.rest_id || seen.has(tw.rest_id)) return null;
    seen.add(tw.rest_id);
    const user = tw.core?.user_results?.result;
    const screenName = user?.legacy?.screen_name || user?.core?.screen_name || '';
    const displayName = user?.legacy?.name || user?.core?.name || '';
    const noteText = tw.note_tweet?.note_tweet_results?.result?.text;
    const isRetweet = Boolean(legacy.retweeted_status_result || legacy.full_text?.startsWith('RT @'));
    let text = noteText || legacy.full_text || '';
    if (expandUrls) {
        const urlMap = collectTweetUrlMap(tw);
        const retweetedNode = legacy.retweeted_status_result?.result;
        if (retweetedNode && typeof retweetedNode === 'object') {
            for (const [short, full] of collectTweetUrlMap(retweetedNode)) {
                if (!urlMap.has(short)) urlMap.set(short, full);
            }
        }
        text = expandTweetUrls(text, urlMap);
    }
    return {
        id: tw.rest_id,
        author: screenName,
        name: displayName,
        text,
        likes: parseEngagementCount(legacy.favorite_count),
        retweets: parseEngagementCount(legacy.retweet_count),
        replies: parseEngagementCount(legacy.reply_count),
        views: parseEngagementCount(tw.views?.count),
        is_retweet: isRetweet,
        created_at: legacy.created_at || '',
        url: `https://x.com/${screenName || 'i'}/status/${tw.rest_id}`,
        ...extractMedia(legacy),
        quoted_tweet: extractQuotedTweet(tw, { expandUrls }),
        retweeted_tweet: extractRetweetedTweet(tw, { expandUrls }),
    };
}

function parseUserTweets(data, seen, options = {}) {
    const result = data?.data?.user?.result;
    const sets = [result?.timeline_v2?.timeline?.instructions, result?.timeline?.timeline?.instructions].filter(Array.isArray);
    return timelineEntries(
        sets.length ? sets.flat() : null,
        seen,
        (node, seenIds) => extractTweet(node, seenIds, options),
        { skipPinned: true },
    );
}

function normalizeLimit(rawLimit) {
    const limit = rawLimit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TWEETS_LIMIT) {
        throw new ArgumentError(
            `twitter tweets --limit must be an integer between 1 and ${MAX_TWEETS_LIMIT}`,
            'Example: opencli twitter tweets @jack --limit 250',
        );
    }
    return limit;
}

function normalizePageDelaySeconds(rawDelay) {
    const delay = rawDelay ?? DEFAULT_PAGE_DELAY_SECONDS;
    if (!Number.isInteger(delay) || delay < 0 || delay > 60) {
        throw new ArgumentError(
            'twitter tweets --page-delay must be an integer between 0 and 60 seconds',
            'Example: opencli twitter tweets @jack --limit 250 --page-delay 2',
        );
    }
    return delay;
}

cli({
    site: 'twitter',
    name: 'tweets',
    access: 'read',
    description: "Fetch a Twitter user's most recent tweets (chronological, excludes pinned; defaults to the logged-in user when no username is given)",
    domain: 'x.com',
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'username', type: 'string', positional: true, help: 'Twitter screen name (with or without @). Defaults to the logged-in user when omitted.' },
        { name: 'limit', type: 'int', default: 20, help: `Max tweets to return (1-${MAX_TWEETS_LIMIT}; fetched across cursor pages)` },
        { name: 'page-delay', type: 'int', default: DEFAULT_PAGE_DELAY_SECONDS, help: 'Seconds to wait between paginated timeline requests to reduce rate-limit risk. Use 0 to disable.' },
        coverageArg,
        { name: 'top-by-engagement', type: 'int', default: 0, help: 'When set to N>0, re-rank the tweets by weighted engagement (likes×1 + retweets×3 + replies×2 + bookmarks×5 + log10(views+1)×0.5) and return the top N. Default 0 keeps the chronological ordering.' },
        { name: 'expand-urls', type: 'bool', default: false, help: 'Replace t.co short links in text (including quoted and retweeted text) with their expanded URLs.' },
    ],
    columns: ['id', 'author', 'name', 'created_at', 'is_retweet', 'text', 'likes', 'retweets', 'replies', 'views', 'url', 'has_media', 'media_urls', 'media_posters', 'media_durations', 'quoted_tweet', 'retweeted_tweet'],
    func: async (page, kwargs) => {
        const limit = normalizeLimit(kwargs.limit);
        const pageDelaySeconds = normalizePageDelaySeconds(kwargs['page-delay']);
        const expandUrls = Boolean(kwargs['expand-urls']);
        const context = await resolveUserTimelineContext(page, kwargs.username, { allowLoggedInDefault: true });
        const { username } = context;
        const result = await paginateTimeline(kwargs, {
            operation: 'UserTweets',
            limit,
            maxPages: MAX_USER_TWEETS_PAGES,
            parse: (data, seen) => parseUserTweets(data, seen, { expandUrls }),
            fetchPage: async (cursor, remaining) => {
                if (cursor && pageDelaySeconds > 0) await page.wait(pageDelaySeconds);
                return fetchUserTimelinePage(page, context, cursor, Math.min(USER_TWEETS_PAGE_SIZE, remaining + 10));
            },
        });
        if (result.length === 0) throw new EmptyResultError(`@${username} has no recent tweets`, 'Account may be private or suspended');
        return result;
    },
});

export const __test__ = {
    MAX_TWEETS_LIMIT,
    sanitizeQueryId,
    buildUserTweetsUrl,
    buildUserByScreenNameUrl,
    extractTweet,
    parseUserTweets,
    normalizeLimit,
    normalizePageDelaySeconds,
};
