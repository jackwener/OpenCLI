/**
 * Shared helpers for the read-only Threads (threads.com) adapter.
 *
 * Threads ships the first page of data as Relay JSON inside
 * <script type="application/json"> tags, streams later payloads (for example
 * a post's direct_replies) as additional script tags, and loads further pages
 * through XHR GraphQL responses while scrolling.
 *
 * Posts are read only from the connection that answers the command, never by
 * collecting every post-shaped object:
 *
 *   search   data.searchResults.edges[].node.thread.thread_items[].post
 *   profile  data.mediaData.edges[].node.thread_items[].post
 *   post     data.media (the requested post itself)
 *            data.media.text_post_app_info.direct_replies.edges[].node.posts.edges[0].node
 *
 * Anything else under `data` (relatedPosts and other recommendation modules)
 * is ignored by construction. Nodes are deduped by pk and keep the order in
 * which the server delivered them, so top/recent ordering is preserved.
 */
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

export const THREADS_ORIGIN = 'https://www.threads.com';

export function unwrapEvaluateResult(payload) {
    if (payload && !Array.isArray(payload) && typeof payload === 'object' && 'session' in payload && 'data' in payload) {
        return payload.data;
    }
    return payload;
}

export function parseLimit(value, fallback, { min = 1, max = 100 } = {}) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) {
        throw new ArgumentError(`--limit must be an integer between ${min} and ${max}`);
    }
    return n;
}

/**
 * Create the accumulator shared by every payload of one page visit.
 * Must stay self-contained: serialized into the page together with ingestDocument.
 */
export function createStore() {
    return { posts: new Map(), pages: {}, replyPages: new Map(), seq: 0 };
}

/**
 * Add the posts of one decoded Relay/GraphQL document to `store`.
 * `kind` tags where a post came from: search | profile | main | reply.
 * Reply connections retain independent page_info per parent media ID.
 *
 * Must stay self-contained: it is serialized into the page with toString().
 */
export function ingestDocument(doc, store) {
    const isPost = (n) => !!(n && typeof n === 'object' && n.pk && n.code && n.user && n.user.username && 'caption' in n);
    const countOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const add = (n, kind, parent) => {
        if (!isPost(n)) return;
        const pk = String(n.pk);
        // A different connection can deliver this PK first (including another
        // thread's reply stream). It must not suppress the requested result.
        const key = kind === 'search' ? pk : JSON.stringify([kind, parent, pk]);
        if (store.posts.has(key)) return;
        const info = n.text_post_app_info || {};
        store.posts.set(key, {
            pk,
            code: n.code,
            author: n.user.username,
            text: (n.caption && n.caption.text) || '',
            likes: countOrNull(n.like_count),
            replies: countOrNull(info.direct_reply_count),
            reposts: countOrNull(info.repost_count),
            quotes: countOrNull(info.quote_count),
            is_reply: !!info.is_reply,
            reply_to: (info.reply_to_author && info.reply_to_author.username) || '',
            taken_at: n.taken_at || 0,
            kind,
            media_id: n.id ? String(n.id) : '',
            parent: parent || '',
            seq: store.seq++,
        });
    };
    const arr = (v) => (Array.isArray(v) ? v : []);
    const page = (kind, conn, parent) => {
        const info = conn && conn.page_info;
        if (typeof info?.has_next_page !== 'boolean') return;
        const state = { hasNext: info.has_next_page, cursor: info.end_cursor || '' };
        if (kind === 'reply') store.replyPages.set(parent, state);
        else store.pages[kind] = state;
    };
    const read = (data) => {
        if (data.searchResults) {
            for (const edge of arr(data.searchResults.edges)) {
                for (const item of arr(edge && edge.node && edge.node.thread && edge.node.thread.thread_items)) add(item && item.post, 'search');
            }
            page('search', data.searchResults);
        }
        if (data.mediaData) {
            for (const edge of arr(data.mediaData.edges)) {
                for (const item of arr(edge && edge.node && edge.node.thread_items)) add(item && item.post, 'profile');
            }
            page('profile', data.mediaData);
        }
        if (data.media) {
            add(data.media, 'main');
            const replies = data.media.text_post_app_info && data.media.text_post_app_info.direct_replies;
            if (replies && data.media.id) {
                const parent = String(data.media.id);
                for (const edge of arr(replies.edges)) {
                    // Each edge is a conversation. Later posts in that
                    // conversation reply to the first reply, not to the target.
                    add(edge?.node?.posts?.edges?.[0]?.node, 'reply', parent);
                }
                page('reply', replies, parent);
            }
        }
    };
    // Relay wraps `data` in require[..][..].__bbox.result; descend through
    // wrappers only, never into a post.
    const walk = (n, depth) => {
        if (!n || typeof n !== 'object' || depth > 40 || isPost(n)) return;
        if (Array.isArray(n)) {
            for (const x of n) walk(x, depth + 1);
            return;
        }
        if (n.data && typeof n.data === 'object' && !Array.isArray(n.data)) read(n.data);
        for (const k of Object.keys(n)) {
            if (k !== 'data') walk(n[k], depth + 1);
        }
    };
    walk(doc, 0);
    return store;
}

/**
 * Decode one script-tag or XHR body. GraphQL responses may carry the
 * `for (;;);` guard and may be newline-delimited JSON chunks.
 * Must stay self-contained: it is serialized into the page with toString().
 */
export function ingestPayloadText(text, store, ingest) {
    if (!text || !/"(?:searchResults|mediaData|media)"/.test(text)) return;
    const body = text.replace(/^for \(;;\);/, '');
    for (const chunk of body.split(/\n(?=\{)/)) {
        let parsed;
        try {
            parsed = JSON.parse(chunk);
        } catch {
            continue;
        }
        ingest(parsed, store);
    }
}

/**
 * The posts a command will actually return, before any limit is applied.
 * Shared by the in-page collector (so the limit counts only matching posts)
 * and the row builders. A reply counts only when its parent media id equals
 * the media id of the requested post.
 */
export function selectPosts(posts, { kind, author, withReplies, code } = {}) {
    if (kind === 'profile') {
        const target = String(author || '').toLowerCase();
        return posts.filter((p) => p.kind === 'profile' && p.author.toLowerCase() === target && (withReplies || !p.is_reply));
    }
    if (kind === 'reply') {
        const main = posts.find((p) => p.kind === 'main' && p.code === code && (!author || p.author.toLowerCase() === author.toLowerCase()));
        if (!main || !main.media_id) return [];
        return posts.filter((p) => p.kind === 'reply' && p.parent === main.media_id && p.pk !== main.pk
            && (!p.reply_to || p.reply_to.toLowerCase() === main.author.toLowerCase()));
    }
    return posts.filter((p) => p.kind === kind);
}

/**
 * Build the in-page collector. It waits for the Relay payload, then scrolls
 * gently (small steps with jittered pauses, so the site is not hammered) until
 * `limit` posts of `kind` are seen, `scrolls` rounds pass, the connection
 * reports no next page, or three rounds in a row add nothing.
 *
 * `stop` in the result says why it ended: limit | exhausted | stalled | scroll_cap
 * | redirected | blocked. A block may indicate rate limiting, a challenge, or a login wall.
 */
export function buildCollectorJs({ limit, scrolls, kind, author = '', withReplies = false, code = '', query = '', sort = 'top' }) {
    return `
      (async () => {
        const ingestDocument = ${ingestDocument.toString()};
        const ingestPayloadText = ${ingestPayloadText.toString()};
        const selectPosts = ${selectPosts.toString()};
        const createStore = ${createStore.toString()};
        const KIND = ${JSON.stringify(kind)};
        const SELECT = ${JSON.stringify({ kind, author, withReplies, code })};
        const QUERY = ${JSON.stringify(query)};
        const RECENT = ${sort === 'recent'};
        const LIMIT = ${Number(limit)};
        const SCROLLS = ${Number(scrolls)};
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const store = createStore();
        const ingest = (t) => ingestPayloadText(t, store, ingestDocument);
        const challenged = () => /^\\/(challenge|checkpoint|accounts\\/suspended)/.test(location.pathname);

        const scripts = () => Array.from(document.querySelectorAll('script[type="application/json"]'));
        const login = () => !!document.querySelector('a[href^="/login"]') || location.pathname.startsWith('/login');
        // Logged-out search can silently redirect recent to top.
        function viewMismatch() {
          if (KIND === 'search' && QUERY) {
            const params = new URLSearchParams(location.search);
            if (params.get('q') !== QUERY) return 'search query';
            if ((params.get('filter') === 'recent') !== RECENT) return 'search sort order';
          }
          if (KIND === 'profile' && SELECT.withReplies && !/\\/replies\\/?$/.test(location.pathname)) return 'replies tab';
          return '';
        }
        // Leave room for the last pause and serialization before the 30s CDP timeout.
        const deadline = Date.now() + 25000;
        const seen = new WeakSet();
        const ingestScripts = () => {
          for (const s of scripts()) {
            if (seen.has(s)) continue;
            seen.add(s);
            ingest(s.textContent);
          }
        };
        const all = () => Array.from(store.posts.values());
        const main = () => all().find(p => p.kind === 'main' && p.code === SELECT.code &&
            (!SELECT.author || p.author.toLowerCase() === SELECT.author.toLowerCase()));
        const connection = () => KIND === 'reply' ? store.replyPages.get(main()?.media_id) : store.pages[KIND];
        const count = () => selectPosts(all(), SELECT).length;
        const ready = () => KIND === 'reply' ? !!main() : count() > 0;
        let blocked = '';
        let stop = 'scroll_cap';
        let stale = 0;
        let active = true;

        // Decode only first-party GraphQL responses and drop the raw bodies
        // immediately. No persistent response queue or unbounded status log.
        const proto = XMLHttpRequest.prototype;
        const origSend = proto.send;
        const listeners = new Set();
        function capture() {
          listeners.delete(this);
          if (!active) return;
          try {
            const url = new URL(this.responseURL);
            if (!['www.threads.com', 'threads.com', 'www.threads.net', 'threads.net'].includes(url.hostname)
                || !/^\\/(?:api\\/)?graphql(?:\\/query)?\\/?$/.test(url.pathname)) return;
            if (this.status === 429) blocked = 'rate_limit';
            else if (this.status === 401) blocked = 'login';
            else if (this.status === 403) blocked = 'challenge';
            else if (this.responseType === 'json') ingestDocument(this.response, store);
            else if (typeof this.responseText === 'string') ingest(this.responseText);
          } catch { /* network failures and non-text responses carry no Relay data */ }
        }
        function scopedSend(...args) {
          if (active && listeners.size < 50) {
            listeners.add(this);
            this.addEventListener('load', capture, { once: true });
          }
          return origSend.apply(this, args);
        }
        function done() {
          ingestScripts();
          if (challenged()) blocked = 'challenge';
          if (location.pathname.startsWith('/login') && !blocked) blocked = 'login';
          if (blocked) stop = 'blocked';
          else if (viewMismatch()) stop = 'redirected';
          else if (ready() && count() >= LIMIT) stop = 'limit';
          else if (connection()?.hasNext === false) stop = 'exhausted';
          else if (Date.now() >= deadline) stop = 'scroll_cap';
          else return false;
          return true;
        }
        try {
          proto.send = scopedSend;
          for (let i = 0; i < 40 && !done() && !ready(); i++) await sleep(300);
          for (let i = 0; i < SCROLLS && !done(); i++) {
            const before = count();
            const cursor = connection()?.cursor;
            for (let k = 0; k < 8 && !done(); k++) {
              window.scrollBy(0, 500);
              await sleep(450 + Math.random() * 300);
            }
            if (done()) break;
            await sleep(2000);
            if (done()) break;
            stale = count() === before && connection()?.cursor === cursor ? stale + 1 : 0;
            if (stale >= 3) { stop = 'stalled'; break; }
          }
        } finally {
          active = false;
          if (proto.send === scopedSend) proto.send = origSend;
          for (const xhr of listeners) xhr.removeEventListener('load', capture);
          listeners.clear();
        }
        const mismatch = blocked ? '' : viewMismatch();
        return { posts: mismatch ? [] : all(), stop, blocked, mismatch, loginLink: login() };
      })()
    `;
}

function isNavigationRejected(error) {
    return /Navigation rejected/i.test(String(error?.message || error));
}

/**
 * The browser bridge intermittently rejects navigating a reused automation
 * window. Same recovery as clis/google/images.js: retry once in a fresh
 * window, then fall back to opening the URL in a new tab.
 */
async function navigate(page, url) {
    try {
        await page.goto(url);
        return;
    } catch (error) {
        if (!isNavigationRejected(error)) throw error;
    }
    if (typeof page.closeWindow === 'function') {
        await page.closeWindow().catch(() => {});
    }
    try {
        await page.goto(url);
    } catch (error) {
        if (!isNavigationRejected(error)) throw error;
        if (typeof page.newTab === 'function' && typeof page.setActivePage === 'function') {
            const pageId = await page.newTab(url);
            if (pageId) {
                await page.setActivePage(pageId);
                return;
            }
        }
        throw error;
    }
}

export async function collectPosts(page, url, options) {
    await navigate(page, url);
    await page.wait(4);
    const result = unwrapEvaluateResult(await page.evaluate(buildCollectorJs(options)));
    if (!result || typeof result !== 'object' || !Array.isArray(result.posts)) {
        throw new CommandExecutionError('Unexpected Threads collector result shape.');
    }
    return result;
}

/**
 * Validate the shaped rows, not the raw collector output. An empty result is
 * a typed error: login wall, rate limit / challenge, or nothing rendered.
 * Rows that arrived before pagination stopped are returned, with a warning on
 * stderr saying why the list may be shorter than asked.
 */
export function requireRows(rows, result, what, detail = 'No matching posts were rendered; the page markup may have changed.', limit = Infinity, warn = (m) => process.stderr.write(`${m}\n`)) {
    if (result.mismatch) {
        const message = `Threads did not preserve the requested ${result.mismatch}.`;
        if (result.loginLink) throw new AuthRequiredError('www.threads.com', message);
        throw new CommandExecutionError(message, 'Check the selected view in the automation browser.');
    }
    if (rows.length === 0) {
        if (result.blocked === 'rate_limit') {
            throw new CommandExecutionError(`Threads ${what} was rate limited (HTTP 429)`, 'Wait several minutes before retrying; slow down repeated runs.');
        }
        if (result.blocked === 'challenge') {
            throw new CommandExecutionError(`Threads ${what} hit a login challenge`, 'Open threads.com in the automation browser and complete the challenge, then retry.');
        }
        if (result.loginLink || result.blocked === 'login') {
            throw new AuthRequiredError('www.threads.com', `Threads ${what} returned nothing while logged out`);
        }
        throw new EmptyResultError(`threads ${what}`, detail);
    }
    const cut = result.blocked === 'rate_limit' ? 'rate limited (HTTP 429)'
        : result.blocked === 'challenge' ? 'interrupted by a login challenge'
        : result.blocked === 'login' ? 'requires login'
        : result.stop === 'stalled' ? 'stopped loading more pages'
        : result.stop === 'scroll_cap' ? 'stopped at the scroll or time cap'
        : result.loginLink && result.stop === 'exhausted' ? 'ended in a logged-out preview'
        : '';
    if (cut && rows.length < limit) {
        warn(`threads ${what}: partial result, ${rows.length} of ${limit} requested; pagination ${cut}.`);
    }
    return rows;
}

/** Accept a post URL (threads.com or threads.net) or a bare shortcode. */
export function parsePostTarget(raw) {
    const s = String(raw ?? '').trim();
    const m = s.match(/^https?:\/\/(?:www\.)?threads\.(?:com|net)\/@([A-Za-z0-9._]{1,30})\/post\/([A-Za-z0-9_-]+)\/?(?:[?#].*)?$/i);
    if (m) return { url: `${THREADS_ORIGIN}/@${m[1]}/post/${m[2]}`, code: m[2], author: m[1] };
    if (/^[A-Za-z0-9_-]{6,}$/.test(s)) return { url: `${THREADS_ORIGIN}/t/${s}`, code: s };
    throw new ArgumentError('Expected a Threads post URL (https://www.threads.com/@user/post/CODE) or a post shortcode');
}

/** Accept `name`, `@name`, or a profile URL. */
export function parseUsername(raw) {
    const s = String(raw ?? '').trim();
    const name = (s.match(/^https?:\/\/(?:www\.)?threads\.(?:com|net)\/@([A-Za-z0-9._]{1,30})(?:\/replies)?\/?(?:[?#].*)?$/i)?.[1] ?? s).replace(/^@/, '');
    if (!/^[A-Za-z0-9._]{1,30}$/.test(name)) throw new ArgumentError(`Invalid Threads username: ${s}`);
    return name;
}

export function searchUrl(query, sort) {
    const filter = sort === 'recent' ? '&filter=recent' : '';
    return `${THREADS_ORIGIN}/search?q=${encodeURIComponent(query)}&serp_type=default${filter}`;
}

export function postUrl(p) {
    return `${THREADS_ORIGIN}/@${p.author}/post/${p.code}`;
}

export function isoDate(ts) {
    return ts ? new Date(ts * 1000).toISOString().replace('.000Z', 'Z') : '';
}

export function oneLine(text, max = 280) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function searchRows(posts, limit) {
    return selectPosts(posts, { kind: 'search' })
        .slice(0, limit)
        .map((p, i) => ({
            rank: i + 1,
            author: p.author,
            text: oneLine(p.text),
            likes: p.likes,
            replies: p.replies,
            reposts: p.reposts,
            published_at: isoDate(p.taken_at),
            url: postUrl(p),
        }));
}

/**
 * The requested post (matched by shortcode) followed by its direct replies in
 * delivery order. Streamed reply documents carry only the parent's media id,
 * so a reply is accepted only when that id equals the main post's.
 */
export function postRows(posts, code, limit, author = '') {
    const main = posts.find((p) => p.kind === 'main' && p.code === code && (!author || p.author.toLowerCase() === author.toLowerCase()));
    if (!main) return [];
    const replies = selectPosts(posts, { kind: 'reply', code, author }).slice(0, limit);
    const row = (p, type) => ({
        type,
        author: p.author,
        text: oneLine(p.text, 1000),
        likes: p.likes,
        replies: p.replies,
        published_at: isoDate(p.taken_at),
        url: postUrl(p),
    });
    return [row(main, 'post'), ...replies.map((p) => row(p, p.author === main.author ? 'author-reply' : 'reply'))];
}

/** Posts on the profile feed written by `username`, in the order the profile delivered them. */
export function userRows(posts, username, limit, withReplies) {
    return selectPosts(posts, { kind: 'profile', author: username, withReplies })
        .slice(0, limit)
        .map((p, i) => ({
            rank: i + 1,
            author: p.author,
            text: oneLine(p.text),
            likes: p.likes,
            replies: p.replies,
            reposts: p.reposts,
            is_reply: p.is_reply,
            published_at: isoDate(p.taken_at),
            url: postUrl(p),
        }));
}
