import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { CliError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { buildTwitterArticleScopeSource, parseTweetUrl, unwrapBrowserResult } from './shared.js';

// Runs in the page. A control names the action available now, so the inverse
// control is the evidence that the post is already in the desired state.
async function changeState(target, owned, usable, { before, after, confirm }, seconds) {
    let submitted = false;
    try {
        const read = () => {
            const article = target();
            if (!article) return null;
            const buttons = owned(article, `[data-testid="${before}"],[data-testid="${after}"]`);
            return buttons.length === 1 && usable(buttons[0]) ? buttons[0] : null;
        };
        const tick = () => new Promise(resolve => setTimeout(resolve, 250));
        let button = read();
        for (let i = 0; !button && i < 40; i++) {
            await tick();
            button = read();
        }
        if (!button) return 'unavailable';
        if (button.dataset.testid === after) return 'already';

        if (confirm) {
            // The repost menu is a portal. It must appear after opening this
            // card and the same card must still offer the same action.
            const menus = () => document.querySelectorAll('[data-testid="retweetConfirm"],[data-testid="unretweetConfirm"]');
            if (menus().length) return 'menu';
            const article = target();
            button.click();
            for (let i = 0; !menus().length && i < 20; i++) await tick();
            const items = menus();
            const item = items[0];
            if (items.length !== 1 || item.dataset.testid !== confirm || !usable(item)
                || target() !== article || read()?.dataset.testid !== before
                || (item.closest('article') && !owned(article, `[data-testid="${confirm}"]`).includes(item))) return 'menu';
            button = item;
        }
        submitted = true;
        button.click();

        // Never reuse a detached card or accept a transient optimistic flip.
        let seen = false;
        for (let i = 0; i <= seconds * 4; i++) {
            if (i) await tick();
            const now = read()?.dataset.testid === after;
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
    await page.wait({ selector: '[data-testid="primaryColumn"]' });
    const seconds = 5;
    const result = unwrapBrowserResult(await evaluateOnce(page, `(() => {
        ${buildTwitterArticleScopeSource(target.id)}
        const target = () => __twGetStatusIdFromHref(location.href) === tweetId && findTargetArticle();
        return (${changeState.toString()})(target, __twOwned, __twUsable, ${JSON.stringify({ before, after, confirm })}, ${seconds});
    })()`));
    if (result === 'changed' || result === 'already') {
        return [{ status: 'success', message: result === 'changed' ? changed : already }];
    }
    if (result === 'menu' || result === 'unavailable') {
        const reason = result === 'menu' ? 'Could not identify a fresh repost menu for this post.'
            : `Could not identify one available ${name} control on the requested post.`;
        throw new CommandExecutionError(reason, 'Open the post, check that you are logged in and close any outstanding menus.');
    }
    const hint = `Check the tweet before retrying. The ${name} action may already have succeeded.`;
    if (result === 'timeout') {
        throw Object.assign(new TimeoutError(`twitter ${name} confirmation`, seconds, hint), { outcome: 'unknown' });
    }
    throw new CliError('command_result_unknown', `X did not confirm twitter ${name}.`, hint);
}
