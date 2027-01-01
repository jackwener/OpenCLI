import { ArgumentError, AuthRequiredError, EmptyResultError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { HIDDEN_WINDOW_HINT, instructionType, timelineEntry, timelineInstructions } from './web-timeline.js';
import { looksLikePrivateTwitterTimeline, normalizeTwitterGraphqlPayload, normalizeTwitterScreenName, readCapturedResponse, resolveLoggedInTwitterUser, twitterApiError, unwrapBrowserResult } from './shared.js';

const MAX_PAGINATION_PAGES = 100;
const CAPTURE_TIMEOUT_SECONDS = 10;
// The Verified Followers tab returns the same timeline shape as the Followers
// tab, limited to followers with a blue check. Each tab lists its operation in
// the previous web client and in the 2026 one.
const FOLLOWERS_TIMELINE = { tab: 'followers', label: 'followers', operations: ['Followers', 'followersQuery'] };
const VERIFIED_FOLLOWERS_TIMELINE = { tab: 'verified_followers', label: 'verified followers', operations: ['BlueVerifiedFollowers', 'verifiedFollowersQuery'] };

function extractFollower(result) {
    if (!result || result.__typename !== 'User')
        return null;
    const core = result.core || {};
    const legacy = result.legacy || {};
    const screenName = core.screen_name || legacy.screen_name || '';
    if (!screenName) {
        throw new CommandExecutionError('Malformed Twitter follower: missing screen_name');
    }
    return {
        screen_name: screenName,
        name: core.name || legacy.name || '',
        bio: result.profile_bio?.description || legacy.description || '',
        verified: Boolean(result.is_blue_verified || result.verification?.is_blue_verified || legacy.verified),
    };
}

function looksLikePrivate(data) {
    return looksLikePrivateTwitterTimeline(data)
        || looksLikePrivateTwitterTimeline({ data: { user: { result: { timeline: data?.data?.user_result_by_screen_name?.result?.followers_timeline } } } });
}

function parseFollowers(value) {
    const data = normalizeTwitterGraphqlPayload(value);
    const users = [];
    let nextCursor = null;
    let bottomTerminated = false;
    const instructions = timelineInstructions(data);
    for (const instruction of instructions || []) {
        if (instructionType(instruction) === 'TimelineTerminateTimeline' && instruction.direction === 'Bottom') {
            bottomTerminated = true;
        }
        for (const raw of instruction.entries || []) {
            const entry = timelineEntry(raw);
            if (entry.cursorType === 'Bottom' || entry.cursorType === 'ShowMore' || /^cursor-(?:bottom|showMore)-/.test(entry.id)) {
                nextCursor = entry.cursor || nextCursor;
            }
            else if (entry.id.startsWith('user-')) {
                const user = extractFollower(entry.item?.user_results?.result);
                if (user)
                    users.push(user);
            }
        }
    }
    return { data, isTimeline: Boolean(instructions) || looksLikePrivate(data), users, nextCursor: bottomTerminated ? null : nextCursor, bottomTerminated };
}

function twitterGraphqlError(payload) {
    const errors = payload?.errors;
    if (!Array.isArray(errors) || errors.length === 0)
        return null;
    const first = errors[0] || {};
    const code = first.code === undefined ? '' : ` ${first.code}`;
    const message = typeof first.message === 'string' ? `: ${first.message}` : '';
    return `Twitter Followers GraphQL error${code}${message}`;
}

function normalizeScreenName(value) {
    return normalizeTwitterScreenName(value);
}

cli({
    site: 'twitter',
    name: 'followers',
    access: 'read',
    description: 'Get accounts following a Twitter/X user (defaults to the logged-in user when no user is given)',
    domain: 'x.com',
    strategy: Strategy.INTERCEPT,
    browser: true,
    args: [
        {
            name: 'user',
            positional: true,
            type: 'string',
            required: false,
            help: 'Twitter/X handle (with or without @). Omit to fetch followers of the currently logged-in account.',
        },
        { name: 'limit', type: 'int', default: 50, help: 'Maximum number of follower rows to return (default 50). Must be a positive integer.' },
        { name: 'verified', type: 'boolean', default: false, help: 'Read the Verified Followers tab instead: only followers with X Premium or legacy verification.' },
    ],
    // The GraphQL payload also carries per-user relationship counts; use
    // `twitter profile` when a dedicated follower count is needed. `verified`
    // is true for X Premium or legacy verification.
    columns: ['screen_name', 'name', 'bio', 'verified'],
    func: async (page, kwargs) => {
        const limit = kwargs.limit;
        if (!Number.isInteger(limit) || limit <= 0) {
            throw new ArgumentError('limit must be a positive integer');
        }

        const timeline = kwargs.verified === true ? VERIFIED_FOLLOWERS_TIMELINE : FOLLOWERS_TIMELINE;
        const rawUser = String(kwargs.user ?? '').trim();
        let targetUser = normalizeScreenName(rawUser);
        if (rawUser && !targetUser) {
            throw new ArgumentError('twitter followers user must be a valid Twitter/X handle', 'Example: opencli twitter followers @elonmusk --limit 100');
        }
        await page.goto('https://x.com/home');
        await page.wait({ selector: 'main' });
        const cookies = await page.getCookies({ url: 'https://x.com' });
        const ct0 = cookies.find((cookie) => cookie.name === 'ct0')?.value || null;
        if (!ct0) {
            throw new AuthRequiredError('x.com', 'Not logged into x.com (no ct0 cookie)');
        }

        if (!targetUser) {
            targetUser = (await resolveLoggedInTwitterUser(page)).screenName;
        }
        if (!targetUser) {
            throw new ArgumentError('twitter followers user cannot be empty', 'Example: opencli twitter followers @elonmusk --limit 100');
        }

        // Network capture keeps the URL, which tells this list from similar
        // operations such as FollowersYouKnow; the fetch interceptor does not.
        if (!await page.startNetworkCapture?.(timeline.operations.map(operation => `/${operation}`).join('|'))) {
            throw new CommandExecutionError('twitter followers requires browser network capture', 'Update the OpenCLI browser extension and retry.');
        }
        const targetPath = `/${targetUser}/${timeline.tab}`;
        await page.evaluate(`() => {
            const targetPath = ${JSON.stringify(targetPath)};
            window.history.pushState({}, '', targetPath);
            window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
        }`);
        const allFollowers = [];
        const seen = new Set();
        let cursor = null;
        let lastRawResponse = null;
        let pages = 0;

        const consumeCaptured = async () => {
            const entries = await page.readNetworkCapture({ retainIncomplete: true });
            if (!Array.isArray(entries)) {
                throw new CommandExecutionError('Twitter followers network capture returned malformed entries');
            }
            for (const entry of entries) {
                const operation = String(entry?.url ?? '').split(/[?#]/)[0].split('/').pop();
                if (!timeline.operations.includes(operation) || entry.method === 'OPTIONS') continue;
                // Pending entries come back in a later read; cancelled requests have no status.
                if (!entry.captureComplete || !entry.responseStatus) continue;
                let body;
                try {
                    body = await readCapturedResponse(entry);
                }
                catch {
                    throw new CommandExecutionError(`Twitter ${operation} returned an unreadable response (HTTP ${entry.responseStatus})`);
                }
                if (body?.error) throw twitterApiError(operation, body);
                const { data, isTimeline, users, nextCursor } = parseFollowers(body);
                const graphqlError = twitterGraphqlError(data);
                if (graphqlError)
                    throw new CommandExecutionError(graphqlError);
                if (!isTimeline)
                    throw new CommandExecutionError(`Twitter ${operation} returned a response without a timeline`, 'X may have changed its response format.');
                lastRawResponse = data;
                for (const user of users) {
                    if (!seen.has(user.screen_name)) {
                        seen.add(user.screen_name);
                        allFollowers.push(user);
                    }
                }
                cursor = nextCursor;
            }
        };

        const captureTimeline = async (label, hint) => {
            lastRawResponse = null;
            for (let second = 0; second < CAPTURE_TIMEOUT_SECONDS; second += 1) {
                await page.wait(1);
                await consumeCaptured();
                if (lastRawResponse) return;
            }
            throw new TimeoutError(label, CAPTURE_TIMEOUT_SECONDS, hint);
        };

        await captureTimeline('twitter followers API capture', `No ${timeline.label} timeline was observed after opening the list. ${HIDDEN_WINDOW_HINT}`);
        const currentPath = unwrapBrowserResult(await page.evaluate('() => window.location.pathname'));
        if (typeof currentPath !== 'string' || !currentPath.toLowerCase().endsWith(`/${timeline.tab}`)) {
            throw new CommandExecutionError(`SPA navigation to Twitter ${timeline.label} failed`);
        }

        while (allFollowers.length < limit && cursor && pages < MAX_PAGINATION_PAGES) {
            const beforeCount = allFollowers.length;
            const beforeCursor = cursor;
            await page.autoScroll({ times: 1, delayMs: 500 });
            await captureTimeline('twitter followers pagination', `Twitter returned a continuation cursor after ${allFollowers.length} rows, but the next ${timeline.label} page was not observed.`);
            pages++;
            if (allFollowers.length === beforeCount && cursor === beforeCursor) {
                throw new CommandExecutionError('Twitter followers pagination repeated a cursor without returning new users');
            }
        }
        if (allFollowers.length < limit && cursor && pages >= MAX_PAGINATION_PAGES) {
            throw new CommandExecutionError(`Twitter followers pagination exceeded ${MAX_PAGINATION_PAGES} pages before cursor exhaustion`);
        }
        if (allFollowers.length === 0) {
            if (looksLikePrivate(lastRawResponse)) {
                throw new EmptyResultError('twitter followers', `No ${timeline.label} data returned for @${targetUser} (the target account may have set their followers list to private)`);
            }
            throw new EmptyResultError('twitter followers', `No ${timeline.label} found for @${targetUser}`);
        }
        return allFollowers.slice(0, limit);
    }
});

export const __test__ = {
    extractFollower,
    normalizeScreenName,
    parseFollowers,
    twitterGraphqlError,
};
