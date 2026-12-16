import { cli, Strategy } from '@jackwener/opencli/registry';
import { CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { parseTweetUrl, buildTwitterArticleScopeSource, unwrapBrowserResult } from './shared.js';

async function deleteTweet(findTargetArticle, owned, onTargetRoute) {
    let submitted = false;
    try {
        const fail = message => ({ ok: false, message });
        const poll = async read => {
            for (let i = 0; i < 20; i++) {
                const value = read();
                if (value) return value;
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            return read();
        };
        const controls = selector => Array.from(document.querySelectorAll(selector));
        let article;
        const unique = nodes => {
            const active = nodes.filter(el => (!el.closest('article') || el.closest('article') === article)
                && !el.closest('[hidden],[inert],[aria-hidden="true"],:disabled,[aria-disabled="true"]'));
            return active.length === 1 ? active[0] : null;
        };
        // The caret often hydrates after the card. Reacquire both together.
        const more = await poll(() => {
            article = onTargetRoute() && findTargetArticle();
            if (!article) return null;
            const carets = owned(article, '[data-testid="caret"]');
            return unique(carets.length ? carets : owned(article, 'button,[role="button"]')
                .filter(el => /^(More|更多)$/.test(el.getAttribute('aria-label')?.trim())));
        });
        if (!article) return fail('Could not find the tweet card matching the requested URL.');
        if (!more) return fail('Could not find the "More" context menu on the matched tweet. Are you sure you are logged in and looking at a valid tweet?');

        const stillTarget = () => onTargetRoute() && findTargetArticle() === article;
        const confirmSelector = '[data-testid="confirmationSheetConfirm"]';
        if (document.querySelector(confirmSelector)) return fail('A confirmation is already open.');
        const items = () => controls('[role="menuitem"]');
        const existing = new Set(items());
        more.click();
        const isDelete = item => item.querySelector('svg path[d^="M16 6V4.5"]')
            || /^(?:delete|удалить|видалити|löschen|supprimer|eliminar|elimina|cancella|borrar|excluir|apagar|sil|verwijderen|usuń|ta bort|slett|slet|poista|smazat|törlés|șterge|διαγραφή|xóa|hapus|padam|删除|刪除|削除|삭제|حذف|מחק|हटाएं|ลบ)$/i.test(item.textContent.trim());
        const remove = await poll(() => unique(items().filter(item => !existing.has(item) && isDelete(item))));
        if (!remove) return fail('The matched tweet menu did not contain Delete. This tweet may not belong to you.');
        if (!stillTarget() || document.querySelector(confirmSelector)) return fail('Tweet or confirmation changed while opening Delete.');
        remove.click();
        const confirm = await poll(() => unique(controls(confirmSelector)));
        if (!confirm) return fail('Delete confirmation dialog did not appear.');
        if (!stillTarget()) return fail('The requested tweet changed before confirmation.');

        const alerts = () => controls('[role="alert"], [data-testid="toast"]');
        const previous = new Set(alerts());
        submitted = true;
        confirm.click();
        const deleted = await poll(() => !article.isConnected && !findTargetArticle() && alerts().some(el =>
            !previous.has(el) && /^(?:(?:your )?(?:post|tweet) (?:was |has been )?deleted|(?:你的)?(?:帖子|推文|貼文)已(?:被)?(?:删除|刪除)|(?:пост|твит) удал[её]н)[.!。]?$/iu.test(el.textContent.trim())));
        if (deleted) return { ok: true, message: 'Tweet successfully deleted.' };
        return { ok: false, unconfirmed: true };
    } catch {
        return { ok: false, unconfirmed: submitted, message: 'Could not verify the tweet or its Delete controls.' };
    }
}

function buildDeleteScript(tweetId) {
    return `(() => {
        ${buildTwitterArticleScopeSource(tweetId)}
        return (${deleteTweet.toString()})(findTargetArticle, __twOwned, () => __twGetStatusIdFromHref(window.location.href) === tweetId);
    })()`;
}

cli({
    site: 'twitter',
    name: 'delete',
    access: 'write',
    description: 'Delete a specific tweet by URL',
    domain: 'x.com',
    strategy: Strategy.UI, // Utilizes internal DOM flows for interaction
    browser: true,
    args: [
        { name: 'url', type: 'string', required: true, positional: true, help: 'The URL of the tweet to delete' },
    ],
    columns: ['status', 'message'],
    func: async (page, kwargs) => {
        if (!page)
            throw new CommandExecutionError('Browser session required for twitter delete');
        const target = parseTweetUrl(kwargs.url);
        await page.goto(target.url);
        await page.wait({ selector: '[data-testid="primaryColumn"]' }); // Wait for tweet to load completely
        const result = unwrapBrowserResult(await evaluateOnce(page, buildDeleteScript(target.id)));
        if (result?.unconfirmed || typeof result?.ok !== 'boolean') {
            throw new CliError('command_result_unknown', 'X did not confirm the deletion.',
                'Check the requested tweet before retrying. The deletion may already have succeeded.');
        }
        if (!result.ok) throw new CommandExecutionError(result.message, 'Check the tweet and any open menus or dialogs.');
        return [{ status: 'success', message: result.message }];
    }
});
export const __test__ = { buildDeleteScript };
