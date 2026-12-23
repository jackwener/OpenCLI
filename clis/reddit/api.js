// Shared Reddit JSON fetch path. Every read command fetches Reddit's `.json`
// endpoints from inside the logged-in page, and Reddit answers those requests
// with several different non-JSON pages that must not be confused:
//   - its "You've been blocked by network security" page (HTTP 403, HTML),
//     which is applied per endpoint and network and is not fixed by logging in
//     again (#2720, #2771);
//   - a rate-limit response (HTTP 429);
//   - other HTML (login / challenge pages).
// `redditFetchJson` runs in the page (embed it with `.toString()`; it must stay
// self-contained) and returns `{ ok: true, data }` or `{ ok: false, failure }`.
// `throwRedditFetchFailure` turns a failure into a typed error on the Node side.
// The post-media helpers below are shared by the listing commands.
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError, EXIT_CODES } from '@jackwener/opencli/errors';
import { pageReadError } from '../_shared/browser-errors.js';
import { throwIfLoginWall } from '@jackwener/opencli/utils';

export async function redditFetchJson(path, init) {
    const response = await fetch(path, { credentials: 'include', ...(init || {}) });
    const contentType = (response.headers && response.headers.get('content-type')) || '';
    const text = await response.text();
    const status = response.status;
    const url = response.url || path;
    const trimmed = text.replace(/^\s+/, '');
    const isHtml = /text\/html/i.test(contentType) || trimmed.startsWith('<');
    if (status === 429) return { ok: false, failure: { reason: 'rate-limited', status, url } };
    if (isHtml && /blocked by network security/i.test(text)) {
        return { ok: false, failure: { reason: 'blocked', status, url } };
    }
    if (isHtml) {
        return { ok: false, failure: { reason: 'html', status, url, contentType, bodyPreview: '' } };
    }
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        if (!response.ok) return { ok: false, failure: { reason: 'http', status, url } };
        return { ok: false, failure: { reason: 'malformed', status, url } };
    }
    if (!response.ok) {
        return { ok: false, failure: { reason: 'http', status, url } };
    }
    return { ok: true, data };
}

export const REDDIT_SECURITY_BLOCK_HINT = 'Reddit\'s network-security filter rejected this request. This is not an expired login: '
    + 'if `opencli reddit whoami` works, logging in again will not help. Reddit applies the block per endpoint and network; '
    + 'wait and retry later, or retry from a different network. The request was not retried.';

/** Throw the typed error for a `redditFetchJson` failure. `label` names the
 * operation in the message. Omit request parameters and raw failures. */
export function throwRedditFetchFailure(failure, label) {
    const where = String(label || 'Reddit request').split(/[?#]/, 1)[0];
    const status = failure?.status;
    switch (failure?.reason) {
        case 'blocked':
            throw new CliError(
                'SECURITY_BLOCK',
                `Reddit blocked ${where} with its "blocked by network security" page (HTTP ${status}).`,
                REDDIT_SECURITY_BLOCK_HINT,
            );
        case 'rate-limited':
            throw new CliError(
                'RATE_LIMITED',
                `Reddit rate limited ${where} (HTTP 429).`,
                'Wait before making another request; the request was not retried.',
                EXIT_CODES.TEMPFAIL,
            );
        case 'html':
            throwIfLoginWall({
                __loginWall: true,
                status,
                url: where,
                contentType: failure.contentType || '',
                bodyPreview: '',
            }, { url: where });
            break;
        case 'http': {
            const detail = `Reddit ${where} returned HTTP ${status}`;
            if (status === 401 || status === 403) throw new AuthRequiredError('reddit.com', detail);
            if (status === 404) throw new EmptyResultError(where, `${detail}.`);
            throw new CommandExecutionError(`${detail}.`);
        }
        case 'malformed':
            throw new CommandExecutionError(`Reddit ${where} returned invalid JSON.`, 'Check whether Reddit is available.');
        case 'exception':
            throw new CommandExecutionError(`Reddit request ${where} failed.`, 'Check the browser connection.');
    }
    throw new CommandExecutionError(`Unexpected Reddit fetch failure for ${where}.`);
}

export function unwrapEvaluateResult(payload) {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)
        && 'session' in payload && 'data' in payload) {
        return payload.data;
    }
    return payload;
}

/** Fetch one Reddit JSON endpoint from the current page and return its body,
 * or throw the typed error for the failure. */
export async function fetchRedditJson(page, path, label = path.split('?')[0]) {
    const result = unwrapEvaluateResult(await page.evaluate(`(async () => {
      const redditFetchJson = ${redditFetchJson.toString()};
      try {
        return await redditFetchJson(${JSON.stringify(path)});
      } catch {
        return { ok: false, failure: { reason: 'exception' } };
      }
    })()`).catch(error => {
        throw pageReadError(error, 'Reddit listing unavailable.', 'Check the browser connection.');
    }));
    if (!result || result.ok !== true) throwRedditFetchFailure(result?.failure, label);
    return result.data;
}

/** Fetch a Reddit Listing endpoint and return `data.children`. */
export async function fetchRedditListing(page, path, label = path.split('?')[0]) {
    const payload = await fetchRedditJson(page, path, label);
    const children = payload?.data?.children;
    if (!Array.isArray(children)) {
        throw new CommandExecutionError(`Reddit ${label} returned a malformed listing (missing data.children).`);
    }
    if (children.some(child => !child?.data || typeof child.data !== 'object' || Array.isArray(child.data))) {
        throw new CommandExecutionError(`Reddit ${label} returned a listing row without data.`);
    }
    return children;
}

// A ranked feed has a single page and an explicit identity. Personal and
// community listings can legitimately be empty, so keep that policy local.
export async function fetchRankedFeed(page, name, path, limit) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new ArgumentError(`Reddit ${name} limit must be an integer from 1 to 100.`);
    }
    await page.goto('https://www.reddit.com');
    const children = await fetchRedditListing(page, `${path}?limit=${limit}&raw_json=1`, path);
    if (!children.length) {
        const hint = path === '/hot.json'
            ? 'Your frontpage was empty. Choose a feed explicitly with --subreddit <name> or run opencli reddit popular.'
            : 'Reddit returned no posts for this feed. Check the selected feed or try again later.';
        throw new EmptyResultError(`reddit ${name}`, hint);
    }
    return children.slice(0, limit).map(rankedPost);
}

// Search cards and ranked feeds must identify the same post by ID and URL.
export function rankedPost(child) {
    const item = child?.data;
    const id = item?.id;
    if ((child?.kind != null && child.kind !== 't3') || typeof id !== 'string' || !/^[a-z0-9]+$/.test(id)
        || (item.name != null && item.name !== 't3_' + id) || typeof item.title !== 'string' || !item.title.trim()) {
        throw new CommandExecutionError('Invalid Reddit post identity or title.', 'Check the listing format.');
    }
    const link = item.permalink ?? '/comments/' + id;
    const path = typeof link === 'string' && link.split(/[?#]/, 1)[0];
    const match = path && /^\/(?:(?:r|user)\/[^/]+\/)?comments\/([a-z0-9]+)(?:\/|$)/.exec(path);
    if (!match || match[1] !== id || /[\\\s]/.test(path) || new URL(path, 'https://www.reddit.com').pathname !== path) {
        throw new CommandExecutionError('Reddit post link does not match its identity.', 'Check the listing format.');
    }
    return {
        id, title: item.title, subreddit: item.subreddit_name_prefixed || '', author: item.author || '',
        score: Number.isSafeInteger(item.score) ? item.score : null,
        comments: Number.isSafeInteger(item.num_comments) && item.num_comments >= 0 ? item.num_comments : null,
        url: 'https://www.reddit.com' + path,
        created_utc: Number.isFinite(item.created_utc) && item.created_utc > 0 ? item.created_utc : null,
        selftext: item.selftext || '',
        ...extractRedditMedia(item),
    };
}

export function decodeRedditHtml(value) {
    if (typeof value !== 'string' || !value) return '';
    return value
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;/gi, "'")
        .replace(/&#39;/g, "'");
}

export function extractRedditMedia(d) {
    const galleryUrls = [];
    const items = d?.gallery_data?.items;
    const meta = d?.media_metadata;
    if (Array.isArray(items) && meta && typeof meta === 'object') {
        for (const item of items) {
            const url = meta[item?.media_id]?.s?.u;
            if (typeof url === 'string' && url) galleryUrls.push(decodeRedditHtml(url));
        }
    }
    return {
        post_hint: typeof d?.post_hint === 'string' ? d.post_hint : '',
        url_overridden_by_dest: decodeRedditHtml(d?.url_overridden_by_dest || ''),
        preview_image_url: decodeRedditHtml(d?.preview?.images?.[0]?.source?.url || ''),
        gallery_urls: galleryUrls,
    };
}
