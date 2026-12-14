// Runs in the logged-in page. Read the preloaded story query as text without
// navigating to the player or executing any scripts from the response.
export async function readInstagramStoriesInPage({ username, storyId, canonicalUrl }, pickMedia) {
    const failure = (error, errorCode = 'COMMAND_EXEC') => ({ ok: false, errorCode, error });
    const auth = () => failure('Log in to Instagram and complete any verification prompts', 'AUTH_REQUIRED');

    let html;
    try {
        const response = await fetch(canonicalUrl, { credentials: 'same-origin' });
        if (response.status === 401 || response.status === 403 ||
            /^https:\/\/www\.instagram\.com\/(?:accounts\/login|challenge|checkpoint)\//.test(response.url)) return auth();
        if (response.status === 429) return failure('Instagram rate limit triggered', 'RATE_LIMITED');
        if (!response.ok) return failure('Instagram story request failed: HTTP ' + response.status);
        html = await response.text();
    } catch {
        return failure('Instagram story request failed');
    }

    // The standalone story query can preload several accounts. Only inspect
    // its direct and connection results, never arbitrary nested "items".
    const field = 'xdt_api__v1__feed__reels_media';
    const connection = field + '__connection';
    const ownerIds = new Set();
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
        if (!body.includes(field) && !body.includes('"user_id"')) continue;
        try {
            JSON.parse(body, (key, value, context) => {
                // Instagram can encode 64-bit media IDs as JSON numbers.
                if ((key === 'pk' || key === 'id' || key === 'user_id') && typeof value === 'number') {
                    return context?.source ?? (Number.isSafeInteger(value) ? String(value) : null);
                }
                if (key === 'props' && value?.user_id && 'preload' in value) {
                    ownerIds.add(value.user_id);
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

    // Some routes only preload the owner ID. Use the web client's current
    // Relay operation and session, since persisted query IDs rotate.
    if (!reels && ownerIds.size === 1) {
        const [ownerId] = ownerIds;
        if (typeof ownerId !== 'string' || !/^\d+$/.test(ownerId)) return failure('Invalid Instagram story owner ID');
        try {
            const query = window.require('PolarisStoriesV3ReelPageStandaloneQuery.graphql');
            const environment = window.require('PolarisRelayEnvironment');
            const { createOperationDescriptor } = window.require('relay-runtime');
            const operation = createOperationDescriptor(query, {
                reel_ids_arr: [ownerId], media_id: storyId ?? null, is_highlight: false,
            });
            const result = await environment.execute({ operation }).toPromise();
            if (result?.errors?.length) return failure('Instagram returned an error while loading stories');
            collect(result?.data);
        } catch (error) {
            const message = String(error?.message || '');
            if (/login_required|challenge_required|checkpoint_required|\b(401|403)\b/i.test(message)) return auth();
            if (/rate.limit|wait a few minutes|\b429\b/i.test(message)) return failure('Instagram rate limit triggered', 'RATE_LIMITED');
            return failure('Instagram could not load the story query');
        }
    }
    if (!reels) return failure('Instagram did not return recognizable story metadata');
    const empty = () => failure(storyId ? 'The requested story is unavailable' : 'No visible stories for ' + username, 'EMPTY_RESULT');
    if (!reels.length) return empty();
    const reel = reels.find(entry => String(entry?.user?.username ?? '').toLowerCase() === username);
    if (!reel) return failure('Instagram did not return stories for the requested account');
    if (!Array.isArray(reel.items)) return failure('Instagram returned malformed story items');

    const items = [];
    for (const node of reel.items) {
        // Relay may already have rounded a numeric pk. The composite id keeps the exact digits.
        let id = node?.pk;
        if (typeof id !== 'string' && typeof node?.id === 'string') id = node.id.split('_')[0];
        if (Number.isSafeInteger(id)) id = String(id);
        if (storyId && id !== storyId) continue;
        if ((node?.user?.username && String(node.user.username).toLowerCase() !== username) ||
            (node?.user?.pk && reel.user.pk && String(node.user.pk) !== String(reel.user.pk))) {
            return failure('Instagram returned a story from a different account');
        }
        const picked = pickMedia(node, items.length);
        if (!picked.ok) return failure(picked.error);
        items.push({ ...picked.item, storyId: id });
        if (storyId) break;
    }
    return items.length ? { ok: true, items } : empty();
}
