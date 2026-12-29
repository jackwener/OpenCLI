import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { TWITTER_BEARER_TOKEN } from './utils.js';

const QUERY_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const SCREEN_NAME_PATTERN = /^[A-Za-z0-9_]{1,15}$/;
const TWEET_PATH_PATTERN = /^\/(?:[^/]+|i)\/status\/(\d+)\/?$/;
const TWEET_MEDIA_PATH_PATTERN = /^(\/(?:[^/]+|i)\/status\/(\d+))(?:\/(?:photo|video)\/\d+)?\/?$/;
const TWEET_HOSTS = new Set(['x.com', 'twitter.com']);
const SCREEN_NAME_HOSTS = new Set(['x.com', 'twitter.com', 'mobile.twitter.com']);
const USER_BY_SCREEN_NAME_FEATURES = {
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
};
const RESERVED_SCREEN_NAME_PATHS = new Set([
    'compose',
    'explore',
    'help',
    'home',
    'i',
    'intent',
    'jobs',
    'login',
    'logout',
    'messages',
    'notifications',
    'privacy',
    'search',
    'settings',
    'signup',
    'tos',
]);

function isTwitterHost(hostname) {
    return TWEET_HOSTS.has(hostname)
        || hostname.endsWith('.x.com')
        || hostname.endsWith('.twitter.com');
}

export function parseTweetUrl(rawUrl, options = {}) {
    const value = String(rawUrl ?? '').trim();
    if (!value) {
        throw new ArgumentError('twitter tweet URL cannot be empty', 'Example: opencli twitter retweet https://x.com/jack/status/20');
    }
    let parsed;
    try {
        parsed = new URL(value);
    }
    catch {
        throw new ArgumentError(`Invalid tweet URL: ${value}`, 'Use a full https://x.com/<user>/status/<id> URL');
    }
    const hostname = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || !isTwitterHost(hostname)) {
        throw new ArgumentError(`Invalid tweet URL host: ${value}`, 'Use a full https://x.com/<user>/status/<id> URL');
    }
    if (options.allowMediaSuffix) {
        const match = parsed.pathname.match(TWEET_MEDIA_PATH_PATTERN);
        if (!match?.[2]) {
            throw new ArgumentError(`Could not extract tweet ID from URL: ${value}`, 'Use a full https://x.com/<user>/status/<id> URL');
        }
        // Strip optional /photo/<n> or /video/<n> media lightbox suffix so
        // media downloaders always navigate to the canonical status URL.
        if (parsed.pathname !== match[1]) {
            parsed.pathname = match[1];
        }
        return {
            id: match[2],
            url: parsed.toString(),
        };
    }
    const match = parsed.pathname.match(TWEET_PATH_PATTERN);
    if (!match?.[1]) {
        throw new ArgumentError(`Could not extract tweet ID from URL: ${value}`, 'Use a full https://x.com/<user>/status/<id> URL');
    }
    return {
        id: match[1],
        url: parsed.toString(),
    };
}

/**
 * Build a JS source fragment that, when embedded inside a `page.evaluate(...)`
 * IIFE, declares browser-side helpers for scoping operations to a specific
 * tweet by status id. Sibling adapters historically inlined ad-hoc article
 * lookups that either (a) skipped scoping entirely (silent: act on first
 * matching button on a conversation page) or (b) used substring matches like
 * `pathname.includes('/status/' + tweetId)` (silent: `/status/123` matches
 * `/status/1234567`). This helper centralises the canonical pattern so all
 * write-actions reuse the same exact-match guard.
 *
 * Declared bindings (available to the embedding IIFE):
 *   - `tweetId`                       : the requested status id (string)
 *   - `__twGetStatusIdFromHref(href)` : extract status id from a link href, or null
 *   - `__twOwned(article, selector)`  : controls on this post, excluding embedded content
 *   - `__twUsable(el)`                : connected, visible and enabled
 *   - `findTargetArticle()`           : the <article> matching tweetId, or undefined
 */
export function buildTwitterArticleScopeSource(tweetId) {
    return `
        const tweetId = ${JSON.stringify(tweetId)};
        const __twTweetPathRe = ${TWEET_PATH_PATTERN};
        const __twIsTwitterHost = (hostname) => hostname === 'x.com'
            || hostname === 'twitter.com'
            || hostname.endsWith('.x.com')
            || hostname.endsWith('.twitter.com');
        const __twGetStatusIdFromHref = (href) => {
            try {
                const parsed = new URL(href, window.location.origin);
                if (parsed.protocol !== 'https:' || !__twIsTwitterHost(parsed.hostname.toLowerCase())) {
                    return null;
                }
                return parsed.pathname.match(__twTweetPathRe)?.[1] || null;
            } catch {
                return null;
            }
        };
        const __twUsable = el => el.isConnected && !el.closest('[hidden],[inert],[aria-hidden="true"],:disabled,[aria-disabled="true"]')
            && (el.checkVisibility?.({ visibilityProperty: true }) ?? true);
        // A body link, embedded quote or child article does not identify its container.
        const __twOwned = (article, selector) => Array.from(article.querySelectorAll(selector))
            .filter(el => {
                const embedded = el.closest('[data-testid="tweetText"], [data-testid="card.wrapper"], [data-testid="quoteTweet"], div[role="link"]');
                return el.closest('article') === article && !article.contains(embedded);
            });
        const __twMatchesArticle = (article) => {
            if (article.parentElement?.closest('article')) return false;
            const times = __twOwned(article, 'time');
            const timeLinkIds = times
                .map(t => t.closest('a[href]'))
                .filter(Boolean)
                .map(a => __twGetStatusIdFromHref(a.href))
                .filter(Boolean);
            const sublinks = __twOwned(article, 'a[href*="/status/"]')
                .filter(a => /\\/(?:analytics|retweets|quotes|likes)\\/?$/.test(a.pathname))
                .map(a => __twGetStatusIdFromHref(a.origin + a.pathname.replace(/\\/(?:analytics|retweets|quotes|likes)\\/?$/, '')))
                .filter(Boolean);
            if (sublinks.some(id => id !== tweetId)) return false;
            if (timeLinkIds.some(id => id !== tweetId)) return false;
            if (timeLinkIds.includes(tweetId)) return true;
            // If an owned <time> is wrapped in a link that did NOT resolve to a valid status URL
            // (e.g. /photo/1 or an off-domain link), do not treat this card as a match.
            if (times.some(t => Boolean(t.closest('a[href]')))) return false;
            // The focused status can render a plain <time> or omit <time> entirely on modern X.
            // Require focal detail route + independent per-card evidence (and tweet card structure when <time> is absent).
            if (__twGetStatusIdFromHref(window.location.href) !== tweetId) return false;
            const hasModernActionBar = Boolean(article.querySelector(
                'button[aria-label*="Repost"], [role="button"][aria-label*="Repost"], ' +
                'button[aria-label*="Like"], [role="button"][aria-label*="Like"], ' +
                'button[aria-label*="Bookmark"], [role="button"][aria-label*="Bookmark"], ' +
                'button[aria-label*="Reply"], [role="button"][aria-label*="Reply"]'
            ));
            const hasTweetCardStructure = times.length > 0
                || article.matches('[data-testid="tweet"]')
                || hasModernActionBar
                || Boolean(article.querySelector('[data-testid="User-Name"], [role="group"]'));
            if (!hasTweetCardStructure) return false;
            if (sublinks.includes(tweetId)) return true;
            const ownedStatusIds = __twOwned(article, 'a[href*="/status/"]')
                .map(a => __twGetStatusIdFromHref(a.href))
                .filter(Boolean);
            if (ownedStatusIds.includes(tweetId) && !ownedStatusIds.some(id => id !== tweetId)) return true;
            if (times.length === 0 && hasModernActionBar) {
                if (article.querySelector('[aria-label^="Sort replies"]')) return true;
                const mediaOrSubIds = __twOwned(article, 'a[href*="/status/"]')
                    .map(a => {
                        const base = a.pathname.replace(/\\/(?:analytics|retweets|quotes|likes|history|photo\\/\\d+|video\\/\\d+)\\/?$/, '');
                        return __twGetStatusIdFromHref(a.origin + base);
                    })
                    .filter(Boolean);
                if (mediaOrSubIds.includes(tweetId) && !mediaOrSubIds.some(id => id !== tweetId)) return true;
            }
            return false;
        };
        const __twFlushBackgroundHydration = () => {
            try {
                if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && !window.__opencliRafShimmed) {
                    window.__opencliRafShimmed = true;
                    window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
                }
                if (typeof window !== 'undefined' && typeof window.$RV === 'function' && Array.isArray(window.$RB) && window.$RB.length) {
                    window.$RV(window.$RB);
                }
                if (typeof document !== 'undefined' && typeof document._reactRetry === 'function') {
                    document._reactRetry();
                }
            } catch {}
        };
        __twFlushBackgroundHydration();
        const findTargetArticle = () => {
            __twFlushBackgroundHydration();
            const matches = Array.from(document.querySelectorAll('article')).filter(__twMatchesArticle);
            if (matches.length === 1) return matches[0];
            if (matches.length > 1) {
                const visible = matches.filter(__twUsable);
                if (visible.length === 1) return visible[0];
                const pool = visible.length > 1 ? visible : matches;
                const focal = pool.filter(a => Boolean(a.querySelector('[aria-label^="Sort replies"]')));
                if (focal.length === 1) return focal[0];
            }
            return undefined;
        };
    `;
}

export function sanitizeQueryId(resolved, fallbackId) {
    return typeof resolved === 'string' && QUERY_ID_PATTERN.test(resolved) ? resolved : fallbackId;
}

export function buildUserByScreenNameQueryUrl(queryId, screenName) {
    const variables = JSON.stringify({ screen_name: screenName, withSafetyModeUserFields: true });
    const features = JSON.stringify(USER_BY_SCREEN_NAME_FEATURES);
    return `/i/api/graphql/${queryId}/UserByScreenName`
        + `?variables=${encodeURIComponent(variables)}`
        + `&features=${encodeURIComponent(features)}`;
}

export function normalizeTwitterScreenName(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return '';
    let candidate = '';
    try {
        const url = raw.startsWith('/') ? new URL(raw, 'https://x.com') : new URL(raw);
        if (
            url.protocol !== 'https:' ||
            url.username ||
            url.password ||
            url.port ||
            !SCREEN_NAME_HOSTS.has(url.hostname)
        ) {
            return '';
        }
        const segments = url.pathname.split('/').filter(Boolean);
        if (segments.length !== 1) return '';
        candidate = segments[0];
    } catch {
        if (raw.includes('/') || raw.includes('?') || raw.includes('#')) return '';
        candidate = raw.replace(/^@+/, '');
    }
    if (!SCREEN_NAME_PATTERN.test(candidate)) return '';
    if (RESERVED_SCREEN_NAME_PATHS.has(candidate.toLowerCase())) return '';
    return candidate;
}

function keysToFlags(keys) {
    if (!Array.isArray(keys)) return {};
    return Object.fromEntries(keys.filter((key) => typeof key === 'string' && key).map((key) => [key, true]));
}

export function normalizeTwitterOperationFlags(value) {
    if (Array.isArray(value)) return keysToFlags(value);
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(
        Object.entries(value)
            .filter(([key, flag]) => typeof key === 'string' && key && typeof flag === 'boolean'),
    );
}

function normalizeOperationFallback(fallback) {
    if (typeof fallback === 'string') return { queryId: fallback, features: {}, fieldToggles: {} };
    return {
        queryId: fallback?.queryId || null,
        features: normalizeTwitterOperationFlags(fallback?.features),
        fieldToggles: normalizeTwitterOperationFlags(fallback?.fieldToggles),
    };
}

export function unwrapBrowserResult(value) {
    if (
        value
        && typeof value === 'object'
        && typeof value.session === 'string'
        && Object.prototype.hasOwnProperty.call(value, 'data')
    ) {
        return value.data;
    }
    return value;
}

function isEmptyObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
}

export function looksLikePrivateTwitterTimeline(data) {
    const result = data?.data?.user?.result;
    if (!result || typeof result !== 'object') return false;
    return Boolean(isEmptyObject(result.timeline) || isEmptyObject(result.timeline_v2?.timeline));
}

export function normalizeTwitterGraphqlPayload(value) {
    const unwrapped = unwrapBrowserResult(value);
    if (unwrapped?.data && typeof unwrapped.data === 'object') return unwrapped;
    if (
        unwrapped
        && typeof unwrapped === 'object'
        && (
            Object.prototype.hasOwnProperty.call(unwrapped, 'user')
            || Object.prototype.hasOwnProperty.call(unwrapped, 'search_by_raw_query')
        )
    ) {
        return { data: unwrapped };
    }
    return unwrapped;
}

export function sanitizeTwitterOperationMetadata(resolved, fallback) {
    const value = unwrapBrowserResult(resolved);
    const normalizedFallback = normalizeOperationFallback(fallback);
    // Empty resolved features / fieldToggles must defer to the baked fallback.
    // The bundle parser can find a queryId but miss `featureSwitches:[...]` (e.g.
    // a minification change, or the 2500-char snippet window truncating before
    // the array). When that happens, keysToFlags(undefined) returns {}; if we
    // kept it, Twitter would receive an empty `features` map and respond 400,
    // surfacing a misleading "queryId expired" error.
    return {
        queryId: sanitizeQueryId(value?.queryId, normalizedFallback.queryId),
        features: Object.keys(normalizeTwitterOperationFlags(value?.features)).length > 0
            ? normalizeTwitterOperationFlags(value.features)
            : normalizedFallback.features,
        fieldToggles: Object.keys(normalizeTwitterOperationFlags(value?.fieldToggles)).length > 0
            ? normalizeTwitterOperationFlags(value.fieldToggles)
            : normalizedFallback.fieldToggles,
    };
}

// Pure helper extracted for unit testing. Used both directly in tests and
// serialized into page.evaluate() below so the same logic runs in-browser.
//
// Why two regexes with [^}] separator instead of cutting a snippet around
// the operationName marker:
//   The old approach (lastIndexOf 'e.exports=' / indexOf '}}}') was prone to
//   cross-module pollution. In a minified bundle 'e.exports=' is dense, and
//   the snippet often spanned multiple operation modules. snippet.match(/queryId/)
//   would then return the FIRST queryId in the snippet — frequently belonging
//   to a different operation — and Twitter would reject it as expired.
//   Anchoring queryId immediately adjacent to operationName (≤400 chars,
//   non-} characters only) guarantees the queryId belongs to this operation.
export function parseOperationFromBundleText(text, operationName) {
    if (!text || !operationName) return null;
    const esc = operationName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const reA = new RegExp(`queryId:"([A-Za-z0-9_-]+)"[^}]{0,400}operationName:"${esc}"`);
    const reB = new RegExp(`operationName:"${esc}"[^}]{0,400}queryId:"([A-Za-z0-9_-]+)"`);
    let queryId = null;
    let matchIndex = -1;
    const mA = text.match(reA);
    if (mA && typeof mA.index === 'number') {
        queryId = mA[1];
        matchIndex = mA.index;
    } else {
        const mB = text.match(reB);
        if (mB && typeof mB.index === 'number') {
            queryId = mB[1];
            matchIndex = mB.index;
        }
    }
    if (!queryId) return null;
    const winStart = Math.max(0, matchIndex - 500);
    const winEnd = Math.min(text.length, matchIndex + 1500);
    const win = text.slice(winStart, winEnd);
    const quotedKeys = (source) => source
        ? Array.from(source.matchAll(/"([^"]+)"/g)).map((m) => m[1])
        : [];
    const flags = (keys) => Object.fromEntries(
        (keys || []).filter((k) => typeof k === 'string' && k).map((k) => [k, true]),
    );
    return {
        queryId,
        features: flags(quotedKeys(win.match(/featureSwitches:\[([^\]]*)\]/)?.[1])),
        fieldToggles: flags(quotedKeys(win.match(/fieldToggles:\[([^\]]*)\]/)?.[1])),
    };
}

export async function resolveTwitterOperationMetadata(page, operationName, fallback) {
    const parserSource = parseOperationFromBundleText.toString();
    // Order: GitHub placeholder.json FIRST (more reliable — fa0311/twitter-openapi
    // tracks Twitter's queryId rotation), bundle scan SECOND as offline fallback.
    // The previous order (bundle-first) silently returned wrong queryIds from
    // cross-module snippet pollution and never reached the GitHub path.
    const resolved = await page.evaluate(`async () => {
    const operationName = ${JSON.stringify(operationName)};
    const keysToFlags = (keys) => Object.fromEntries((keys || []).filter((k) => typeof k === 'string' && k).map((key) => [key, true]));
    const normalizeFlags = (value) => {
      if (Array.isArray(value)) return keysToFlags(value);
      if (!value || typeof value !== 'object') return {};
      return Object.fromEntries(Object.entries(value).filter(([key, flag]) => typeof key === 'string' && key && typeof flag === 'boolean'));
    };
    const parseOperationFromBundleText = ${parserSource};

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const ghResp = await fetch('https://raw.githubusercontent.com/fa0311/twitter-openapi/refs/heads/main/src/config/placeholder.json', { signal: controller.signal });
        clearTimeout(timeout);
        if (ghResp.ok) {
          const data = await ghResp.json();
          const entry = data && data[operationName];
          if (entry && entry.queryId) {
            return {
              queryId: entry.queryId,
              features: normalizeFlags(entry.features ?? entry.featureSwitches),
              fieldToggles: normalizeFlags(entry.fieldToggles),
            };
          }
        }
      } catch {
        clearTimeout(timeout);
      }
    } catch {}

    try {
      const scripts = Array.from(document.scripts)
        .map(s => s.src)
        .filter(Boolean)
        .concat(performance.getEntriesByType('resource')
          .map(r => r.name)
          .filter(r => r.includes('client-web') && r.endsWith('.js')));
      const uniqueScripts = Array.from(new Set(scripts));
      const head = uniqueScripts.slice(0, 15);
      const tail = uniqueScripts.slice(-15);
      const candidates = Array.from(new Set([...head, ...tail]));
      for (const scriptUrl of candidates) {
        try {
          const text = await (await fetch(scriptUrl)).text();
          const operation = parseOperationFromBundleText(text, operationName);
          if (operation) return operation;
        } catch {}
      }
    } catch {}

    return null;
  }`);
    return sanitizeTwitterOperationMetadata(resolved, fallback);
}

export async function resolveTwitterQueryId(page, operationName, fallbackId) {
    const operation = await resolveTwitterOperationMetadata(page, operationName, fallbackId);
    return operation.queryId;
}
// Baked fallback for the viewer lookup; resolveTwitterOperationMetadata()
// refreshes it from the rotating placeholder / client bundle first.
const USER_BY_REST_ID_OPERATION = {
    queryId: 'mxaYWwt52eAb6OAzYHMVzg',
    features: {
        hidden_profile_subscriptions_enabled: true,
        profile_label_improvements_pcf_label_in_post_enabled: true,
        responsive_web_profile_redirect_enabled: true,
        rweb_tipjar_consumption_enabled: false,
        verified_phone_label_enabled: false,
        highlights_tweets_tab_ui_enabled: true,
        responsive_web_twitter_article_notes_tab_enabled: true,
        subscriptions_feature_can_gift_premium: false,
        creator_subscriptions_tweet_preview_api_enabled: true,
        responsive_web_graphql_timeline_navigation_enabled: true,
    },
};
const TWID_PATTERN = /^u=(\d{1,20})$/;

/**
 * X keeps the signed-in account id in the `twid` cookie (`u%3D<rest_id>`).
 * It is rewritten by the account-switch response itself, so unlike the
 * sidebar profile link it never lags behind a switch (#2252) and does not
 * depend on how the web client renders its navigation (#2770).
 */
export function parseTwidUserId(value) {
    let decoded = '';
    try {
        decoded = decodeURIComponent(String(value ?? '').trim()).replace(/^"|"$/g, '');
    } catch {
        return '';
    }
    return decoded.match(TWID_PATTERN)?.[1] || '';
}

export function buildUserByRestIdQueryUrl(operation, userId) {
    const variables = JSON.stringify({ userId: String(userId), withSafetyModeUserFields: true });
    return `/i/api/graphql/${operation.queryId}/UserByRestId`
        + `?variables=${encodeURIComponent(variables)}`
        + `&features=${encodeURIComponent(JSON.stringify(operation.features))}`;
}

export function extractScreenNameFromUserResult(payload) {
    const result = payload?.data?.user?.result;
    if (!result || result.__typename !== 'User') return '';
    return normalizeTwitterScreenName(result.core?.screen_name || result.legacy?.screen_name || '');
}

/**
 * Resolve the logged-in account from session state instead of the DOM:
 * `twid` cookie -> rest_id -> UserByRestId GraphQL -> screen_name.
 * The page must already be on an x.com origin (the fetch is same-origin).
 */
export async function resolveLoggedInTwitterUser(page) {
    const cookies = await page.getCookies({ url: 'https://x.com' });
    const ct0 = cookies.find((cookie) => cookie.name === 'ct0')?.value || '';
    const userId = parseTwidUserId(cookies.find((cookie) => cookie.name === 'twid')?.value);
    if (!ct0 || !userId) {
        throw new AuthRequiredError('x.com', 'Could not detect the logged-in Twitter/X account (missing ct0/twid session cookies)');
    }
    const operation = await resolveTwitterOperationMetadata(page, 'UserByRestId', USER_BY_REST_ID_OPERATION);
    const url = buildUserByRestIdQueryUrl(operation, userId);
    const headers = {
        Authorization: `Bearer ${decodeURIComponent(TWITTER_BEARER_TOKEN)}`,
        'X-Csrf-Token': ct0,
        'X-Twitter-Auth-Type': 'OAuth2Session',
        'X-Twitter-Active-User': 'yes',
    };
    const response = unwrapBrowserResult(await page.evaluate(`async () => {
        const resp = await fetch(${JSON.stringify(url)}, { headers: ${JSON.stringify(headers)}, credentials: 'include' });
        if (!resp.ok) return { error: resp.status };
        return await resp.json();
    }`));
    if (response?.error === 401 || response?.error === 403) {
        throw new AuthRequiredError('x.com', `Twitter/X viewer lookup failed (HTTP ${response.error})`);
    }
    if (response?.error) {
        throw new CommandExecutionError(describeTwitterApiError('UserByRestId', response.error));
    }
    const screenName = extractScreenNameFromUserResult(response);
    if (!screenName) {
        throw new CommandExecutionError(`Twitter/X viewer lookup returned no screen_name for account ${userId}`);
    }
    return { userId, screenName };
}
/**
 * Extract media flags and URLs from a tweet's `legacy` object.
 *
 * Prefers `extended_entities.media` (superset with full video_info) and falls
 * back to `entities.media` when the extended form is missing. For videos and
 * animated GIFs, returns the mp4 variant URL; for photos, returns
 * `media_url_https`.
 *
 * Also returns `media_posters`, index-aligned 1:1 with `media_urls`: the still
 * preview image for each item. For videos / animated GIFs this is the
 * `media_url_https` thumbnail (otherwise discarded in favour of the mp4 URL);
 * for photos it equals the photo URL itself. Each entry is a non-null string —
 * it falls back to the media URL if a thumbnail is somehow absent, preserving
 * alignment.
 *
 * And `media_durations`, also index-aligned 1:1: `video_info.duration_millis`
 * in milliseconds for videos / animated GIFs, `0` for photos (and for videos
 * where X omits the duration). This is the only place the tweet's video length
 * is available — the timeline row itself carries no duration.
 */
export function extractMedia(legacy) {
    const media = legacy?.extended_entities?.media || legacy?.entities?.media;
    if (!Array.isArray(media) || media.length === 0) {
        return { has_media: false, media_urls: [], media_posters: [], media_durations: [] };
    }
    const urls = [];
    const posters = [];
    const durations = [];
    for (const m of media) {
        if (!m) continue;
        if (m.type === 'video' || m.type === 'animated_gif') {
            const variants = m.video_info?.variants || [];
            // X returns variants in ascending bitrate order, so picking the first mp4
            // always yielded the lowest rendition (480x270). Take the highest bitrate.
            let best = null;
            for (const v of variants) {
                if (v?.content_type !== 'video/mp4' || !v.url) continue;
                const bitrate = Number(v.bitrate) || 0;
                if (!best || bitrate > best.bitrate) best = { url: v.url, bitrate };
            }
            const url = best?.url || m.media_url_https;
            if (url) {
                urls.push(url);
                posters.push(m.media_url_https || url);
                durations.push(Number(m.video_info?.duration_millis) || 0);
            }
        } else {
            if (m.media_url_https) {
                urls.push(m.media_url_https);
                posters.push(m.media_url_https);
                durations.push(0);
            }
        }
    }
    return { has_media: urls.length > 0, media_urls: urls, media_posters: posters, media_durations: durations };
}

/**
 * Author avatar URL from a GraphQL `user_results.result` object.
 *
 * Reads `legacy.profile_image_url_https` (older schema) or `avatar.image_url`
 * (newer schema, the one that also moved `screen_name` under `core`). X serves
 * that URL at the 48x48 `_normal` size; swapping the suffix for `_400x400`
 * returns the same image at a usable resolution. Returns '' when absent.
 */
export function extractAuthorAvatar(user) {
    const raw = user?.legacy?.profile_image_url_https || user?.avatar?.image_url || '';
    return String(raw).replace(/_normal(\.[A-Za-z0-9]+)?(\?.*)?$/, '_400x400$1$2');
}

/**
 * Extract the link-preview card from a tweet's GraphQL response.
 *
 * Reads `tweet.card.legacy.{name, binding_values}` plus the expanded URL from
 * the `tweet.legacy.entities.urls` entry matching the card's t.co URL.
 * `binding_values` is an array of `{ key, value: { type, string_value, image_value: { url } } }`.
 *
 * Returns `null` when:
 *   - the tweet has no card, OR
 *   - the card is structurally empty (no landing URL AND no title/description),
 *     which would be useless to downstream renderers.
 *
 * Otherwise returns a partial card object — missing fields are simply omitted
 * (no `undefined` values in the output) so JSON consumers see a clean shape.
 */
export function extractCard(tweet) {
    const cardLegacy = tweet?.card?.legacy;
    if (!cardLegacy) return null;
    const bindings = Array.isArray(cardLegacy.binding_values) ? cardLegacy.binding_values : [];
    const byKey = new Map();
    for (const b of bindings) {
        if (b && typeof b.key === 'string') byKey.set(b.key, b.value);
    }
    const str = (key) => {
        const v = byKey.get(key);
        return typeof v?.string_value === 'string' && v.string_value.length > 0 ? v.string_value : undefined;
    };
    const img = (key) => {
        const v = byKey.get(key);
        const u = v?.image_value?.url;
        return typeof u === 'string' && u.length > 0 ? u : undefined;
    };
    const title = str('title');
    const description = str('description');
    const domainBinding = str('domain');
    const cardUrlBinding = str('card_url');
    const image_url = img('thumbnail_image_large') || img('photo_image_full_size_large') || img('summary_photo_image_large');
    const urlEntities = Array.isArray(tweet?.legacy?.entities?.urls)
        ? tweet.legacy.entities.urls
        : [];
    const matchingEntity = cardUrlBinding
        ? urlEntities.find((entity) => entity?.url === cardUrlBinding || entity?.expanded_url === cardUrlBinding)
        : undefined;
    const matchedExpandedUrl = matchingEntity?.expanded_url;
    const url = (typeof matchedExpandedUrl === 'string' && matchedExpandedUrl.length > 0)
        ? matchedExpandedUrl
        : cardUrlBinding;
    let domain = domainBinding;
    if (!domain && url) {
        try { domain = new URL(url).hostname; }
        catch { /* malformed url — domain stays undefined */ }
    }
    if (!url && !title && !description) return null;
    const out = { name: cardLegacy.name };
    if (title) out.title = title;
    if (description) out.description = description;
    if (image_url) out.image_url = image_url;
    if (url) out.url = url;
    if (domain) out.domain = domain;
    return out;
}

/**
 * Extract the quoted tweet from a tweet's GraphQL response.
 *
 * A quote tweet is a tweet that embeds and comments on another tweet (distinct
 * from a reply or retweet). The author writes new commentary and the embedded
 * tweet renders as a card-like preview under the new tweet.
 *
 * GraphQL surfaces this as `tweet.quoted_status_result.result`, which contains
 * the same `legacy / core / card / note_tweet` shape as the outer tweet — so
 * we reuse `extractMedia` / `extractCard` on the nested object. Detection is
 * gated by `legacy.is_quote_status === true` (plus the presence of the nested
 * result) so we don't return junk on plain replies that share field shapes.
 *
 * Returns `null` when:
 *   - the tweet is not a quote, OR
 *   - the nested `quoted_status_result.result` is missing/empty/tombstoned.
 *
 * Only goes ONE level deep — a quote-of-a-quote returns its level-1 quoted
 * tweet without further nesting. Recursing would explode payload size on
 * threads where every reply re-quotes the original.
 *
 * The output shape is a deliberately small subset of the main tweet shape
 * (id/author/name/text/created_at/url + media + card). Consumers that need
 * counts or full author bio of the quoted tweet can re-fetch the quoted id
 * via `twitter thread <id>` — keeping this slim avoids ballooning every
 * timeline/list/search response by 2-3x.
 */
export function extractQuotedTweet(tweet, { expandUrls = false } = {}) {
    const legacy = tweet?.legacy;
    if (!legacy?.is_quote_status) return null;
    const q = tweet?.quoted_status_result?.result
        ?? tweet?.legacy?.quoted_status_result?.result;
    // `result` can be a tombstone (`__typename: 'TweetTombstone'`) or
    // `'TweetUnavailable'` when the quoted tweet was deleted / privacy-restricted —
    // it has no `legacy`, so the downstream null-check covers both cases.
    if (!q) return null;
    // Nested `tweet` wrapper appears on TweetWithVisibilityResults — same
    // shim that callers already do at the top level (`tw.tweet || tw`).
    const qTw = q.tweet || q;
    if (!qTw || typeof qTw !== 'object') return null;
    const qLegacy = qTw.legacy && typeof qTw.legacy === 'object' ? qTw.legacy : {};
    // `rest_id` is required — tombstoned / unavailable wrappers have neither
    // rest_id nor legacy. Don't fall back to outer `legacy.quoted_status_id_str`:
    // the id alone can't substitute for missing content (author/text/media all
    // empty), so emitting a stub object would mislead downstream renderers into
    // drawing an empty "quoted tweet" preview.
    if (typeof qTw.rest_id !== 'string' || !qTw.rest_id.trim()) return null;
    const qUser = qTw.core?.user_results?.result;
    const qLegacyScreenName = qUser?.legacy?.screen_name;
    const qCoreScreenName = qUser?.core?.screen_name;
    const qScreenName = typeof qLegacyScreenName === 'string' && qLegacyScreenName.trim()
        ? qLegacyScreenName.trim()
        : (typeof qCoreScreenName === 'string' && qCoreScreenName.trim() ? qCoreScreenName.trim() : '');
    if (!SCREEN_NAME_PATTERN.test(qScreenName)) return null;
    const qLegacyDisplayName = qUser?.legacy?.name;
    const qCoreDisplayName = qUser?.core?.name;
    const qDisplayName = typeof qLegacyDisplayName === 'string'
        ? qLegacyDisplayName
        : (typeof qCoreDisplayName === 'string' ? qCoreDisplayName : '');
    const qNoteText = qTw.note_tweet?.note_tweet_results?.result?.text;
    let qText = (typeof qNoteText === 'string' && qNoteText.length > 0)
        ? qNoteText
        : (typeof qLegacy.full_text === 'string' ? qLegacy.full_text : '');
    if (expandUrls) qText = expandTweetUrls(qText, collectTweetUrlMap(qTw));
    const qMedia = extractMedia(qLegacy);
    const qCard = extractCard(qTw);
    if (!qText && !qMedia.has_media && !qCard) return null;
    const out = {
        id: qTw.rest_id,
        author: qScreenName,
        name: qDisplayName,
        text: qText,
        created_at: typeof qLegacy.created_at === 'string' ? qLegacy.created_at : '',
        url: `https://x.com/${qScreenName}/status/${qTw.rest_id}`,
        has_media: qMedia.has_media,
        media_urls: qMedia.media_urls,
        media_posters: qMedia.media_posters,
        media_durations: qMedia.media_durations,
    };
    if (qCard) out.card = qCard;
    return out;
}

const T_CO_SHORT_URL_PATTERN = /^https?:\/\/t\.co\/[A-Za-z0-9]+$/i;

/**
 * Build a `t.co short URL -> expanded_url` map from a tweet node.
 *
 * Reads `legacy.entities.urls` (regular posts), the long-form
 * `note_tweet.note_tweet_results.result.entity_set.urls` (posts whose text
 * comes from `note_tweet`, whose links are only listed there), and the media
 * entities (the trailing t.co for attached photos/videos).
 */
export function collectTweetUrlMap(tweet) {
    const map = new Map();
    const tw = tweet?.tweet && typeof tweet.tweet === 'object' ? tweet.tweet : tweet;
    if (!tw || typeof tw !== 'object') return map;
    const add = (urls) => {
        if (!Array.isArray(urls)) return;
        for (const u of urls) {
            const shortUrl = typeof u?.url === 'string' ? u.url.trim() : '';
            const expandedUrl = typeof u?.expanded_url === 'string' ? u.expanded_url.trim() : '';
            if (shortUrl && T_CO_SHORT_URL_PATTERN.test(shortUrl) && expandedUrl && !map.has(shortUrl)) {
                map.set(shortUrl, expandedUrl);
            }
        }
    };
    add(tw?.legacy?.entities?.urls);
    add(tw?.note_tweet?.note_tweet_results?.result?.entity_set?.urls);
    // Attached media also gets a trailing t.co in the text; its entity lives
    // under `media`, with `expanded_url` pointing at the x.com photo/video page.
    add(tw?.legacy?.entities?.media);
    add(tw?.legacy?.extended_entities?.media);
    return map;
}

/**
 * Replace every `https://t.co/...` occurrence in `text` with its expanded URL
 * from `urlMap` (see `collectTweetUrlMap`). Unknown short links are left as-is.
 *
 * Performs a single-pass replacement sorted longest-first with a boundary check
 * so prefix-sharing t.co codes are never corrupted and expanded URLs are never
 * re-expanded.
 */
export function expandTweetUrls(text, urlMap) {
    if (
        typeof text !== 'string'
        || !text
        || !urlMap
        || typeof urlMap.keys !== 'function'
        || typeof urlMap.get !== 'function'
        || urlMap.size === 0
    ) {
        return text;
    }
    const keys = [...urlMap.keys()].filter((k) => typeof k === 'string' && k.length > 0);
    if (keys.length === 0) return text;
    keys.sort((a, b) => b.length - a.length);
    const pattern = new RegExp(
        keys.map((k) => {
            const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return /[A-Za-z0-9]$/.test(k) ? `${escaped}(?![A-Za-z0-9])` : escaped;
        }).join('|'),
        'g',
    );
    return text.replace(pattern, (match) => {
        const expanded = urlMap.get(match);
        return typeof expanded === 'string' && expanded ? expanded : match;
    });
}

/**
 * Extract the ORIGINAL tweet behind a repost.
 *
 * A repost row in a user timeline carries only a truncated `"RT @user: …"`
 * string, the reposter as author, and no media of its own. The original lives
 * under `legacy.retweeted_status_result.result` and is returned here in the
 * same shape as `extractQuotedTweet` so consumers can recover the full text,
 * the real author and the original's media.
 *
 * Returns `null` for non-reposts and for tombstoned / unavailable originals.
 */
export function extractRetweetedTweet(tweet, { expandUrls = false } = {}) {
    const r = tweet?.legacy?.retweeted_status_result?.result;
    if (!r || typeof r !== 'object') return null;
    const rTw = r.tweet || r;
    if (!rTw || typeof rTw !== 'object') return null;
    if (typeof rTw.rest_id !== 'string' || !rTw.rest_id.trim()) return null;
    const rId = rTw.rest_id.trim();
    const rLegacy = rTw.legacy && typeof rTw.legacy === 'object' ? rTw.legacy : {};
    const rUser = rTw.core?.user_results?.result;
    const rLegacyScreenName = rUser?.legacy?.screen_name;
    const rCoreScreenName = rUser?.core?.screen_name;
    const rScreenName = typeof rLegacyScreenName === 'string' && rLegacyScreenName.trim()
        ? rLegacyScreenName.trim()
        : (typeof rCoreScreenName === 'string' && rCoreScreenName.trim() ? rCoreScreenName.trim() : '');
    if (!SCREEN_NAME_PATTERN.test(rScreenName)) return null;
    const rLegacyDisplayName = rUser?.legacy?.name;
    const rCoreDisplayName = rUser?.core?.name;
    const rDisplayName = typeof rLegacyDisplayName === 'string'
        ? rLegacyDisplayName
        : (typeof rCoreDisplayName === 'string' ? rCoreDisplayName : '');
    const rNoteText = rTw.note_tweet?.note_tweet_results?.result?.text;
    let rText = (typeof rNoteText === 'string' && rNoteText.length > 0)
        ? rNoteText
        : (typeof rLegacy.full_text === 'string' ? rLegacy.full_text : '');
    if (expandUrls) rText = expandTweetUrls(rText, collectTweetUrlMap(rTw));
    const rMedia = extractMedia(rLegacy);
    const rCard = extractCard(rTw);
    const rQuoted = extractQuotedTweet(rTw, { expandUrls });
    if (!rText && !rMedia.has_media && !rCard && !rQuoted) return null;
    const out = {
        id: rId,
        author: rScreenName,
        name: rDisplayName,
        text: rText,
        likes: rLegacy.favorite_count || 0,
        retweets: rLegacy.retweet_count || 0,
        replies: rLegacy.reply_count || 0,
        views: Number(rTw.views?.count) || 0,
        created_at: typeof rLegacy.created_at === 'string' ? rLegacy.created_at : '',
        url: `https://x.com/${rScreenName}/status/${rId}`,
        has_media: rMedia.has_media,
        media_urls: rMedia.media_urls,
        media_posters: rMedia.media_posters,
        media_durations: rMedia.media_durations,
    };
    if (rCard) out.card = rCard;
    if (rQuoted) out.quoted_tweet = rQuoted;
    return out;
}

/**
 * Translate a non-200 Twitter API response into a message that distinguishes
 * the actual HTTP failure mode, so callers (scripts / scrapers / pipelines)
 * can choose retry / cooldown / re-auth / drop without misreading "queryId
 * expired" as the universal cause.
 *
 * @param {string} operation - GraphQL operationName or REST endpoint label
 *                             (e.g. 'SearchTimeline', 'TweetDetail',
 *                             'device_follow'); used in the error prefix.
 * @param {number|string} status - HTTP status code from page.evaluate fetch
 *                                 (e.g. r.status); coerced to Number.
 * @param {string} [extraHint] - Optional adapter-specific hint appended after
 *                               the generic explanation (e.g. "list may be
 *                               private", "folder may not exist").
 * @returns {string} Message intended for `new CommandExecutionError(...)`.
 */
export function describeTwitterApiError(operation, status, extraHint) {
    const code = Number(status);
    const prefix = `HTTP ${status}: ${operation} fetch failed`;
    let suffix;
    if (code === 429) {
        suffix = 'rate-limited by Twitter (session quota); retry after cooldown (typically 15-30 min)';
    } else if (code === 401) {
        suffix = 'auth failed (cookie expired or invalidated); re-login required';
    } else if (code === 403) {
        suffix = 'forbidden (cookie lacks scope, or resource is private)';
    } else if (code === 404) {
        suffix = 'resource not found (deleted, suspended, or private)';
    } else if (code >= 500 && code < 600) {
        suffix = 'Twitter server error; retry later';
    } else {
        suffix = 'possibly queryId expired, schema change, or transient';
    }
    if (extraHint) suffix = `${suffix} (${extraHint})`;
    return `${prefix} — ${suffix}`;
}

export const __test__ = {
    sanitizeQueryId,
    buildUserByScreenNameQueryUrl,
    normalizeTwitterOperationFlags,
    sanitizeTwitterOperationMetadata,
    unwrapBrowserResult,
    normalizeTwitterGraphqlPayload,
    normalizeTwitterScreenName,
    extractMedia,
    extractAuthorAvatar,
    extractCard,
    extractQuotedTweet,
    extractRetweetedTweet,
    collectTweetUrlMap,
    expandTweetUrls,
    parseTweetUrl,
    buildTwitterArticleScopeSource,
    looksLikePrivateTwitterTimeline,
    parseOperationFromBundleText,
    describeTwitterApiError,
};
