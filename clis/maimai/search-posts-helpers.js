import { ArgumentError, AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { initializeMaimaiPage } from './navigation.js';

export const SEARCH_BATCH_SIZE = 10;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_REQUESTS = 102;
const MAX_OFFSET = 1000;
const SORT_API = Object.freeze({ time: 'time', comprehensive: '', hot: 'heat' });
const MAX_IDLE_WINDOWS = 3;

function integer(value, name, fallback, minimum) {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < minimum) {
    throw new ArgumentError(`--${name} must be an integer >= ${minimum}`);
  }
  return result;
}

// The website's unzoned timestamps are Beijing time, independent of Node's TZ.
export function parsePublishedAt(value) {
  if (typeof value !== 'string') return null;
  const calendar = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (calendar) {
    const [, year, month, day] = calendar.map(Number);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;
  }
  const local = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  const zoned = local ? `${value.replace(' ', 'T')}+08:00` : value;
  if (!local && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const date = new Date(zoned);
  if (!Number.isFinite(date.getTime())) return null;
  if (local) {
    const expected = `${local[1]}-${local[2]}-${local[3]}T${local[4]}:${local[5]}:${local[6]}`;
    if (new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 19) !== expected) return null;
  }
  return date.toISOString();
}

export function normalizeSearchArgs(kwargs) {
  const query = typeof kwargs.query === 'string' ? kwargs.query.trim() : '';
  if (!query) throw new ArgumentError('Maimai post search query cannot be empty');
  const max = integer(kwargs.max, 'max', 20, 1);
  const offset = integer(kwargs.offset, 'offset', 0, 0);
  const sort = kwargs.sort ?? 'time';
  if (!Object.hasOwn(SORT_API, sort)) throw new ArgumentError('--sort must be time, comprehensive, or hot');
  let since = null;
  if (kwargs.since !== undefined) {
    if (sort !== 'time') throw new ArgumentError('--since is only supported with --sort time');
    if (typeof kwargs.since !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(kwargs.since)) {
      throw new ArgumentError('--since requires an ISO timestamp with an explicit timezone');
    }
    since = parsePublishedAt(kwargs.since);
    if (!since) throw new ArgumentError('--since requires a valid ISO timestamp with an explicit timezone');
  }
  return { query, max, offset, sort, since };
}

// This function is serialized into the authenticated page. Only whitelisted
// fields cross the browser boundary; search_qs/auth_info never leave it.
export async function fetchSearchBatch({ query, offset, timeoutMs, sortby = 'time' }) {
  if (location.origin !== 'https://maimai.cn') return { kind: 'wrong_origin' };
  const url = new URL('https://maimai.cn/search/gossips');
  url.search = new URLSearchParams({ query, offset: String(offset), limit: '10', sortby, highlight: 'true', jsononly: '1' }).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url.href, { method: 'GET', credentials: 'same-origin', signal: controller.signal });
    if (response.status === 401 || (response.redirected && /\/(?:login|passport)(?:\/|\?|$)/.test(new URL(response.url).pathname))) return { kind: 'auth' };
    if (!response.ok) return { kind: 'http', status: response.status };
    const text = await response.text();
    let payload;
    try { payload = JSON.parse(text); }
    catch {
      const doc = new DOMParser().parseFromString(text, 'text/html');
      if (doc.querySelector('input[type="password"], form[action*="login"]')) return { kind: 'auth' };
      return { kind: 'non_json' };
    }
    const rows = payload?.data?.gossips;
    if (payload?.result !== 'ok' || !Array.isArray(rows)) return { kind: 'invalid_api_shape' };
    const items = [];
    const safeInteger = value => value !== null && value !== '' && /^(?:0|[1-9]\d*)$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
    const stringOrNull = value => typeof value === 'string' ? value : null;
    for (const row of rows) {
      const g = row?.gossip;
      const id = g?.id ?? row?.gid;
      if (!g || !['string', 'number'].includes(typeof id) || !/^\d+$/.test(String(id)) || (typeof id === 'number' && !Number.isSafeInteger(id)) || typeof g.text !== 'string') return { kind: 'invalid_item_shape' };
      const qs = new URLSearchParams(typeof g.search_qs === 'string' ? g.search_qs : '');
      items.push({
        id: String(id), egid: stringOrNull(g.egid), author_display: stringOrNull(g.username),
        published_at_raw: stringOrNull(g.crtime), search_text: g.text, summary: stringOrNull(g.summary),
        server_search_order: safeInteger(g.search_order),
        effective_offset: safeInteger(qs.get('o')),
        effective_batch_size: safeInteger(qs.get('lim')),
      });
    }
    const more = payload.data.more;
    return { kind: 'ok', items, server_more: more === 0 || more === 1 || more === false || more === true ? more : null, fetched_at: new Date().toISOString() };
  } catch (error) {
    return { kind: controller.signal.aborted || error?.name === 'TimeoutError' ? 'timeout' : 'network' };
  } finally { clearTimeout(timer); }
}

function batchError(batch) {
  if (batch?.kind === 'auth') return new AuthRequiredError('maimai.cn');
  if (batch?.kind === 'timeout') return new TimeoutError('Maimai post search request', REQUEST_TIMEOUT_MS / 1000);
  if (batch?.kind === 'http') return new CommandExecutionError(`Maimai post search HTTP ${batch.status}`);
  const kinds = ['wrong_origin', 'non_json', 'invalid_api_shape', 'invalid_item_shape', 'network'];
  const kind = kinds.includes(batch?.kind) ? batch.kind : 'invalid_browser_result';
  return new CommandExecutionError(`Maimai post search failed: ${kind}`);
}

async function requestBatch(page, query, offset, sort) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let batch;
    try { batch = await page.evaluate(fetchSearchBatch, { query, offset, sortby: SORT_API[sort], timeoutMs: REQUEST_TIMEOUT_MS }); }
    catch {
      // Browser/transport exceptions may include evaluated source or response
      // details. Keep the error surface bounded and free of session material.
      batch = { kind: 'network' };
    }
    if (batch?.kind === 'ok' && Array.isArray(batch.items)) {
      const retryEmptyTime = sort === 'time' && batch.items.length === 0 && (batch.server_more === 1 || batch.server_more === true);
      if (!retryEmptyTime || attempt === 1) return batch;
      continue;
    }
    const retryable = batch?.kind === 'network' || batch?.kind === 'timeout' || (batch?.kind === 'http' && batch.status >= 500);
    if (!retryable || attempt === 1) throw batchError(batch);
  }
}

export async function searchPosts(page, args) {
  await initializeMaimaiPage(page);
  const items = [], batches = [], warnings = new Set(['Search text may be masked; read-post retrieves the detail text. Offset pagination is not an atomic snapshot.']);
  const seen = new Set();
  const isTime = args.sort === 'time';
  const sinceTime = args.since ? Date.parse(args.since) : null;
  if (!isTime) warnings.add('Ranked search advances through fixed candidate windows; returned counts may be smaller than the offset step. Candidate filtering and dynamic ranking limit coverage; the window boundary is a client safeguard, not a verified server cap for this sort.');
  let offset = args.offset, stopReason = 'request_limit', error = null, duplicates = 0;
  let previousTime = Infinity, previousOrder = null, validTimeOrder = true;
  let crossedSince = false, omittedSinceItems = 0, sourceEndObserved = false;
  let tailSweep = false;
  let idleWindows = 0;
  for (let request = 0; request < MAX_REQUESTS; request++) {
    let batch;
    try { batch = await requestBatch(page, args.query, offset, args.sort); }
    catch (failure) {
      if (batches.length === 0) throw failure;
      error = { code: failure.code, message: failure.message };
      stopReason = 'error';
      break;
    }
    const effectiveOffsets = [...new Set(batch.items.map(item => item.effective_offset).filter(value => value !== null))];
    const effectiveOffset = effectiveOffsets[0] ?? null;
    const firstOrder = batch.items[0]?.server_search_order ?? null;
    const diagnostic = { requested_offset: offset, effective_offset: effectiveOffset, first_search_order: firstOrder, raw_count: batch.items.length, added_count: 0, duplicate_count: 0, effective_batch_size: batch.items[0]?.effective_batch_size ?? null, server_more: batch.server_more, fetched_at: batch.fetched_at };
    batches.push(diagnostic);
    if (effectiveOffsets.length > 1 || (effectiveOffset !== null && effectiveOffset !== offset)) { stopReason = 'offset_clamped'; break; }
    if (isTime && effectiveOffset === null && firstOrder !== null && firstOrder !== offset + 1) { stopReason = 'position_mismatch'; break; }
    if (batch.server_more === 0 || batch.server_more === false) sourceEndObserved = true;
    if (batch.items.length === 0) {
      if (isTime) {
        stopReason = batch.server_more === 0 || batch.server_more === false ? 'source_end' : 'unknown_end';
        break;
      }
      if (![0, 1, false, true].includes(batch.server_more)) { stopReason = 'unknown_end'; break; }
    }
    for (const item of batch.items) {
      // The final offset-1000 sweep intentionally overlaps the preceding
      // batch. Its already-seen posts do not indicate live ordering drift.
      if (tailSweep && seen.has(item.id)) { duplicates++; diagnostic.duplicate_count++; continue; }
      const publishedAt = parsePublishedAt(item.published_at_raw);
      const itemTime = publishedAt === null ? null : Date.parse(publishedAt);
      if (publishedAt === null) { validTimeOrder = false; warnings.add('Some publication timestamps could not be parsed.'); }
      else if (isTime) {
        if (itemTime > previousTime) { validTimeOrder = false; warnings.add('Publication timestamps are not monotonically descending.'); }
        previousTime = itemTime;
        if (sinceTime !== null && itemTime < sinceTime) crossedSince = true;
      }
      if (isTime && item.server_search_order !== null) {
        if (previousOrder !== null && item.server_search_order < previousOrder) warnings.add('Server search positions moved backwards during pagination.');
        previousOrder = item.server_search_order;
      }
      if (seen.has(item.id)) { duplicates++; diagnostic.duplicate_count++; continue; }
      seen.add(item.id);
      if (sinceTime !== null && itemTime !== null && itemTime < sinceTime) continue;
      if (items.length >= args.max) {
        if (sinceTime !== null && itemTime !== null && itemTime >= sinceTime) omittedSinceItems++;
        continue;
      }
      let url = null;
      if (item.egid) {
        const detail = new URL(`https://maimai.cn/community/gossip-detail/${item.id}`);
        detail.search = new URLSearchParams({ egid: item.egid, gid: item.id }).toString();
        url = detail.href;
      }
      items.push({ id: item.id, egid: item.egid, url, author_display: item.author_display, published_at_raw: item.published_at_raw, published_at: publishedAt, search_text: item.search_text, summary: item.summary, server_search_order: item.server_search_order });
      diagnostic.added_count++;
    }
    const requestedOffset = offset;
    offset += isTime ? batch.items.length : SEARCH_BATCH_SIZE;
    if (items.length >= args.max) { stopReason = 'max'; break; }
    if (isTime) {
      if (batch.server_more === 0 || batch.server_more === false) { stopReason = 'source_end'; break; }
      if (crossedSince && validTimeOrder) { stopReason = 'since'; break; }
      if (diagnostic.duplicate_count === batch.items.length) { stopReason = 'no_progress'; break; }
    } else {
      if (batch.server_more === 0 || batch.server_more === false) { stopReason = 'source_end'; break; }
      idleWindows = diagnostic.added_count === 0 ? idleWindows + 1 : 0;
      if (idleWindows >= MAX_IDLE_WINDOWS) { stopReason = 'no_progress'; break; }
    }
    if (requestedOffset >= MAX_OFFSET) { stopReason = 'window_limit'; break; }
    if (offset > MAX_OFFSET) {
      // Short source batches can leave the next offset off the 10-row grid,
      // e.g. 998 -> 1008. Sweep the actual final window once before stopping.
      offset = MAX_OFFSET;
      tailSweep = true;
    }
  }
  const sinceSatisfied = args.since ? validTimeOrder && omittedSinceItems === 0 && (crossedSince || sourceEndObserved) : null;
  const partial = !['max', 'since', 'source_end'].includes(stopReason) || (Boolean(args.since) && !sinceSatisfied);
  return {
    query: args.query, type: 'gossip', sort: args.sort, since: args.since,
    items, fetched_at: new Date().toISOString(),
    pagination: { requested_offset: args.offset, next_offset: offset, offset_mode: isTime ? 'returned_rows' : 'candidate_window', ...(!isTime ? { offset_step: SEARCH_BATCH_SIZE } : {}), batch_size: SEARCH_BATCH_SIZE, batches, duplicate_count: duplicates, stop_reason: stopReason, exhausted: stopReason === 'source_end', since_satisfied: sinceSatisfied, partial, ...(error ? { error } : {}) },
    warnings: [...warnings],
  };
}
