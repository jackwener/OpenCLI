import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError } from '@jackwener/opencli/errors';
import { extractRedditMedia, fetchRedditListing, throwRedditFetchFailure, unwrapEvaluateResult } from './api.js';

// Runs in the page after navigating to /r/<sub>/<sort>/; must stay self-contained
// (embedded with `.toString()`). Reads Reddit's server-rendered <shreddit-post>
// elements, scrolling until `limit` posts are loaded or the feed stops growing.
// Promoted posts are <shreddit-ad-post> and are not matched.
export async function readSubredditPagePosts(limit) {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const count = () => document.querySelectorAll('shreddit-post').length;
    for (let i = 0; i < 40 && !count(); i++) {
        const pathname = (typeof location !== 'undefined' && location.pathname) || '';
        const bodyText = (document.body && document.body.innerText) || (document.body && document.body.textContent) || '';
        if (/blocked by network security/i.test(bodyText)) return { kind: 'blocked' };
        if (/too many requests|HTTP ERROR 429/i.test(bodyText)) return { kind: 'rate-limited' };
        if (/^\/login\b/i.test(pathname) || /you must be logged in|this is a private community|is a private community/i.test(bodyText)) {
            return { kind: 'auth', detail: 'Subreddit page requires login or community membership.' };
        }
        if (/doesn['’]t have any posts yet|there are no posts in this subreddit/i.test(bodyText)) {
            return { kind: 'empty', posts: [] };
        }
        await sleep(250);
    }
    const deadline = Date.now() + 25_000;
    let last = -1;
    let stagnant = 0;
    for (let i = 0; i < 15 && Date.now() < deadline; i++) {
        const n = count();
        if (n >= limit) break;
        if (n === last) {
            stagnant += 1;
            if (stagnant >= 2) break;
        } else {
            stagnant = 0;
            last = n;
        }
        window.scrollTo(0, document.body.scrollHeight);
        await sleep(1500);
    }
    const posts = [];
    const seen = new Set();
    for (const el of document.querySelectorAll('shreddit-post')) {
        const attr = name => el.getAttribute(name) || '';
        const id = attr('id').replace(/^t3_/, '');
        const permalink = attr('permalink');
        if (!id || !permalink || seen.has(id)) continue;
        seen.add(id);
        const ts = Date.parse(attr('created-timestamp'));
        const contentHref = attr('content-href');
        const body = el.querySelector('[slot="text-body"]');
        posts.push({
            id,
            title: attr('post-title'),
            subreddit: attr('subreddit-prefixed-name'),
            author: attr('author'),
            upvotes: Number(attr('score')) || 0,
            comments: Number(attr('comment-count')) || 0,
            url: 'https://www.reddit.com' + permalink,
            created_utc: Number.isFinite(ts) ? Math.floor(ts / 1000) : 0,
            selftext: body ? (body.innerText || body.textContent || '').trim() : '',
            post_hint: attr('post-type'),
            url_overridden_by_dest: contentHref && !contentHref.includes(permalink) ? contentHref : '',
            preview_image_url: '',
            gallery_urls: [],
        });
    }
    return { kind: 'ok', posts };
}

// Fallback for SECURITY_BLOCK on the listing JSON (#2720, #2771): the same logged-in
// session is still served the subreddit page itself when navigated to, and the page
// carries the listing fields as <shreddit-post> attributes. Returns rows in the
// command's column shape, or null when the page is blocked too or shows no posts.
// `preview_image_url` and `gallery_urls` are not on the feed card and stay empty.
async function readSubredditPage(page, sub, sort, time, limit) {
    let url = 'https://www.reddit.com/r/' + encodeURIComponent(sub) + '/' + encodeURIComponent(sort) + '/';
    if ((sort === 'top' || sort === 'controversial') && time) url += '?t=' + encodeURIComponent(time);
    await page.goto(url);
    const result = unwrapEvaluateResult(await page.evaluate(`(async () => {
      const readSubredditPagePosts = ${readSubredditPagePosts.toString()};
      try {
        return await readSubredditPagePosts(${Number(limit)});
      } catch (error) {
        return { kind: 'exception', detail: String(error && error.message || error) };
      }
    })()`));
    if (result?.kind === 'rate-limited') {
        throwRedditFetchFailure({ reason: 'rate-limited', status: 429, url }, url);
    }
    if (result?.kind === 'auth') {
        throw new AuthRequiredError('reddit.com', result.detail || `Reddit ${url} requires login.`);
    }
    if (result?.kind === 'empty') return [];
    if (result?.kind !== 'ok' || !Array.isArray(result.posts) || !result.posts.length) return null;
    return result.posts;
}

cli({
    site: 'reddit',
    name: 'subreddit',
    access: 'read',
    description: 'Get posts from a specific Subreddit',
    domain: 'reddit.com',
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'name', type: 'string', required: true, positional: true, help: 'Subreddit name (no `r/` prefix; e.g. `python`)' },
        {
            name: 'sort',
            type: 'string',
            default: 'hot',
            help: 'Sorting method: hot, new, top, rising, controversial',
        },
        {
            name: 'time',
            type: 'string',
            default: 'all',
            help: 'Time filter for top/controversial: hour, day, week, month, year, all',
        },
        { name: 'limit', type: 'int', default: 15 },
    ],
    columns: ['id', 'title', 'subreddit', 'author', 'upvotes', 'comments', 'url', 'created_utc', 'selftext', 'post_hint', 'url_overridden_by_dest', 'preview_image_url', 'gallery_urls'],
    func: async (page, kwargs) => {
        let sub = String(kwargs.name ?? '');
        if (sub.startsWith('r/')) sub = sub.slice(2);
        const sort = String(kwargs.sort ?? 'hot');
        const time = kwargs.time ?? 'all';
        const limit = kwargs.limit ?? 15;
        let path = '/r/' + encodeURIComponent(sub) + '/' + encodeURIComponent(sort) + '.json?limit=' + limit + '&raw_json=1';
        if ((sort === 'top' || sort === 'controversial') && time) {
            path += '&t=' + encodeURIComponent(time);
        }
        let children;
        try {
            children = await fetchRedditListing(page, path);
        } catch (error) {
            // Only the network-security block falls back; rate limits, login walls and
            // malformed listings stay terminal.
            if (error?.code !== 'SECURITY_BLOCK') throw error;
            const rows = await readSubredditPage(page, sub, sort, time, limit);
            if (!rows) throw error;
            return rows.slice(0, limit);
        }
        return children.slice(0, limit).map(c => ({
            id: c.data.id,
            title: c.data.title,
            subreddit: c.data.subreddit_name_prefixed,
            author: c.data.author,
            upvotes: c.data.score,
            comments: c.data.num_comments,
            url: 'https://www.reddit.com' + c.data.permalink,
            created_utc: c.data.created_utc,
            selftext: c.data.selftext || '',
            ...extractRedditMedia(c.data),
        }));
    },
});
