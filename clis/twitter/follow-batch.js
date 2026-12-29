import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { unwrapBrowserResult } from './shared.js';

const USERNAME_RE = /^[A-Za-z0-9_]{1,15}$/;
const DEFAULT_DELAY_MS = 3000;
const MAX_DELAY_MS = 60000;

export function parseBatchUsernames(input) {
    const raw = String(input || '').trim();
    if (!raw) {
        throw new ArgumentError('At least one Twitter/X username is required');
    }

    const usernames = [];
    const seen = new Set();
    for (const part of raw.split(',')) {
        const username = part.trim().replace(/^@+/, '');
        if (!username) continue;
        if (!USERNAME_RE.test(username)) {
            throw new ArgumentError(`Invalid Twitter/X username: ${JSON.stringify(part.trim())}`);
        }
        const key = username.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        usernames.push(username);
    }

    if (!usernames.length) {
        throw new ArgumentError('At least one Twitter/X username is required');
    }
    return usernames;
}

function buildFollowDomHelpers(username) {
    return `
        const targetUser = ${JSON.stringify(username)};
        const targetLower = targetUser.toLowerCase();

        const flushHydration = () => {
            try {
                if (document.visibilityState === 'hidden' && !window.__opencliRafShimmed) {
                    window.__opencliRafShimmed = true;
                    window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
                }
                if (typeof window.$RV === 'function' && Array.isArray(window.$RB) && window.$RB.length) window.$RV(window.$RB);
                if (typeof document._reactRetry === 'function') document._reactRetry();
            } catch {}
        };

        const usable = (el) => Boolean(el) && el.isConnected
            && !el.closest('[hidden],[inert],[aria-hidden="true"],:disabled,[aria-disabled="true"]')
            && (el.checkVisibility?.({ visibilityProperty: true }) ?? true);

        const inProfileHeader = (el) => !el.closest('article, aside, nav, [role="tablist"]');

        const isHydrated = (el) => {
            const bodyHasReact = Object.getOwnPropertyNames(document.body).some(k => k.startsWith('__react'));
            if (!bodyHasReact) return true;
            return Object.getOwnPropertyNames(el).some(k => k.startsWith('__react'));
        };

        const isFollowedState = (btn) => {
            const tid = (btn.dataset?.testid || '').toLowerCase();
            if (tid.endsWith('-unfollow') || tid.endsWith('-cancel')) return true;
            const label = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
            const text = (btn.textContent || '').trim().toLowerCase();
            const pressed = btn.getAttribute('aria-pressed');
            if (pressed === 'true' && (
                label.includes('@' + targetLower) ||
                label.includes('follow') ||
                text === 'following' ||
                text === 'pending' ||
                text === 'requested'
            )) {
                return true;
            }
            if (
                label.startsWith('following @' + targetLower) ||
                label.startsWith('unfollow @' + targetLower) ||
                label.startsWith('pending @' + targetLower) ||
                label.startsWith('requested @' + targetLower) ||
                label.startsWith('cancel follow request') ||
                label === 'following' ||
                label === 'unfollow' ||
                label === 'pending' ||
                label === 'requested'
            ) {
                return true;
            }
            if ((btn.closest('[data-testid="placementTracking"]') || btn.closest('main')) &&
                (text === 'following' || text === 'pending' || text === 'requested')) {
                return true;
            }
            return false;
        };

        const findUnfollowBtn = () => {
            const scoped = document.querySelector('[data-testid="placementTracking"] [data-testid$="-unfollow"], [data-testid="placementTracking"] [data-testid$="-cancel"]');
            if (usable(scoped)) return scoped;
            const byTestId = Array.from(document.querySelectorAll('[data-testid$="-unfollow"], [data-testid$="-cancel"]'))
                .find(el => usable(el) && inProfileHeader(el));
            if (byTestId) return byTestId;
            for (const btn of document.querySelectorAll('button, [role="button"]')) {
                if (!usable(btn) || !inProfileHeader(btn)) continue;
                if (isFollowedState(btn)) return btn;
            }
            return null;
        };

        const findFollowBtn = () => {
            const scoped = document.querySelector('[data-testid="placementTracking"] [data-testid$="-follow"]');
            if (usable(scoped) && isHydrated(scoped)) return scoped;
            for (const btn of document.querySelectorAll('button[aria-label], [role="button"][aria-label]')) {
                if (!usable(btn) || !inProfileHeader(btn) || !isHydrated(btn)) continue;
                if (btn.getAttribute('aria-pressed') === 'true') continue;
                const label = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
                if (label === 'follow @' + targetLower) return btn;
            }
            const byTestId = Array.from(document.querySelectorAll('[data-testid$="-follow"]'))
                .find(el => usable(el) && inProfileHeader(el) && isHydrated(el));
            if (byTestId) return byTestId;
            const byText = Array.from(document.querySelectorAll('main button, main [role="button"]'))
                .filter(btn => usable(btn) && inProfileHeader(btn) && isHydrated(btn)
                    && btn.getAttribute('aria-pressed') !== 'true'
                    && (btn.textContent || '').trim().toLowerCase() === 'follow');
            if (byText.length === 1) return byText[0];
            return null;
        };
    `;
}

async function readFollowState(page, username) {
    return unwrapBrowserResult(await page.evaluate(`(async () => {
        ${buildFollowDomHelpers(username)}
        try {
            for (let attempts = 0; attempts < 30; attempts++) {
                flushHydration();
                if (window.location.pathname.includes('/i/flow/login')) {
                    return { ok: false, message: 'X redirected to login. Please sign in to x.com in Chrome first.' };
                }
                if (findUnfollowBtn()) {
                    return { ok: true, status: 'noop', message: 'Already following @' + targetUser + '.' };
                }
                if (findFollowBtn()) {
                    return { ok: false, followButtonVisible: true };
                }
                await new Promise(r => setTimeout(r, 500));
            }
            return { ok: false, followButtonVisible: false };
        } catch (e) {
            return { ok: false, message: e.toString() };
        }
    })()`));
}

async function clickFollowAndVerify(page, username) {
    return unwrapBrowserResult(await page.evaluate(`(async () => {
        ${buildFollowDomHelpers(username)}
        try {
            flushHydration();
            const followBtn = findFollowBtn();
            if (!followBtn) {
                if (findUnfollowBtn()) {
                    return { ok: true, status: 'noop', message: 'Already following @' + targetUser + '.' };
                }
                return { ok: false, retryAfterRefresh: true, message: 'Could not find Follow button after loading profile.' };
            }

            followBtn.click();
            for (let attempts = 0; attempts < 16; attempts++) {
                await new Promise(r => setTimeout(r, 500));
                flushHydration();
                if (findUnfollowBtn() || (followBtn.isConnected && isFollowedState(followBtn))) {
                    return { ok: true, status: 'success', message: 'Successfully followed @' + targetUser + '.' };
                }
            }

            return { ok: false, retryAfterRefresh: true, message: 'Follow action initiated but UI did not update.' };
        } catch (e) {
            return { ok: false, message: e.toString() };
        }
    })()`));
}

export async function followOne(page, username) {
    await page.goto(`https://x.com/${username}`);

    let result = await readFollowState(page, username);
    if (!result.ok && result.followButtonVisible) {
        result = await clickFollowAndVerify(page, username);
    }
    if (!result.ok && result.retryAfterRefresh) {
        await page.goto(`https://x.com/${username}`);
        const refreshed = await readFollowState(page, username);
        if (refreshed.ok) {
            result = { ...refreshed, status: 'success', message: `Successfully followed @${username}.` };
        }
    }
    if (!result.ok && !result.message) {
        result = { ...result, message: 'Could not find Follow button. Are you logged in?' };
    }

    if (result.ok) {
        await page.wait(1);
    }

    return {
        username,
        status: result.ok ? result.status : 'failed',
        message: result.message,
    };
}

export function parseDelayMs(input) {
    if (input === undefined || input === null || input === '') {
        return DEFAULT_DELAY_MS;
    }
    const value = Number(input);
    if (!Number.isInteger(value) || value < 0 || value > MAX_DELAY_MS) {
        throw new ArgumentError(`delay-ms must be an integer between 0 and ${MAX_DELAY_MS}`);
    }
    return value;
}

cli({
    site: 'twitter',
    name: 'follow-batch',
    access: 'write',
    description: 'Follow multiple Twitter/X users from a comma-separated username list',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'usernames', type: 'string', positional: true, required: true, help: 'Comma-separated Twitter/X screen names, with or without @' },
        { name: 'delay-ms', type: 'int', default: DEFAULT_DELAY_MS, help: 'Delay between follow attempts in milliseconds' },
    ],
    columns: ['username', 'status', 'message'],
    func: async (page, kwargs) => {
        if (!page) {
            throw new CommandExecutionError('Browser session required for twitter follow-batch');
        }

        const usernames = parseBatchUsernames(kwargs.usernames);
        const delayMs = parseDelayMs(kwargs['delay-ms']);
        const cookies = await page.getCookies({ url: 'https://x.com' });
        const ct0 = cookies.find((cookie) => cookie.name === 'ct0')?.value || null;
        if (!ct0) {
            throw new AuthRequiredError('x.com', 'Not logged into x.com (no ct0 cookie)');
        }

        const rows = [];
        for (const [index, username] of usernames.entries()) {
            if (index > 0 && delayMs > 0) {
                await page.wait(delayMs / 1000);
            }
            rows.push(await followOne(page, username));
        }
        return rows;
    },
});
