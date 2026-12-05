import { ArgumentError, AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';

// Server references are build artifacts, not a stable API. Discover only these
// two observed read actions from the scripts referenced by the current HTML.
export async function discoverCommentActions({ url }) {
  const request = async (target) => {
    const response = await fetch(target, { credentials: new URL(target).origin === location.origin ? 'same-origin' : 'omit', signal: AbortSignal.timeout(10000) });
    const final = new URL(response.url || target);
    if (final.origin !== new URL(target).origin) return { kind: 'unexpected_redirect' };
    if (response.status === 401 || /^\/(?:login|signin|passport)(?:\/|$)/i.test(final.pathname)) return { kind: 'auth' };
    if (final.origin === 'https://s.taou.com' && !/^\/community\/_next\/static\/chunks\/.+\.js$/.test(final.pathname)) return { kind: 'unexpected_redirect' };
    if (!response.ok) return { kind: 'http', status: response.status };
    const text = await response.text();
    if (text.length > 3000000) return { kind: 'response_too_large' };
    return { kind: 'ok', text };
  };
  try {
    if (location.origin !== 'https://maimai.cn') return { kind: 'wrong_origin' };
    const html = await request(url);
    if (html.kind !== 'ok') return html;
    const doc = new DOMParser().parseFromString(html.text, 'text/html');
    const scripts = [...new Set(Array.from(doc.querySelectorAll('script[src]')).map(el => el.getAttribute('src')))].filter(src => {
      try {
        const u = new URL(src, url);
        return u.origin === 'https://s.taou.com' && !u.username && !u.password && /^\/community\/_next\/static\/chunks\/.+\.js$/.test(u.pathname);
      } catch { return false; }
    });
    if (!scripts.length || scripts.length > 64) return { kind: 'action_discovery_failed' };
    const found = { getGossipComments: new Set(), getGossipLv2Comments: new Set() };
    let cursor = 0;
    const worker = async () => {
      while (cursor < scripts.length) {
        const src = scripts[cursor++];
        const result = await request(new URL(src, url).href);
        if (result.kind !== 'ok') continue;
        const pattern = /createServerReference\)?\(\s*["']([a-f0-9]{40,64})["'][^()\r\n;]{0,180}?["'](getGossipComments|getGossipLv2Comments)["']\s*\)/g;
        for (const match of result.text.matchAll(pattern)) found[match[2]].add(match[1]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, scripts.length) }, worker));
    if (Object.values(found).some(values => values.size !== 1)) return { kind: 'action_discovery_failed' };
    return { kind: 'ok', main: [...found.getGossipComments][0], replies: [...found.getGossipLv2Comments][0] };
  } catch (error) {
    return { kind: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network' };
  }
}

export async function fetchCommentBatch({ url, action, gid, egid, cid, page }) {
  try {
    if (location.origin !== 'https://maimai.cn') return { kind: 'wrong_origin' };
    const args = cid == null ? { gid, egid, page } : { cid, egid, page };
    const response = await fetch(url, {
      method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(15000),
      headers: { 'Next-Action': action, Accept: 'text/x-component', 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify([args]),
    });
    const final = new URL(response.url || url);
    if (final.origin !== 'https://maimai.cn') return { kind: 'unexpected_redirect' };
    if (response.status === 401 || /^\/(?:login|signin|passport)(?:\/|$)/i.test(final.pathname)) return { kind: 'auth' };
    if (final.pathname !== new URL(url).pathname) return { kind: 'unexpected_redirect' };
    if (!response.ok) return { kind: 'http', status: response.status };
    if (!response.headers.get('content-type')?.includes('text/x-component')) return { kind: 'non_rsc' };
    const text = await response.text();
    if (text.length > 3000000) return { kind: 'response_too_large' };
    // Accept the observed JSON-only Flight envelope. Do not eval the response
    // or guess at unresolved Flight references when the wire format changes.
    const records = new Map();
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^([a-f0-9]+):(\{.*\})$/);
      if (!match) continue;
      if (records.has(match[1])) return { kind: 'invalid_flight_envelope' };
      try { records.set(match[1], JSON.parse(match[2])); } catch { /* invalid envelope below */ }
    }
    const pointer = records.get('0')?.a;
    const pointerId = typeof pointer === 'string' && pointer.match(/^\$@([a-f0-9]+)$/)?.[1];
    const payload = pointerId && records.get(pointerId);
    if (payload?.error_code === 401) return { kind: 'auth' };
    const comments = payload?.comments;
    if (payload?.result !== 'ok' || !Array.isArray(comments?.lst) || ![0, 1, false, true].includes(comments.more)) return { kind: 'invalid_comment_shape' };
    if (comments.page != null && Number(comments.page) !== page) return { kind: 'page_mismatch' };
    const normalize = c => {
      const validId = typeof c?.id === 'number' ? Number.isSafeInteger(c.id) && c.id > 0 : typeof c?.id === 'string' && /^[1-9]\d*$/.test(c.id);
      if (!validId || typeof c.rt !== 'string' || (c.u != null && (typeof c.u !== 'object' || Array.isArray(c.u)))) return null;
      const strings = [c.rt, c.u?.name, c.u?.compos, c.reply_to_name, c.time_str, c.ip_loc];
      if (strings.some(value => typeof value === 'string' && /^\$(?!\$)/.test(value))) return null;
      const str = value => typeof value === 'string' ? value.startsWith('$$') ? value.slice(1) : value : null;
      const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
      return { id: String(c.id), body_text: c.rt.startsWith('$$') ? c.rt.slice(1) : c.rt, author_display: str(c.u?.name), author_description: str(c.u?.compos), reply_to_display: str(c.reply_to_name), published_at_raw: str(c.time_str), location: str(c.ip_loc), likes: count(c.likes), reply_count: count(c.n), is_post_author: c.is_author === true || c.is_author === 1 };
    };
    const items = [];
    for (const c of comments.lst) {
      const item = normalize(c);
      if (!item) return { kind: 'invalid_comment_item' };
      if (c.cmt != null && !Array.isArray(c.cmt)) return { kind: 'invalid_comment_item' };
      const previews = Array.isArray(c.cmt) ? c.cmt.map(normalize) : [];
      if (previews.some(p => !p)) return { kind: 'invalid_comment_item' };
      items.push({ ...item, reply_previews: previews });
    }
    return { kind: 'ok', items, more: Boolean(comments.more), page, folded_count: Number.isSafeInteger(comments.folded_cnt) && comments.folded_cnt >= 0 ? comments.folded_cnt : null, fetched_at: new Date().toISOString() };
  } catch (error) {
    return { kind: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network' };
  }
}

function throwCommentError(result) {
  if (result?.kind === 'auth') throw new AuthRequiredError('maimai.cn', 'Log in to Maimai to read comments');
  if (result?.kind === 'timeout') throw new TimeoutError('Maimai comments', 15);
  const reason = typeof result?.kind === 'string' && /^[a-z_]+$/.test(result.kind) ? result.kind : 'invalid_result';
  const status = Number.isInteger(result?.status) ? ` (HTTP ${result.status})` : '';
  throw new CommandExecutionError(`Maimai comments failed: ${reason}${status}`);
}

export function validateCommentLimits({ maxComments = 20, maxReplies = 20 } = {}) {
  for (const [name, value, lower, upper] of [['maxComments', maxComments, 1, 200], ['maxReplies', maxReplies, 0, 100]]) {
    if (!Number.isInteger(value) || value < lower || value > upper) throw new ArgumentError(`${name} must be an integer from ${lower} to ${upper}`);
  }
  return { maxComments, maxReplies };
}

export async function readPostComments(page, post, options = {}) {
  const { maxComments, maxReplies } = validateCommentLimits(options);
  const evaluate = async (func, input) => {
    try { return await page.evaluate(func, input); }
    catch { return { kind: 'network' }; }
  };
  const actions = await evaluate(discoverCommentActions, { url: post.url });
  if (actions?.kind !== 'ok') throwCommentError(actions);
  let requestBudget = 100;
  let blockedReason = null;
  const collect = async (cid, max) => {
    const items = [], seen = new Set();
    let requests = 0, nextPage = 0, more = null, foldedCount = null, foldedKnown = true, reason = 'max_reached', exhausted = false;
    const requestLimit = Math.min(50, max + 2);
    if (max === 0) return { items, pagination: { requests, next_page: 0, server_more: null, exhausted: false, partial: true, stop_reason: 'not_requested' }, folded_count: null };
    while (requests < requestLimit) {
      if (blockedReason) { reason = blockedReason; break; }
      if (!requestBudget) { reason = 'request_budget'; break; }
      requestBudget--;
      const batch = await evaluate(fetchCommentBatch, { url: post.url, action: cid == null ? actions.main : actions.replies, gid: post.id, egid: post.egid, cid, page: nextPage });
      requests++;
      if (batch?.kind !== 'ok') {
        // Failure before any data is an error, never an empty comment list.
        reason = batch?.kind === 'http' && Number.isInteger(batch.status) ? `http_${batch.status}` : typeof batch?.kind === 'string' && /^[a-z_]+$/.test(batch.kind) ? batch.kind : 'invalid_result';
        if (batch?.kind === 'auth' || (batch?.kind === 'http' && [403, 429].includes(batch.status))) blockedReason = reason;
        if (!items.length && cid == null) throwCommentError(batch);
        break;
      }
      nextPage++;
      more = batch.more;
      if (batch.folded_count == null) foldedKnown = false;
      if (batch.folded_count != null) foldedCount = Math.max(foldedCount ?? 0, batch.folded_count);
      let added = 0, omitted = false;
      for (const item of batch.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        if (items.length >= max) { omitted = true; continue; }
        items.push(item); added++;
      }
      if (!more && !omitted) { reason = 'source_end'; exhausted = true; break; }
      if (items.length >= max) { reason = 'max_reached'; break; }
      if (!added) { reason = 'no_progress'; break; }
      if (requests >= requestLimit) reason = 'request_limit';
    }
    return { items, pagination: { requests, next_page: nextPage, server_more: more, exhausted, partial: !exhausted, stop_reason: reason }, folded_count: foldedKnown ? foldedCount : null };
  };
  const result = await collect(null, maxComments);
  let repliesRead = 0, previewsRead = 0, repliesPartial = false;
  for (const item of result.items) {
    previewsRead += item.reply_previews.length;
    // n=0 with no previews is an explicit no-replies signal. Otherwise query
    // the reply action; previews alone do not establish complete coverage.
    if (item.reply_count === 0 && !item.reply_previews.length) {
      item.replies = { items: [], pagination: { requests: 0, next_page: 0, server_more: false, exhausted: true, partial: false, stop_reason: 'source_end' } };
      continue;
    }
    try {
      const replies = await collect(item.id, maxReplies);
      if (!replies.pagination.partial) {
        const expected = item.reply_count;
        const observed = replies.items.length;
        if (Number.isSafeInteger(expected) && expected >= 0 && observed < expected) {
          replies.pagination.partial = true;
          replies.pagination.exhausted = false;
          replies.pagination.stop_reason = 'count_mismatch';
          replies.pagination.expected_count = expected;
          replies.pagination.observed_count = observed;
        } else if (Number.isSafeInteger(replies.folded_count) && replies.folded_count > 0) {
          replies.pagination.partial = true;
          replies.pagination.stop_reason = 'folded_replies';
        }
      }
      item.replies = replies;
    }
    catch (error) {
      // Preserve the post and already-read comments, with an explicit failure.
      const reason = error instanceof AuthRequiredError ? 'auth' : error instanceof TimeoutError ? 'timeout' : 'request_failed';
      item.replies = { items: [], pagination: { requests: 1, next_page: 0, server_more: null, exhausted: false, partial: true, stop_reason: reason }, folded_count: null };
    }
    repliesRead += item.replies.items.length;
    repliesPartial ||= item.replies.pagination.partial;
  }
  return { status: 'read', text_source: 'server_action', items: result.items, count: result.items.length, replies_read: repliesRead, reply_previews_read: previewsRead, folded_count: result.folded_count, folded_comments_read: false, pagination: result.pagination, partial: result.pagination.partial || repliesPartial || result.folded_count == null || result.folded_count > 0, fetched_at: new Date().toISOString() };
}
