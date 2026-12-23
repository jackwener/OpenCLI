/**
 * Xiaohongshu Creator Note List — per-note metrics from the creator backend.
 *
 * In CDP mode we capture the real creator analytics API response so the list
 * includes stable note ids and detail-page URLs. If that capture is unavailable,
 * we fall back to direct reads and scoped note-manager cards.
 *
 * Requires: logged into creator.xiaohongshu.com in Chrome.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { captureKey, parseCaptureMapPayload, withCreatorCapture } from './creator-capture.js';
import { metricCount, CREATOR_NOTE_URL } from './note-helpers.js';
import { unwrapEvaluateResult } from './shared.js';
const NOTE_ANALYZE_API_PATH = '/api/galaxy/creator/datacenter/note/analyze/list';
const NOTE_ANALYZE_PAGE_SIZE = 10;
const CAPTURE_POLL_ATTEMPTS = 20;
const CAPTURE_POLL_INTERVAL_S = 0.5;
function buildNoteDetailUrl(noteId) {
    return noteId ? `${CREATOR_NOTE_URL}?noteId=${encodeURIComponent(noteId)}` : '';
}
function formatPostTime(ts) {
    if (!ts)
        return '';
    // XHS API timestamps are Beijing time (UTC+8)
    const date = new Date(ts + 8 * 3600_000);
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getUTCFullYear()}年${pad(date.getUTCMonth() + 1)}月${pad(date.getUTCDate())}日 ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}
function noteMetrics([views = null, comments = null, likes = null, collects = null]) {
    return { views, likes, collects, comments };
}
export function parseCreatorNotesText(bodyText, metricsFrom = noteMetrics) {
    const DATE_LINE_RE = /^发布于 (\d{4}年\d{2}月\d{2}日 \d{2}:\d{2})$/;
    const METRIC_LINE_RE = /^\d+$/;
    const VISIBILITY_LINE_RE = /可见$/;
    const lines = bodyText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    const results = [];
    const seen = new Set();
    for (let i = 0; i < lines.length; i++) {
        const dateMatch = lines[i].match(DATE_LINE_RE);
        if (!dateMatch)
            continue;
        let titleIndex = i - 1;
        while (titleIndex >= 0 && VISIBILITY_LINE_RE.test(lines[titleIndex]))
            titleIndex--;
        if (titleIndex < 0)
            continue;
        const title = lines[titleIndex];
        const metrics = [];
        let cursor = i + 1;
        while (cursor < lines.length && METRIC_LINE_RE.test(lines[cursor]) && metrics.length < 5) {
            metrics.push(parseInt(lines[cursor], 10));
            cursor++;
        }
        if (metrics.length < 4)
            continue;
        const key = `${title}@@${dateMatch[1]}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        results.push({
            id: '',
            title,
            date: dateMatch[1],
            ...metricsFrom(metrics),
            url: '',
        });
        i = cursor - 1;
    }
    return results;
}
// Runs in the page. The note-manager currently renders BEM `.note-card`
// cards (#2707); older sessions still render `div.note` with `.title`,
// `.time_status` and `.icon_list .icon`. Both carry the note id in
// data-impression — as a top-level `noteId` or under
// `noteTarget.value.noteId` — and both list metrics as views / comments /
// likes / collects / shares.
function extractNoteManagerCards(normalize, metricsFrom) {
    const { origin, pathname } = document.location;
    if (origin !== 'https://creator.xiaohongshu.com' || pathname !== '/new/note-manager') return null;
    const textOf = (el) => (el?.innerText ?? el?.textContent ?? '').trim();
    const current = document.querySelectorAll('.note-card');
    const cards = current.length > 0 ? current : document.querySelectorAll('div.note');
    return Array.from(cards).map((card) => {
        const impression = card.getAttribute('data-impression') || '';
        let id = '';
        try {
            const parsed = JSON.parse(impression || '{}');
            // Only these two locations name the card's own note; other nested
            // noteId fields may describe a different note. When both are
            // present they must agree.
            const ids = [parsed?.noteId, parsed?.noteTarget?.value?.noteId].filter(value => value != null);
            if (ids.length && ids.every(value => typeof value === 'string'
                && /^[0-9a-f]{24}$/i.test(value) && value.toLowerCase() === ids[0].toLowerCase())) {
                id = ids[0];
            }
        } catch { /* A malformed impression carries no trustworthy identity. */ }
        const title = textOf(card.querySelector('.note-card__title, .title, .raw'));
        const date = textOf(card.querySelector('.note-card__time, .time_status, .time')).replace(/^发布于\s*/, '');
        const metrics = Array.from(card.querySelectorAll('.note-card__stat, .icon_list .icon'))
            .map(el => {
                const count = normalize(textOf(el));
                return /^\d+$/.test(count) ? Number(count) : count || null;
            });
        return { id, title, date, ...metricsFrom(metrics) };
    });
}
const EXTRACT_NOTE_MANAGER_CARDS_JS = `(${extractNoteManagerCards})(${metricCount}, ${noteMetrics})`;
// Advance the first scrollable ancestor of a note card by one overlapping
// step (80% of its height, always less than one viewport) so a virtualized list mounts every window on the
// way down and a lazy list loads its next batch. Page-level scrolling and
// PageDown do not move the list because the cards live inside an inner
// overflow container. Resolves to true only when the container moved.
const SCROLL_NOTE_MANAGER_LIST_JS = `(() => {
  const firstCard = document.querySelector('.note-card[data-impression], div.note[data-impression], .note-card, div.note');
  let el = (firstCard && firstCard.parentElement) || document.querySelector('div.content');
  while (el) {
    const s = window.getComputedStyle(el);
    if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 10) {
      const before = el.scrollTop;
      // Stay below one viewport so consecutive windows always overlap.
      const step = el.clientHeight > 1 ? Math.max(1, Math.floor(el.clientHeight * 0.8)) : 200;
      el.scrollTop = Math.min(before + step, el.scrollHeight - el.clientHeight);
      el.dispatchEvent(new Event('scroll'));
      return el.scrollTop > before;
    }
    el = el.parentElement;
  }
  return false;
})()`;
// Title backfill polls: the first batch may take a few seconds to hydrate,
// and the walk itself is capped.
const TITLE_HYDRATION_POLLS = 12;
const TITLE_MAX_POLLS = 40;
// Collects note-manager rows across scroll steps in first-seen order.
// Rows with an id are deduplicated case-insensitively, and a repeat fills in
// fields the first copy lacked. Rows without an id have no identity, so they
// are only recognised as already collected inside the proven overlap between
// consecutive snapshots: a run at the end of the previous snapshot that the
// new snapshot starts with, compared by id or, for id-less rows, by every
// visible field. When several overlaps match, the chosen one is an estimate
// (see overlapLength). Outside that overlap an id-less row is kept as a new
// row; it is never merged by title and date and never given another card's id.
const CARD_ROW_FIELDS = ['title', 'date', 'views', 'likes', 'collects', 'comments'];
function createCardCollector() {
    const rows = [];
    const indexById = new Map();
    let previous = [];
    const sameCard = (a, b) => (a.id || b.id)
        ? Boolean(a.id && b.id) && a.id.toLowerCase() === b.id.toLowerCase()
        : CARD_ROW_FIELDS.every(field => a[field] === b[field]);
    // Identical id-less rows can make several overlap lengths match. A match
    // that includes a row with an id pins the alignment, so the longest such
    // match wins. Without one, the shortest match is used: a wrong guess then
    // repeats a row instead of dropping one.
    const overlapLength = (snapshot) => {
        let shortest = 0;
        for (let k = Math.min(previous.length, snapshot.length); k > 0; k--) {
            const start = previous.length - k;
            let matches = true;
            let anchored = false;
            for (let j = 0; j < k && matches; j++) {
                matches = sameCard(previous[start + j].row, snapshot[j]);
                if (snapshot[j].id) anchored = true;
            }
            if (!matches) continue;
            if (anchored) return k;
            shortest = k;
        }
        return shortest;
    };
    const fillMissing = (target, row) => {
        for (const field of CARD_ROW_FIELDS) {
            if ((target[field] == null || target[field] === '') && row[field] != null && row[field] !== '') target[field] = row[field];
        }
    };
    return {
        get size() { return rows.length; },
        // `stationary` marks a read taken after a scroll that did not move.
        // The list then still shows the previous snapshot, possibly followed
        // by a delayed batch, so a snapshot that starts with the whole previous
        // one is aligned with it directly instead of by estimate.
        add(snapshot, { stationary = false } = {}) {
            const unchangedPrefix = stationary && previous.length <= snapshot.length
                && previous.every((entry, j) => sameCard(entry.row, snapshot[j]));
            const overlap = unchangedPrefix ? previous.length : overlapLength(snapshot);
            const next = [];
            snapshot.forEach((row, j) => {
                const key = row.id ? row.id.toLowerCase() : '';
                let index;
                if (j < overlap) index = previous[previous.length - overlap + j].index;
                else if (key && indexById.has(key)) index = indexById.get(key);
                else {
                    index = rows.length;
                    rows.push({ ...row });
                    if (key) indexById.set(key, index);
                }
                if (key) fillMissing(rows[index], row);
                next.push({ row, index });
            });
            previous = next;
        },
        values() { return rows; },
    };
}
function requireNoteIds(items) {
    if (!Array.isArray(items) || items.some(item => typeof item?.id !== 'string' || !/^[a-f0-9]{24}$/i.test(item.id))) {
        throw new CommandExecutionError('Creator Center returned a note without a valid ID.');
    }
    return items;
}
function completeNoteList(items, total, limit) {
    if (!isAnalyzeCaptureComplete(items, total, limit)) {
        throw new CommandExecutionError(
            `xiaohongshu creator-notes: received ${items.length} of ${total} notes (requested ${limit}); refusing partial results`,
        );
    }
    return items.slice(0, limit).map((item) => ({
        id: item.id,
        title: item.title ?? '',
        date: formatPostTime(item.post_time),
        views: item.read_count ?? null,
        likes: item.like_count ?? null,
        collects: item.fav_count ?? null,
        comments: item.comment_count ?? null,
        shares: item.share_count ?? null,
        impressions: item.imp_count ?? null,
        followers_gained: item.increase_fans_count ?? null,
        avg_watch_sec: item.view_time_avg ?? null,
        cover_ctr: item.coverClickRate ?? null,
        cover_url: item.cover_url ?? null,
        url: buildNoteDetailUrl(item.id),
    }));
}
function harvestAnalyzeListCaptures(captureMap) {
    const items = [];
    const seen = new Set();
    let total = 0;
    const entries = Object.entries(captureMap)
        .map(([url, data]) => [captureKey(url, [NOTE_ANALYZE_API_PATH]), data])
        .filter(([key]) => key)
        .sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
    for (const [, capture] of entries) {
        if (capture?.status === 401) throw new AuthRequiredError('creator.xiaohongshu.com');
        if (!capture?.ok) continue;
        let data;
        try {
            data = JSON.parse(capture.body)?.data;
        } catch { /* Reject malformed analytics instead of using partial rows. */ }
        if (!Array.isArray(data?.note_infos)) {
            throw new CommandExecutionError('Creator Center returned an unreadable note list.');
        }
        if (Number.isSafeInteger(data.total) && data.total > total) total = data.total;
        for (const note of requireNoteIds(data.note_infos)) {
            if (seen.has(note.id)) continue;
            seen.add(note.id);
            items.push(note);
        }
    }
    return { items, total };
}
function isAnalyzeCaptureComplete(items, total, limit) {
    return total <= 0 || items.length >= total || items.length >= limit;
}
async function pollAnalyzePages(page, read, before = 0) {
    let result;
    for (let i = 0; i < CAPTURE_POLL_ATTEMPTS; i++) {
        await page.wait(CAPTURE_POLL_INTERVAL_S);
        const map = await read();
        result = harvestAnalyzeListCaptures(map);
        if (result.items.length > before || (!before && Object.keys(map).length)) break;
    }
    return result;
}
// Fresh-published notes return title: "" from /note/analyze/list. Scrape the
// /new/note-manager card DOM (under its "全部笔记" tab, which surfaces every
// state including 审核中) so the rows the API leaves empty still get the
// derived title that the note-manager UI shows.
// Keys are lower-cased note ids; `neededIds` must be lower-cased too.
async function fetchNoteManagerTitleMap(page, neededIds) {
    const map = new Map();
    const scrapeCards = async () => {
        const cards = unwrapEvaluateResult(await page.evaluate(EXTRACT_NOTE_MANAGER_CARDS_JS));
        for (const card of Array.isArray(cards) ? cards : []) {
            const key = typeof card?.id === 'string' ? card.id.toLowerCase() : '';
            if (key && card.title && !map.has(key)) map.set(key, card.title);
        }
    };
    const foundAll = () => [...neededIds].every(id => map.has(id));
    try {
        await page.goto('https://creator.xiaohongshu.com/new/note-manager');
        // Poll for the initial hydration batch and then step the inner list
        // container to surface the rest of the rows. The all-notes tab is the
        // default state so no tab click is needed here. A scroll that does not
        // move is expected before the first batch hydrates, so keep polling;
        // after that, stop at the bottom once a settle tick adds nothing.
        let settling = false;
        for (let i = 0; i < TITLE_MAX_POLLS; i++) {
            await page.wait(1);
            await scrapeCards();
            if (foundAll()) return map;
            if (!map.size && i >= TITLE_HYDRATION_POLLS - 1) break;
            const moved = unwrapEvaluateResult(await page.evaluate(SCROLL_NOTE_MANAGER_LIST_JS)) === true;
            if (moved || !map.size) settling = false;
            else if (settling) break;
            else settling = true;
        }
        return map;
    }
    catch {
        return map;
    }
}
async function collectCreatorNotes(page, limit, read) {
    let { items, total } = await pollAnalyzePages(page, read);
    for (let pageNum = 2; pageNum <= Math.ceil(total / NOTE_ANALYZE_PAGE_SIZE) && items.length < limit; pageNum++) {
        const clicked = unwrapEvaluateResult(await (page.evaluateOnce ?? page.evaluate).call(page, `(() => {
      const target = String(${pageNum});
      // .d-pagination-page renders the page number doubled (a visible span +
      // an accessibility span), so textContent for page 2 reads "22". Match
      // both the raw digit and the doubled form to tolerate either render.
      const btns = Array.from(document.querySelectorAll('.d-pagination-page'));
      const match = btns.find((btn) => {
        const text = (btn.textContent || '').trim();
        return text === target || text === target + target;
      });
      if (match) { match.click(); return true; }
      return false;
    })()`));
        if (!clicked) break;
        const next = await pollAnalyzePages(page, read, items.length);
        if (next.items.length <= items.length) break;
        items = next.items;
        total = Math.max(total, next.total);
    }
    return completeNoteList(items, total, limit);
}

async function fetchCreatorNotesByCapture(page, limit) {
    const notes = await withCreatorCapture(page, [NOTE_ANALYZE_API_PATH], null,
        read => collectCreatorNotes(page, limit, read));
    if (notes.some(note => !note.title)) {
        const neededIds = new Set(notes.filter(note => !note.title && note.id).map(note => note.id.toLowerCase()));
        const titleMap = await fetchNoteManagerTitleMap(page, neededIds);
        for (const note of notes) {
            const key = note.id ? note.id.toLowerCase() : '';
            if (!note.title && key && titleMap.has(key)) {
                note.title = titleMap.get(key);
            }
        }
    }
    return notes;
}
async function fetchCreatorNotesByApi(page, limit) {
    const pageSize = NOTE_ANALYZE_PAGE_SIZE;
    const maxPages = Math.ceil(limit / pageSize);
    const notes = new Map();
    let total = 0;
    await page.goto(`https://creator.xiaohongshu.com/statistics/data-analysis?type=0&page_size=${pageSize}&page_num=1`);
    for (let pageNum = 1; pageNum <= maxPages && notes.size < limit; pageNum++) {
        const apiPath = `${NOTE_ANALYZE_API_PATH}?type=0&page_size=${pageSize}&page_num=${pageNum}`;
        const fetched = unwrapEvaluateResult(await page.evaluate(`
      async () => {
        try {
          if (location.origin !== 'https://creator.xiaohongshu.com' || location.pathname.startsWith('/login')) return { status: 401 };
          const resp = await fetch(${JSON.stringify(apiPath)}, { credentials: 'include', redirect: 'error' });
          if (!resp.ok) return { status: resp.status };
          return await resp.json();
        } catch (e) {
          return { error: e?.message ?? String(e) };
        }
      }
    `));
        if (fetched?.status === 401) throw new AuthRequiredError('creator.xiaohongshu.com');
        const data = fetched?.data;
        if (Number.isSafeInteger(data?.total) && data.total > total) total = data.total;
        if (!Array.isArray(data?.note_infos) || !data.note_infos.length) break;
        const before = notes.size;
        for (const note of requireNoteIds(data.note_infos)) {
            if (!notes.has(note.id)) notes.set(note.id, note);
        }
        if (notes.size === before || data.note_infos.length < pageSize || (total && notes.size >= total)) break;
    }
    return completeNoteList([...notes.values()], total, limit);
}
export async function fetchCreatorNotes(page, limit) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new ArgumentError('limit must be a positive integer.', 'Pass --limit 10 to read the first ten notes.');
    }
    const captured = await fetchCreatorNotesByCapture(page, limit);
    if (captured.length) return captured;
    const direct = await fetchCreatorNotesByApi(page, limit);
    if (direct.length) return direct;

    await page.goto('https://creator.xiaohongshu.com/new/note-manager');
    // Text has no stable identity. Parse it in the page, never pair it by
    // position with an unrelated impression or transfer the page markup.
    const readText = `(() => {
        if (location.origin !== 'https://creator.xiaohongshu.com' || location.pathname !== '/new/note-manager') return null;
        return (${parseCreatorNotesText})(document.body.innerText, ${noteMetrics}).slice(0, ${limit});
    })()`;
    const maxPageDowns = Math.ceil(limit / NOTE_ANALYZE_PAGE_SIZE) + 1;
    // Each card step moves less than one viewport, so the card walk gets its
    // own budget instead of the analyze API's ten-row page count.
    const maxCardScrolls = limit * 2 + 10;
    // The list lazy-loads in batches and may unmount cards that scrolled out
    // of view, so collect unique cards across overlapping scroll steps
    // instead of trusting a single snapshot. At the bottom, one settle tick
    // lets a delayed batch arrive before the walk ends.
    const cardRows = createCardCollector();
    let settling = false;
    let stationary = false;
    let notes = [];
    for (let i = 0; ; i++) {
        const cards = unwrapEvaluateResult(await page.evaluate(EXTRACT_NOTE_MANAGER_CARDS_JS));
        if (cards === null) throw new AuthRequiredError('creator.xiaohongshu.com');
        if (!Array.isArray(cards)) throw new CommandExecutionError('Creator Center returned unreadable note cards.');
        const rows = cards.filter(card => card.title && card.date);
        if (rows.length || cardRows.size) {
            cardRows.add(rows, { stationary });
            if (cardRows.size >= limit || i >= maxCardScrolls) break;
            const moved = unwrapEvaluateResult(await page.evaluate(SCROLL_NOTE_MANAGER_LIST_JS)) === true;
            stationary = !moved;
            if (moved) settling = false;
            else if (settling) break;
            else settling = true;
            await page.wait(1);
            continue;
        }
        // No card with a title and date rendered yet (none at all, or only
        // incomplete ones): fall back to parsing the page text.
        const text = unwrapEvaluateResult(await page.evaluate(readText));
        if (text === null) throw new AuthRequiredError('creator.xiaohongshu.com');
        if (!Array.isArray(text)) throw new CommandExecutionError('Creator Center returned unreadable note text.');
        if (i > 0 && text.length <= notes.length) break;
        notes = text;
        if (notes.length >= limit || i >= maxPageDowns) break;
        await page.pressKey('PageDown');
        await page.wait(1);
    }
    if (cardRows.size) {
        return cardRows.values().slice(0, limit).map(row => ({ ...row, url: buildNoteDetailUrl(row.id) }));
    }
    return notes;
}
export const creatorNotesCommand = cli({
    site: 'xiaohongshu',
    name: 'creator-notes',
    access: 'read',
    description: '小红书创作者笔记列表 + 每篇数据 (标题/日期/观看/点赞/收藏/评论)',
    domain: 'creator.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'limit', type: 'int', default: 20, help: 'Number of notes to return' },
    ],
    columns: ['rank', 'id', 'title', 'date', 'views', 'likes', 'collects', 'comments', 'shares', 'impressions', 'followers_gained', 'avg_watch_sec', 'cover_ctr', 'cover_url', 'url'],
    func: async (page, kwargs) => {
        const limit = kwargs.limit ?? 20;
        const notes = await fetchCreatorNotes(page, limit);
        if (!Array.isArray(notes) || notes.length === 0) {
            throw new EmptyResultError('xiaohongshu creator-notes', 'No notes found. Ensure you are logged into creator.xiaohongshu.com and the account has published notes.');
        }
        return notes.map((note, i) => ({
            rank: i + 1,
            id: note.id ?? '',
            title: note.title ?? '',
            date: note.date ?? '',
            views: note.views ?? null,
            likes: note.likes ?? null,
            collects: note.collects ?? null,
            comments: note.comments ?? null,
            shares: note.shares ?? null,
            impressions: note.impressions ?? null,
            followers_gained: note.followers_gained ?? null,
            avg_watch_sec: note.avg_watch_sec ?? null,
            cover_ctr: note.cover_ctr ?? null,
            cover_url: note.cover_url ?? null,
            url: note.url ?? '',
        }));
    },
});
export const __test__ = {
    EXTRACT_NOTE_MANAGER_CARDS_JS,
    SCROLL_NOTE_MANAGER_LIST_JS,
    createCardCollector,
    harvestAnalyzeListCaptures,
    isAnalyzeCaptureComplete,
    parseCaptureMapPayload,
};
