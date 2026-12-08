import { createContext, runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './subreddit.js';

// Body Reddit served for blocked .json requests in #2720 / #2771.
const NETWORK_SECURITY_PAGE = '<body class=theme-beta><div><p>You\'ve been blocked by network security.</p>'
  + '<p>To continue, log in to your Reddit account or use your developer token</p></div></body>';

function response(body, { status = 200, type = 'application/json; charset=UTF-8' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url: '',
    headers: { get: name => (name.toLowerCase() === 'content-type' ? type : null) },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

// Page whose JSON fetches go to `fetch`; after goto() it evaluates against `html`.
function browserPage(fetch, html) {
  const page = { goto: vi.fn(), evaluate: null };
  page.evaluate = async code => {
    const { window } = new JSDOM(page.goto.mock.calls.length ? html : '<body></body>');
    window.scrollTo = vi.fn();
    return runInContext(code, createContext({ fetch, document: window.document, window, setTimeout }));
  };
  return page;
}

const POST_PAGE = `<body>
  <shreddit-ad-post id="t3_ad1" permalink="/r/pics/comments/ad1/promo/" post-title="Promoted"></shreddit-ad-post>
  <shreddit-post id="t3_abc" permalink="/r/pics/comments/abc/photo/" post-title="Photo" author="Alice"
    subreddit-prefixed-name="r/pics" score="12" comment-count="3" post-type="image"
    created-timestamp="2026-11-30T14:26:24.394000+0000" content-href="https://i.redd.it/main.jpg"></shreddit-post>
  <shreddit-post id="t3_def" permalink="/r/pics/comments/def/question/" post-title="Question" author="Bob"
    subreddit-prefixed-name="r/pics" score="5" comment-count="0" post-type="text"
    created-timestamp="2026-11-30T08:00:00+0000" content-href="https://www.reddit.com/r/pics/comments/def/question/">
    <div slot="text-body"> Body text </div>
  </shreddit-post>
</body>`;

const command = () => getRegistry().get('reddit/subreddit');

describe('reddit/subreddit page fallback on SECURITY_BLOCK', () => {
  it('reads <shreddit-post> rows from the subreddit page when the listing JSON is blocked', async () => {
    const fetch = vi.fn().mockResolvedValue(response(NETWORK_SECURITY_PAGE, { status: 403, type: 'text/html' }));
    const page = browserPage(fetch, POST_PAGE);
    const rows = await command().func(page, { name: 'r/pics', sort: 'top', time: 'week', limit: 2 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(page.goto).toHaveBeenCalledWith('https://www.reddit.com/r/pics/top/?t=week');
    expect(rows).toEqual([
      expect.objectContaining({ id: 'abc', title: 'Photo', subreddit: 'r/pics', author: 'Alice', upvotes: 12, comments: 3,
        url: 'https://www.reddit.com/r/pics/comments/abc/photo/', created_utc: 1796048784, selftext: '',
        post_hint: 'image', url_overridden_by_dest: 'https://i.redd.it/main.jpg', preview_image_url: '', gallery_urls: [] }),
      expect.objectContaining({ id: 'def', title: 'Question', selftext: 'Body text', post_hint: 'text', url_overridden_by_dest: '' }),
    ]);
  });

  it('respects --limit on the page fallback', async () => {
    const fetch = vi.fn().mockResolvedValue(response(NETWORK_SECURITY_PAGE, { status: 403, type: 'text/html' }));
    const rows = await command().func(browserPage(fetch, POST_PAGE), { name: 'pics', limit: 1 });
    expect(rows.map(r => r.id)).toEqual(['abc']);
  });

  it('keeps SECURITY_BLOCK when the subreddit page is blocked too', async () => {
    const fetch = vi.fn().mockResolvedValue(response(NETWORK_SECURITY_PAGE, { status: 403, type: 'text/html' }));
    const page = browserPage(fetch, NETWORK_SECURITY_PAGE);
    await expect(command().func(page, { name: 'pics', limit: 2 })).rejects.toMatchObject({ code: 'SECURITY_BLOCK' });
    expect(page.goto).toHaveBeenCalledWith('https://www.reddit.com/r/pics/hot/');
  });

  it('does not fall back on a rate limit', async () => {
    const fetch = vi.fn().mockResolvedValue(response('<html>Too Many Requests</html>', { status: 429, type: 'text/html' }));
    const page = browserPage(fetch, POST_PAGE);
    await expect(command().func(page, { name: 'pics', limit: 2 })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('does not navigate when the listing JSON works', async () => {
    const fetch = vi.fn().mockResolvedValue(response({ data: { children: [{ data: { id: 'x', title: 'T', permalink: '/r/pics/comments/x' } }] } }));
    const page = browserPage(fetch, POST_PAGE);
    const rows = await command().func(page, { name: 'pics', limit: 2 });
    expect(rows.map(r => r.id)).toEqual(['x']);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('propagates RATE_LIMITED when the fallback page is rate-limited', async () => {
    const fetch = vi.fn().mockResolvedValue(response(NETWORK_SECURITY_PAGE, { status: 403, type: 'text/html' }));
    const page = browserPage(fetch, '<body><p>Too Many Requests</p></body>');
    await expect(command().func(page, { name: 'pics', limit: 2 })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('surfaces AUTH_REQUIRED when the fallback page requires login or membership', async () => {
    const fetch = vi.fn().mockResolvedValue(response(NETWORK_SECURITY_PAGE, { status: 403, type: 'text/html' }));
    const page = browserPage(fetch, '<body><p>This is a private community.</p></body>');
    await expect(command().func(page, { name: 'pics', limit: 2 })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('deduplicates posts and tolerates a slow scroll tick before stopping', async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn().mockResolvedValue(response(NETWORK_SECURITY_PAGE, { status: 403, type: 'text/html' }));
      const dom = new JSDOM(`<body>
        <shreddit-post id="t3_abc" permalink="/r/pics/comments/abc/one/" post-title="One" author="Alice" subreddit-prefixed-name="r/pics" score="10" comment-count="1"></shreddit-post>
        <shreddit-post id="t3_abc" permalink="/r/pics/comments/abc/one/" post-title="One Dup" author="Alice" subreddit-prefixed-name="r/pics" score="10" comment-count="1"></shreddit-post>
      </body>`);
      let scrolls = 0;
      dom.window.scrollTo = vi.fn(() => {
        scrolls += 1;
        // First scroll returns slowly (no new DOM yet); second scroll reveals the second post.
        if (scrolls === 2) {
          const post2 = dom.window.document.createElement('shreddit-post');
          post2.setAttribute('id', 't3_def');
          post2.setAttribute('permalink', '/r/pics/comments/def/two/');
          post2.setAttribute('post-title', 'Two');
          post2.setAttribute('author', 'Bob');
          post2.setAttribute('subreddit-prefixed-name', 'r/pics');
          post2.setAttribute('score', '20');
          post2.setAttribute('comment-count', '2');
          dom.window.document.body.appendChild(post2);
        }
      });
      const page = {
        goto: vi.fn(),
        evaluate: async code => runInContext(code, createContext({
          fetch,
          document: dom.window.document,
          window: dom.window,
          location: dom.window.location,
          setTimeout,
        })),
      };
      const promise = command().func(page, { name: 'pics', limit: 5 });
      await vi.runAllTimersAsync();
      const rows = await promise;
      expect(rows.map(r => r.id)).toEqual(['abc', 'def']);
      expect(scrolls).toBeGreaterThanOrEqual(3);
      dom.window.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
