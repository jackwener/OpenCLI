import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { __test__, parseTwidUserId } from './shared.js';
import { ArgumentError } from '@jackwener/opencli/errors';

const {
    extractMedia,
    extractAuthorAvatar,
    extractCard,
    extractQuotedTweet,
    extractRetweetedTweet,
    collectTweetUrlMap,
    expandTweetUrls,
    parseTweetUrl,
    buildTwitterArticleScopeSource,
    buildUserByScreenNameQueryUrl,
    unwrapBrowserResult,
    normalizeTwitterGraphqlPayload,
    normalizeTwitterScreenName,
    normalizeTwitterOperationFlags,
    sanitizeTwitterOperationMetadata,
    looksLikePrivateTwitterTimeline,
    parseOperationFromBundleText,
    describeTwitterApiError,
} = __test__;

function makeCardTweet({ name, bindings, expandedUrl, urls }) {
    const tweet = {
        card: { legacy: { name, binding_values: bindings } },
    };
    if (urls !== undefined) {
        tweet.legacy = { entities: { urls } };
        return tweet;
    }
    if (expandedUrl !== undefined) {
        tweet.legacy = { entities: { urls: [{ expanded_url: expandedUrl }] } };
    }
    return tweet;
}
function strBinding(key, string_value) {
    return { key, value: { type: 'STRING', string_value } };
}
function imgBinding(key, url) {
    return { key, value: { type: 'IMAGE', image_value: { url } } };
}

describe('twitter browser result helpers', () => {
    it('builds the legacy queryId UserByScreenName URL contract', () => {
        const url = new URL(buildUserByScreenNameQueryUrl('query_123', 'jack'), 'https://x.com');
        expect(url.pathname).toBe('/i/api/graphql/query_123/UserByScreenName');
        expect(JSON.parse(url.searchParams.get('variables'))).toEqual({
            screen_name: 'jack',
            withSafetyModeUserFields: true,
        });
        expect(JSON.parse(url.searchParams.get('features'))).toEqual({
            hidden_profile_subscriptions_enabled: true,
            rweb_tipjar_consumption_enabled: true,
            responsive_web_graphql_exclude_directive_enabled: true,
            verified_phone_label_enabled: false,
            subscriptions_verification_info_is_identity_verified_enabled: true,
            subscriptions_verification_info_verified_since_enabled: true,
            highlights_tweets_tab_ui_enabled: true,
            responsive_web_twitter_article_notes_tab_enabled: true,
            subscriptions_feature_can_gift_premium: true,
            creator_subscriptions_tweet_preview_api_enabled: true,
            responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
            responsive_web_graphql_timeline_navigation_enabled: true,
        });
    });

    it('unwraps Browser Bridge exec envelopes', () => {
        expect(unwrapBrowserResult({ session: 'site:twitter', data: '123' })).toBe('123');
        expect(unwrapBrowserResult({ data: { user: true } })).toEqual({ data: { user: true } });
    });

    it('sanitizes operation metadata after unwrapping Browser Bridge envelopes', () => {
        const result = sanitizeTwitterOperationMetadata({
            session: 'site:twitter',
            data: {
                queryId: 'abc_123',
                features: { feature: true },
                fieldToggles: { field: true },
            },
        }, { queryId: 'fallback', features: {}, fieldToggles: {} });
        expect(result).toEqual({
            queryId: 'abc_123',
            features: { feature: true },
            fieldToggles: { field: true },
        });
    });

    it('falls back to baked features / fieldToggles when the bundle parser returns empty maps', () => {
        const result = sanitizeTwitterOperationMetadata({
            queryId: 'newQueryId',
            features: {},
            fieldToggles: {},
        }, {
            queryId: 'fallback',
            features: { fallback_feature: true },
            fieldToggles: { fallback_field: true },
        });
        expect(result).toEqual({
            queryId: 'newQueryId',
            features: { fallback_feature: true },
            fieldToggles: { fallback_field: true },
        });
    });

    it('falls back when resolved features are non-object falsy values', () => {
        const result = sanitizeTwitterOperationMetadata({
            queryId: 'newQueryId',
            features: null,
            fieldToggles: undefined,
        }, {
            queryId: 'fallback',
            features: { fallback_feature: true },
            fieldToggles: { fallback_field: true },
        });
        expect(result.features).toEqual({ fallback_feature: true });
        expect(result.fieldToggles).toEqual({ fallback_field: true });
    });

    it('normalizes operation feature arrays and boolean maps without losing false flags', () => {
        expect(normalizeTwitterOperationFlags(['feature_a', 'feature_b'])).toEqual({
            feature_a: true,
            feature_b: true,
        });
        expect(normalizeTwitterOperationFlags({
            rweb_video_screen_enabled: false,
            responsive_web_graphql_timeline_navigation_enabled: true,
            ignored_non_boolean: 'true',
        })).toEqual({
            rweb_video_screen_enabled: false,
            responsive_web_graphql_timeline_navigation_enabled: true,
        });
    });

    it('keeps GitHub placeholder-style features boolean maps instead of falling back', () => {
        const result = sanitizeTwitterOperationMetadata({
            queryId: 'newQueryId',
            features: {
                rweb_video_screen_enabled: false,
                responsive_web_graphql_timeline_navigation_enabled: true,
            },
            fieldToggles: {
                withArticlePlainText: true,
            },
        }, {
            queryId: 'fallback',
            features: { fallback_feature: true },
            fieldToggles: { fallback_field: true },
        });
        expect(result).toEqual({
            queryId: 'newQueryId',
            features: {
                rweb_video_screen_enabled: false,
                responsive_web_graphql_timeline_navigation_enabled: true,
            },
            fieldToggles: {
                withArticlePlainText: true,
            },
        });
    });

    it('normalizes GraphQL payloads when the bridge strips the top-level data key', () => {
        expect(normalizeTwitterGraphqlPayload({ user: { result: {} } })).toEqual({
            data: { user: { result: {} } },
        });
        expect(normalizeTwitterGraphqlPayload({ search_by_raw_query: { search_timeline: {} } })).toEqual({
            data: { search_by_raw_query: { search_timeline: {} } },
        });
        expect(normalizeTwitterGraphqlPayload({ data: { user: {} } })).toEqual({ data: { user: {} } });
    });
});

describe('parseOperationFromBundleText (bundle queryId resolver)', () => {
    it('extracts queryId + featureSwitches + fieldToggles when queryId precedes operationName', () => {
        const bundle = 'something={queryId:"FRESH_ID_AAA",operationName:"SearchTimeline",metadata:{featureSwitches:["feat_one","feat_two"],fieldToggles:["ft_one"]}};other';
        const result = parseOperationFromBundleText(bundle, 'SearchTimeline');
        expect(result).toEqual({
            queryId: 'FRESH_ID_AAA',
            features: { feat_one: true, feat_two: true },
            fieldToggles: { ft_one: true },
        });
    });

    it('extracts queryId when operationName precedes queryId (reverse order)', () => {
        const bundle = 'mod={operationName:"SearchTimeline",queryId:"REVERSED_ID_BBB",metadata:{featureSwitches:["x"],fieldToggles:[]}};tail';
        const result = parseOperationFromBundleText(bundle, 'SearchTimeline');
        expect(result?.queryId).toBe('REVERSED_ID_BBB');
        expect(result?.features).toEqual({ x: true });
    });

    it("does not return another operation's queryId from a neighboring module (cross-module pollution)", () => {
        // Regression guard: the previous resolver cut a snippet via lastIndexOf('e.exports=')
        // / indexOf('}}}') around the operationName marker, then ran /queryId:"..."/
        // unanchored. That returned the first queryId in the snippet — often
        // belonging to a different operation in the same chunk. Twitter then
        // rejected the request as a stale queryId, surfacing as "queryId expired".
        const bundle = [
            'e.exports={queryId:"OTHER_QID_AAA",operationName:"UserTweets",metadata:{}};',
            'e.exports={queryId:"SEARCH_QID_BBB",operationName:"SearchTimeline",metadata:{featureSwitches:["f1"],fieldToggles:[]}};',
        ].join('');
        const result = parseOperationFromBundleText(bundle, 'SearchTimeline');
        expect(result?.queryId).toBe('SEARCH_QID_BBB');
        expect(result?.queryId).not.toBe('OTHER_QID_AAA');
    });

    it('returns null when operationName is absent from the bundle', () => {
        const bundle = 'no operation here, just queryId:"STRAY_QID" floating around';
        expect(parseOperationFromBundleText(bundle, 'SearchTimeline')).toBeNull();
    });

    it('returns null when queryId is too far from operationName (cross-object)', () => {
        // The [^}]{0,400} separator prevents matches that cross object boundaries
        // (a `}` between queryId and operationName means they belong to different
        // objects/modules).
        const bundle = 'e.exports={queryId:"WRONG_QID"};lots_of_other_code={};e.exports={operationName:"SearchTimeline",noQueryIdHere:true};';
        expect(parseOperationFromBundleText(bundle, 'SearchTimeline')).toBeNull();
    });

    it('falls back to empty features when featureSwitches array is not in the window', () => {
        // sanitizeTwitterOperationMetadata then uses the baked fallback features.
        const bundle = 'e.exports={queryId:"BARE_QID",operationName:"SearchTimeline"};';
        const result = parseOperationFromBundleText(bundle, 'SearchTimeline');
        expect(result?.queryId).toBe('BARE_QID');
        expect(result?.features).toEqual({});
        expect(result?.fieldToggles).toEqual({});
    });

    it('escapes regex metacharacters in operationName', () => {
        // Defensive — operationName values are controlled by callers but escaping
        // protects against future operation names with special chars.
        const bundle = 'queryId:"ESCAPED_QID"___operationName:"Foo.Bar"___';
        const result = parseOperationFromBundleText(bundle, 'Foo.Bar');
        expect(result?.queryId).toBe('ESCAPED_QID');
    });

    it('returns null for empty / invalid input', () => {
        expect(parseOperationFromBundleText('', 'SearchTimeline')).toBeNull();
        expect(parseOperationFromBundleText('text', '')).toBeNull();
        expect(parseOperationFromBundleText(null, 'SearchTimeline')).toBeNull();
    });
});

describe('twitter normalizeTwitterScreenName', () => {
    it('accepts exact handles and exact Twitter/X profile URLs', () => {
        expect(normalizeTwitterScreenName('@viewer')).toBe('viewer');
        expect(normalizeTwitterScreenName('/viewer')).toBe('viewer');
        expect(normalizeTwitterScreenName('https://x.com/viewer')).toBe('viewer');
        expect(normalizeTwitterScreenName('https://twitter.com/viewer?lang=en')).toBe('viewer');
        expect(normalizeTwitterScreenName('https://mobile.twitter.com/viewer')).toBe('viewer');
    });

    it('rejects route collisions, malformed handles, and non-exact profile URLs', () => {
        const invalid = [
            '/home',
            '/viewer/extra',
            'viewer/extra',
            'viewer?tab=posts',
            'https://x.com/home',
            'https://x.com/viewer/status/1',
            'http://x.com/viewer',
            'https://evil.com/viewer',
            'https://x.com.evil.com/viewer',
            'https://x.com:444/viewer',
            'https://user:pass@x.com/viewer',
            'bad-handle',
            'abcdefghijklmnop',
        ];
        for (const value of invalid) {
            expect(normalizeTwitterScreenName(value)).toBe('');
        }
    });
});

describe('twitter parseTweetUrl', () => {
    it('accepts exact Twitter/X tweet URLs and preserves query parameters', () => {
        expect(parseTweetUrl('https://x.com/alice/status/2040254679301718161?s=20')).toEqual({
            id: '2040254679301718161',
            url: 'https://x.com/alice/status/2040254679301718161?s=20',
        });
        expect(parseTweetUrl('https://mobile.twitter.com/i/status/2040318731105313143')).toEqual({
            id: '2040318731105313143',
            url: 'https://mobile.twitter.com/i/status/2040318731105313143',
        });
    });

    it('accepts and normalizes /photo/<n> and /video/<n> suffixes only when allowMediaSuffix is true', () => {
        expect(parseTweetUrl('https://x.com/alice/status/2040254679301718161/video/1', { allowMediaSuffix: true })).toEqual({
            id: '2040254679301718161',
            url: 'https://x.com/alice/status/2040254679301718161',
        });
        expect(parseTweetUrl('https://x.com/alice/status/2040254679301718161/photo/2?s=20', { allowMediaSuffix: true })).toEqual({
            id: '2040254679301718161',
            url: 'https://x.com/alice/status/2040254679301718161?s=20',
        });
        expect(() => parseTweetUrl('https://x.com/alice/status/2040254679301718161/photo/1')).toThrow(ArgumentError);
        expect(() => parseTweetUrl('https://x.com/alice/status/2040254679301718161/video/1')).toThrow(ArgumentError);
        expect(() => parseTweetUrl('https://x.com/alice/status/2040254679301718161/analytics', { allowMediaSuffix: true })).toThrow(ArgumentError);
        expect(() => parseTweetUrl('https://x.com/alice/status/2040254679301718161/photo/abc', { allowMediaSuffix: true })).toThrow(ArgumentError);
        expect(() => parseTweetUrl('https://x.com/alice/status/2040254679301718161/video/1/extra', { allowMediaSuffix: true })).toThrow(ArgumentError);
    });

    it('rejects non-https, off-domain, host-suffix, embedded, and path-suffix URLs', () => {
        const invalid = [
            'http://x.com/alice/status/2040254679301718161',
            'https://evil.com/alice/status/2040254679301718161',
            'https://x.com.evil.com/alice/status/2040254679301718161',
            'https://evil.com/?next=https://x.com/alice/status/2040254679301718161',
            'https://x.com/alice/status/2040254679301718161/photo/1',
            'https://x.com/alice/status/2040254679301718161/analytics',
        ];
        for (const url of invalid) {
            expect(() => parseTweetUrl(url)).toThrow(ArgumentError);
        }
    });
});

describe('twitter buildTwitterArticleScopeSource', () => {
    // JSDOM-based tests prove the returned source actually works on real DOM —
    // mocked `evaluate` tests in adapter specs only verify the script string
    // contains expected tokens, but cannot catch silent matching bugs (cf.
    // dianping #1312: mocked-evaluate single tests miss in-browser logic bugs).
    function loadHelpers(tweetId, dom) {
        const source = buildTwitterArticleScopeSource(tweetId);
        const probe = new Function(
            'document',
            'window',
            'URL',
            `${source}\nreturn { findTargetArticle, __twGetStatusIdFromHref };`,
        );
        return probe(dom.window.document, dom.window, dom.window.URL);
    }
    function makeDom(html) {
        return new JSDOM(`<html><body>${html}</body></html>`, { url: 'https://x.com/alice/status/2040254679301718161' });
    }

    it('finds the article whose link exactly matches the requested status id', () => {
        const dom = makeDom(`
            <article id="a"><a href="https://x.com/alice/status/2040254679301718161"><time>link</time></a></article>
            <article id="b"><a href="https://x.com/bob/status/9999999999999999999"><time>link</time></a></article>
        `);
        const helpers = loadHelpers('2040254679301718161', dom);
        const article = helpers.findTargetArticle();
        expect(article?.id).toBe('a');
    });

    it('rejects substring matches — tweet id 123 must not match /status/1234567', () => {
        // This is the codex-mini0 #1400 catch (substring vulnerability):
        // `/status/123` was accepted as a substring of `/status/1234567`.
        const dom = makeDom('<article><a href="https://x.com/alice/status/1234567"><time>link</time></a></article>');
        const helpers = loadHelpers('123', dom);
        expect(helpers.findTargetArticle()).toBeUndefined();
    });

    it('rejects path-suffix attack — /status/<id>/photo/1 must not match status <id>', () => {
        // Same regex anchor that parseTweetUrl uses — guards against attached
        // paths like `/photo/1` that would otherwise pass with a loose suffix.
        const dom = makeDom('<article><a href="https://x.com/alice/status/2040254679301718161/photo/1"><time>link</time></a></article>');
        const helpers = loadHelpers('2040254679301718161', dom);
        expect(helpers.findTargetArticle()).toBeUndefined();
    });

    it('rejects off-domain links even when the path has the requested status id', () => {
        const dom = makeDom('<article><a href="https://evil.com/alice/status/2040254679301718161"><time>link</time></a></article>');
        const helpers = loadHelpers('2040254679301718161', dom);
        expect(helpers.findTargetArticle()).toBeUndefined();
    });

    it('rejects host-suffix and non-https status links', () => {
        const dom = makeDom(`
            <article id="suffix"><a href="https://x.com.evil.com/alice/status/2040254679301718161"><time>link</time></a></article>
            <article id="http"><a href="http://x.com/alice/status/2040254679301718161"><time>link</time></a></article>
        `);
        const helpers = loadHelpers('2040254679301718161', dom);
        expect(helpers.findTargetArticle()).toBeUndefined();
    });

    it('accepts exact Twitter/X status links with query and hash suffixes', () => {
        const dom = makeDom('<article id="ok"><a href="https://mobile.twitter.com/alice/status/2040254679301718161?s=20#fragment"><time>link</time></a></article>');
        const helpers = loadHelpers('2040254679301718161', dom);
        expect(helpers.findTargetArticle()?.id).toBe('ok');
    });

    it('matches /i/status/<id> URL form', () => {
        const dom = makeDom('<article><a href="https://x.com/i/status/2040318731105313143"><time>link</time></a></article>');
        const helpers = loadHelpers('2040318731105313143', dom);
        expect(helpers.findTargetArticle()).toBeTruthy();
    });

    it('__twGetStatusIdFromHref returns null on non-status URLs', () => {
        const dom = makeDom('');
        const helpers = loadHelpers('123', dom);
        expect(helpers.__twGetStatusIdFromHref('https://x.com/alice/home')).toBeNull();
        expect(helpers.__twGetStatusIdFromHref('https://x.com/alice/status/123/photo/1')).toBeNull();
        expect(helpers.__twGetStatusIdFromHref('https://evil.com/alice/status/123')).toBeNull();
        expect(helpers.__twGetStatusIdFromHref('https://x.com.evil.com/alice/status/123')).toBeNull();
        expect(helpers.__twGetStatusIdFromHref('http://x.com/alice/status/123')).toBeNull();
        expect(helpers.__twGetStatusIdFromHref('not a url')).toBeNull();
    });

    it('emits the canonical regex anchor — guards future maintainers from dropping ^ or $', () => {
        const source = buildTwitterArticleScopeSource('123');
        // Source-level assertion complements the JSDOM behavioural tests above.
        // If a future refactor relaxes the anchor (e.g. drops ^ or $), the
        // JSDOM tests would still pass on benign inputs but fail on adversarial
        // cases. This token check ensures the regex shape itself is preserved.
        expect(source).toContain('/^\\/(?:[^/]+|i)\\/status\\/(\\d+)\\/?$/');
    });
});

describe('twitter extractMedia', () => {
    it('returns false + empty list when legacy has no media', () => {
        expect(extractMedia({})).toEqual({ has_media: false, media_urls: [], media_posters: [], media_durations: [] });
        expect(extractMedia(undefined)).toEqual({ has_media: false, media_urls: [], media_posters: [], media_durations: [] });
        expect(extractMedia({ extended_entities: { media: [] } })).toEqual({
            has_media: false,
            media_urls: [],
            media_posters: [],
            media_durations: [],
        });
    });

    it('extracts photo urls from extended_entities', () => {
        const result = extractMedia({
            extended_entities: {
                media: [
                    { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/a.jpg' },
                    { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/b.jpg' },
                ],
            },
        });
        expect(result.has_media).toBe(true);
        expect(result.media_urls).toEqual([
            'https://pbs.twimg.com/media/a.jpg',
            'https://pbs.twimg.com/media/b.jpg',
        ]);
        // For photos the poster equals the photo URL itself.
        expect(result.media_posters).toEqual([
            'https://pbs.twimg.com/media/a.jpg',
            'https://pbs.twimg.com/media/b.jpg',
        ]);
    });

    it('prefers mp4 variant for video and animated_gif', () => {
        const result = extractMedia({
            extended_entities: {
                media: [
                    {
                        type: 'video',
                        media_url_https: 'https://pbs.twimg.com/media/thumb.jpg',
                        video_info: {
                            variants: [
                                { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/x.m3u8' },
                                { content_type: 'video/mp4', url: 'https://video.twimg.com/x.mp4' },
                            ],
                        },
                    },
                    {
                        type: 'animated_gif',
                        media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/g.jpg',
                        video_info: {
                            variants: [
                                { content_type: 'video/mp4', url: 'https://video.twimg.com/g.mp4' },
                            ],
                        },
                    },
                ],
            },
        });
        expect(result.has_media).toBe(true);
        expect(result.media_urls).toEqual([
            'https://video.twimg.com/x.mp4',
            'https://video.twimg.com/g.mp4',
        ]);
        // The previously-discarded video_info thumbnails are now exposed as
        // posters, index-aligned with media_urls and distinct from the mp4 URLs.
        expect(result.media_posters).toEqual([
            'https://pbs.twimg.com/media/thumb.jpg',
            'https://pbs.twimg.com/tweet_video_thumb/g.jpg',
        ]);
        expect(result.media_posters[0]).not.toBe(result.media_urls[0]);
        expect(result.media_posters[1]).not.toBe(result.media_urls[1]);
    });

    it('falls back to media_url_https when no mp4 variant is available', () => {
        const result = extractMedia({
            extended_entities: {
                media: [
                    {
                        type: 'video',
                        media_url_https: 'https://pbs.twimg.com/media/thumb.jpg',
                        video_info: { variants: [] },
                    },
                ],
            },
        });
        expect(result).toEqual({
            has_media: true,
            media_urls: ['https://pbs.twimg.com/media/thumb.jpg'],
            media_posters: ['https://pbs.twimg.com/media/thumb.jpg'],
            media_durations: [0],
        });
    });

    it('falls back to entities.media when extended_entities is missing', () => {
        const result = extractMedia({
            entities: {
                media: [
                    { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/c.jpg' },
                ],
            },
        });
        expect(result).toEqual({
            has_media: true,
            media_urls: ['https://pbs.twimg.com/media/c.jpg'],
            media_posters: ['https://pbs.twimg.com/media/c.jpg'],
            media_durations: [0],
        });
    });

    it('picks the highest-bitrate mp4 variant, not the first one', () => {
        const result = extractMedia({
            extended_entities: {
                media: [
                    {
                        type: 'video',
                        media_url_https: 'https://pbs.twimg.com/media/thumb.jpg',
                        video_info: {
                            duration_millis: 30500,
                            // X returns variants ascending by bitrate; 480x270 comes first.
                            variants: [
                                { content_type: 'video/mp4', bitrate: 288000, url: 'https://video.twimg.com/480x270.mp4' },
                                { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/640x360.mp4' },
                                { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/x.m3u8' },
                                { content_type: 'video/mp4', bitrate: 2176000, url: 'https://video.twimg.com/1280x720.mp4' },
                            ],
                        },
                    },
                ],
            },
        });
        expect(result.media_urls).toEqual(['https://video.twimg.com/1280x720.mp4']);
        expect(result.media_durations).toEqual([30500]);
    });

    it('reports media_durations index-aligned with media_urls (0 for photos)', () => {
        const result = extractMedia({
            extended_entities: {
                media: [
                    { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/a.jpg' },
                    {
                        type: 'video',
                        media_url_https: 'https://pbs.twimg.com/media/thumb.jpg',
                        video_info: {
                            duration_millis: 12345,
                            variants: [{ content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/v.mp4' }],
                        },
                    },
                    {
                        // Video with no duration_millis: still aligned, reported as 0.
                        type: 'animated_gif',
                        media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/g.jpg',
                        video_info: {
                            variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/g.mp4' }],
                        },
                    },
                ],
            },
        });
        expect(result.media_urls).toHaveLength(3);
        expect(result.media_durations).toEqual([0, 12345, 0]);
    });
});

describe('twitter extractAuthorAvatar', () => {
    it('upgrades the _normal suffix to _400x400', () => {
        expect(extractAuthorAvatar({
            legacy: { profile_image_url_https: 'https://pbs.twimg.com/profile_images/1/abc_normal.jpg' },
        })).toBe('https://pbs.twimg.com/profile_images/1/abc_400x400.jpg');
    });

    it('reads the newer avatar.image_url shape', () => {
        expect(extractAuthorAvatar({
            avatar: { image_url: 'https://pbs.twimg.com/profile_images/1/abc_normal.png' },
        })).toBe('https://pbs.twimg.com/profile_images/1/abc_400x400.png');
    });

    it('returns an empty string when the user object carries no avatar', () => {
        expect(extractAuthorAvatar({})).toBe('');
        expect(extractAuthorAvatar(undefined)).toBe('');
    });
});

describe('twitter extractCard', () => {
    it('returns null when tweet has no card', () => {
        expect(extractCard({})).toBeNull();
        expect(extractCard(undefined)).toBeNull();
        expect(extractCard({ legacy: { full_text: 'hi' } })).toBeNull();
    });

    it('extracts full summary_large_image card with all bindings present', () => {
        const tweet = makeCardTweet({
            name: 'summary_large_image',
            bindings: [
                strBinding('title', 'jackwener/OpenCLI'),
                strBinding('description', 'Make Any Website & Tool Your CLI'),
                strBinding('domain', 'github.com'),
                strBinding('card_url', 'https://t.co/abc'),
                imgBinding('thumbnail_image_large', 'https://pbs.twimg.com/card_img/thumb_large.jpg'),
                imgBinding('photo_image_full_size_large', 'https://pbs.twimg.com/card_img/photo_large.jpg'),
                imgBinding('summary_photo_image_large', 'https://pbs.twimg.com/card_img/summary_large.jpg'),
            ],
            urls: [{ url: 'https://t.co/abc', expanded_url: 'https://github.com/jackwener/OpenCLI' }],
        });
        expect(extractCard(tweet)).toEqual({
            name: 'summary_large_image',
            title: 'jackwener/OpenCLI',
            description: 'Make Any Website & Tool Your CLI',
            image_url: 'https://pbs.twimg.com/card_img/thumb_large.jpg',
            url: 'https://github.com/jackwener/OpenCLI',
            domain: 'github.com',
        });
    });

    it('picks summary_photo_image_large when higher-priority image keys are missing', () => {
        const tweet = makeCardTweet({
            name: 'summary',
            bindings: [
                strBinding('title', 'Some article'),
                strBinding('description', 'Body text'),
                strBinding('domain', 'example.com'),
                imgBinding('summary_photo_image_large', 'https://pbs.twimg.com/card_img/fallback.jpg'),
            ],
            expandedUrl: 'https://example.com/article',
        });
        const card = extractCard(tweet);
        expect(card.image_url).toBe('https://pbs.twimg.com/card_img/fallback.jpg');
        expect(card.name).toBe('summary');
    });

    it('derives domain from expanded_url when domain binding is missing', () => {
        const tweet = makeCardTweet({
            name: 'promo_image_convo',
            bindings: [
                strBinding('title', 'YouTube video'),
                strBinding('card_url', 'https://t.co/youtube'),
                imgBinding('photo_image_full_size_large', 'https://pbs.twimg.com/card_img/yt.jpg'),
            ],
            urls: [{ url: 'https://t.co/youtube', expanded_url: 'https://www.youtube.com/watch?v=abc' }],
        });
        const card = extractCard(tweet);
        expect(card.url).toBe('https://www.youtube.com/watch?v=abc');
        expect(card.domain).toBe('www.youtube.com');
        expect(card.image_url).toBe('https://pbs.twimg.com/card_img/yt.jpg');
    });

    it('falls back to card_url binding when there is no expanded_url', () => {
        const tweet = makeCardTweet({
            name: 'summary_large_image',
            bindings: [
                strBinding('title', 'arXiv paper'),
                strBinding('card_url', 'https://arxiv.org/abs/2305.12345'),
            ],
            expandedUrl: undefined,
        });
        const card = extractCard(tweet);
        expect(card.url).toBe('https://arxiv.org/abs/2305.12345');
        expect(card.domain).toBe('arxiv.org');
    });

    it('matches card_url to the correct URL entity instead of assuming the first tweet URL', () => {
        const tweet = makeCardTweet({
            name: 'summary_large_image',
            bindings: [
                strBinding('title', 'OpenCLI release'),
                strBinding('card_url', 'https://t.co/card123'),
            ],
            urls: [
                { url: 'https://t.co/unrelated', expanded_url: 'https://example.com/unrelated' },
                { url: 'https://t.co/card123', expanded_url: 'https://github.com/jackwener/OpenCLI/releases' },
            ],
        });
        const card = extractCard(tweet);
        expect(card.url).toBe('https://github.com/jackwener/OpenCLI/releases');
        expect(card.domain).toBe('github.com');
    });

    it('falls back to card_url itself when no matching URL entity is present', () => {
        const tweet = makeCardTweet({
            name: 'summary_large_image',
            bindings: [
                strBinding('title', 'Unmatched card'),
                strBinding('card_url', 'https://t.co/card123'),
            ],
            urls: [
                { url: 'https://t.co/unrelated', expanded_url: 'https://example.com/unrelated' },
            ],
        });
        const card = extractCard(tweet);
        expect(card.url).toBe('https://t.co/card123');
        expect(card.domain).toBe('t.co');
    });

    it('omits missing fields rather than emitting undefined values', () => {
        const tweet = makeCardTweet({
            name: 'summary',
            bindings: [
                strBinding('title', 'Just a title'),
                strBinding('description', 'Just a description'),
                strBinding('card_url', 'https://t.co/example'),
            ],
            urls: [{ url: 'https://t.co/example', expanded_url: 'https://example.com/x' }],
        });
        const card = extractCard(tweet);
        expect('image_url' in card).toBe(false);
        expect(card).toEqual({
            name: 'summary',
            title: 'Just a title',
            description: 'Just a description',
            url: 'https://example.com/x',
            domain: 'example.com',
        });
    });

    it('returns null for a structurally empty card (no url, no title, no description)', () => {
        const tweet = makeCardTweet({
            name: 'summary',
            bindings: [
                imgBinding('thumbnail_image_large', 'https://pbs.twimg.com/card_img/x.jpg'),
            ],
            expandedUrl: undefined,
        });
        expect(extractCard(tweet)).toBeNull();
    });

    it('does not throw on a malformed expanded_url; domain is simply omitted', () => {
        const tweet = makeCardTweet({
            name: 'summary',
            bindings: [
                strBinding('title', 'broken url card'),
                strBinding('card_url', 'https://t.co/broken'),
            ],
            urls: [{ url: 'https://t.co/broken', expanded_url: 'not a url' }],
        });
        const card = extractCard(tweet);
        expect(card.url).toBe('not a url');
        expect('domain' in card).toBe(false);
    });

    it('tolerates missing binding_values array', () => {
        const tweet = {
            card: { legacy: { name: 'summary' } },
            legacy: { entities: { urls: [{ expanded_url: 'https://example.com/' }] } },
        };
        const card = extractCard(tweet);
        expect(card).toBeNull();
    });
});

describe('twitter extractQuotedTweet', () => {
    it('returns null on plain tweets (is_quote_status absent or false)', () => {
        expect(extractQuotedTweet({})).toBeNull();
        expect(extractQuotedTweet({ legacy: {} })).toBeNull();
        expect(extractQuotedTweet({ legacy: { is_quote_status: false } })).toBeNull();
        // is_quote_status true but no nested result (deleted / restricted): still null
        expect(extractQuotedTweet({
            legacy: { is_quote_status: true, quoted_status_id_str: '99' },
        })).toBeNull();
    });

    it('returns null on tombstoned / unavailable quoted tweets', () => {
        // GraphQL emits TweetTombstone / TweetUnavailable when the quoted tweet
        // is deleted, suspended, or privacy-restricted. The wrapper has no
        // `legacy` / `rest_id` — null-coalesces in the helper cover this.
        const tweet = {
            legacy: { is_quote_status: true, quoted_status_id_str: '99' },
            quoted_status_result: { result: { __typename: 'TweetTombstone' } },
        };
        expect(extractQuotedTweet(tweet)).toBeNull();
    });

    it('returns null when the quoted tweet lacks author identity', () => {
        const tweet = {
            legacy: { is_quote_status: true, quoted_status_id_str: '99' },
            quoted_status_result: {
                result: {
                    rest_id: '99',
                    legacy: { full_text: 'real quoted text' },
                    core: { user_results: { result: { legacy: {} } } },
                },
            },
        };
        expect(extractQuotedTweet(tweet)).toBeNull();
    });

    it('returns null when the quoted tweet author identity has the wrong shape', () => {
        const tweet = {
            legacy: { is_quote_status: true, quoted_status_id_str: '99' },
            quoted_status_result: {
                result: {
                    rest_id: '99',
                    legacy: { full_text: 'real quoted text' },
                    core: {
                        user_results: {
                            result: {
                                legacy: { screen_name: { value: 'alice' }, name: { value: 'Alice' } },
                            },
                        },
                    },
                },
            },
        };
        expect(extractQuotedTweet(tweet)).toBeNull();
    });

    it('returns null when the quoted tweet author handle is not a valid screen name', () => {
        const tweet = {
            legacy: { is_quote_status: true, quoted_status_id_str: '99' },
            quoted_status_result: {
                result: {
                    rest_id: '99',
                    legacy: { full_text: 'real quoted text' },
                    core: { user_results: { result: { legacy: { screen_name: 'not/a/user' } } } },
                },
            },
        };
        expect(extractQuotedTweet(tweet)).toBeNull();
    });

    it('returns null when the quoted tweet lacks renderable content', () => {
        const tweet = {
            legacy: { is_quote_status: true, quoted_status_id_str: '99' },
            quoted_status_result: {
                result: {
                    rest_id: '99',
                    legacy: {},
                    core: { user_results: { result: { legacy: { screen_name: 'alice' } } } },
                },
            },
        };
        expect(extractQuotedTweet(tweet)).toBeNull();
    });

    it('extracts a minimal quoted tweet shape with author, text, url', () => {
        const tweet = {
            legacy: { is_quote_status: true, quoted_status_id_str: '2040254679301718161' },
            quoted_status_result: {
                result: {
                    rest_id: '2040254679301718161',
                    legacy: {
                        full_text: '罗某官二代背景考',
                        created_at: 'Wed May 13 22:00:00 +0000 2026',
                    },
                    core: {
                        user_results: {
                            result: { legacy: { screen_name: 'alice', name: 'Alice' } },
                        },
                    },
                },
            },
        };
        expect(extractQuotedTweet(tweet)).toEqual({
            id: '2040254679301718161',
            author: 'alice',
            name: 'Alice',
            text: '罗某官二代背景考',
            created_at: 'Wed May 13 22:00:00 +0000 2026',
            url: 'https://x.com/alice/status/2040254679301718161',
            has_media: false,
            media_urls: [],
            media_posters: [],
            media_durations: [],
        });
    });

    it('extracts media from the quoted tweet via extractMedia', () => {
        const tweet = {
            legacy: { is_quote_status: true },
            quoted_status_result: {
                result: {
                    rest_id: '99',
                    legacy: {
                        full_text: '日本电车实录',
                        extended_entities: {
                            media: [
                                { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/a.jpg' },
                                { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/b.jpg' },
                            ],
                        },
                    },
                    core: { user_results: { result: { legacy: { screen_name: 'rwayne' } } } },
                },
            },
        };
        const q = extractQuotedTweet(tweet);
        expect(q.has_media).toBe(true);
        expect(q.media_urls).toEqual([
            'https://pbs.twimg.com/media/a.jpg',
            'https://pbs.twimg.com/media/b.jpg',
        ]);
        expect(q.media_posters).toEqual([
            'https://pbs.twimg.com/media/a.jpg',
            'https://pbs.twimg.com/media/b.jpg',
        ]);
    });

    it('extracts the quoted tweet card when present', () => {
        const tweet = {
            legacy: { is_quote_status: true },
            quoted_status_result: {
                result: {
                    rest_id: '100',
                    legacy: {
                        full_text: '',
                        entities: {
                            urls: [{ url: 'https://t.co/abc', expanded_url: 'https://github.com/x/y' }],
                        },
                    },
                    core: { user_results: { result: { legacy: { screen_name: 'bob' } } } },
                    card: {
                        legacy: {
                            name: 'summary_large_image',
                            binding_values: [
                                { key: 'title', value: { type: 'STRING', string_value: 'x/y' } },
                                { key: 'card_url', value: { type: 'STRING', string_value: 'https://t.co/abc' } },
                            ],
                        },
                    },
                },
            },
        };
        const q = extractQuotedTweet(tweet);
        expect(q.card).toEqual({
            name: 'summary_large_image',
            title: 'x/y',
            url: 'https://github.com/x/y',
            domain: 'github.com',
        });
    });

    it('prefers long-form note_tweet text over truncated legacy full_text', () => {
        const tweet = {
            legacy: { is_quote_status: true },
            quoted_status_result: {
                result: {
                    rest_id: '101',
                    legacy: { full_text: 'short…' },
                    note_tweet: { note_tweet_results: { result: { text: 'full long body of the quoted tweet' } } },
                    core: { user_results: { result: { legacy: { screen_name: 'carol' } } } },
                },
            },
        };
        expect(extractQuotedTweet(tweet)?.text).toBe('full long body of the quoted tweet');
    });

    it('unwraps TweetWithVisibilityResults — quoted_status_result.result.tweet shim', () => {
        // Mirrors the top-level `tw.tweet || tw` shim that callers do for sensitive content.
        const tweet = {
            legacy: { is_quote_status: true },
            quoted_status_result: {
                result: {
                    __typename: 'TweetWithVisibilityResults',
                    tweet: {
                        rest_id: '102',
                        legacy: { full_text: 'sensitive content quoted' },
                        core: { user_results: { result: { legacy: { screen_name: 'dave' } } } },
                    },
                },
            },
        };
        const q = extractQuotedTweet(tweet);
        expect(q?.id).toBe('102');
        expect(q?.author).toBe('dave');
        expect(q?.text).toBe('sensitive content quoted');
    });

    it('does NOT recurse — a quote of a quote drops the inner-inner quote', () => {
        // Avoid payload explosion on threads where every reply re-quotes the root.
        // Level-1 quote is preserved; level-2 (a quote inside the quoted tweet)
        // is intentionally not surfaced.
        const tweet = {
            legacy: { is_quote_status: true },
            quoted_status_result: {
                result: {
                    rest_id: '200',
                    legacy: {
                        full_text: 'level-1 quote text',
                        is_quote_status: true,
                    },
                    core: { user_results: { result: { legacy: { screen_name: 'l1' } } } },
                    quoted_status_result: {
                        result: {
                            rest_id: '300',
                            legacy: { full_text: 'level-2 should be dropped' },
                            core: { user_results: { result: { legacy: { screen_name: 'l2' } } } },
                        },
                    },
                },
            },
        };
        const q = extractQuotedTweet(tweet);
        expect(q?.id).toBe('200');
        expect(q?.text).toBe('level-1 quote text');
        expect(q).not.toHaveProperty('quoted_tweet');
    });
});

describe('looksLikePrivateTwitterTimeline', () => {
    it('returns true when result.timeline is an empty object', () => {
        expect(looksLikePrivateTwitterTimeline({
            data: { user: { result: { __typename: 'User', timeline: {} } } },
        })).toBe(true);
    });
    it('returns false when timeline.timeline.instructions is present', () => {
        expect(looksLikePrivateTwitterTimeline({
            data: { user: { result: { timeline: { timeline: { instructions: [] } } } } },
        })).toBe(false);
    });
    it('returns false when timeline_v2.timeline.instructions is present', () => {
        expect(looksLikePrivateTwitterTimeline({
            data: { user: { result: { timeline_v2: { timeline: { instructions: [] } } } } },
        })).toBe(false);
    });
    it('returns false when result is missing entirely', () => {
        expect(looksLikePrivateTwitterTimeline({})).toBe(false);
        expect(looksLikePrivateTwitterTimeline(null)).toBe(false);
        expect(looksLikePrivateTwitterTimeline({ data: { user: {} } })).toBe(false);
    });
    it('returns false for non-empty malformed timeline objects', () => {
        expect(looksLikePrivateTwitterTimeline({
            data: { user: { result: { timeline: { unexpected: true } } } },
        })).toBe(false);
        expect(looksLikePrivateTwitterTimeline({
            data: { user: { result: { timeline: { timeline: {} } } } },
        })).toBe(false);
    });
    it('returns true when timeline_v2.timeline is an empty object', () => {
        expect(looksLikePrivateTwitterTimeline({
            data: { user: { result: { timeline_v2: { timeline: {} } } } },
        })).toBe(true);
    });
});

describe('describeTwitterApiError', () => {
    it('429 -> rate-limited language so callers cool down instead of treating as queryId expiry', () => {
        const msg = describeTwitterApiError('SearchTimeline', 429);
        expect(msg).toContain('HTTP 429');
        expect(msg).toContain('SearchTimeline');
        expect(msg).toContain('rate-limited');
        expect(msg).toContain('cooldown');
        expect(msg).not.toContain('queryId');
    });

    it('401 -> auth-failed language so callers trigger re-login instead of retrying', () => {
        const msg = describeTwitterApiError('TweetDetail', 401);
        expect(msg).toContain('HTTP 401');
        expect(msg).toContain('auth failed');
        expect(msg).toContain('re-login');
    });

    it('403 -> forbidden language with cookie-scope hint', () => {
        const msg = describeTwitterApiError('Likes', 403);
        expect(msg).toContain('HTTP 403');
        expect(msg).toContain('forbidden');
    });

    it('404 -> not-found language so callers map to empty/missing', () => {
        const msg = describeTwitterApiError('UserByScreenName', 404);
        expect(msg).toContain('HTTP 404');
        expect(msg).toContain('not found');
    });

    it('5xx (500) -> server-error language so callers retry later', () => {
        const msg = describeTwitterApiError('Bookmarks', 500);
        expect(msg).toContain('HTTP 500');
        expect(msg).toContain('server error');
    });

    it('5xx (503) -> server-error language', () => {
        const msg = describeTwitterApiError('UserTweets', 503);
        expect(msg).toContain('HTTP 503');
        expect(msg).toContain('server error');
    });

    it('unknown code -> falls back to queryId/schema-change hint (the original guess, now scoped)', () => {
        const msg = describeTwitterApiError('SearchTimeline', 999);
        expect(msg).toContain('HTTP 999');
        expect(msg).toContain('queryId');
        expect(msg).toContain('schema change');
    });

    it('numeric-string status (e.g. "429" from JSON) still routes to rate-limited branch', () => {
        const msg = describeTwitterApiError('SearchTimeline', '429');
        expect(msg).toContain('rate-limited');
    });

    it('appends adapter-specific extraHint in parentheses after the generic suffix', () => {
        const msg = describeTwitterApiError('ListLatestTweetsTimeline', 404, 'list may be private');
        expect(msg).toContain('not found');
        expect(msg).toContain('(list may be private)');
    });

    it('runtime-interpolated extraHint (e.g. folder id) is preserved verbatim', () => {
        const msg = describeTwitterApiError('BookmarkFolderTimeline', 404, 'folder=abc123');
        expect(msg).toContain('(folder=abc123)');
    });

    it('preserves "HTTP <status>:" prefix for backward-compat string matching by downstream pipelines', () => {
        // Downstream callers (ml-scout, ad-hoc scripts) may regex-match
        // /HTTP (\d+):/ to extract status code. The refactor must keep
        // that prefix verbatim so existing log parsers don't break.
        const cases = [400, 401, 403, 404, 429, 500, 503, 999];
        for (const code of cases) {
            const msg = describeTwitterApiError('SearchTimeline', code);
            expect(msg).toMatch(/^HTTP \d+: /);
            expect(msg).toContain(`HTTP ${code}:`);
        }
    });
});

describe('collectTweetUrlMap / expandTweetUrls', () => {
    it('maps t.co links from legacy urls, note_tweet entity set and media entities', () => {
        const map = collectTweetUrlMap({
            legacy: {
                entities: {
                    urls: [{ url: 'https://t.co/a', expanded_url: 'https://example.com/a' }],
                    media: [{ url: 'https://t.co/m', expanded_url: 'https://x.com/u/status/1/photo/1' }],
                },
            },
            note_tweet: { note_tweet_results: { result: { entity_set: { urls: [{ url: 'https://t.co/n', expanded_url: 'https://example.com/n' }] } } } },
        });
        expect([...map.entries()]).toEqual([
            ['https://t.co/a', 'https://example.com/a'],
            ['https://t.co/n', 'https://example.com/n'],
            ['https://t.co/m', 'https://x.com/u/status/1/photo/1'],
        ]);
        expect(expandTweetUrls('x https://t.co/a y https://t.co/n z https://t.co/m https://t.co/unknown', map))
            .toBe('x https://example.com/a y https://example.com/n z https://x.com/u/status/1/photo/1 https://t.co/unknown');
    });

    it('ignores malformed or non-t.co entities and leaves text untouched when there is nothing to expand', () => {
        const map = collectTweetUrlMap({
            legacy: {
                entities: {
                    urls: [
                        { url: 'https://t.co/a' },
                        null,
                        { expanded_url: 'https://e.com' },
                        { url: 'a', expanded_url: 'https://evil.example/' },
                        { url: 'https://example.com/not-tco', expanded_url: 'https://other.example/' },
                    ],
                },
            },
        });
        expect(map.size).toBe(0);
        expect(expandTweetUrls('keep https://t.co/a', map)).toBe('keep https://t.co/a');
        expect(expandTweetUrls('', map)).toBe('');
        expect(expandTweetUrls(undefined, map)).toBeUndefined();
        expect(collectTweetUrlMap(null).size).toBe(0);
    });

    it('avoids prefix corruption, double replacement, and dollar-sign replacement bugs', () => {
        const map = new Map([
            ['https://t.co/abc', 'https://example.com/?ref=https://t.co/def&price=$&$$1'],
            ['https://t.co/def', 'https://other.example/d'],
        ]);
        // Must not corrupt longer unknown t.co link sharing prefix (`https://t.co/abcdef`)
        // and must not re-expand `https://t.co/def` inside the replacement of `https://t.co/abc`.
        expect(expandTweetUrls('one https://t.co/abc two https://t.co/abcdef three https://t.co/def', map))
            .toBe('one https://example.com/?ref=https://t.co/def&price=$&$$1 two https://t.co/abcdef three https://other.example/d');
    });

    it('preserves the first photo expanded_url when extended_entities shares one t.co link', () => {
        const map = collectTweetUrlMap({
            legacy: {
                extended_entities: {
                    media: [
                        { url: 'https://t.co/pic', expanded_url: 'https://x.com/u/status/1/photo/1' },
                        { url: 'https://t.co/pic', expanded_url: 'https://x.com/u/status/1/photo/2' },
                    ],
                },
            },
        });
        expect(map.get('https://t.co/pic')).toBe('https://x.com/u/status/1/photo/1');
    });
});

describe('extractRetweetedTweet', () => {
    const original = {
        rest_id: '900',
        legacy: {
            full_text: 'original https://t.co/x',
            favorite_count: 3, retweet_count: 2, reply_count: 1, created_at: 'earlier',
            entities: { urls: [{ url: 'https://t.co/x', expanded_url: 'https://example.com/x' }] },
        },
        views: { count: '77' },
        core: { user_results: { result: { legacy: { screen_name: 'alice', name: 'Alice' } } } },
    };

    it('returns null for posts that are not reposts', () => {
        expect(extractRetweetedTweet({ rest_id: '1', legacy: { full_text: 'mine' } })).toBeNull();
        expect(extractRetweetedTweet(null)).toBeNull();
    });

    it('returns null for tombstoned or unavailable originals', () => {
        expect(extractRetweetedTweet({ legacy: { retweeted_status_result: { result: { __typename: 'TweetTombstone' } } } })).toBeNull();
        expect(extractRetweetedTweet({ legacy: { retweeted_status_result: { result: { rest_id: '9', legacy: {}, core: {} } } } })).toBeNull();
        expect(extractRetweetedTweet({
            legacy: {
                retweeted_status_result: {
                    result: {
                        rest_id: '9',
                        legacy: {},
                        core: { user_results: { result: { legacy: { screen_name: 'alice' } } } },
                    },
                },
            },
        })).toBeNull();
    });

    it('unwraps TweetWithVisibilityResults, includes media_durations, and keeps t.co links unless expandUrls is set', () => {
        const repost = { rest_id: '1', legacy: { full_text: 'RT @alice: original…', retweeted_status_result: { result: { __typename: 'TweetWithVisibilityResults', tweet: original } } } };
        const plain = extractRetweetedTweet(repost);
        expect(plain).toMatchObject({
            id: '900',
            author: 'alice',
            name: 'Alice',
            text: 'original https://t.co/x',
            likes: 3,
            retweets: 2,
            replies: 1,
            views: 77,
            created_at: 'earlier',
            url: 'https://x.com/alice/status/900',
            has_media: false,
            media_urls: [],
            media_posters: [],
            media_durations: [],
        });
        expect(plain.quoted_tweet).toBeUndefined();
        expect(extractRetweetedTweet(repost, { expandUrls: true }).text).toBe('original https://example.com/x');
    });

    it('carries the original post\'s quoted tweet along and expands its links when expandUrls is true', () => {
        const withQuote = {
            ...original,
            legacy: { ...original.legacy, is_quote_status: true },
            quoted_status_result: { result: {
                rest_id: '800',
                legacy: { full_text: 'quoted https://t.co/q', created_at: 'then', entities: { urls: [{ url: 'https://t.co/q', expanded_url: 'https://example.com/q' }] } },
                core: { user_results: { result: { legacy: { screen_name: 'bob', name: 'Bob' } } } },
            } },
        };
        const repost = { rest_id: '1', legacy: { full_text: 'RT @alice: …', retweeted_status_result: { result: withQuote } } };
        expect(extractRetweetedTweet(repost).quoted_tweet).toMatchObject({ id: '800', author: 'bob', text: 'quoted https://t.co/q' });
        expect(extractRetweetedTweet(repost, { expandUrls: true }).quoted_tweet.text).toBe('quoted https://example.com/q');
    });
});

describe('parseTwidUserId', () => {
    it('reads the rest_id from encoded, decoded and quoted twid values', () => {
        expect(parseTwidUserId('u%3D1234567890')).toBe('1234567890');
        expect(parseTwidUserId('u=1234567890')).toBe('1234567890');
        expect(parseTwidUserId('"u%3D1234567890"')).toBe('1234567890');
    });

    it('rejects missing or malformed values', () => {
        for (const value of [undefined, '', 'u%3D', 'u%3Dabc', 'x%3D123', 'u%3D123%26v%3D1', '%E0%A4%A']) {
            expect(parseTwidUserId(value)).toBe('');
        }
    });
});

describe('extractRetweetedTweet engagement counts', () => {
    it('returns null for missing or non-numeric counts while preserving observed zeros', () => {
        const repost = {
            rest_id: '1',
            legacy: {
                full_text: 'RT @alice: sample',
                retweeted_status_result: {
                    result: {
                        rest_id: '99',
                        core: { user_results: { result: { legacy: { screen_name: 'alice', name: 'Alice' } } } },
                        legacy: { full_text: 'sample', favorite_count: 0, retweet_count: 4 },
                        views: { count: 'unavailable' },
                    },
                },
            },
        };
        const out = extractRetweetedTweet(repost);
        expect(out.likes).toBe(0);
        expect(out.retweets).toBe(4);
        expect(out.replies).toBeNull();
        expect(out.views).toBeNull();
    });
});
