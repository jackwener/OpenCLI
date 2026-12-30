import { CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';

cli({
    site: 'twitter',
    name: 'block',
    access: 'write',
    description: 'Block a Twitter user',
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
            throw new CommandExecutionError('Browser session required for twitter block');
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

        const findBlockedIndicator = () => {
            const primary = getPrimary();
            if (!primary) return null;
            const byTestId = primary.querySelector('[data-testid$="-unblock"]');
            if (usable(byTestId)) return byTestId;
            for (const btn of primary.querySelectorAll('button, [role="button"]')) {
                if (!usable(btn) || !inProfileHeader(btn)) continue;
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

        const findMoreBtn = () => {
            const primary = getPrimary();
            if (!primary) return null;
            const byTestId = primary.querySelector('[data-testid="userActions"]');
            if (usable(byTestId) && isHydrated(byTestId)) return byTestId;
            const candidates = Array.from(primary.querySelectorAll('button, [role="button"]'))
                .filter(btn => usable(btn) && inProfileHeader(btn) && isHydrated(btn));
            const byLabel = candidates.find(btn => {
                const label = (btn.getAttribute('aria-label') || '').trim();
                return /^(?:more|more actions|user actions|更多)$/i.test(label);
            });
            if (byLabel) return byLabel;
            const byPopup = candidates.find(btn => btn.getAttribute('aria-haspopup') === 'menu');
            return byPopup || null;
        };

        const isBlockMenuItem = (item) => {
            if (!usable(item)) return false;
            const text = String(item.textContent || item.getAttribute('aria-label') || '').trim();
            const lower = text.toLowerCase();
            const isUnblockText = lower.includes('unblock') || text.includes('取消屏蔽') || text.includes('解除屏蔽');
            const isBlockText = (lower.includes('block') || text.includes('屏蔽')) && !isUnblockText;
            return item.getAttribute('data-testid') === 'block' || isBlockText;
        };

        const findConfirmBtn = () => {
            const byTestId = document.querySelector('[data-testid="confirmationSheetConfirm"]');
            if (usable(byTestId)) return byTestId;
            for (const dialog of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
                if (!usable(dialog)) continue;
                for (const btn of dialog.querySelectorAll('button, [role="button"]')) {
                    if (!usable(btn)) continue;
                    const text = (btn.textContent || btn.getAttribute('aria-label') || '').trim();
                    if (/^(?:block|confirm|屏蔽|确认|確認)$/i.test(text)) return btn;
                }
            }
            return null;
        };

        try {
            let moreBtn = null;
            for (let attempts = 0; attempts < 30; attempts++) {
                flushHydration();
                if (window.location.pathname.includes('/i/flow/login')) {
                    return { ok: false, message: 'X redirected to login. Please sign in to x.com in Chrome first.' };
                }
                if (findBlockedIndicator()) {
                    return { ok: true, message: 'Already blocking @' + targetUser + '.' };
                }
                moreBtn = findMoreBtn();
                if (moreBtn) break;
                await new Promise(r => setTimeout(r, 500));
            }

            if (!getPrimary()) {
                return { ok: false, message: 'Could not find profile surface. Are you logged in?' };
            }
            if (!moreBtn) {
                return { ok: false, message: 'Could not find user actions menu. Are you logged in?' };
            }

            const existingPortalBtns = new Set(Array.from(document.querySelectorAll('button, [role="button"]')));

            // Open the more actions menu
            moreBtn.click();

            // Poll the requested action across legacy [role="menuitem"] and modern Base UI portal buttons.
            const findBlockItem = () => {
                const byRole = Array.from(document.querySelectorAll('[role="menuitem"]')).find(isBlockMenuItem);
                if (byRole) return byRole;
                return Array.from(document.querySelectorAll('button, [role="button"]'))
                    .find(el => !existingPortalBtns.has(el) && !el.closest('article') && isBlockMenuItem(el));
            };
            let blockItem = findBlockItem();
            for (let i = 0; i < 20 && !blockItem; i++) {
                await new Promise(r => setTimeout(r, 250));
                flushHydration();
                blockItem = findBlockItem();
            }

            if (!blockItem) {
                return { ok: false, message: 'Could not find Block option in menu.' };
            }

            blockItem.click();

            // Confirm the block in the dialog
            let confirmBtn = findConfirmBtn();
            for (let i = 0; i < 20 && !confirmBtn; i++) {
                await new Promise(r => setTimeout(r, 250));
                flushHydration();
                confirmBtn = findConfirmBtn();
            }
            if (!confirmBtn) {
                return { ok: false, message: 'Block confirmation dialog did not appear.' };
            }
            writeStarted = true;
            confirmBtn.click();

            // Verify up to 8s for Blocked / Unblock indicator
            let verify = null;
            for (let i = 0; i < 16 && !verify; i++) {
                await new Promise(r => setTimeout(r, 500));
                flushHydration();
                verify = findBlockedIndicator();
            }
            if (verify) {
                return { ok: true, message: 'Successfully blocked @' + targetUser + '.' };
            }
            return { ok: false, unconfirmed: true, message: 'Block action initiated but UI did not update.' };
        } catch (e) {
            return { ok: false, unconfirmed: writeStarted, message: e.toString() };
        }
    })()`);
        if (result.unconfirmed) {
            throw new TimeoutError('twitter block confirmation', 8, `${result.message} Check the profile before retrying; the block may already have succeeded.`);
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
