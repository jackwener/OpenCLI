import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { CliError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { buildTwitterArticleScopeSource, parseTweetUrl, unwrapBrowserResult } from './shared.js';

// Runs in the page. A control names the action available now, so the inverse
// control is the evidence that the post is already in the desired state.
async function changeState(target, owned, usable, { before, after, confirm }, seconds) {
    let submitted = false;
    try {
        const labelPatterns = {
            like: /(?:^|[.\s])like$/i,
            unlike: /(?:^|[.\s])(?:liked|unlike)$/i,
            retweet: /(?:^|[.\s])(?:repost|retweet)$/i,
            unretweet: /(?:^|[.\s])(?:reposted|undo repost|retweeted|undo retweet)$/i,
            bookmark: /(?:^|[.\s])bookmark$/i,
            removeBookmark: /(?:^|[.\s])(?:bookmarked|remove bookmark)$/i,
        };
        const isActivateAction = before === 'like' || before === 'retweet' || before === 'bookmark';
        const familyPattern = (before === 'like' || before === 'unlike')
            ? /(?:^|[.\s])(?:like|liked|unlike)$/i
            : (before === 'retweet' || before === 'unretweet')
                ? /(?:^|[.\s])(?:repost|reposted|undo repost|retweet|retweeted|undo retweet)$/i
                : /(?:^|[.\s])(?:bookmark|bookmarked|remove bookmark)$/i;
        const matchState = (el) => {
            const tid = el.dataset?.testid;
            if (tid === before) return 'before';
            if (tid === after) return 'after';
            if (tid) return null;
            const label = (el.getAttribute('aria-label') || '').trim();
            if (!label || !familyPattern.test(label)) return null;
            const pressed = el.getAttribute('aria-pressed');
            if (pressed === 'true') return isActivateAction ? 'after' : 'before';
            if (labelPatterns[after]?.test(label)) return 'after';
            if (labelPatterns[before]?.test(label)) return 'before';
            if (pressed === 'false') return isActivateAction ? 'before' : 'after';
            return null;
        };
        const isHydrated = (el) => {
            const bodyHasReact = Object.getOwnPropertyNames(document.body).some(k => k.startsWith('__react'));
            if (!bodyHasReact) return true;
            return Object.getOwnPropertyNames(el).some(k => k.startsWith('__react'));
        };
        const read = () => {
            const article = target();
            if (!article) return null;
            // Wait for React 19 streaming SSR Suspense boundary (<template id="B:...">) and fiber hydration
            const pendingSsr = article.closest('section')?.querySelector('template[id^="B:"]');
            if (pendingSsr) return null;
            const byTestId = owned(article, `[data-testid="${before}"],[data-testid="${after}"]`);
            if (byTestId.length) {
                return byTestId.length === 1 && usable(byTestId[0]) && isHydrated(byTestId[0])
                    ? { el: byTestId[0], state: byTestId[0].dataset.testid === after ? 'after' : 'before' }
                    : null;
            }
            const byLabel = owned(article, 'button[aria-label],[role="button"][aria-label]')
                .filter(el => usable(el) && isHydrated(el))
                .map(el => ({ el, state: matchState(el) }))
                .filter(item => item.state !== null);
            return byLabel.length === 1 ? byLabel[0] : null;
        };
        const tick = () => new Promise(resolve => setTimeout(resolve, 250));
        const findDeadline = Date.now() + 12000;
        let found = read();
        for (let i = 0; !found && i < 60 && Date.now() < findDeadline; i++) {
            await tick();
            found = read();
        }
        if (!found) {
            const allArticles = Array.from(document.querySelectorAll('article'));
            const matchedArticle = target();
            const statusMatch = location.pathname.match(/\/status\/(\d+)/);
            const idIdx = statusMatch ? allArticles.findIndex(a => a.innerHTML.includes(statusMatch[1])) : -1;
            const inspect = matchedArticle || (idIdx >= 0 ? allArticles[idIdx] : allArticles[0]);
            const docHits = document.querySelectorAll(`[data-testid="${before}"],[data-testid="${after}"]`).length;
            const labels = inspect ? Array.from(inspect.querySelectorAll('button,[role="button"]')).map(b => b.getAttribute('aria-label') || b.dataset.testid || '').filter(Boolean).slice(0, 10).join('|') : '';
            const tids = inspect ? Array.from(inspect.querySelectorAll('[data-testid]')).map(e => e.dataset.testid).slice(0, 10).join(',') : '';
            return { status: 'unavailable', diag: `path=${location.pathname}, articles=${allArticles.length}, matched=${Boolean(matchedArticle)}, idIdx=${idIdx}, docHits=${docHits}, labels=[${labels}], tids=[${tids}]` };
        }
        if (found.state === 'after') return 'already';
        let button = found.el;

        if (confirm) {
            // The repost menu is a portal. It must appear after opening this
            // card and the same card must still offer the same action.
            const isUndo = confirm === 'unretweetConfirm';
            const menuRe = isUndo ? /^(?:undo repost|undo retweet)$/i : /^(?:repost|retweet)$/i;
            const byTidMenus = () => Array.from(document.querySelectorAll('[data-testid="retweetConfirm"],[data-testid="unretweetConfirm"]'));
            if (byTidMenus().length) return 'menu';
            const existingMenuCandidates = new Set(Array.from(document.querySelectorAll('[role="menuitem"], button, [role="button"]')));
            const menus = () => {
                const byTid = byTidMenus();
                if (byTid.length) return byTid;
                return Array.from(document.querySelectorAll('[role="menuitem"], button, [role="button"]'))
                    .filter(el => !existingMenuCandidates.has(el)
                        && !el.closest('article')
                        && menuRe.test((el.textContent || el.getAttribute('aria-label') || '').trim()));
            };
            const article = target();
            button.click();
            const menuDeadline = Date.now() + 5000;
            for (let i = 0; !menus().length && i < 20 && Date.now() < menuDeadline; i++) await tick();
            const items = menus();
            const item = items[0];
            const tidOk = !item?.dataset?.testid || item.dataset.testid === confirm;
            const itemOwnedOk = !item?.closest('article') || owned(article, `[data-testid="${confirm}"],[role="menuitem"]`).includes(item);
            if (items.length !== 1 || !tidOk || !usable(item)
                || target() !== article || read()?.state !== 'before'
                || !itemOwnedOk) return 'menu';
            button = item;
        }
        submitted = true;
        button.click();

        // Never reuse a detached card or accept a transient optimistic flip.
        let seen = false;
        const confirmDeadline = Date.now() + seconds * 1000;
        for (let i = 0; i <= seconds * 4 && Date.now() <= confirmDeadline; i++) {
            if (i) await tick();
            const now = read()?.state === 'after';
            if (now && seen) return 'changed';
            seen = now;
        }
        return 'timeout';
    } catch {
        return submitted ? 'uncertain' : 'unavailable';
    }
}

export async function setTweetState(page, url, { before, after, name = before, confirm, changed, already }) {
    if (!page) throw new CommandExecutionError(`Browser session required for twitter ${name}`);
    const target = parseTweetUrl(url);
    await page.goto(target.url);
    const seconds = 8;
    const rawResult = unwrapBrowserResult(await evaluateOnce(page, `(() => {
        ${buildTwitterArticleScopeSource(target.id)}
        const target = () => __twGetStatusIdFromHref(location.href) === tweetId && findTargetArticle();
        return (${changeState.toString()})(target, __twOwned, __twUsable, ${JSON.stringify({ before, after, confirm })}, ${seconds});
    })()`));
    const result = typeof rawResult === 'object' && rawResult !== null ? rawResult.status : rawResult;
    const diag = typeof rawResult === 'object' && rawResult !== null ? rawResult.diag : '';
    if (result === 'changed' || result === 'already') {
        return [{ status: 'success', message: result === 'changed' ? changed : already }];
    }
    if (result === 'menu' || result === 'unavailable') {
        const reason = result === 'menu' ? 'Could not identify a fresh repost menu for this post.'
            : `Could not identify one available ${name} control on the requested post.`;
        const baseHint = 'Open the post, check that you are logged in and close any outstanding menus.';
        throw new CommandExecutionError(reason, diag ? `(${diag}) ${baseHint}` : baseHint);
    }
    const hint = `Check the tweet before retrying. The ${name} action may already have succeeded.`;
    if (result === 'timeout') {
        throw Object.assign(new TimeoutError(`twitter ${name} confirmation`, seconds, hint), { outcome: 'unknown' });
    }
    throw new CliError('command_result_unknown', `X did not confirm twitter ${name}.`, hint);
}
