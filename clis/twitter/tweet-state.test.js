import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { createInteractiveTwitterDomPage } from './test-dom-utils.js';
import './like.js';
import './unlike.js';
import './bookmark.js';
import './unbookmark.js';
import './retweet.js';
import './unretweet.js';

const url = 'https://x.com/alice/status/123';
const run = (page, name = 'like', input = url) => getRegistry().get('twitter/' + name).func(page, { url: input });
const button = id => `<button data-testid="${id}"></button>`;
const card = html => `<article><a href="${url}"><time>Target</time></a>${html}</article>`;
function fixture(html, extra = '', route = url) {
    const { dom, page } = createInteractiveTwitterDomPage(card(html) + extra, route);
    const doc = dom.window.document;
    const clicks = vi.fn();
    doc.addEventListener('click', event => clicks(event.target.dataset.testid), true);
    return { page, doc, clicks, win: dom.window };
}

describe.each([
    ['like', 'like', 'unlike', 'liked', 'already liked'],
    ['unlike', 'unlike', 'like', 'unliked', 'not liked (already unliked)'],
    ['bookmark', 'bookmark', 'removeBookmark', 'bookmarked', 'already bookmarked'],
    ['unbookmark', 'removeBookmark', 'bookmark', 'removed from bookmarks', 'not bookmarked (already removed)'],
    ['retweet', 'retweet', 'unretweet', 'retweeted', 'already retweeted', 'retweetConfirm'],
    ['unretweet', 'unretweet', 'retweet', 'unretweeted', 'not retweeted (already removed)', 'unretweetConfirm'],
])('twitter %s', (command, before, after, changed, already, confirm) => {
    it('changes only the requested post and verifies a newly rendered card', async () => {
        const { page, doc, clicks } = fixture(`<div data-testid="quoteTweet">${button(after)}</div>${button(before)}`);
        const showState = () => { doc.querySelector('article').outerHTML = card(button(after)); };
        doc.querySelector(`[data-testid="${before}"]`).onclick = () => {
            if (!confirm) return showState();
            doc.body.insertAdjacentHTML('beforeend', button(confirm));
            doc.body.lastElementChild.onclick = showState;
        };
        await expect(run(page, command)).resolves.toEqual([{ status: 'success', message: `Tweet successfully ${changed}.` }]);
        expect(page.goto).toHaveBeenCalledWith(url);
        expect(clicks.mock.calls.flat()).toEqual(confirm ? [before, confirm] : [before]);
    });

    it('does nothing if the requested state already holds', async () => {
        const { page, clicks } = fixture(button(after));
        await expect(run(page, command)).resolves.toEqual([{ status: 'success', message: `Tweet is ${already}.` }]);
        expect(clicks).not.toHaveBeenCalled();
    });

    it('rejects input before navigation and requires a browser', async () => {
        const { page } = fixture('');
        await expect(run(page, command, url + '/photo/1')).rejects.toMatchObject({ code: 'ARGUMENT' });
        await expect(run(page, command, 'https://example.org/?next=' + url)).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
        await expect(run(undefined, command)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });
});

it.each([
    ['duplicate controls', button('like').repeat(2)],
    ['both states', button('like') + button('unlike')],
    ['disabled', '<button aria-disabled="true" data-testid="like"></button>'],
    ['hidden', `<div hidden>${button('like')}</div>`],
    ['quoted', `<div role="link">${button('like')}</div>`],
    ['nested', `<article>${button('like')}</article>`],
    ['duplicate cards', button('like'), card(button('like'))],
    ['wrong route', button('like'), '', 'https://x.com/bob/status/456'],
])('fails before dispatch for %s', async (_, html, extra, route) => {
    const { page, clicks } = fixture(html, extra, route);
    await expect(run(page)).rejects.toMatchObject({ code: 'COMMAND_EXEC', exitCode: 1 });
    expect(clicks).not.toHaveBeenCalled();
});

it.each(['stale', 'duplicate', 'wrong article', 'changed target', 'disabled'])('never confirms a %s repost menu', async mode => {
    const confirm = button('retweetConfirm');
    const { page, doc, clicks } = fixture(button('retweet'), mode === 'stale' ? confirm : '');
    doc.querySelector('button').onclick = () => {
        if (mode === 'stale') return;
        if (mode === 'changed target') doc.querySelector('article').remove();
        doc.body.insertAdjacentHTML('beforeend', mode === 'wrong article' ? `<article>${confirm}</article>` : confirm);
        if (mode === 'duplicate') doc.body.insertAdjacentHTML('beforeend', confirm);
        if (mode === 'disabled') doc.body.lastElementChild.disabled = true;
    };
    await expect(run(page, 'retweet')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(clicks.mock.calls.flat()).not.toContain('retweetConfirm');
});

it.each(['detached', 'unchanged', 'optimistic rollback', 'missing repost receipt'])('keeps %s uncertain after one dispatch', async mode => {
    const repost = mode === 'missing repost receipt';
    const { page, doc, win, clicks } = fixture(button(repost ? 'retweet' : 'like'));
    doc.querySelector('button').onclick = event => {
        if (repost) doc.body.insertAdjacentHTML('beforeend', button('retweetConfirm'));
        if (mode === 'detached') {
            doc.querySelector('article').remove();
            event.target.dataset.testid = 'unlike';
        }
        if (mode === 'optimistic rollback') {
            event.target.dataset.testid = 'unlike';
            win.setTimeout = callback => { event.target.dataset.testid = 'like'; callback(); };
        }
    };
    await expect(run(page, repost ? 'retweet' : 'like')).rejects.toMatchObject({
        code: 'TIMEOUT', exitCode: 75, outcome: 'unknown', hint: expect.stringContaining('may already have succeeded'),
    });
    expect(clicks.mock.calls.flat()).toEqual(repost ? ['retweet', 'retweetConfirm'] : ['like']);
});

it('uses a single non-replaying call and checks its receipt', async () => {
    const { page } = fixture(button('unlike'));
    const evaluate = page.evaluate;
    page.evaluateOnce = vi.fn(async script => ({ session: 'twitter', data: await evaluate(script) }));
    page.evaluate = vi.fn();
    await expect(run(page)).resolves.toEqual([{ status: 'success', message: 'Tweet is already liked.' }]);
    expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
    page.evaluateOnce.mockResolvedValueOnce({ ok: true });
    await expect(run(page)).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(page.evaluate).not.toHaveBeenCalled();
});

it.each([true, false])('waits for a delayed bookmark update only on the requested post (confirmed %s)', async confirmed => {
    vi.useFakeTimers();
    const other = `<article><a href="/bob/status/456"><time>Other</time></a>${button('removeBookmark')}</article>`;
    const { page, doc, win, clicks } = fixture(button('bookmark'), other);
    try {
        win.setTimeout = setTimeout;
        const save = doc.querySelector('button');
        save.onclick = () => {
            if (confirmed) setTimeout(() => { save.dataset.testid = 'removeBookmark'; }, 1500);
        };
        const outcome = run(page, 'bookmark').catch(error => error);
        await vi.runAllTimersAsync();
        expect(clicks.mock.calls.flat()).toEqual(['bookmark']);
        if (confirmed) expect(await outcome).toEqual([{ status: 'success', message: 'Tweet successfully bookmarked.' }]);
        else expect(await outcome).toMatchObject({ code: 'TIMEOUT', exitCode: 75, outcome: 'unknown' });
    } finally {
        vi.useRealTimers();
        win.close();
    }
});

describe('modern X aria-label layout (no data-testid, no <time>)', () => {
    it.each([
        ['retweet', '15768 reposts. Repost', '15769 reposts. Reposted', 'Repost', 'Tweet successfully retweeted.'],
        ['like', '65985 Likes. Like', '65986 Likes. Liked', null, 'Tweet successfully liked.'],
        ['bookmark', '9740 Bookmarks. Bookmark', '9741 Bookmarks. Bookmarked', null, 'Tweet successfully bookmarked.'],
    ])('executes twitter %s using aria-label controls without data-testid', async (command, beforeLabel, afterLabel, menuText, expectedMsg) => {
        const html = `<article><a href="${url}">10:45 AM · Dec 25, 2026</a><button aria-label="${beforeLabel}"></button></article>`;
        const { dom, page } = createInteractiveTwitterDomPage(html, url);
        const doc = dom.window.document;
        const btn = doc.querySelector('button');
        btn.onclick = () => {
            if (!menuText) {
                btn.setAttribute('aria-label', afterLabel);
                return;
            }
            doc.body.insertAdjacentHTML('beforeend', `<div role="menuitem">${menuText}</div>`);
            doc.body.lastElementChild.onclick = () => {
                btn.setAttribute('aria-label', afterLabel);
            };
        };
        await expect(run(page, command)).resolves.toEqual([{ status: 'success', message: expectedMsg }]);
    });

    it('matches a modern X focal video/sort-replies card with a Tailwind button Repost popup and reply quoting the focal tweet', async () => {
        const focal = `<article><a href="${url}/video/1">Video</a><button aria-label="15771 reposts. Repost"></button><button aria-label="9741 Bookmarks. Bookmark"></button><button aria-label="Sort replies: Relevant"></button></article>`;
        const reply = `<article><a href="${url}">quoted</a><button aria-label="2 reposts. Repost"></button></article>`;
        const { dom, page } = createInteractiveTwitterDomPage(focal + reply, url);
        const doc = dom.window.document;
        const btn = doc.querySelector('article button[aria-label*="Repost"]');
        btn.onclick = () => {
            doc.body.insertAdjacentHTML('beforeend', '<button><div class="relative min-w-0 flex-1">Repost</div></button>');
            doc.body.lastElementChild.onclick = () => {
                btn.setAttribute('aria-label', '15772 reposts. Reposted');
            };
        };
        await expect(run(page, 'retweet')).resolves.toEqual([{ status: 'success', message: 'Tweet successfully retweeted.' }]);
    });
});
