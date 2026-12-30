import { CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';

cli({
    site: 'twitter',
    name: 'unblock',
    access: 'write',
    description: 'Unblock a Twitter user',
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
            throw new CommandExecutionError('Browser session required for twitter unblock');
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

        const getPrimary = () => document.querySelector('[data-testid="primaryColumn"]') || document.querySelector('main');

        const findFollowBtn = () => {
            const primary = getPrimary();
            if (!primary) return null;
            const byTestId = Array.from(primary.querySelectorAll('[data-testid$="-follow"]'))
                .find(el => usable(el) && inProfileHeader(el));
            if (byTestId) return byTestId;
            for (const btn of primary.querySelectorAll('button, [role="button"]')) {
                if (!usable(btn) || !inProfileHeader(btn)) continue;
                const label = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
                const text = (btn.textContent || '').trim().toLowerCase();
                if (label === 'follow @' + targetLower || text === 'follow' || label.startsWith('following @' + targetLower) || text === 'following') {
                    return btn;
                }
            }
            return null;
        };

        const findUnblockBtn = () => {
            const primary = getPrimary();
            if (!primary) return null;
            const byTestId = primary.querySelector('[data-testid$="-unblock"]');
            if (usable(byTestId) && isHydrated(byTestId)) return byTestId;
            for (const btn of primary.querySelectorAll('button, [role="button"]')) {
                if (!usable(btn) || !inProfileHeader(btn) || !isHydrated(btn)) continue;
                const label = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
                const text = (btn.textContent || '').trim();
                const textLower = text.toLowerCase();
                if (
                    label.startsWith('blocked @' + targetLower) ||
                    label.startsWith('unblock @' + targetLower) ||
                    label === 'blocked' ||
                    label === 'unblock' ||
                    textLower === 'blocked' ||
                    textLower === 'unblock' ||
                    text === '已屏蔽' ||
                    text === '取消屏蔽' ||
                    text === '解除屏蔽'
                ) {
                    return btn;
                }
            }
            return null;
        };

        const findConfirmBtn = () => {
            const byTestId = document.querySelector('[data-testid="confirmationSheetConfirm"]');
            if (usable(byTestId)) return byTestId;
            for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
                if (!usable(dialog)) continue;
                for (const btn of dialog.querySelectorAll('button, [role="button"]')) {
                    if (!usable(btn)) continue;
                    const text = (btn.textContent || btn.getAttribute('aria-label') || '').trim();
                    if (/^(?:unblock|confirm|取消屏蔽|解除屏蔽|确认|確認)$/i.test(text)) return btn;
                }
            }
            return null;
        };

        try {
            let unblockBtn = null;
            for (let attempts = 0; attempts < 30; attempts++) {
                flushHydration();
                if (window.location.pathname.includes('/i/flow/login')) {
                    return { ok: false, message: 'X redirected to login. Please sign in to x.com in Chrome first.' };
                }
                unblockBtn = findUnblockBtn();
                if (unblockBtn) break;
                if (findFollowBtn()) {
                    return { ok: true, message: 'Not blocking @' + targetUser + ' (already unblocked).' };
                }
                await new Promise(r => setTimeout(r, 500));
            }

            if (!getPrimary()) {
                return { ok: false, message: 'Could not find profile surface. Are you logged in?' };
            }
            if (!unblockBtn) {
                return { ok: false, message: 'Could not find Unblock button. Are you logged in?' };
            }

            // Click the unblock button — this opens a confirmation dialog
            unblockBtn.click();

            let confirmBtn = findConfirmBtn();
            for (let i = 0; i < 20 && !confirmBtn; i++) {
                await new Promise(r => setTimeout(r, 250));
                flushHydration();
                confirmBtn = findConfirmBtn();
            }
            if (!confirmBtn) {
                return { ok: false, message: 'Unblock confirmation dialog did not appear.' };
            }
            writeStarted = true;
            confirmBtn.click();

            // Verify up to 8s for Follow button (and absence of Blocked button)
            for (let i = 0; i < 16; i++) {
                await new Promise(r => setTimeout(r, 500));
                flushHydration();
                if (findFollowBtn() && !findUnblockBtn()) {
                    return { ok: true, message: 'Successfully unblocked @' + targetUser + '.' };
                }
            }
            return { ok: false, unconfirmed: true, message: 'Unblock action initiated but UI did not update.' };
        } catch (e) {
            return { ok: false, unconfirmed: writeStarted, message: e.toString() };
        }
    })()`);
        if (result.unconfirmed) {
            throw new TimeoutError('twitter unblock confirmation', 8, `${result.message} Check the profile before retrying; the unblock may already have succeeded.`);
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
