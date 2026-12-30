import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { buildTwitterArticleScopeSource, parseTweetUrl, unwrapBrowserResult } from './shared.js';

async function chooseMenuAction({ findTargetArticle, owned, usable, statusId }, tweetId, routeId, action) {
    let submitted = false;
    try {
        if (action !== 'hide-reply' && action !== 'delete') return { ok: false, message: 'Invalid tweet menu action.' };
        const hide = action === 'hide-reply';
        const fail = message => ({ ok: false, message });
        const onRoute = () => statusId(location.href) === routeId;
        const poll = async (read, ticks = 20) => {
            for (let i = 0; i < ticks; i++) {
                const value = read();
                if (value) return value;
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            return read();
        };
        const controls = selector => Array.from(document.querySelectorAll(selector));
        const isHydrated = (el) => {
            const bodyHasReact = Object.getOwnPropertyNames(document.body).some(k => k.startsWith('__react'));
            if (!bodyHasReact) return true;
            return Object.getOwnPropertyNames(el).some(k => k.startsWith('__react'));
        };
        const unique = nodes => nodes.length === 1 && usable(nodes[0]) ? nodes[0] : null;
        let article;
        const caret = () => {
            article = onRoute() && findTargetArticle();
            if (!article) return null;
            const pendingSsr = article.closest('section')?.querySelector('template[id^="B:"]');
            if (pendingSsr) return null;
            const carets = owned(article, '[data-testid="caret"]');
            const found = unique(carets.length ? carets : owned(article, 'button,[role="button"]')
                .filter(el => /^(?:More|More options|More actions|更多)$/i.test(el.getAttribute('aria-label')?.trim() || '')));
            return found && isHydrated(found) ? found : null;
        };
        const more = await poll(caret, 40);
        if (!article) return fail('Could not find the tweet card matching the requested URL.');
        if (!more || more !== caret()) return fail('Could not find the "More" context menu on the matched tweet. Are you sure you are logged in and looking at a valid tweet?');

        const stillTarget = () => onRoute() && findTargetArticle() === article;
        const confirmSelector = '[data-testid="confirmationSheetConfirm"]';
        const findConfirmButtons = () => {
            const byTid = controls(confirmSelector).filter(usable);
            if (byTid.length) return byTid;
            const dialogBtns = [];
            for (const dialog of controls('[role="dialog"], [role="alertdialog"]')) {
                if (!usable(dialog)) continue;
                for (const btn of dialog.querySelectorAll('button, [role="button"]')) {
                    if (!usable(btn)) continue;
                    const text = (btn.textContent || btn.getAttribute('aria-label') || '').trim();
                    if (/^(?:delete|confirm|删除|刪除|确认|確認)$/i.test(text)) dialogBtns.push(btn);
                }
            }
            return dialogBtns;
        };
        if (document.querySelector(confirmSelector)) return fail('A confirmation is already open.');
        const menuItems = () => controls('[role="menuitem"]');
        const portalItems = () => controls('[role="menuitem"], button, [role="button"]');
        const existing = new Set(portalItems());
        const isHide = item => item.dataset.testid === 'hideReply'
            || /^(?:Hide reply|隐藏回复|隱藏回覆)$/i.test(item.textContent.trim());
        const isDelete = item => item.querySelector('svg path[d^="M16 6V4.5"]')
            || /^(?:delete(?: post| tweet)?|удалить|видалити|löschen|supprimer|eliminar|elimina|cancella|borrar|excluir|apagar|sil|verwijderen|usuń|ta bort|slett|slet|poista|smazat|törlés|șterge|διαγραφή|xóa|hapus|padam|删除|刪除|削除|삭제|حذف|מחק|हटाएं|ลบ)$/i.test(item.textContent.trim());
        const matcher = hide ? isHide : isDelete;
        const candidates = () => {
            const byRole = menuItems().filter(matcher);
            if (byRole.length) return byRole;
            return portalItems().filter(item => !existing.has(item) && !item.closest('article') && matcher(item));
        };
        const fresh = () => unique(candidates().filter(item => !existing.has(item)));
        const belongs = (item, selector) => !item.closest('article') || owned(article, selector).includes(item);
        more.click();
        let submit = await poll(fresh);
        if (!stillTarget() || document.querySelector(confirmSelector)) return fail('Tweet or confirmation changed while opening the menu.');
        if (!submit) {
            if (!hide) return fail('The matched tweet menu did not contain Delete. This tweet may not belong to you.');
            // A standalone reply can lack moderation controls. Try the same reply
            // once in its parent conversation, only before any hide attempt.
            if (tweetId === routeId && !candidates().length) {
                const column = article.closest('[data-testid="primaryColumn"], main');
                const posts = Array.from(column?.querySelectorAll('article') ?? []).filter(post => !post.parentElement.closest('article'));
                const parent = posts[posts.indexOf(article) - 1];
                const times = parent && owned(parent, 'time');
                const link = times?.length === 1 && times[0].closest('a[href]');
                const id = link && statusId(link.href);
                if (id && id !== tweetId && link.origin === location.origin) {
                    return { ok: false, parentUrl: link.origin + link.pathname };
                }
            }
            return fail('Could not find "Hide reply" option. This may not be a reply on your tweet.');
        }
        if (submit !== fresh() || !belongs(submit, '[role="menuitem"], button, [role="button"]')) return fail('The requested menu item changed.');
        if (!hide) {
            submit.click();
            const sheet = () => unique(findConfirmButtons());
            submit = await poll(sheet);
            if (!submit) return fail('Delete confirmation dialog did not appear.');
            if (!stillTarget() || submit !== sheet() || !belongs(submit, confirmSelector)) return fail('The requested tweet changed before confirmation.');
        }

        const alerts = () => controls('[role="alert"], [role="status"], [data-testid="toast"]');
        const previous = new Set(alerts());
        const receipt = hide
            ? /^(?:(?:this |the )?reply (?:was |has been )?hidden|(?:此|这条|這則)?(?:回复|回覆)已(?:被)?(?:隐藏|隱藏)|已(?:隐藏回复|隱藏回覆))[.!。]?$/iu
            : /^(?:(?:your )?(?:post|tweet) (?:was |has been )?deleted|(?:你的)?(?:帖子|推文|貼文)已(?:被)?(?:删除|刪除)|(?:пост|твит) удал[её]н)[.!。]?$/iu;
        submitted = true;
        submit.click();
        const confirmed = await poll(() => {
            if (hide) {
                if (!onRoute() || (article.isConnected && !stillTarget())) return false;
            } else {
                if (article.isConnected || findTargetArticle()) return false;
                if (!onRoute()) return true;
            }
            return alerts().some(el => !previous.has(el) && usable(el) && receipt.test(el.textContent.trim()));
        }, 32);
        return confirmed ? { ok: true, message: hide ? 'Reply successfully hidden.' : 'Tweet successfully deleted.' }
            : { ok: false, unconfirmed: true };
    } catch {
        return { ok: false, unconfirmed: submitted, message: 'Could not verify the tweet or its menu controls.' };
    }
}

export function buildMenuScript(tweetId, action, routeId = tweetId) {
    return `(() => {
        ${buildTwitterArticleScopeSource(tweetId)}
        return (${chooseMenuAction.toString()})({
            findTargetArticle, owned: __twOwned, usable: __twUsable, statusId: __twGetStatusIdFromHref
        }, tweetId, ${JSON.stringify(routeId)}, ${JSON.stringify(action)});
    })()`;
}

export async function runTweetMenu(page, url, action) {
    if (!page) throw new CommandExecutionError(`Browser session required for twitter ${action}`);
    const target = parseTweetUrl(url);
    const visit = async route => {
        await page.goto(route.url);
        return unwrapBrowserResult(await evaluateOnce(page, buildMenuScript(target.id, action, route.id)));
    };
    let result = await visit(target);
    if (action === 'hide-reply' && result?.ok === false && !result.unconfirmed && result.parentUrl) {
        const parent = parseTweetUrl(result.parentUrl);
        if (parent.id !== target.id) result = await visit(parent);
    }
    if (!result?.unconfirmed && typeof result?.message === 'string' && result.message) {
        if (result.ok === true) return [{ status: 'success', message: result.message }];
        if (result.ok === false) throw new CommandExecutionError(result.message, 'Check the tweet and any open menus or dialogs.');
    }
    throw new CliError('command_result_unknown', `X did not confirm twitter ${action}.`,
        'Check the requested tweet before retrying. The action may already have succeeded.');
}
