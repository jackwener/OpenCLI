import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { evaluateOnce, tryNativeInput } from '@jackwener/opencli/browser/utils';
import { matchesPromptExpression } from '../_shared/composer.js';
import { buildTwitterArticleScopeSource, parseTweetUrl, unwrapBrowserResult } from './shared.js';
import {
    attachComposerImages, buildTwitterToastClassifierSource, composerMediaState,
    downloadRemoteImage, resolveImagePath, resolveImagePaths,
} from './utils.js';

const messages = {
    post: 'Tweet posted successfully.',
    reply: 'Reply posted successfully.',
    quote: 'Quote tweet posted successfully.',
};

function composeUrl(mode, target) {
    const url = new URL('https://x.com/compose/post');
    if (mode === 'reply') url.searchParams.set('in_reply_to', target.id);
    if (mode === 'quote') url.searchParams.set('url', target.url);
    return url.href;
}

// X's reply composer nests a [role="dialog"] inside a wrapper dialog. Count only
// outermost visible dialogs so nested markup does not look like separate modals.
function topLevelVisibleDialogs(dialogs) {
    return dialogs.filter(dialog =>
        !dialogs.some(other => other !== dialog && other.contains(dialog)));
}

// This function runs in the page. No drafts or page contents cross the bridge.
async function actOnComposer({ mode, id, mark, fallback, images, phase, text, deadline }, statusId, mediaState, matches, topLevelDialogs) {
    const visible = el => !el.closest('[hidden],[inert],[aria-hidden="true"]')
        && getComputedStyle(el).visibility !== 'hidden'
        && (el.offsetParent !== null || el.getClientRects().length > 0);
    const all = (root, selector) => Array.from(root.querySelectorAll(selector)).filter(visible);
    const fail = (message, reason = 'blocked') => ({ ok: false, message, reason });
    const prepare = phase === 'prepare';
    for (let attempt = 0; attempt < 60; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 250));
        if (deadline && Date.now() >= deadline) return fail('The command deadline expired before submission.');
        const route = new URL(location.href);
        if (!['https://x.com', 'https://twitter.com'].includes(route.origin)) return fail('Unexpected X composer origin.');
        if (/^\/(?:login|i\/flow\/(?:login|signup|challenge))(?:\/|$)/.test(route.pathname)
            || all(document, '[data-testid="loginButton"], form[action*="/login"], [role="dialog"] input[autocomplete="username"]').length) {
            return fail('Sign in to X before composing.', 'auth');
        }
        if (document.querySelector('#ScriptLoadFailure,[data-testid="scriptLoadFailure"]')) {
            return fail('X could not load the composer application. Reload X in the connected browser.');
        }
        const dialogs = topLevelDialogs(all(document, '[role="dialog"]'));
        if (dialogs.length > 1) return fail('Multiple X dialogs are open.');
        const dialog = dialogs[0];
        if (['in_reply_to', 'url'].some(key => route.searchParams.getAll(key).length > 1)) {
            return fail('The composer contains conflicting targets.');
        }
        const parent = route.searchParams.get('in_reply_to');
        const quote = route.searchParams.get('url');
        const compose = /^\/compose\/(?:post|tweet)\/?$/.test(route.pathname);
        const fromStatus = fallback && mode === 'reply' && statusId(route.href) === id;
        if (!compose && !fromStatus) {
            if (prepare && !fallback && mode === 'reply' && route.pathname === '/home') continue;
            return fail('The X composer route changed.');
        }
        if ((parent && (mode !== 'reply' || parent !== id)) || (quote && (mode !== 'quote' || statusId(quote) !== id))) {
            return fail('The composer points to another post.');
        }

        // A visible dialog owns its editor, file input and action. Never fall
        // through a loading dialog to the Home timeline's inline editor.
        const editors = all(dialog || document, '[data-testid="tweetTextarea_0"], [role="dialog"] textarea')
            .filter(el => !el.closest('article, [role="search"]') && !el.matches(':disabled,[readonly]'));
        if (!editors.length && prepare) continue;
        if (editors.length !== 1) return fail('Could not identify one active X editor.');
        const box = editors[0];
        const root = dialog || box.closest('form,[data-testid="primaryColumn"]');
        if (!root || (!prepare && root.__opencliComposer !== mark)) return fail('The active X composer changed.');
        const cards = all(root, 'article, [data-testid="quoteTweet"], [data-testid="card.wrapper"], div[role="link"]');
        const targetLinks = new Set(cards.flatMap(card => all(card, 'a[href*="/status/"]')
            .filter(a => !a.closest('[data-testid="tweetText"],[contenteditable="true"]'))
            .map(a => statusId(a.href)).filter(Boolean)));
        if ([...targetLinks].some(link => link !== id)) return fail('The X composer contains another post.');
        if (mode === 'quote' && !targetLinks.has(id)) {
            if (prepare) continue;
            return fail('The quoted post is no longer attached.');
        }
        if (mode === 'reply' && parent !== id && !fromStatus && !targetLinks.has(id)) {
            return fail('Could not verify the parent of this reply.');
        }
        if (mode === 'post' && (root.querySelector('[data-testid="quoteTweet"]') || parent || quote)) return fail('Expected an empty standalone post.');

        const actions = all(root, 'button,[role="button"]').filter(button => {
            if (button.closest('article,[data-testid="quoteTweet"],[role="menu"]')) return false;
            if (button.matches('[data-testid="tweetButton"],[data-testid="tweetButtonInline"]')) return true;
            const label = (button.textContent || button.getAttribute('aria-label') || '').trim();
            return !!dialog && (/^(?:post|tweet|发布|發佈|發送|ポストする|게시하기|publicar|publier|публиковать)$/i.test(label)
                || (mode === 'reply' && /^(?:reply|回复|回覆|返信|답글|responder|répondre|ответить)$/i.test(label)));
        });
        if (!actions.length && prepare) continue;
        if (actions.length !== 1) return fail('Could not identify one X submit button.');
        const media = mediaState(root);
        if (media.busy || media.count !== (prepare ? 0 : images)) return fail('The attachments do not match the requested images.');
        if (phase === 'submit') {
            if (!matches(box)) return fail('The complete draft does not match the requested text.');
            if (actions[0].matches(':disabled,[aria-disabled="true"]')) continue;
            for (const toast of document.querySelectorAll('[role="alert"],[data-testid="toast"]')) toast.__opencliBeforeSubmit = mark;
            const clickedAt = Date.now();
            if (deadline && clickedAt >= deadline) return fail('The command deadline expired before submission.');
            actions[0].click();
            return { ok: true, clickedAt };
        }

        if ((box.value ?? box.textContent ?? '').length || box.querySelector('img,video,[contenteditable="false"]')) {
            return fail('The X composer already contains a draft.');
        }
        if (prepare) {
            root.__opencliComposer = mark;
            if (images) {
                const inputs = root.querySelectorAll('input[type="file"]:not(:disabled)');
                if (!inputs.length) continue;
                if (inputs.length !== 1) return fail('Could not identify one composer file input.');
                inputs[0].setAttribute('data-opencli-upload', mark);
                return { ok: true };
            }
        }
        box.focus();
        if (document.activeElement !== box) return fail('Could not focus the X editor.');
        if (phase === 'insert' && !document.execCommand('insertText', false, text)) {
            return fail('X did not accept the text. Check the composer before trying again.');
        }
        return { ok: true };
    }
    return prepare ? fail('The X composer did not load.', 'missing') : fail('The X submit action is still disabled.');
}

function actionScript(context, phase, text) {
    return `(() => {
        ${buildTwitterArticleScopeSource(context.id)}
        return (${actOnComposer.toString()})(${JSON.stringify({ ...context, phase, text: phase === 'insert' ? text : undefined })},
            __twGetStatusIdFromHref, ${composerMediaState.toString()},
            composer => ${phase === 'submit' ? matchesPromptExpression(text) : 'false'},
            ${topLevelVisibleDialogs.toString()});
    })()`;
}

// Serialized into the page. Poll only before opening the composer; keep the
// final target/action proof synchronous with the one opening click.
async function openTargetReply(findTargetArticle, owned, onTargetRoute, iterations, pollMs) {
    const visible = (el) => !!el && el.isConnected
        && !el.closest('[hidden], [aria-hidden="true"]')
        && getComputedStyle(el).visibility !== 'hidden'
        && (el.offsetParent !== null || el.getClientRects().length > 0);
    for (let i = 0; i < iterations; i++) {
        if (!onTargetRoute()) {
            return { ok: false, message: 'The target tweet page changed before its Reply action was ready.' };
        }
        const article = findTargetArticle();
        if (visible(article) && !Array.from(document.querySelectorAll('[role="dialog"]')).some(visible)) {
            const buttons = owned(article, '[data-testid="reply"]').filter(visible);
            if (buttons.length === 1 && !buttons[0].matches(':disabled,[aria-disabled="true"]')) {
                buttons[0].click();
                return { ok: true };
            }
        }
        await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    return { ok: false, message: 'Could not find a unique ready Reply action on the target tweet.' };
}

function requireReady(outcome) {
    if (outcome?.reason === 'auth') throw new AuthRequiredError('x.com');
    if (outcome?.ok !== true) throw new CommandExecutionError(outcome?.message || 'X did not confirm the composer action.',
        'Inspect the active X composer, target and any existing draft before retrying.');
}

async function openComposer(page, context, target, act) {
    const options = { waitUntil: 'load', settleMs: 2500 };
    await page.goto(composeUrl(context.mode, target), options);
    const ready = await act('prepare');
    if (context.mode !== 'reply' || ready?.reason !== 'missing') return requireReady(ready);
    await page.goto(`https://x.com/i/status/${target.id}`, options);
    const opened = unwrapBrowserResult(await evaluateOnce(page, `(() => {
        ${buildTwitterArticleScopeSource(target.id)}
        return (${openTargetReply.toString()})(findTargetArticle, __twOwned,
            () => __twGetStatusIdFromHref(window.location.href) === tweetId, 60, 250);
    })()`));
    requireReady(opened);
    context.fallback = true;
    requireReady(await act('prepare'));
}

function uncertain() {
    return new CliError('command_result_unknown', 'X did not confirm the requested post.',
        'Check the account and full post text before trying again. The post may already be live.');
}

function isCreation(entry, clickedAt) {
    try {
        const url = new URL(entry.url);
        return entry.method === 'POST' && Number(entry.timestamp) >= clickedAt
            && ['https://x.com', 'https://api.x.com', 'https://twitter.com'].includes(url.origin)
            && /^\/(?:i\/api\/)?graphql\/[\w-]+\/CreateTweet$/.test(url.pathname);
    } catch { return false; }
}

// Check only the current UI operation. Keep request/response bodies local and
// return the minimum receipt needed to address the newly created post.
function creationReceipt(entry, context, text) {
    if (entry.responseStatus !== 200 || entry.requestBodyTruncated || entry.responseBodyTruncated) throw uncertain();
    const { variables } = JSON.parse(entry.requestBodyPreview);
    const response = JSON.parse(entry.responsePreview);
    const tweet = response?.data?.create_tweet?.tweet_results?.result;
    const id = tweet?.rest_id;
    const parent = variables?.reply?.in_reply_to_tweet_id;
    const quote = variables?.attachment_url;
    const normalize = value => value?.replace(/\r\n?/g, '\n').trim();
    if (response.errors?.length || typeof id !== 'string' || !/^\d+$/.test(id) || id === context.id
        || normalize(variables?.tweet_text) !== normalize(text)
        || (parent ?? null) !== (context.mode === 'reply' ? context.id : null)
        || (quote ? parseTweetUrl(quote).id : null) !== (context.mode === 'quote' ? context.id : null)
        || (variables?.media?.media_entities?.length ?? 0) !== context.images) throw uncertain();
    const legacy = tweet.legacy;
    if (legacy?.in_reply_to_status_id_str && legacy.in_reply_to_status_id_str !== parent) throw uncertain();
    if (legacy?.quoted_status_id_str && legacy.quoted_status_id_str !== context.id) throw uncertain();
    if (legacy?.full_text != null) {
        let actual = legacy.full_text;
        for (const link of legacy.entities?.urls || []) {
            if (link.url && link.expanded_url && text.includes(link.expanded_url)) actual = actual.replace(link.url, link.expanded_url);
        }
        if (context.images || quote) actual = actual.replace(/ https:\/\/t\.co\/\w+$/, '');
        if (normalize(actual) !== normalize(text)) throw uncertain();
    } else if (context.requireReceipt || text.includes('\n')) throw uncertain();
    const author = tweet.core?.user_results?.result?.legacy?.screen_name;
    const handle = typeof author === 'string' && /^\w{1,15}$/.test(author) ? author : 'i';
    return { id, url: `https://x.com/${handle}/status/${id}` };
}

async function confirm(page, context, text, capture, clickedAt) {
    const toast = `(() => {
        ${buildTwitterToastClassifierSource(context.id)}
        const fresh = Array.from(document.querySelectorAll('[role="alert"],[data-testid="toast"]'))
            .filter(el => el.__opencliBeforeSubmit !== ${JSON.stringify(context.mark)}
                && !el.closest('[hidden],[aria-hidden="true"]') && (el.offsetParent || el.getClientRects().length));
        return __twClassifySubmitToasts(fresh);
    })()`;
    for (let i = 0; i < 30; i++) {
        if (i) await (page.sleep ? page.sleep(0.5) : page.wait(0.5));
        if (capture) {
            const entries = (await page.readNetworkCapture({ retainIncomplete: true })).filter(entry => isCreation(entry, clickedAt));
            if (entries.length > 1) throw uncertain();
            if (entries.length) {
                // A retaining read also returns in-flight snapshots. Neither the
                // status nor one of the two bodies proves that capture is done.
                const [entry] = entries;
                if (entry.captureComplete === false || entry.requestBodyPending
                    || (!entry.captureComplete && (!entry.requestBodyPreview || !entry.responsePreview))) continue;
                return creationReceipt(entry, context, text);
            }
        }
        let result;
        try {
            result = unwrapBrowserResult(await page.evaluate(toast));
        } catch (error) {
            if (error?.message?.includes('Promise was collected')) continue;
            throw error;
        }
        if (result?.kind === 'error') return { failure: true };
        if (result?.kind !== 'success' || context.requireReceipt || text.includes('\n')) continue;
        if (result.id == null && result.url == null) return {};
        if (typeof result.id !== 'string' || result.id === context.id || parseTweetUrl(result.url).id !== result.id) throw uncertain();
        return { id: result.id, url: result.url };
    }
    throw uncertain();
}

async function submit(page, context, text, act, capture) {
    if (capture) await page.readNetworkCapture();
    const clicked = await act('submit').catch(() => { throw uncertain(); });
    if (clicked?.ok === false) requireReady(clicked);
    if (!Number.isFinite(clicked?.clickedAt) || clicked.ok !== true) throw uncertain();
    const receipt = await confirm(page, context, text, capture, clicked.clickedAt).catch(() => { throw uncertain(); });
    if (receipt.failure) throw new CommandExecutionError('X reported that the post failed.', 'Review the error shown in the X composer.');
    return receipt;
}

export async function publishTwitter(page, mode, args, { requireReceipt = false, deadline } = {}) {
    if (!page) throw new CommandExecutionError(`Browser session required for twitter ${mode}`);
    const text = String(args.text ?? '').replace(/\r\n?/g, '\n');
    if (!text.trim()) throw new ArgumentError('Post text cannot be empty.');
    const target = mode === 'post' ? null : parseTweetUrl(args.url);
    if ([args.image, args.images, args['image-url']].filter(value => value != null).length > 1) {
        throw new ArgumentError('Use only one of --image, --images or --image-url.');
    }
    const local = args.images != null ? resolveImagePaths(args.images) : args.image != null ? [resolveImagePath(args.image)] : [];
    const remote = args['image-url'] != null ? await downloadRemoteImage(args['image-url']) : null;
    try {
        const paths = remote ? [remote.absPath] : local;
        const context = { mode, id: target?.id || null, mark: randomUUID(), images: paths.length, requireReceipt, deadline };
        const act = async phase => unwrapBrowserResult(await evaluateOnce(page, actionScript(context, phase, text)));
        await openComposer(page, context, target, act);
        const capture = typeof page.readNetworkCapture === 'function' && await page.startNetworkCapture?.('/CreateTweet') === true;
        if (!capture && (requireReceipt || text.includes('\n'))) throw new CommandExecutionError(
            'Threads and multiline posts require a browser that can verify the complete published text.',
            'Update the browser extension before posting.');
        if (paths.length) {
            await attachComposerImages(page, paths, `[data-opencli-upload="${context.mark}"]`);
            requireReady(await act('focus'));
        }
        const typed = (page.nativeType && await tryNativeInput(() => page.nativeType(text)))
            || (page.insertText && await tryNativeInput(() => page.insertText(text), 'insert-text'));
        if (!typed) requireReady(await act('insert'));
        const receipt = await submit(page, context, text, act, capture);
        return [{
            status: 'success', message: messages[mode], text, ...receipt,
            ...(args.image ? { image: args.image } : {}),
            ...(mode === 'reply' && args.images ? { images: args.images } : {}),
            ...(remote ? { image_url: args['image-url'] } : {}),
        }];
    } finally {
        if (remote) rmSync(remote.cleanupDir, { recursive: true, force: true });
    }
}

export const __test__ = { actionScript, topLevelVisibleDialogs };
