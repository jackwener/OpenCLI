import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { fetchSearchBatch, normalizeSearchArgs, parsePublishedAt } from './search-posts-helpers.js';
import './search-posts.js';

const command = () => getRegistry().get('maimai/search-posts');
const fetchedAt = '2026-11-21T00:00:00.000Z';
function item(id, overrides = {}) {
  return { id: String(id), egid: `egid-${id}`, author_display: '示例作者', published_at_raw: '2026-11-21 07:59:00', search_text: '相同正文 **', summary: null, server_search_order: null, effective_offset: null, effective_batch_size: 10, ...overrides };
}
const batch = (items, overrides = {}) => ({ kind: 'ok', items, server_more: 1, fetched_at: fetchedAt, ...overrides });
const sourceBatch = (offset, count = 10) => batch(Array.from({ length: count }, (_, index) => item(offset + index + 1, { effective_offset: offset, server_search_order: offset + index + 1 })));
function page(...results) {
  return { goto: vi.fn().mockResolvedValue(undefined), evaluate: vi.fn().mockImplementation(async () => results.shift()) };
}
const run = (mock, args = {}) => command().func(mock, { query: '裁员', ...args });
afterEach(() => vi.unstubAllGlobals());

describe('maimai search-posts', () => {
  it('registers a read-only browser command with JSON output', () => {
    expect(command()).toMatchObject({ access: 'read', browser: true, strategy: 'cookie', navigateBefore: false, defaultFormat: 'json' });
    expect(command().args.find(arg => arg.name === 'sort')).toMatchObject({ default: 'time', choices: ['time', 'comprehensive', 'hot'] });
  });
  it('maps the initial page navigation failure to a safe typed command error', async () => {
    const mock = { goto: vi.fn().mockRejectedValue(new Error('SECRET browser details')), evaluate: vi.fn() };
    await expect(run(mock)).rejects.toMatchObject({ code: 'COMMAND_EXEC', message: 'Maimai navigation failed' });
    expect(mock.evaluate).not.toHaveBeenCalled();
  });

  it('gets 20 results in two 10-row batches and advances by actual length', async () => {
    const mock = page(batch(Array.from({ length: 10 }, (_, i) => item(i + 1))), batch(Array.from({ length: 10 }, (_, i) => item(i + 11))));
    const output = await run(mock);
    expect(mock.goto).toHaveBeenCalledExactlyOnceWith('https://maimai.cn/community/home/recommended', { waitUntil: 'load' });
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([0, 10]);
    expect(output.items).toHaveLength(20);
    expect(output.pagination).toMatchObject({ next_offset: 20, stop_reason: 'max', exhausted: false, partial: false });
    expect(output.items[0]).toMatchObject({ published_at: '2026-11-20T23:59:00.000Z', published_at_raw: '2026-11-21 07:59:00', search_text: '相同正文 **', url: 'https://maimai.cn/community/gossip-detail/1?egid=egid-1&gid=1' });
    expect(output.items[0]).not.toHaveProperty('effective_offset');
  });

  it('deduplicates IDs while retaining same-text posts with different IDs', async () => {
    const mock = page(batch([item(1), item(1), item(2)]), batch([item(2), item(3)]));
    const output = await run(mock, { max: 3 });
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([0, 3]);
    expect(output.items.map(value => value.id)).toEqual(['1', '2', '3']);
    expect(output.pagination).toMatchObject({ next_offset: 5, duplicate_count: 2 });
  });

  it('returns an explicit valid empty batch as exhausted', async () => {
    const output = await run(page(batch([], { server_more: 0 })));
    expect(output.items).toEqual([]);
    expect(output.pagination).toMatchObject({ stop_reason: 'source_end', exhausted: true, partial: false, since_satisfied: null });
  });

  it('retries an empty time batch with more=1 once at the same offset and recovers', async () => {
    const terminal = sourceBatch(0, 1);
    terminal.server_more = 0;
    const mock = page(batch([], { server_more: 1 }), terminal);
    const output = await run(mock);
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([0, 0]);
    expect(output.items.map(value => value.id)).toEqual(['1']);
    expect(output.pagination).toMatchObject({ stop_reason: 'source_end', exhausted: true, partial: false, since_satisfied: null });
  });

  it('keeps a persistently empty time batch with more=1 partial after the same-offset retry', async () => {
    const mock = page(batch([], { server_more: true }), batch([], { server_more: true }));
    const output = await run(mock);
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([0, 0]);
    expect(output.items).toEqual([]);
    expect(output.pagination).toMatchObject({ stop_reason: 'unknown_end', exhausted: false, partial: true, since_satisfied: null });
  });

  it('does not infer source end from an empty time batch with unknown more', async () => {
    const mock = page(batch([], { server_more: null }));
    const output = await run(mock);
    expect(mock.evaluate).toHaveBeenCalledTimes(1);
    expect(output.pagination).toMatchObject({ stop_reason: 'unknown_end', exhausted: false, partial: true, since_satisfied: null });
  });

  it('does not trust more=1 for repeated terminal pages', async () => {
    const output = await run(page(batch([item(1)]), batch([item(1)])));
    expect(output.pagination).toMatchObject({ stop_reason: 'no_progress', exhausted: false, partial: true });
  });

  it.each([0, false])('ends a nonempty time batch with more=%s without requesting another page', async serverMore => {
    const terminal = sourceBatch(0, 1);
    terminal.server_more = serverMore;
    const mock = page(terminal);
    const output = await run(mock);
    expect(mock.evaluate).toHaveBeenCalledTimes(1);
    expect(output.items.map(value => value.id)).toEqual(['1']);
    expect(output.pagination).toMatchObject({ stop_reason: 'source_end', exhausted: true, partial: false, since_satisfied: null });
  });

  it.each([999, 1000])('stops within the known offset window from %i', async offset => {
    const mock = page(sourceBatch(offset), ...(offset < 1000 ? [sourceBatch(1000)] : []));
    const output = await run(mock, { offset, max: 50 });
    expect(output.items).toHaveLength(offset < 1000 ? 11 : 10);
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual(offset < 1000 ? [999, 1000] : [1000]);
    expect(output.pagination).toMatchObject({ stop_reason: 'window_limit', exhausted: false, partial: true });
  });

  it('sweeps offset 1000 after offset 998 so the final two posts are not skipped', async () => {
    const mock = page(sourceBatch(998), sourceBatch(1000));
    const output = await run(mock, { offset: 998, max: 50 });
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([998, 1000]);
    expect(output.items.map(value => value.id)).toEqual(Array.from({ length: 12 }, (_, index) => String(index + 999)));
    expect(output.pagination).toMatchObject({ next_offset: 1010, duplicate_count: 8, stop_reason: 'window_limit', partial: true, exhausted: false });
    expect(output.pagination.batches.map(value => [value.raw_count, value.added_count, value.duplicate_count])).toEqual([[10, 10, 0], [10, 2, 8]]);
  });

  it('fits a complete window with two short source batches and the terminal sweep in the request budget', async () => {
    const mock = page(...Array.from({ length: 98 }, (_, index) => sourceBatch(index * 10)), sourceBatch(980, 9), sourceBatch(989, 9), sourceBatch(998), sourceBatch(1000));
    const output = await run(mock, { max: 2000 });
    expect(mock.evaluate).toHaveBeenCalledTimes(102);
    expect(mock.evaluate.mock.calls.slice(-4).map(call => call[1].offset)).toEqual([980, 989, 998, 1000]);
    expect(output.items).toHaveLength(1010);
    expect(new Set(output.items.map(value => value.id)).size).toBe(1010);
    expect(output.pagination).toMatchObject({ next_offset: 1010, duplicate_count: 8, stop_reason: 'window_limit', partial: true });
  });

  it('ends the terminal sweep once even when its batch is short', async () => {
    const mock = page(sourceBatch(998), sourceBatch(1000, 9));
    const output = await run(mock, { offset: 998, max: 50 });
    expect(mock.evaluate).toHaveBeenCalledTimes(2);
    expect(output.items).toHaveLength(11);
    expect(output.pagination).toMatchObject({ next_offset: 1009, duplicate_count: 8, stop_reason: 'window_limit', partial: true });
  });

  it('stops a repeated terminal sweep without looping while more remains 1', async () => {
    const mock = page(sourceBatch(998), sourceBatch(1000, 8));
    const output = await run(mock, { offset: 998, max: 50 });
    expect(mock.evaluate).toHaveBeenCalledTimes(2);
    expect(output.items).toHaveLength(10);
    expect(output.pagination).toMatchObject({ next_offset: 1008, duplicate_count: 8, stop_reason: 'no_progress', partial: true, exhausted: false });
  });

  it('treats an explicitly empty terminal sweep as source end', async () => {
    const mock = page(sourceBatch(998), batch([], { server_more: 0 }));
    const output = await run(mock, { offset: 998, max: 50 });
    expect(mock.evaluate).toHaveBeenCalledTimes(2);
    expect(output.pagination).toMatchObject({ stop_reason: 'source_end', exhausted: true, partial: false });
  });

  it('retains partial posts and the attempted terminal offset on a restricted sweep', async () => {
    const mock = page(sourceBatch(998), { kind: 'http', status: 429 });
    const output = await run(mock, { offset: 998, max: 50 });
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([998, 1000]);
    expect(output.items).toHaveLength(10);
    expect(output.pagination).toMatchObject({ next_offset: 1000, stop_reason: 'error', partial: true, error: { message: 'Maimai post search HTTP 429' } });
  });

  it('preserves clamp detection on the terminal sweep', async () => {
    const mock = page(sourceBatch(998), sourceBatch(999));
    const output = await run(mock, { offset: 998, max: 50 });
    expect(mock.evaluate).toHaveBeenCalledTimes(2);
    expect(output.items).toHaveLength(10);
    expect(output.pagination).toMatchObject({ stop_reason: 'offset_clamped', partial: true });
  });

  it('ignores expected overlapping tail IDs in order diagnostics while preserving the since boundary', async () => {
    const timestamp = id => new Date(Date.UTC(2026, 10, 21, 8) - id * 1000).toISOString();
    const timed = offset => batch(sourceBatch(offset).items.map(value => ({ ...value, published_at_raw: timestamp(Number(value.id)) })));
    const output = await run(page(timed(998), timed(1000)), { offset: 998, max: 50, since: timestamp(1009) });
    expect(output.items).toHaveLength(11);
    expect(output.pagination).toMatchObject({ duplicate_count: 8, stop_reason: 'since', since_satisfied: true, partial: false });
    expect(output.warnings).not.toContain('Publication timestamps are not monotonically descending.');
    expect(output.warnings).not.toContain('Server search positions moved backwards during pagination.');
  });

  it('still reports genuinely unordered new IDs in the overlapping terminal sweep', async () => {
    const first = sourceBatch(998);
    const tail = sourceBatch(1000);
    tail.items[8] = { ...tail.items[8], published_at_raw: '2026-11-21 08:01:00', server_search_order: 997 };
    const output = await run(page(first, tail), { offset: 998, max: 50, since: '2026-11-21T07:00:00+08:00' });
    expect(output.items).toHaveLength(12);
    expect(output.pagination).toMatchObject({ stop_reason: 'window_limit', since_satisfied: false, partial: true });
    expect(output.warnings).toContain('Publication timestamps are not monotonically descending.');
    expect(output.warnings).toContain('Server search positions moved backwards during pagination.');
  });

  it('does not sweep after reaching max, a valid since boundary, or an existing no-progress condition', async () => {
    const maxPage = page(sourceBatch(998));
    expect((await run(maxPage, { offset: 998, max: 5 })).pagination.stop_reason).toBe('max');
    expect(maxPage.evaluate).toHaveBeenCalledTimes(1);
    const sincePage = page(sourceBatch(998));
    expect((await run(sincePage, { offset: 998, max: 50, since: '2026-11-21T08:00:00+08:00' })).pagination.stop_reason).toBe('since');
    expect(sincePage.evaluate).toHaveBeenCalledTimes(1);
    const repeatedPage = page(sourceBatch(988), batch(Array.from({ length: 10 }, (_, index) => item(index + 989, { effective_offset: 998 }))));
    expect((await run(repeatedPage, { offset: 988, max: 50 })).pagination.stop_reason).toBe('no_progress');
    expect(repeatedPage.evaluate).toHaveBeenCalledTimes(2);
  });

  it('reports request-budget exhaustion for extremely short batches instead of overstating window coverage', async () => {
    const mock = page(...Array.from({ length: 102 }, (_, index) => sourceBatch(index, 1)));
    const output = await run(mock, { max: 2000 });
    expect(mock.evaluate).toHaveBeenCalledTimes(102);
    expect(output.pagination).toMatchObject({ next_offset: 102, stop_reason: 'request_limit', partial: true, exhausted: false });
  });

  it('detects offset clamping beyond 1000 without claiming source exhaustion', async () => {
    const output = await run(page(batch([item(1001, { effective_offset: 1000, server_search_order: 1001 })])), { offset: 1001 });
    expect(output.items).toEqual([]);
    expect(output.pagination).toMatchObject({ stop_reason: 'offset_clamped', exhausted: false, partial: true });
    expect(output.pagination.batches[0]).toMatchObject({ requested_offset: 1001, effective_offset: 1000 });
  });

  it('uses search positions to detect mismatch when effective offset is absent', async () => {
    const output = await run(page(batch([item(1001, { server_search_order: 1001 })])), { offset: 1001 });
    expect(output.pagination).toMatchObject({ stop_reason: 'position_mismatch', partial: true });
  });

  it('filters since inclusively and ends only after a valid descending boundary', async () => {
    const output = await run(page(batch([
      item(1, { published_at_raw: '2026-11-21 01:00:00' }),
      item(2, { published_at_raw: '2026-11-21 00:00:00' }),
      item(3, { published_at_raw: '2026-11-20 23:59:59' }),
    ])), { since: '2026-11-21T00:00:00+08:00' });
    expect(output.items.map(value => value.id)).toEqual(['1', '2']);
    expect(output.pagination).toMatchObject({ stop_reason: 'since', since_satisfied: true, partial: false, exhausted: false });
  });

  it('does not claim since coverage when max stops before the boundary', async () => {
    const output = await run(page(batch([
      item(1, { published_at_raw: '2026-11-21 02:00:00' }),
      item(2, { published_at_raw: '2026-11-21 01:00:00' }),
      item(3, { published_at_raw: '2026-11-21 00:30:00' }),
    ])), { max: 1, since: '2026-11-21T00:00:00+08:00' });
    expect(output.items.map(value => value.id)).toEqual(['1']);
    expect(output.pagination).toMatchObject({ stop_reason: 'max', since_satisfied: false, partial: true, exhausted: false });
  });

  it('does not claim since coverage when max omits an eligible unique post at the boundary', async () => {
    const output = await run(page(batch([
      item(1, { published_at_raw: '2026-11-21 01:00:00' }),
      item(2, { published_at_raw: '2026-11-21 00:00:00' }),
      item(3, { published_at_raw: '2026-11-20 23:59:59' }),
    ])), { max: 1, since: '2026-11-21T00:00:00+08:00' });
    expect(output.items.map(value => value.id)).toEqual(['1']);
    expect(output.pagination).toMatchObject({ stop_reason: 'max', since_satisfied: false, partial: true, exhausted: false });
  });

  it('claims since coverage when an explicit source end leaves no eligible post omitted', async () => {
    const output = await run(page(batch([
      item(1, { published_at_raw: '2026-11-21 01:00:00' }),
    ], { server_more: 0 })), { since: '2026-11-21T00:00:00+08:00' });
    expect(output.items.map(value => value.id)).toEqual(['1']);
    expect(output.pagination).toMatchObject({ stop_reason: 'source_end', since_satisfied: true, partial: false, exhausted: true });
  });

  it.each([0, false])('recognizes since coverage when max exactly fits the terminal more=%s batch', async serverMore => {
    const output = await run(page(batch([
      item(1, { published_at_raw: '2026-11-21 01:00:00' }),
    ], { server_more: serverMore })), { max: 1, since: '2026-11-21T00:00:00+08:00' });
    expect(output.pagination).toMatchObject({ stop_reason: 'max', since_satisfied: true, partial: false, exhausted: false });
  });

  it('keeps since coverage incomplete when max discards a qualifying post from an explicit terminal batch', async () => {
    const output = await run(page(batch([
      item(1, { published_at_raw: '2026-11-21 01:00:00' }),
      item(2, { published_at_raw: '2026-11-21 00:30:00' }),
    ], { server_more: 0 })), { max: 1, since: '2026-11-21T00:00:00+08:00' });
    expect(output.pagination).toMatchObject({ stop_reason: 'max', since_satisfied: false, partial: true, exhausted: false });
  });

  it('does not claim complete since coverage with malformed or unordered dates', async () => {
    const output = await run(page(batch([
      item(1, { published_at_raw: 'invalid' }),
      item(2, { published_at_raw: '2026-11-20 00:00:00' }),
      item(3, { published_at_raw: '2026-11-21 00:00:00' }),
    ]), batch([], { server_more: 0 })), { since: '2026-11-21T00:00:00+08:00' });
    expect(output.items.map(value => value.id)).toEqual(['1', '3']);
    expect(output.pagination).toMatchObject({ stop_reason: 'source_end', since_satisfied: false, partial: true });
    expect(output.warnings).toEqual(expect.arrayContaining(['Some publication timestamps could not be parsed.', 'Publication timestamps are not monotonically descending.']));
  });

  it.each([
    [{ query: ' ' }], [{ max: 0 }], [{ max: 1.1 }], [{ offset: -1 }],
    [{ sort: 'heat' }], [{ since: '2026-11-21' }], [{ since: '2026-02-30T00:00:00+08:00' }],
  ])('rejects invalid arguments before browser navigation (%j)', async args => {
    const mock = page();
    await expect(run(mock, args)).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(mock.goto).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'auth' }, 'AUTH_REQUIRED', 'Not logged in'],
    [{ kind: 'http', status: 403 }, 'COMMAND_EXEC', 'HTTP 403'],
    [{ kind: 'http', status: 429 }, 'COMMAND_EXEC', 'HTTP 429'],
    [{ kind: 'non_json' }, 'COMMAND_EXEC', 'non_json'],
    [{ kind: 'invalid_api_shape' }, 'COMMAND_EXEC', 'invalid_api_shape'],
    [{ kind: 'invalid_item_shape' }, 'COMMAND_EXEC', 'invalid_item_shape'],
    [{ kind: 'timeout' }, 'TIMEOUT', 'timed out'],
    [{ kind: 'network' }, 'COMMAND_EXEC', 'network'],
  ])('distinguishes response failures (%j)', async (failure, code, message) => {
    const mock = page(failure, failure);
    await expect(run(mock)).rejects.toMatchObject({ code, message: expect.stringContaining(message) });
    expect(mock.evaluate).toHaveBeenCalledTimes(['timeout', 'network'].includes(failure.kind) ? 2 : 1);
  });

  it('retains partial rows and safe error diagnostics if a later request fails', async () => {
    const output = await run(page(batch([item(1)]), { kind: 'http', status: 429 }));
    expect(output.items).toHaveLength(1);
    expect(output.pagination).toMatchObject({ stop_reason: 'error', partial: true, error: { code: 'COMMAND_EXEC', message: 'Maimai post search HTTP 429' } });
  });
});

describe('maimai comprehensive and hot search candidate windows', () => {
  it.each(['comprehensive', 'hot'])('rejects --since before navigation for %s', async sort => {
    const mock = page();
    await expect(run(mock, { sort, since: '2026-11-21T00:00:00+08:00' })).rejects.toMatchObject({ code: 'ARGUMENT', message: expect.stringContaining('--since') });
    expect(mock.goto).not.toHaveBeenCalled();
  });

  it.each([['comprehensive', 7, 8], ['hot', 8, 8]])('advances %s by candidate-window width rather than short returned rows', async (sort, firstCount, secondCount) => {
    const first = sourceBatch(0, firstCount);
    const second = sourceBatch(10, secondCount);
    first.items.forEach((value, index) => { value.server_search_order = 200 - index; });
    second.items.forEach((value, index) => { value.server_search_order = 30 - index; value.published_at_raw = '2026-11-21 08:30:00'; });
    const mock = page(first, second);
    const output = await run(mock, { sort, max: firstCount + secondCount });
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([0, 10]);
    expect(output.sort).toBe(sort);
    expect(output.items).toHaveLength(firstCount + secondCount);
    expect(output.items.at(-1).published_at).toBe('2026-11-21T00:30:00.000Z');
    expect(output.pagination).toMatchObject({ offset_mode: 'candidate_window', offset_step: 10, next_offset: 20, stop_reason: 'max', partial: false, exhausted: false });
    expect(output.warnings).not.toContain('Publication timestamps are not monotonically descending.');
    expect(output.warnings).not.toContain('Server search positions moved backwards during pagination.');
    expect(output.warnings.join(' ')).toMatch(/candidate windows/i);
  });

  it.each(['comprehensive', 'hot'])('does not infer %s candidate offset from search_order when qs offset is absent', async sort => {
    const output = await run(page(batch([item(1, { server_search_order: 92 })], { server_more: 0 })), { sort });
    expect(output.items).toHaveLength(1);
    expect(output.pagination).toMatchObject({ stop_reason: 'source_end', exhausted: true, partial: false });
  });

  it.each(['comprehensive', 'hot'])('continues an empty more=1 window before a later explicit %s end', async sort => {
    // The final nonempty window explicitly reports exhaustion.
    const terminal = sourceBatch(20, 1);
    terminal.server_more = 0;
    const mock = page(batch([]), sourceBatch(10, 1), terminal);
    const output = await run(mock, { sort });
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([0, 10, 20]);
    expect(output.items.map(value => value.id)).toEqual(['11', '21']);
    expect(output.pagination).toMatchObject({ next_offset: 30, stop_reason: 'source_end', partial: false, exhausted: true });
  });

  it.each(['comprehensive', 'hot'])('stops %s after three consecutive empty more=1 candidate windows', async sort => {
    const mock = page(batch([]), batch([]), batch([]));
    const output = await run(mock, { sort });
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([0, 10, 20]);
    expect(output.pagination).toMatchObject({ next_offset: 30, stop_reason: 'no_progress', partial: true, exhausted: false });
  });

  it.each(['comprehensive', 'hot'])('stops %s after three repeated candidate windows without new IDs', async sort => {
    const mock = page(batch([item(1)]), batch([item(1)]), batch([item(1)]), batch([item(1)]));
    const output = await run(mock, { sort });
    expect(mock.evaluate).toHaveBeenCalledTimes(4);
    expect(output.items).toHaveLength(1);
    expect(output.pagination).toMatchObject({ next_offset: 40, duplicate_count: 3, stop_reason: 'no_progress', partial: true, exhausted: false });
  });

  it('resets the candidate no-progress counter after new IDs', async () => {
    const terminal = sourceBatch(40, 1);
    terminal.server_more = 0;
    const mock = page(batch([]), sourceBatch(10, 1), batch([]), batch([]), terminal);
    const output = await run(mock, { sort: 'hot' });
    expect(mock.evaluate).toHaveBeenCalledTimes(5);
    expect(output.items).toHaveLength(2);
    expect(output.pagination.stop_reason).toBe('source_end');
  });

  it.each(['comprehensive', 'hot'])('returns unknown_end partial for an empty %s batch with no more signal', async sort => {
    const mock = page(batch([], { server_more: null }));
    const output = await run(mock, { sort });
    expect(mock.evaluate).toHaveBeenCalledTimes(1);
    expect(output.pagination).toMatchObject({ stop_reason: 'unknown_end', partial: true, exhausted: false });
  });

  it.each([0, false])('recognizes explicit more=%s as source end even for a nonempty last window', async serverMore => {
    const output = await run(page(batch([item(1)], { server_more: serverMore })), { sort: 'hot' });
    expect(output.items).toHaveLength(1);
    expect(output.pagination).toMatchObject({ stop_reason: 'source_end', exhausted: true, partial: false });
  });

  it.each(['comprehensive', 'hot'])('preserves effective-offset clamp detection for %s', async sort => {
    const output = await run(page(sourceBatch(0, 1), sourceBatch(0, 1)), { sort });
    expect(output.items).toHaveLength(1);
    expect(output.pagination).toMatchObject({ next_offset: 10, stop_reason: 'offset_clamped', partial: true, exhausted: false });
  });

  it.each(['comprehensive', 'hot'])('sweeps terminal candidate offset 1000 once for an off-grid %s start', async sort => {
    const mock = page(sourceBatch(998), sourceBatch(1000));
    const output = await run(mock, { sort, offset: 998, max: 50 });
    expect(mock.evaluate.mock.calls.map(call => call[1].offset)).toEqual([998, 1000]);
    expect(output.items).toHaveLength(12);
    expect(output.pagination).toMatchObject({ next_offset: 1010, stop_reason: 'window_limit', partial: true, exhausted: false });
  });

  it('retains partial ranked results after a restricted later candidate window', async () => {
    const output = await run(page(sourceBatch(0, 1), { kind: 'http', status: 429 }), { sort: 'hot' });
    expect(output.items).toHaveLength(1);
    expect(output.pagination).toMatchObject({ next_offset: 10, stop_reason: 'error', partial: true, exhausted: false });
  });
});

describe('maimai browser search request', () => {
  function globals(response) {
    vi.stubGlobal('location', { origin: 'https://maimai.cn' });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, redirected: false, ...response }));
    vi.stubGlobal('DOMParser', new JSDOM('').window.DOMParser);
  }

  it('serializes Chinese, quotes, and newlines and exports only safe fields', async () => {
    globals({ text: async () => JSON.stringify({ result: 'ok', auth_info: { token: 'SECRET' }, data: { more: 1, gossips: [{ gid: 42, gossip: { id: 42, egid: 'real-egid', text: 'body', crtime: '2026-11-21 01:00:00', search_order: 11, search_qs: 'o=10&lim=10&uid=SECRET&token=SECRET', encode_id: 'SECRET', username: { unsafe: 'SECRET' } } }] } }) });
    const query = '裁员 "引号"\n下一行';
    const result = await fetchSearchBatch({ query, offset: 10, timeoutMs: 100 });
    const [url, options] = fetch.mock.calls[0];
    expect(new URL(url).searchParams.get('query')).toBe(query);
    expect(new URL(url).searchParams.get('limit')).toBe('10');
    expect(new URL(url).searchParams.has('lim')).toBe(false);
    expect(options).toMatchObject({ method: 'GET', credentials: 'same-origin' });
    expect(result).toMatchObject({ kind: 'ok', items: [{ id: '42', author_display: null, effective_offset: 10, effective_batch_size: 10 }] });
    expect(JSON.stringify(result)).not.toMatch(/SECRET|auth_info|search_qs|encode_id/);
  });

  it.each([['time', 'time'], ['comprehensive', ''], ['hot', 'heat']])('encodes %s API sorting without changing the keyword or leaking response fields', async (sort, expectedSortby) => {
    globals({ text: async () => JSON.stringify({ result: 'ok', data: { gossips: [], more: 0 }, auth_info: { token: 'SECRET' } }) });
    const mock = {
      goto: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockImplementation(async (fn, args) => fn(args)),
    };
    const query = '裁员 &sortby=heat "引号"\n下一行';
    const output = await run(mock, { query, sort });
    const requestUrl = new URL(fetch.mock.calls[0][0]);
    expect(requestUrl.searchParams.get('sortby')).toBe(expectedSortby);
    expect(requestUrl.searchParams.getAll('sortby')).toHaveLength(1);
    expect(requestUrl.searchParams.get('query')).toBe(query);
    expect(requestUrl.searchParams.get('limit')).toBe('10');
    expect(output.sort).toBe(sort);
    expect(JSON.stringify(output)).not.toContain('SECRET');
  });

  it.each([
    [{ text: async () => JSON.stringify({ result: 'ok', data: {} }) }, 'invalid_api_shape'],
    [{ text: async () => JSON.stringify({ result: 'ok', data: { gossips: [{}] } }) }, 'invalid_item_shape'],
    [{ text: async () => '<html>unexpected page</html>' }, 'non_json'],
    [{ text: async () => '<form action="/login"><input type="password"></form>' }, 'auth'],
    [{ status: 401, ok: false }, 'auth'],
    [{ status: 403, ok: false }, 'http'],
  ])('validates HTTP/API/login shapes (%s)', async (response, kind) => {
    globals(response);
    expect(await fetchSearchBatch({ query: '裁员', offset: 0, timeoutMs: 100 })).toMatchObject({ kind });
  });

  it('rejects the wrong page origin before fetching', async () => {
    globals({});
    vi.stubGlobal('location', { origin: 'https://example.com' });
    expect(await fetchSearchBatch({ query: '裁员', offset: 0, timeoutMs: 100 })).toEqual({ kind: 'wrong_origin' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('converts Beijing timestamps independently of the execution timezone', () => {
    expect(parsePublishedAt('2026-11-21 00:00:00')).toBe('2026-11-20T16:00:00.000Z');
    expect(parsePublishedAt('2026-02-30 00:00:00')).toBeNull();
    expect(normalizeSearchArgs({ query: '裁员', since: '2026-11-21T00:00:00+08:00' }).since).toBe('2026-11-20T16:00:00.000Z');
  });
});
