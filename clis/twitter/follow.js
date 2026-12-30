import { CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';

cli({
    site: 'twitter',
    name: 'follow',
    access: 'write',
    description: 'Follow a Twitter user',
    domain: 'x.com',
    strategy: Strategy.UI,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'username', type: 'string', positional: true, required: true, help: 'Twitter screen name (without @)' },
    ],
    columns: ['status', 'message'],
    func: async (page, kwargs) => {
        if (!page)
            throw new CommandExecutionError('Browser session required for twitter follow');
        const username = kwargs.username
            .trim()
            .replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i, '')
            .replace(/^@/, '')
            .split(/[/?#]/)[0];
        if (!username)
            throw new CommandExecutionError('Invalid Twitter username.');

        await page.goto(`https://x.com/${username}`);

        const escapedUser = JSON.stringify(username);
        const result = await page.evaluate(`(async () => {
        const targetUser = ${escapedUser};
        const targetLower = targetUser.toLowerCase();
        let writeStarted = false;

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

        try {
            let followBtn = null;
            for (let attempts = 0; attempts < 30; attempts++) {
                flushHydration();
                if (window.location.pathname.includes('/i/flow/login')) {
                    return { ok: false, message: 'X redirected to login. Please sign in to x.com in Chrome first.' };
                }

                if (findUnfollowBtn()) {
                    return { ok: true, message: 'Already following @' + targetUser + '.' };
                }

                followBtn = findFollowBtn();
                if (followBtn) break;

                await new Promise(r => setTimeout(r, 500));
            }

            if (!followBtn) {
                return { ok: false, message: 'Could not find Follow button on @' + targetUser + '. Verify the username and login session.' };
            }

            writeStarted = true;
            followBtn.click();

            // Wait up to 8s for Follow -> Following/Unfollow/Pending/Requested state transition
            for (let v = 0; v < 16; v++) {
                await new Promise(r => setTimeout(r, 500));
                flushHydration();
                if (findUnfollowBtn() || (followBtn.isConnected && isFollowedState(followBtn))) {
                    return { ok: true, message: 'Successfully followed @' + targetUser + '.' };
                }
            }

            const btns = Array.from(document.querySelectorAll('main button, main [role="button"], button[aria-label]'))
                .filter(b => usable(b) && inProfileHeader(b))
                .slice(0, 8)
                .map(b => [b.getAttribute('aria-label') || '', (b.textContent || '').trim(), b.getAttribute('aria-pressed') || '', b.dataset?.testid || ''].join('/'))
                .join(' | ');
            return { ok: false, unconfirmed: true, message: 'Follow action initiated but UI did not update.', diag: btns };
        } catch (e) {
            return { ok: false, unconfirmed: writeStarted, message: e.toString() };
        }
    })()`);

        if (result.unconfirmed) {
            const diagSuffix = result.diag ? ` [buttons: ${result.diag}]` : '';
            throw new TimeoutError('twitter follow confirmation', 8, `${result.message}${diagSuffix} Check the profile before retrying; the follow may already have succeeded.`);
        }
        if (!result.ok) {
            throw new CommandExecutionError(result.message, 'Nothing changed. Open the profile in the browser and retry.');
        }
        await page.wait(2);
        return [{
            status: 'success',
            message: result.message,
        }];
    },
});
