import { coverageArg, paginateTimeline, timelineEntries, timelineLimit } from './pagination.js';
import { ArgumentError, AuthRequiredError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { extractAuthorAvatar, extractMedia, extractCard, extractQuotedTweet, resolveTwitterOperationMetadata } from './shared.js';
import { TWITTER_BEARER_TOKEN } from './utils.js';

// ── Public-search operator surface ─────────────────────────────────────
//
// X's web search supports a small set of inline operators (from:, filter:,
// -filter:, etc.) plus a tab-selector URL param `f=`. We expose the most
// useful subset as flags so callers don't have to memorise the operator
// strings, while still letting power users append raw operators in <query>.

/** Operands accepted by `--has`. Map 1:1 to Twitter's `filter:<x>` operator. */
const HAS_CHOICES = Object.freeze(['media', 'images', 'videos', 'links', 'replies']);

/**
 * Operands accepted by `--exclude`. Note that `retweets` is exposed as the
 * friendlier name but X's actual operator stays as `-filter:nativeretweets`
 * (the historical "native" prefix is preserved by their backend).
 */
const EXCLUDE_CHOICES = Object.freeze(['replies', 'retweets', 'media', 'links']);

/**
 * Operands accepted by `--product`. `photos`/`videos` are the human-friendly
 * forms used by the X UI tabs; the URL param uses the singular forms (image,
 * video). People search uses `--type people` because that tab returns User
 * objects rather than tweets.
 */
const PRODUCT_CHOICES = Object.freeze(['top', 'live', 'photos', 'videos']);

const PRODUCT_TO_F_PARAM = Object.freeze({
    top: 'top',
    live: 'live',
    photos: 'image',
    videos: 'video',
});

const PRODUCT_TO_GRAPHQL_PRODUCT = Object.freeze({
    top: 'Top',
    live: 'Latest',
    photos: 'Photos',
    videos: 'Videos',
});

/**
 * `--type` selects the result schema. `tweets` (default) reads the tab chosen
 * by --product; `people` reads X's "People" tab (`f=user`), whose GraphQL
 * product is `People` and whose entries are User objects instead of tweets.
 */
const TYPE_CHOICES = Object.freeze(['tweets', 'people']);

const SEARCH_TIMELINE_OPERATION = {
    queryId: 'Yw6L66Pw54NHKuq4Dp7b4Q',
    features: {
    rweb_video_screen_enabled: true,
    rweb_cashtags_enabled: true,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: true,
    rweb_tipjar_consumption_enabled: true,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    premium_content_api_read_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    responsive_web_grok_analyze_button_fetch_trends_enabled: false,
    responsive_web_grok_analyze_post_followups_enabled: true,
    rweb_cashtags_composer_attachment_enabled: true,
    responsive_web_jetfuel_frame: true,
    responsive_web_grok_share_attachment_enabled: true,
    responsive_web_grok_annotations_enabled: true,
    articles_preview_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    content_disclosure_indicator_enabled: true,
    content_disclosure_ai_generated_indicator_enabled: true,
    responsive_web_grok_show_grok_translated_post: false,
    responsive_web_grok_analysis_button_from_backend: true,
    post_ctas_fetch_enabled: false,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: true,
    responsive_web_grok_image_annotation_enabled: true,
    responsive_web_grok_imagine_annotation_enabled: true,
    responsive_web_grok_community_note_auto_translation_is_enabled: false,
    responsive_web_enhance_cards_enabled: false,
    },
    fieldToggles: {
        withPayments: true,
        withAuxiliaryUserLabels: true,
        withArticleRichContentState: true,
        withArticlePlainText: true,
        withArticleSummaryText: true,
        withArticleVoiceOver: true,
        withGrokAnalyze: true,
        withDisallowedReplyControls: true,
    },
};

const FROM_USER_PATTERN = /^[A-Za-z0-9_]{1,15}$/;

const EXCLUDE_TO_OPERATOR = Object.freeze({
    replies: '-filter:replies',
    // `retweets` is a CLI-friendly alias for X's actual `-filter:nativeretweets`.
    retweets: '-filter:nativeretweets',
    media: '-filter:media',
    links: '-filter:links',
});

/**
 * Compose the final search query string by appending operator clauses for
 * --from / --has / --exclude. Pure synchronous — exported via __test__ for
 * unit coverage.
 *
 * Behaviour notes:
 * - Trims leading `@` from --from so callers can pass `@alice` or `alice`.
 * - Order is `<query> from:X filter:Y -filter:Z` (matches what X's own search
 *   bar emits when you click the suggestions UI).
 * - Empty <query> with non-empty filters is allowed — the resulting string
 *   is just the operator clauses joined; X handles that fine.
 *
 * @param {string} rawQuery
 * @param {{ from?: string, has?: string, exclude?: string }} kwargs
 * @returns {string}
 */
function buildSearchQuery(rawQuery, kwargs) {
    const parts = [String(rawQuery ?? '').trim()];
    if (kwargs.from) {
        const fromUser = String(kwargs.from).trim().replace(/^@+/, '');
        if (fromUser && !FROM_USER_PATTERN.test(fromUser)) {
            throw new ArgumentError(
                `Invalid --from username: ${JSON.stringify(kwargs.from)}`,
                'Use a Twitter/X handle with 1-15 letters, numbers, or underscores; omit @ or pass @handle.',
            );
        }
        if (fromUser) parts.push(`from:${fromUser}`);
    }
    if (kwargs.has) {
        parts.push(`filter:${kwargs.has}`);
    }
    if (kwargs.exclude) {
        const op = EXCLUDE_TO_OPERATOR[kwargs.exclude];
        if (op) parts.push(op);
    }
    return parts.filter(Boolean).join(' ');
}

/**
 * Resolve which X search tab (`f=` URL param) to land on. `--product` wins
 * over the legacy `--filter` so adding `--product` doesn't break callers that
 * were already setting `--filter top|live`.
 *
 * @param {{ product?: string, filter?: string }} kwargs
 * @returns {string} URL `f=` value: top|live|image|video
 */
function resolveSearchFParam(kwargs) {
    if (kwargs.product) {
        const mapped = PRODUCT_TO_F_PARAM[kwargs.product];
        if (mapped) return mapped;
    }
    return kwargs.filter === 'live' ? 'live' : 'top';
}

function resolveSearchProduct(kwargs) {
    if (kwargs.type === 'people') return 'People';
    const product = kwargs.product || (kwargs.filter === 'live' ? 'live' : 'top');
    return PRODUCT_TO_GRAPHQL_PRODUCT[product] || 'Top';
}

function normalizeOperation(operation) {
    if (typeof operation === 'string') {
        return {
            queryId: operation,
            features: SEARCH_TIMELINE_OPERATION.features,
            fieldToggles: SEARCH_TIMELINE_OPERATION.fieldToggles,
        };
    }
    return {
        queryId: operation?.queryId || SEARCH_TIMELINE_OPERATION.queryId,
        features: operation?.features || SEARCH_TIMELINE_OPERATION.features,
        fieldToggles: operation?.fieldToggles || SEARCH_TIMELINE_OPERATION.fieldToggles,
    };
}

function buildSearchTimelineRequest(operation, rawQuery, product, count, cursor) {
    const normalized = normalizeOperation(operation);
    const vars = {
        rawQuery,
        count,
        querySource: 'typed_query',
        product,
    };
    if (cursor) vars.cursor = cursor;
    return [
        `/i/api/graphql/${normalized.queryId}/SearchTimeline`,
        {
            variables: vars,
            features: normalized.features,
            fieldToggles: normalized.fieldToggles,
        },
    ];
}

function unwrapTweetResult(result) {
    if (!result) return null;
    if (result.__typename === 'TweetWithVisibilityResults' && result.tweet) return result.tweet;
    if (result.tweet) return result.tweet;
    return result;
}

function tweetToRow(result, seen) {
    const tweet = unwrapTweetResult(result);
    if (!tweet?.rest_id || seen.has(tweet.rest_id)) return null;
    seen.add(tweet.rest_id);
    const tweetUser = tweet.core?.user_results?.result;
    const bio = tweetUser?.legacy?.description || '';
    return {
        id: tweet.rest_id,
        author: tweetUser?.core?.screen_name || tweetUser?.legacy?.screen_name || '',
        author_avatar: extractAuthorAvatar(tweetUser),
        author_verified: Boolean(tweetUser?.is_blue_verified || tweetUser?.legacy?.verified),
        bio,
        text: tweet.note_tweet?.note_tweet_results?.result?.text || tweet.legacy?.full_text || '',
        created_at: tweet.legacy?.created_at || '',
        likes: tweet.legacy?.favorite_count || 0,
        retweets: tweet.legacy?.retweet_count || 0,
        replies: tweet.legacy?.reply_count || 0,
        views: tweet.views?.count || '0',
        url: `https://x.com/i/status/${tweet.rest_id}`,
        ...extractMedia(tweet.legacy),
        card: extractCard(tweet),
        quoted_tweet: extractQuotedTweet(tweet),
    };
}

function parseSearchTimeline(data, seen) {
    return timelineEntries(data?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions, seen, tweetToRow);
}

function nullableCount(...values) {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return null;
}

function assertCompatibleSearchArgs(kwargs) {
    if (kwargs.type !== 'people') return;
    const optionSources = kwargs.__opencliOptionSources || {};
    const invalid = [];
    for (const name of ['product', 'from', 'has', 'exclude']) {
        if (optionSources[name] === 'cli' || (kwargs[name] != null && kwargs[name] !== '')) {
            invalid.push(`--${name}`);
        }
    }
    if (
        optionSources['top-by-engagement'] === 'cli'
        || (kwargs['top-by-engagement'] != null && Number(kwargs['top-by-engagement']) !== 0)
    ) {
        invalid.push('--top-by-engagement');
    }
    if (
        optionSources.filter === 'cli'
        || (kwargs.filter != null && kwargs.filter !== '' && kwargs.filter !== 'top')
    ) {
        invalid.push('--filter');
    }
    if (invalid.length > 0) {
        throw new ArgumentError(
            `${invalid.join(', ')} cannot be used with --type people`,
            'Remove tweet-only filter/ranking flags when using --type people, or use --type tweets.',
        );
    }
}

/**
 * Map one `user_results.result` node from the People tab into a row.
 * Dedupes on rest_id (handles can change, ids cannot).
 */
function userToRow(result, seen) {
    if (!result || (result.__typename && result.__typename !== 'User')) return null;
    const restId = result.rest_id ?? result.id_str;
    if (typeof restId !== 'string' || !/^\d+$/.test(restId) || seen.has(restId)) return null;
    const core = result.core || {};
    const legacy = result.legacy || {};
    const screenName = core.screen_name || legacy.screen_name || '';
    if (!screenName) return null;
    seen.add(restId);
    return {
        user_id: restId,
        screen_name: screenName,
        name: core.name || legacy.name || '',
        bio: result.profile_bio?.description || legacy.description || '',
        followers: nullableCount(result.relationship_counts?.followers, legacy.followers_count, legacy.normal_followers_count),
        verified: Boolean(result.is_blue_verified || result.verification?.verified || legacy.verified),
        url: `https://x.com/${screenName}`,
        avatar: extractAuthorAvatar(result) || null,
    };
}

function parsePeopleTimeline(data, seen) {
    return timelineEntries(
        data?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions,
        seen,
        userToRow,
        { entryKind: 'user' },
    );
}

cli({
    site: 'twitter',
    name: 'search',
    access: 'read',
    description: 'Search Twitter/X for tweets (or accounts with --type people), with optional --from / --has / --exclude / --product filters mapped to X\'s search operators',
    domain: 'x.com',
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'query', type: 'string', required: true, positional: true, help: 'Search query. Raw X operators (e.g. "exact phrase", #tag, OR, lang:en, since:YYYY-MM-DD, from:, since:) are passed through unchanged.' },
        { name: 'filter', type: 'string', default: 'top', choices: ['top', 'live'], help: 'Legacy alias for --product. Kept for backwards compatibility; if --product is set it wins. Tweet search only (rejected with --type people).' },
        { name: 'type', type: 'string', default: 'tweets', choices: TYPE_CHOICES, help: 'tweets (default) returns tweet rows; people reads the People tab and returns account rows {user_id, screen_name, name, bio, followers, verified, url, avatar}.' },
        { name: 'product', type: 'string', choices: PRODUCT_CHOICES, help: 'Which X search tab to read: top (default), live (Latest), photos, videos. Maps to the f= URL param. Tweet search only (rejected with --type people).' },
        { name: 'from', type: 'string', help: 'Restrict to tweets authored by <user>. Leading @ is stripped. Equivalent to appending `from:<user>` to the query. Tweet search only (rejected with --type people).' },
        { name: 'has', type: 'string', choices: HAS_CHOICES, help: 'Restrict to tweets that have media|images|videos|links|replies. Maps to X\'s `filter:<has>` operator. Tweet search only (rejected with --type people).' },
        { name: 'exclude', type: 'string', choices: EXCLUDE_CHOICES, help: 'Exclude tweets matching <type>: replies|retweets|media|links. Maps to X\'s `-filter:<x>` operator (retweets → -filter:nativeretweets). Tweet search only (rejected with --type people).' },
        { name: 'limit', type: 'int', default: 15, help: 'Maximum number of results to return (default 15). Result count after server-side filtering.' },
        coverageArg,
        { name: 'top-by-engagement', type: 'int', default: 0, help: 'When set to N>0, re-rank tweet results by weighted engagement (likes×1 + retweets×3 + replies×2 + bookmarks×5 + log10(views+1)×0.5) and return the top N. Default 0 keeps X\'s native ordering. Tweet search only (rejected with --type people).' },
    ],
    columns: ['id', 'author', 'author_avatar', 'bio', 'text', 'created_at', 'likes', 'retweets', 'replies', 'views', 'url', 'has_media', 'media_urls', 'media_posters', 'media_durations', 'card', 'quoted_tweet', 'user_id', 'screen_name', 'name', 'followers', 'verified', 'avatar', 'author_verified'],
    func: async (page, kwargs) => {
        assertCompatibleSearchArgs(kwargs);
        const wantPeople = kwargs.type === 'people';
        const finalQuery = buildSearchQuery(kwargs.query, kwargs);
        if (!finalQuery) {
            throw new ArgumentError(
                'twitter search query is empty',
                wantPeople
                    ? 'Provide a non-empty <query> when using --type people.'
                    : 'Provide a non-empty <query>, or use at least one of --from / --has / --exclude.',
            );
        }
        const limit = timelineLimit(kwargs.limit ?? 15);
        const cookies = await page.getCookies({ url: 'https://x.com' });
        const ct0 = cookies.find((c) => c.name === 'ct0')?.value || null;
        if (!ct0) throw new AuthRequiredError('x.com', 'Not logged into x.com (no ct0 cookie)');
        await page.goto('https://x.com/home', { waitUntil: 'load', settleMs: 1000 });
        const operation = await resolveTwitterOperationMetadata(page, 'SearchTimeline', SEARCH_TIMELINE_OPERATION);
        const headers = JSON.stringify({
            'Authorization': `Bearer ${decodeURIComponent(TWITTER_BEARER_TOKEN)}`,
            'X-Csrf-Token': ct0,
            'X-Twitter-Auth-Type': 'OAuth2Session',
            'X-Twitter-Active-User': 'yes',
            'Content-Type': 'application/json',
        });
        const product = resolveSearchProduct(kwargs);
        return paginateTimeline(kwargs, {
            operation: 'SearchTimeline',
            limit,
            parse: wantPeople ? parsePeopleTimeline : parseSearchTimeline,
            rank: !wantPeople,
            fetchPage: async (cursor, remaining) => {
                const [requestUrl, requestPayload] = buildSearchTimelineRequest(operation, finalQuery, product, remaining + 10, cursor);
                const requestBody = JSON.stringify(requestPayload);
                return page.evaluate(`async () => {
                    const options = {
                      method: 'POST',
                      headers: ${headers},
                      credentials: 'include',
                    };
                    options['body'] = ${JSON.stringify(requestBody)};
                    const r = await fetch(${JSON.stringify(requestUrl)}, {
                      ...options,
                    });
                    return r.ok ? await r.json() : { error: r.status };
                }`);
            },
        });
    }
});

export const __test__ = {
    assertCompatibleSearchArgs,
    buildSearchQuery,
    resolveSearchFParam,
    resolveSearchProduct,
    buildSearchTimelineRequest,
    parseSearchTimeline,
    parsePeopleTimeline,
    userToRow,
    TYPE_CHOICES,
    HAS_CHOICES,
    EXCLUDE_CHOICES,
    PRODUCT_CHOICES,
    EXCLUDE_TO_OPERATOR,
    PRODUCT_TO_F_PARAM,
    FROM_USER_PATTERN,
};
