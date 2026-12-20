// Runs in the logged-in page. Read the preloaded story query as text without
// navigating to the player or executing any scripts from the response.
export async function readInstagramStoriesInPage({ username, storyId, canonicalUrl }, pickMedia) {
    const failure = (error, errorCode = 'COMMAND_EXEC') => ({ ok: false, errorCode, error });
    const auth = () => failure('Log in to Instagram and complete any verification prompts', 'AUTH_REQUIRED');

    const origin = 'https://www.instagram.com';
    if (window.location.origin !== origin) return failure('Instagram did not open the requested site');
    const login = url => /^\/(?:accounts\/login|challenge|checkpoint)(?:\/|$)/.test(url.pathname);
    if (login(window.location)) return auth();
    let html;
    try {
        const response = await fetch(canonicalUrl, { credentials: 'same-origin' });
        const landed = new URL(response.url);
        if (landed.origin !== origin) return failure('Instagram redirected to another site');
        if (response.status === 401 || response.status === 403 || login(landed)) return auth();
        if (response.status === 429) return failure('Instagram rate limit triggered', 'RATE_LIMITED');
        if (!response.ok) return failure('Instagram story request failed: HTTP ' + response.status);
        const path = landed.pathname.toLowerCase();
        if (path !== new URL(canonicalUrl).pathname && path !== '/stories/' + username + '/') {
            return failure('Instagram did not return the requested story page');
        }
        html = await response.text();
    } catch {
        return failure('Instagram story request failed');
    }

    // The standalone story query can preload several accounts. Only inspect
    // its direct and connection results, never arbitrary nested "items".
    const field = 'xdt_api__v1__feed__reels_media';
    const connection = field + '__connection';
    let reels;
    let queryFailed = false;
    function collect(data) {
        const list = data?.[field]?.reels_media;
        const edges = data?.[connection]?.edges;
        if (Array.isArray(list)) {
            (reels ??= []).push(...list);
        }
        if (Array.isArray(edges)) {
            (reels ??= []).push(...edges.map(edge => edge?.node));
        }
    }
    for (const [, body] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        if (!body.includes(field)) continue;
        try {
            JSON.parse(body, (key, value, context) => {
                // Instagram can encode 64-bit media IDs as JSON numbers.
                if ((key === 'pk' || key === 'id') && typeof value === 'number') {
                    return context?.source ?? (Number.isSafeInteger(value) ? String(value) : null);
                }
                if (value?.data?.[field] !== undefined || value?.data?.[connection] !== undefined) {
                    if (value.errors?.length) queryFailed = true;
                    else collect(value.data);
                }
                return value;
            });
        } catch {
            // Script tags may contain executable JS as well as JSON data.
        }
    }
    if (queryFailed && !reels?.length) return failure('Instagram returned an error while loading stories');

    if (!reels) return failure('The story page did not include visible media metadata');
    const empty = () => failure(storyId ? 'The requested story is unavailable' : 'No visible stories for ' + username, 'EMPTY_RESULT');
    if (!reels.length) return empty();
    const matching = reels.filter(entry => String(entry?.user?.username ?? '').toLowerCase() === username);
    if (matching.length !== 1) return failure('Could not identify a unique story collection for this account');
    const [reel] = matching;
    if (!Array.isArray(reel.items)) return failure('Instagram returned malformed story items');

    const items = [];
    const ids = new Set();
    for (const node of reel.items) {
        const composite = typeof node?.id === 'string' ? /^([1-9]\d*)(?:_(\d+))?$/.exec(node.id) : null;
        const id = node?.pk ?? composite?.[1];
        if (node?.pk && composite && node.pk !== composite[1]) return failure('Instagram returned conflicting story IDs');
        if (storyId && id !== storyId) continue;
        if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id) || ids.has(id)) return failure('Invalid or duplicate story ID');
        ids.add(id);
        if (composite?.[2] && reel.user.pk && composite[2] !== String(reel.user.pk)) return failure('Story owner mismatch');
        if ((node?.user?.username && String(node.user.username).toLowerCase() !== username) ||
            (node?.user?.pk && reel.user.pk && String(node.user.pk) !== String(reel.user.pk))) {
            return failure('Instagram returned a story from a different account');
        }
        const picked = pickMedia(node, items.length);
        if (!picked.ok) return failure(picked.error);
        items.push({ ...picked.item, storyId: id });
    }
    return items.length ? { ok: true, items } : empty();
}
