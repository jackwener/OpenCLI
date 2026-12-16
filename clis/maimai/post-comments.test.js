import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { discoverCommentActions, fetchCommentBatch, readPostComments, validateCommentLimits } from './post-comments.js';

const post = { id: '123', egid: 'post-egid', url: 'https://maimai.cn/community/gossip-detail/123?egid=post-egid&gid=123' };
const mainId = 'a'.repeat(40), replyId = 'b'.repeat(40), writeId = 'c'.repeat(40);
const comment = (id, n = 0) => ({ id, rt: `正文${id}`, n, likes: 2, time_str: '05-09', u: { name: '作者', compos: '员工', encode_mmid: 'SECRET', mem_id: 'SECRET' }, cmt: [] });
const browserResponse = (body, type = 'text/x-component', status = 200) => ({ ok: status >= 200 && status < 300, status, headers: new Headers({ 'content-type': type }), text: async () => body });
const flight = payload => `0:${JSON.stringify({ a: '$@1', f: '', b: 'build' })}\n1:${JSON.stringify(payload)}\n`;
const batch = (items, more = false, extra = {}) => ({ kind: 'ok', items: items.map(id => ({ id, body_text: `正文${id}`, reply_count: 0, reply_previews: [] })), more, folded_count: 0, ...extra });
const pageMock = results => ({ evaluate: vi.fn().mockResolvedValueOnce({ kind: 'ok', main: mainId, replies: replyId }).mockImplementation(() => Promise.resolve(results.shift())) });

afterEach(() => vi.unstubAllGlobals());

function browserGlobals() {
  vi.stubGlobal('location', { origin: 'https://maimai.cn' });
  vi.stubGlobal('DOMParser', new JSDOM('').window.DOMParser);
}

describe('Maimai current-build read action discovery', () => {
  it('discovers named read references without selecting neighbouring write references', async () => {
    browserGlobals();
    const source = `let w=(0,s.createServerReference)("${writeId}",s.callServer,void 0,s.findSourceMapURL,"addGossipCmt"),a=(0,s.createServerReference)("${mainId}",s.callServer,void 0,s.findSourceMapURL,"getGossipComments"),f=(0,s.createServerReference)("${writeId}",s.callServer,void 0,s.findSourceMapURL,"getGossipFoldedComments"),b=(0,s.createServerReference)("${replyId}",s.callServer,void 0,s.findSourceMapURL,"getGossipLv2Comments");`;
    const fetch = vi.fn().mockResolvedValueOnce(browserResponse('<script src="https://evil.invalid/steal.js"></script><script src="https://s.taou.com/community/_next/static/chunks/current.js"></script>', 'text/html')).mockResolvedValueOnce(browserResponse(source, 'application/javascript'));
    vi.stubGlobal('fetch', fetch);
    expect(await discoverCommentActions({ url: post.url })).toEqual({ kind: 'ok', main: mainId, replies: replyId });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1].credentials).toBe('omit');
  });

  it('rejects missing or ambiguous references', async () => {
    browserGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(browserResponse('<script src="https://maimai.cn/unexpected.js"></script>', 'text/html')));
    expect(await discoverCommentActions({ url: post.url })).toEqual({ kind: 'action_discovery_failed' });
  });

  it('rejects script redirects to an untrusted host', async () => {
    browserGlobals();
    const source = browserResponse('irrelevant', 'application/javascript');
    source.url = 'https://evil.invalid/redirect.js';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(browserResponse('<script src="https://s.taou.com/community/_next/static/chunks/current.js"></script>', 'text/html')).mockResolvedValueOnce(source));
    expect(await discoverCommentActions({ url: post.url })).toEqual({ kind: 'action_discovery_failed' });
  });
  it('classifies a same-origin signin page as auth before action discovery', async () => {
    browserGlobals();
    const response = browserResponse('<html>sign in</html>', 'text/html');
    response.url = 'https://maimai.cn/signin';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    expect(await discoverCommentActions({ url: post.url })).toEqual({ kind: 'auth' });
  });
});

describe('Maimai comment wire contract', () => {
  it('reads observed Flight response and only returns safe comment fields', async () => {
    browserGlobals();
    const c = comment(129503582, 7);
    c.cmt = [comment(129504567)];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(browserResponse(flight({ result: 'ok', comments: { lst: [c], page: 0, more: 1, uid: 'SECRET', folded_cnt: 2 } }))));
    const result = await fetchCommentBatch({ ...post, gid: post.id, action: mainId, page: 0 });
    expect(result.kind).toBe('ok');
    expect(result.items[0]).toMatchObject({ id: '129503582', body_text: '正文129503582', author_display: '作者', author_description: '员工', reply_count: 7, published_at_raw: '05-09' });
    expect(result.items[0].reply_previews).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual([{ gid: post.id, egid: post.egid, page: 0 }]);
    expect(fetch.mock.calls[0][1].headers['Next-Action']).toBe(mainId);
  });

  it.each([
    [browserResponse('', 'text/html', 401), 'auth'],
    [browserResponse('', 'text/html', 403), 'http'],
    [browserResponse('', 'text/html', 429), 'http'],
    [browserResponse('<html>login</html>', 'text/html'), 'non_rsc'],
    [browserResponse(flight({ result: 'ok', comments: {} })), 'invalid_comment_shape'],
    [browserResponse(flight({ result: 'ok', comments: { lst: [], more: 0, page: 1 } })), 'page_mismatch'],
    [browserResponse(flight({ result: 'ok', comments: { lst: [{ id: 1, rt: '$2' }], more: 0 } })), 'invalid_comment_item'],
    [browserResponse(flight({ error_code: 401 })), 'auth'],
  ])('distinguishes response failures', async (response, kind) => {
    browserGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    expect((await fetchCommentBatch({ ...post, gid: post.id, action: mainId, page: 0 })).kind).toBe(kind);
  });

  it('distinguishes explicit empty source end from missing list and network failure', async () => {
    browserGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(browserResponse(flight({ result: 'ok', comments: { lst: [], more: 0 } }))).mockRejectedValueOnce(new Error('SECRET URL')));
    expect(await fetchCommentBatch({ ...post, action: mainId, page: 0 })).toMatchObject({ kind: 'ok', items: [], more: false });
    expect(await fetchCommentBatch({ ...post, action: mainId, page: 0 })).toEqual({ kind: 'network' });
  });
  it.each(['/login', '/signin', '/passport', '/signin/verify'])('classifies a same-origin %s redirect as auth on HTTP 200', async pathname => {
    browserGlobals();
    const response = browserResponse('', 'text/html');
    response.url = `https://maimai.cn${pathname}`;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    expect(await fetchCommentBatch({ ...post, action: mainId, page: 0 })).toEqual({ kind: 'auth' });
  });
  it('keeps external and lookalike comment redirects distinct from authentication', async () => {
    browserGlobals();
    const external = browserResponse('', 'text/html');
    external.url = 'https://evil.invalid/signin';
    const lookalike = browserResponse('', 'text/html');
    lookalike.url = 'https://maimai.cn/community/post-signin?next=/passport';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(external).mockResolvedValueOnce(lookalike));
    expect((await fetchCommentBatch({ ...post, action: mainId, page: 0 })).kind).toBe('unexpected_redirect');
    expect((await fetchCommentBatch({ ...post, action: mainId, page: 0 })).kind).toBe('unexpected_redirect');
  });

  it('validates numeric IDs and does not treat string zero as author=true', async () => {
    browserGlobals();
    const c = { ...comment(123), is_author: '0' };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(browserResponse(flight({ result: 'ok', comments: { lst: [c], more: 0 } }))).mockResolvedValueOnce(browserResponse(flight({ result: 'ok', comments: { lst: [{ ...c, id: Number.MAX_SAFE_INTEGER + 1 }], more: 0 } }))));
    expect((await fetchCommentBatch({ ...post, action: mainId, page: 0 })).items[0].is_post_author).toBe(false);
    expect(await fetchCommentBatch({ ...post, action: mainId, page: 0 })).toEqual({ kind: 'invalid_comment_item' });
  });
  it('accepts CRLF Flight envelopes and decodes escaped dollar-prefixed text fields', async () => {
    browserGlobals();
    const c = { ...comment(123), rt: '$$cost', u: { name: '$$name', compos: '$$job' } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(browserResponse(flight({ result: 'ok', comments: { lst: [c], more: 0 } }).replaceAll('\n', '\r\n'))));
    const result = await fetchCommentBatch({ ...post, action: mainId, page: 0 });
    expect(result).toMatchObject({ kind: 'ok', items: [{ body_text: '$cost', author_display: '$name', author_description: '$job' }] });
  });
  it.each([
    { ...comment(1), cmt: '$2' },
    { ...comment(1), u: '$2' },
    { ...comment(1), time_str: '$2' },
  ])('rejects unresolved Flight references rather than pretending data is complete', async c => {
    browserGlobals();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(browserResponse(flight({ result: 'ok', comments: { lst: [c], more: 0 } }))));
    expect(await fetchCommentBatch({ ...post, action: mainId, page: 0 })).toEqual({ kind: 'invalid_comment_item' });
  });
  it('rejects conflicting Flight records instead of accepting the final duplicate', async () => {
    browserGlobals();
    const payload = { result: 'ok', comments: { lst: [], more: 0 } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(browserResponse(flight(payload) + `1:${JSON.stringify(payload)}\n`)));
    expect(await fetchCommentBatch({ ...post, action: mainId, page: 0 })).toEqual({ kind: 'invalid_flight_envelope' });
  });
});

describe('Maimai bounded comment pagination', () => {
  it('paginates main comments and replies independently, keeping previews separate', async () => {
    const first = batch(['1'], true);
    first.items[0].reply_count = 2;
    first.items[0].reply_previews = [{ id: 'r2', body_text: 'preview' }];
    const page = pageMock([first, batch(['2']), batch(['r1', 'r2'])]);
    const result = await readPostComments(page, post);
    expect(result).toMatchObject({ count: 2, replies_read: 2, reply_previews_read: 1, partial: false, pagination: { next_page: 2, exhausted: true, stop_reason: 'source_end' } });
    expect(result.items[0].replies.pagination.exhausted).toBe(true);
    expect(page.evaluate.mock.calls.slice(1).map(c => [c[1].cid, c[1].page])).toEqual([[null, 0], [null, 1], ['1', 0]]);
  });

  it('deduplicates IDs, keeps identical text with different IDs and stops on no progress', async () => {
    const page = pageMock([batch(['1', '1', '2'], true), batch(['1', '2'], true)]);
    const result = await readPostComments(page, post);
    expect(result.items.map(i => i.id)).toEqual(['1', '2']);
    expect(result.pagination).toMatchObject({ stop_reason: 'no_progress', partial: true, exhausted: false });
  });

  it('reports max truncation even when the last server batch has more=0', async () => {
    const result = await readPostComments(pageMock([batch(['1', '2'])]), post, { maxComments: 1 });
    expect(result.pagination).toMatchObject({ stop_reason: 'max_reached', partial: true, exhausted: false, server_more: false });
  });

  it('does not pass preview replies off as a fully read reply list', async () => {
    const first = batch(['1']);
    first.items[0].reply_count = 2;
    first.items[0].reply_previews = [{ id: 'r1' }];
    const result = await readPostComments(pageMock([first]), post, { maxReplies: 0 });
    expect(result).toMatchObject({ partial: true, replies_read: 0, reply_previews_read: 1 });
    expect(result.items[0].replies.pagination.stop_reason).toBe('not_requested');
  });

  it('keeps folded comments outside the completeness claim', async () => {
    const result = await readPostComments(pageMock([batch(['1'], false, { folded_count: 3 })]), post);
    expect(result).toMatchObject({ partial: true, folded_comments_read: false, folded_count: 3 });
    expect(result.pagination.exhausted).toBe(true);
  });
  it.each([[null, 0], [0, null]])('keeps an unknown folded count unknown across batches (%s then %s)', async (a, b) => {
    const result = await readPostComments(pageMock([batch(['1'], true, { folded_count: a }), batch(['2'], false, { folded_count: b })]), post);
    expect(result).toMatchObject({ folded_count: null, partial: true, pagination: { exhausted: true } });
  });
  it('paginates full replies independently and deduplicates overlapping pages by reply ID', async () => {
    const first = batch(['1']);
    first.items[0].reply_count = 4;
    const page = pageMock([first, batch(['101', '102'], true), batch(['102', '103', '104'])]);
    const result = await readPostComments(page, post);
    expect(result.replies_read).toBe(4);
    expect(result.items[0].replies.items.map(i => i.id)).toEqual(['101', '102', '103', '104']);
    expect(result.items[0].replies.pagination).toMatchObject({ requests: 2, next_page: 2, exhausted: true, stop_reason: 'source_end' });
    expect(page.evaluate.mock.calls.slice(2).map(c => c[1].page)).toEqual([0, 1]);
  });
  it('reports a unique full-reply shortfall as partial without retrying the source count', async () => {
    const first = batch(['1']);
    first.items[0].reply_count = 7;
    const page = pageMock([first, batch(['101', '102'])]);
    const result = await readPostComments(page, post);
    expect(page.evaluate).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ partial: true, replies_read: 2 });
    expect(result.items[0].replies.pagination).toMatchObject({
      requests: 1,
      next_page: 1,
      server_more: false,
      exhausted: false,
      partial: true,
      stop_reason: 'count_mismatch',
      expected_count: 7,
      observed_count: 2,
    });
  });
  it('keeps visible replies partial when the source reports folded nested replies', async () => {
    const first = batch(['1']);
    first.items[0].reply_count = 1;
    const result = await readPostComments(pageMock([first, batch(['101'], false, { folded_count: 2 })]), post);
    expect(result).toMatchObject({ partial: true, replies_read: 1 });
    expect(result.items[0].replies).toMatchObject({ folded_count: 2 });
    expect(result.items[0].replies.pagination).toMatchObject({
      server_more: false,
      exhausted: true,
      partial: true,
      stop_reason: 'folded_replies',
    });
  });
  it('preserves earlier replies if a later reply page fails', async () => {
    const first = batch(['1']);
    first.items[0].reply_count = 4;
    const result = await readPostComments(pageMock([first, batch(['101'], true), { kind: 'timeout' }]), post);
    expect(result.items[0].replies.items.map(i => i.id)).toEqual(['101']);
    expect(result.items[0].replies.pagination).toMatchObject({ next_page: 1, requests: 2, partial: true, exhausted: false, stop_reason: 'timeout' });
    expect(result.partial).toBe(true);
  });
  it.each([{ kind: 'auth' }, { kind: 'http', status: 403 }, { kind: 'http', status: 429 }])('stops remaining action requests after an auth or restriction response: %j', async failure => {
    const first = batch(['1', '2']);
    first.items.forEach(item => { item.reply_count = 2; });
    const page = pageMock([first, failure]);
    const result = await readPostComments(page, post);
    expect(page.evaluate).toHaveBeenCalledTimes(3);
    expect(result.items[0].replies.pagination.requests).toBe(1);
    expect(result.items[1].replies.pagination).toMatchObject({ requests: 0, partial: true, exhausted: false, stop_reason: failure.kind === 'auth' ? 'auth' : `http_${failure.status}` });
  });

  it('preserves a reply HTTP error as partial instead of reporting no replies', async () => {
    const first = batch(['1']);
    first.items[0].reply_count = 2;
    const result = await readPostComments(pageMock([first, { kind: 'http', status: 429 }]), post);
    expect(result.items[0].replies.pagination).toMatchObject({ stop_reason: 'http_429', partial: true, exhausted: false });
    expect(result.partial).toBe(true);
  });

  it('returns acquired comments with a specific stop reason after later failure', async () => {
    const result = await readPostComments(pageMock([batch(['1'], true), { kind: 'http', status: 429 }]), post);
    expect(result).toMatchObject({ count: 1, partial: true, pagination: { stop_reason: 'http_429' } });
  });

  it('does not turn initial authentication or shape failure into zero comments', async () => {
    await expect(readPostComments(pageMock([{ kind: 'auth' }]), post)).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(readPostComments(pageMock([{ kind: 'invalid_comment_shape' }]), post)).rejects.toBeInstanceOf(CommandExecutionError);
  });

  it('bounds arguments before any browser requests', async () => {
    const page = pageMock([]);
    await expect(readPostComments(page, post, { maxComments: 201 })).rejects.toBeInstanceOf(ArgumentError);
    await expect(readPostComments(page, post, { maxReplies: -1 })).rejects.toBeInstanceOf(ArgumentError);
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(validateCommentLimits()).toEqual({ maxComments: 20, maxReplies: 20 });
  });

  it('maps evaluate transport exceptions without exposing the original error', async () => {
    const page = { evaluate: vi.fn().mockRejectedValue(new Error('SECRET')) };
    await expect(readPostComments(page, post)).rejects.toThrow('network');
    await expect(readPostComments(page, post)).rejects.not.toThrow('SECRET');
  });

  it('shares a 100-action request budget across main and reply pagination', async () => {
    const comments = Array.from({ length: 200 }, (_, i) => ({ id: String(i + 1), body_text: 'main', reply_count: 100, reply_previews: [] }));
    let actionRequests = 0;
    const page = { evaluate: vi.fn(async (_fn, args) => {
      if (!args.action) return { kind: 'ok', main: mainId, replies: replyId };
      actionRequests++;
      if (args.cid == null) return { kind: 'ok', items: comments, more: false, folded_count: 0 };
      return batch([`${args.cid}-${args.page}`], true);
    }) };
    const result = await readPostComments(page, post, { maxComments: 200, maxReplies: 100 });
    expect(actionRequests).toBe(100);
    expect(result.partial).toBe(true);
    expect(result.items[2].replies.pagination.stop_reason).toBe('request_budget');
    expect(result.items[2].replies.items).toEqual([]);
  });
});
