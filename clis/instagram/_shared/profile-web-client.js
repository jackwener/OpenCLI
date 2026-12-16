// Instagram profile lookup through the web client's own Relay GraphQL query.
//
// Instagram retired the REST reads `instagram profile` used for web sessions:
// /api/v1/users/web_profile_info/?username=... and
// /api/v1/feed/user/<username>/username/?count=1 now answer HTTP 404 with an
// HTML app shell for logged-in web sessions (#2972).
//
// The web client loads profile metadata via PolarisProfilePageContentQuery.
// Its persisted doc_id rotates, so it is not replayed. Instead, in a fresh
// document, a read-only observer is installed on XHR/fetch (and restored in
// finally), the client is routed to /<username>/ through the history API, and
// the response Instagram's own client requested is read.
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { gotoInstagramHome } from './navigation.js';

export const INSTAGRAM_PROFILE_QUERY = 'PolarisProfilePageContentQuery';

const VALID_INSTAGRAM_USERNAME = /^[A-Za-z0-9._]+$/;

export function normalizeInstagramUsername(rawUsername) {
    const username = String(rawUsername ?? '').trim().replace(/^@+/, '');
    if (!username) {
        throw new ArgumentError('Instagram username must not be empty');
    }
    if (!VALID_INSTAGRAM_USERNAME.test(username)) {
        throw new ArgumentError(
            `Invalid Instagram username "${username}": only letters, digits, dots, and underscores are allowed.`,
        );
    }
    return username;
}

/**
 * Runs in the page (embedded with `.toString()`; must stay self-contained).
 * Returns { kind: 'ok', user } or a typed failure kind; never throws.
 */
export async function captureInstagramProfileInPage(username, timeoutMs) {
    const targetLower = String(username || '').toLowerCase();
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const responses = [];
    const formOf = (body) => {
        try {
            if (typeof body === 'string') return new URLSearchParams(body);
            if (body && typeof body.get === 'function') return body;
        } catch { /* not a form body */ }
        return null;
    };
    const keep = (form, text, status) => {
        if (form && form.get('fb_api_req_friendly_name') === 'PolarisProfilePageContentQuery') {
            responses.push({
                variables: form.get('variables') || '',
                text: String(text || ''),
                status: typeof status === 'number' ? status : 0,
            });
        }
    };
    const proto = window.XMLHttpRequest.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    const originalFetch = window.fetch;
    proto.open = function (method, url) {
        this.__opencliUrl = String(url);
        return originalOpen.apply(this, arguments);
    };
    proto.send = function (body) {
        const form = /graphql/.test(this.__opencliUrl || '') ? formOf(body) : null;
        if (form) {
            this.addEventListener('load', () => {
                let text = '';
                try { text = String(this.responseText || ''); } catch { /* non-text responseType */ }
                keep(form, text, this.status);
            });
        }
        return originalSend.apply(this, arguments);
    };
    if (typeof originalFetch === 'function') {
        window.fetch = async function (input, init) {
            const url = typeof input === 'string'
                ? input
                : (input && typeof input.url === 'string' ? input.url : '');
            const response = await originalFetch.apply(this, arguments);
            const form = /graphql/.test(url) ? formOf(init && init.body) : null;
            if (form) {
                response.clone().text().then((text) => keep(form, text, response.status), () => {});
            }
            return response;
        };
    }
    const parsePayloads = (text) => {
        const trimmed = String(text || '').trim();
        if (!trimmed) return [];
        const candidates = [trimmed, ...trimmed.split('\n').map((line) => line.trim()).filter(Boolean)];
        const out = [];
        const seen = new Set();
        for (const chunk of candidates) {
            if (seen.has(chunk)) continue;
            seen.add(chunk);
            try {
                const parsed = JSON.parse(chunk.replace(/^for \(;;\);/, ''));
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed);
            } catch { /* try next chunk */ }
        }
        return out;
    };
    const requestedUsernameOf = (variables) => {
        if (!variables) return null;
        try {
            const parsed = JSON.parse(variables);
            const raw = parsed && (parsed.username ?? (parsed.data && parsed.data.username));
            return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null;
        } catch {
            return null;
        }
    };
    const extractUserSlot = (data) => {
        if (!data || typeof data !== 'object') return { present: false, value: undefined };
        if (Object.prototype.hasOwnProperty.call(data, 'user')) {
            return { present: true, value: data.user };
        }
        const wrapped = data.xdt_api__v1__users__web_profile_info;
        if (wrapped && typeof wrapped === 'object' && Object.prototype.hasOwnProperty.call(wrapped, 'user')) {
            return { present: true, value: wrapped.user };
        }
        return { present: false, value: undefined };
    };
    try {
        if (!/(?:^|;\s*)ds_user_id=[^;]+/.test(document.cookie)) return { kind: 'auth' };
        const deadline = Date.now() + timeoutMs;
        history.pushState({}, '', '/' + encodeURIComponent(username) + '/');
        window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
        while (Date.now() < deadline) {
            await sleep(200);
            while (responses.length) {
                const { variables, text, status } = responses.shift();
                const requested = requestedUsernameOf(variables);
                if (requested !== null && requested !== targetLower) continue;
                if (status === 401 || status === 403) return { kind: 'auth', status };
                if (status === 429) return { kind: 'rate-limited', status };
                const payloads = parsePayloads(text);
                if (!payloads.length) {
                    if (/^\s*</.test(text)) {
                        if (/challenge_required|checkpoint|captcha|login_required|accounts\/login/i.test(text)) {
                            return { kind: 'auth', status };
                        }
                        return { kind: 'html', status };
                    }
                    if (status >= 400) return { kind: 'http-error', status };
                    return { kind: 'malformed' };
                }
                let firstError = null;
                let sawNullUser = false;
                let sawMalformedUser = false;
                for (const json of payloads) {
                    if (json.status === 'fail' || json.message === 'login_required' || json.challenge) {
                        if (json.challenge || /login_required|challenge_required|checkpoint_required/i.test(String(json.message || ''))) {
                            return { kind: 'auth', status };
                        }
                        firstError = firstError || String(json.message || 'API failure');
                    }
                    if (Array.isArray(json.errors) && json.errors.length) {
                        const error = String(json.errors[0].message || json.errors[0].summary || 'error');
                        if (/wait a few minutes|rate.?limit|too many/i.test(error)) {
                            return { kind: 'rate-limited', status, error };
                        }
                        if (/login_required|challenge_required|checkpoint_required|not logged in/i.test(error)) {
                            return { kind: 'auth', status, error };
                        }
                        firstError = firstError || error;
                    }
                    const slot = extractUserSlot(json.data);
                    if (!slot.present) continue;
                    if (slot.value === null) {
                        sawNullUser = true;
                        continue;
                    }
                    if (typeof slot.value !== 'object' || Array.isArray(slot.value)) {
                        sawMalformedUser = true;
                        continue;
                    }
                    const returnedName = typeof slot.value.username === 'string' ? slot.value.username.trim() : '';
                    if (!returnedName) {
                        sawMalformedUser = true;
                        continue;
                    }
                    if (returnedName.toLowerCase() !== targetLower) {
                        // Response belongs to another profile (e.g. pre-navigation tab); keep waiting.
                        sawNullUser = false;
                        sawMalformedUser = false;
                        continue;
                    }
                    return { kind: 'ok', user: slot.value };
                }
                if (firstError) return { kind: 'graphql-error', status, error: firstError };
                if (status >= 400) return { kind: 'http-error', status };
                if (sawMalformedUser) return { kind: 'malformed' };
                if (sawNullUser) return { kind: 'not-found' };
            }
        }
        return { kind: 'timeout', error: '' };
    } catch (error) {
        return { kind: 'exception', detail: String((error && error.message) || error) };
    } finally {
        proto.open = originalOpen;
        proto.send = originalSend;
        window.fetch = originalFetch;
    }
}

/** Read a user's profile through the Instagram web client's own Relay query. */
export async function fetchInstagramProfile(page, rawUsername, { timeoutMs = 20000 } = {}) {
    const username = normalizeInstagramUsername(rawUsername);
    await gotoInstagramHome(page, true);
    const script = `(${captureInstagramProfileInPage.toString()})(${JSON.stringify(username)}, ${Number(timeoutMs)})`;
    let result;
    try {
        result = await page.evaluate(script);
    } catch {
        throw new CommandExecutionError(
            'Instagram page request failed (network or browser context)',
            'Check the Instagram page and retry after any temporary restriction clears.',
        );
    }
    switch (result?.kind) {
        case 'ok':
            return result.user;
        case 'not-found':
            throw new CommandExecutionError(`User not found: ${username}`);
        case 'auth':
            throw new AuthRequiredError(
                'www.instagram.com',
                result.error
                    ? `Instagram profile rejected session: ${result.error}`
                    : result.status
                        ? `Instagram profile rejected session (HTTP ${result.status}); re-login to instagram.com and retry.`
                        : 'Not logged in to Instagram (no ds_user_id cookie in this browser session)',
            );
        case 'rate-limited':
            throw new CliError(
                'RATE_LIMITED',
                result.error
                    ? `Instagram rate-limited profile lookup: ${result.error}`
                    : `Instagram rate-limited profile lookup (HTTP ${result.status || 429})`,
                'Wait before retrying; no automatic retry was attempted.',
            );
        case 'graphql-error':
            throw new CommandExecutionError(
                `Instagram profile returned an error: ${result.error}`,
                'Wait before retrying; no automatic retry was attempted.',
            );
        case 'html':
            throw new CommandExecutionError(
                `Instagram profile returned HTML instead of JSON (HTTP ${result.status || 200})`,
                'Check the Instagram page and retry after any temporary restriction clears.',
            );
        case 'http-error':
            throw new CommandExecutionError(
                `Instagram profile failed with HTTP ${result.status}`,
                'Check the Instagram page and retry after any temporary restriction clears.',
            );
        case 'malformed':
            throw new CommandExecutionError(`Instagram profile returned malformed user payload for: ${username}`);
        case 'timeout':
            throw new TimeoutError(
                `Instagram ${INSTAGRAM_PROFILE_QUERY} for "${username}"`,
                Math.round(timeoutMs / 1000),
                result.error
                    ? `Instagram reported: ${result.error}. Wait before retrying; no automatic retry was attempted.`
                    : 'Instagram may be rate limiting this session. Wait before retrying; no automatic retry was attempted.',
            );
        case 'exception':
            throw new CommandExecutionError(`Instagram profile failed: ${result.detail}`);
        default:
            throw new CommandExecutionError('Instagram returned an invalid profile result');
    }
}

function readCount(primary, legacyEdge) {
    if (typeof primary === 'number' && Number.isFinite(primary)) return primary;
    if (typeof legacyEdge?.count === 'number' && Number.isFinite(legacyEdge.count)) return legacyEdge.count;
    return 0;
}

function profilePicUrl(user) {
    const candidates = [
        user?.profile_pic_url_hd,
        user?.hd_profile_pic_url_info?.url,
        user?.profile_pic_url,
    ];
    return candidates.find((v) => typeof v === 'string' && v.startsWith('https://')) || '';
}

export function mapInstagramProfileRow(user, expectedUsername = '') {
    if (!user || typeof user !== 'object' || typeof user.username !== 'string' || !user.username.trim()) {
        throw new CommandExecutionError(
            `Instagram profile returned malformed user payload for: ${expectedUsername || 'unknown'}`,
        );
    }
    return {
        username: user.username,
        name: typeof user.full_name === 'string' ? user.full_name : '',
        bio: (typeof user.biography === 'string' ? user.biography : '').replace(/\r?\n/g, ' ').substring(0, 120),
        followers: readCount(user.follower_count, user.edge_followed_by),
        following: readCount(user.following_count, user.edge_follow),
        posts: readCount(user.media_count, user.edge_owner_to_timeline_media),
        verified: user.is_verified ? 'Yes' : 'No',
        // Signed CDN URL: expires after a while, so download it rather than hotlink it.
        avatar_url: profilePicUrl(user),
    };
}
