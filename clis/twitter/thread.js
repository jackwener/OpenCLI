import { coverageArg, paginateTimeline, timelineEntries, timelineLimit } from './pagination.js';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError } from '@jackwener/opencli/errors';
import { BROWSER_JSON_SNIFF_FN } from '@jackwener/opencli/utils';
import { extractAuthorAvatar, extractMedia, extractCard, extractQuotedTweet, parseTweetUrl } from './shared.js';
import { TWITTER_BEARER_TOKEN } from './utils.js';
// ── Twitter GraphQL constants ──────────────────────────────────────────
const TWEET_DETAIL_QUERY_ID = 'nBS-WpgA6ZG0CyNHD517JQ';
const FEATURES = {
    responsive_web_graphql_exclude_directive_enabled: true,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    // Without this flag TweetDetail omits views.count entirely and every row reports '0'.
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: true,
    freedom_of_speech_not_reach_fetch_enabled: true,
};
const FIELD_TOGGLES = { withArticleRichContentState: true, withArticlePlainText: false };
const RANKING_MODES = { relevance: 'Relevance', recency: 'Recency' };
function buildTweetDetailUrl(tweetId, cursor, rankingMode) {
    const vars = {
        focalTweetId: tweetId,
        referrer: 'tweet',
        with_rux_injections: false,
        includePromotedContent: false,
        rankingMode,
        withCommunity: true,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withVoice: true,
    };
    if (cursor)
        vars.cursor = cursor;
    return `/i/api/graphql/${TWEET_DETAIL_QUERY_ID}/TweetDetail`
        + `?variables=${encodeURIComponent(JSON.stringify(vars))}`
        + `&features=${encodeURIComponent(JSON.stringify(FEATURES))}`
        + `&fieldToggles=${encodeURIComponent(JSON.stringify(FIELD_TOGGLES))}`;
}
function extractTweet(r, seen) {
    if (!r)
        return null;
    const tw = r.tweet || r;
    const l = tw.legacy || {};
    if (!tw.rest_id || seen.has(tw.rest_id))
        return null;
    seen.add(tw.rest_id);
    const u = tw.core?.user_results?.result;
    const noteText = tw.note_tweet?.note_tweet_results?.result?.text;
    const screenName = u?.legacy?.screen_name || u?.core?.screen_name || '';
    const bio = u?.legacy?.description || '';
    return {
        id: tw.rest_id,
        author: screenName,
        author_avatar: extractAuthorAvatar(u),
        author_verified: Boolean(u?.is_blue_verified || u?.legacy?.verified),
        bio,
        text: noteText || l.full_text || '',
        likes: l.favorite_count || 0,
        retweets: l.retweet_count || 0,
        // Same shape `twitter search` emits: a numeric string, '0' when X omits it.
        // Also feeds the log10(views) term of --top-by-engagement, which scored 0 before.
        views: tw.views?.count || '0',
        replies: l.reply_count,
        bookmarks: l.bookmark_count,
        in_reply_to: l.in_reply_to_status_id_str || undefined,
        created_at: l.created_at,
        url: `https://x.com/${screenName || 'i'}/status/${tw.rest_id}`,
        ...extractMedia(l),
        card: extractCard(tw),
        quoted_tweet: extractQuotedTweet(tw),
    };
}
function parseTweetDetail(data, seen) {
    const instructions = data?.data?.threaded_conversation_with_injections_v2?.instructions
        ?? data?.data?.tweetResult?.result?.timeline?.instructions;
    return timelineEntries(instructions, seen, extractTweet);
}

export const __test__ = {
    parseTweetDetail,
};
// ── CLI definition ────────────────────────────────────────────────────
cli({
    site: 'twitter',
    name: 'thread',
    access: 'read',
    description: 'Read a conversation as served by X, up to a bounded page limit',
    domain: 'x.com',
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'tweet-id', positional: true, type: 'string', required: true, help: 'Tweet numeric ID (e.g. 1234567890) or full status URL' },
        { name: 'limit', type: 'int', default: 50 },
        { name: 'sort', type: 'string', default: 'recency', choices: Object.keys(RANKING_MODES), help: 'Reply ranking served by X. Relevance may expose additional reply pages.' },
        coverageArg,
        { name: 'top-by-engagement', type: 'int', default: 0, help: 'When set to N>0, re-rank the thread by weighted engagement (likes×1 + retweets×3 + replies×2 + bookmarks×5 + log10(views+1)×0.5) and return the top N. Default 0 keeps the conversation\'s structural ordering.' },
    ],
    columns: ['id', 'author', 'author_avatar', 'bio', 'text', 'likes', 'retweets', 'views', 'url', 'has_media', 'media_urls', 'media_posters', 'media_durations', 'card', 'quoted_tweet', 'author_verified', 'created_at', 'in_reply_to', 'replies', 'bookmarks'],
    func: async (page, kwargs) => {
        const target = String(kwargs['tweet-id'] ?? '').trim();
        const tweetId = /^\d+$/.test(target) ? target : parseTweetUrl(target).id;
        const limit = timelineLimit(kwargs.limit ?? 50);
        const rankingMode = RANKING_MODES[kwargs.sort ?? 'recency'];
        // Cookie context auto-established by framework pre-nav (Strategy.COOKIE + domain).
        // Read CSRF token directly from the cookie store via CDP — zero page.evaluate round-trip.
        const cookies = await page.getCookies({ url: 'https://x.com' });
        const ct0 = cookies.find((c) => c.name === 'ct0')?.value || null;
        if (!ct0)
            throw new AuthRequiredError('x.com', 'Not logged into x.com (no ct0 cookie)');
        // Build auth headers in TypeScript
        const headers = JSON.stringify({
            'Authorization': `Bearer ${decodeURIComponent(TWITTER_BEARER_TOKEN)}`,
            'X-Csrf-Token': ct0,
            'X-Twitter-Auth-Type': 'OAuth2Session',
            'X-Twitter-Active-User': 'yes',
        });
        return paginateTimeline(kwargs, {
            operation: 'TweetDetail', limit, maxPages: 50, emptyPages: 2,
            requestedPostId: tweetId, parse: parseTweetDetail,
            fetchPage: async (cursor) => {
                const apiUrl = buildTweetDetailUrl(tweetId, cursor, rankingMode);
                return page.evaluate(`async () => {
                    ${BROWSER_JSON_SNIFF_FN}
                    return await fetchJsonOrLoginWall("${apiUrl}", { headers: ${headers}, credentials: 'include' });
                }`);
            },
        });
    },
});
