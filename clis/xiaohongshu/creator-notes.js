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
const DATE_LINE_RE = /^发布于 (\d{4}年\d{2}月\d{2}日 \d{2}:\d{2})$/;
const METRIC_LINE_RE = /^\d+$/;
const VISIBILITY_LINE_RE = /可见$/;
const NOTE_ANALYZE_API_PATH = '/api/galaxy/creator/datacenter/note/analyze/list';
const NOTE_ANALYZE_PAGE_SIZE = 10;
const CAPTURE_POLL_ATTEMPTS = 20;
const CAPTURE_POLL_INTERVAL_S = 0.5;
const NOTE_ID_HTML_RE = /&quot;noteId&quot;:&quot;([0-9a-f]{24})&quot;/g;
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
export function parseCreatorNotesText(bodyText) {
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
            views: metrics[0] ?? null,
            likes: metrics[2] ?? null,
            collects: metrics[3] ?? null,
            comments: metrics[1] ?? null,
            url: '',
        });
        i = cursor - 1;
    }
    return results;
}
export function parseCreatorNoteIdsFromHtml(bodyHtml) {
    const ids = [];
    const seen = new Set();
    for (const match of bodyHtml.matchAll(NOTE_ID_HTML_RE)) {
        const id = match[1];
        if (!id || seen.has(id))
            continue;
        seen.add(id);
        ids.push(id);
    }
    return ids;
}
function mapDomCards(cards) {
    return cards.map((card) => ({
        id: card.id,
        title: card.title,
        date: card.date,
        views: card.metrics[0] ?? null,
        likes: card.metrics[2] ?? null,
        collects: card.metrics[3] ?? null,
        comments: card.metrics[1] ?? null,
        url: buildNoteDetailUrl(card.id),
    }));
}
// Runs in the page. The note-manager currently renders BEM `.note-card`
// cards (#2707); older sessions still render `div.note` with `.title`,
// `.time_status` and `.icon_list .icon`. Both carry the note id in
// data-impression, and both list metrics as views / comments / likes /
// collects / shares.
function extractNoteManagerCards(normalize) {
    const noteIdRe = /"noteId":"([0-9a-f]{24})"/;
    const textOf = (el) => (el?.innerText ?? el?.textContent ?? '').trim();
    const current = document.querySelectorAll('.note-card');
    const cards = current.length > 0 ? current : document.querySelectorAll('div.note');
    return Array.from(cards).map((card) => {
        const impression = card.getAttribute('data-impression') || '';
        const id = impression.match(noteIdRe)?.[1] || '';
        const title = textOf(card.querySelector('.note-card__title, .title, .raw'));
        const date = textOf(card.querySelector('.note-card__time, .time_status, .time')).replace(/^发布于\s*/, '');
        const metrics = Array.from(card.querySelectorAll('.note-card__stat, .icon_list .icon'))
            .map(el => {
                const count = normalize(textOf(el));
                return /^\d+$/.test(count) ? Number(count) : count || null;
            });
        return { id, title, date, metrics };
    });
}
const EXTRACT_NOTE_MANAGER_CARDS_JS = `(${extractNoteManagerCards})(${metricCount})`;
function requireNoteIds(items) {
    if (!Array.isArray(items) || items.some(item => typeof item?.id !== 'string' || !/^[a-f0-9]{24}$/i.test(item.id))) {
        throw new CommandExecutionError('Creator Center returned a note without a valid ID.');
    }
    return items;
}
function mapAnalyzeItems(items) {
    return requireNoteIds(items).map((item) => ({
        id: item.id,
        title: item.title ?? '',
        date: formatPostTime(item.post_time),
        views: item.read_count ?? null,
        likes: item.like_count ?? null,
        collects: item.fav_count ?? null,
        comments: item.comment_count ?? null,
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
    if (total <= 0)
        return true;
    return items.length >= Math.min(total, limit);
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
async function fetchNoteManagerTitleMap(page, neededCount) {
    const map = new Map();
    const scrapeCards = async () => {
        const cards = unwrapEvaluateResult(await page.evaluate(EXTRACT_NOTE_MANAGER_CARDS_JS));
        for (const card of Array.isArray(cards) ? cards : []) {
            if (card?.id && card.title && !map.has(card.id)) map.set(card.id, card.title);
        }
    };
    // Scroll the first scrollable ancestor of a note card to the bottom so
    // the list lazy-loads the rest of its rows. Page-level scrollTo does not
    // work because the cards live inside an inner overflow-auto container.
    const scrollInnerListToBottom = async () => {
        return unwrapEvaluateResult(await page.evaluate(`(() => {
      const firstCard = document.querySelector('.note-card[data-impression], div.note[data-impression]');
      let el = firstCard && firstCard.parentElement;
      while (el) {
        const s = window.getComputedStyle(el);
        if ((s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 10) {
          el.scrollTop = el.scrollHeight;
          return true;
        }
        el = el.parentElement;
      }
      return false;
    })()`));
    };
    try {
        await page.goto('https://creator.xiaohongshu.com/new/note-manager');
        // Poll for the initial hydration batch and then scroll the inner list
        // container to surface the rest of the rows. The all-notes tab is the
        // default state so no tab click is needed here.
        for (let i = 0; i < 12; i++) {
            await page.wait(1);
            await scrapeCards();
            if (map.size >= neededCount) return map;
            await scrollInnerListToBottom();
        }
        return map;
    }
    catch {
        return map;
    }
}
async function collectCreatorNotes(page, limit, read) {
    let { items, total } = await pollAnalyzePages(page, read);
    const totalPages = total > 0 ? Math.ceil(total / NOTE_ANALYZE_PAGE_SIZE) : 1;
    const neededPages = Math.min(totalPages, Math.ceil(limit / NOTE_ANALYZE_PAGE_SIZE));
    for (let pageNum = 2; pageNum <= neededPages && items.length < limit; pageNum++) {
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
    if (!isAnalyzeCaptureComplete(items, total, limit)) {
        throw new CommandExecutionError(`xiaohongshu creator-notes: captured ${items.length} of ${Math.min(total, limit)} expected analyze rows; refusing partial results`);
    }
    return mapAnalyzeItems(items).slice(0, limit);
}

async function fetchCreatorNotesByCapture(page, limit) {
    const notes = await withCreatorCapture(page, [NOTE_ANALYZE_API_PATH], null,
        read => collectCreatorNotes(page, limit, read));
    if (notes.some(note => !note.title)) {
        const titleMap = await fetchNoteManagerTitleMap(page, notes.length);
        for (const note of notes) {
            if (!note.title && note.id && titleMap.has(note.id)) {
                note.title = titleMap.get(note.id);
            }
        }
    }
    return notes;
}
async function fetchCreatorNotesByApi(page, limit) {
    const pageSize = Math.min(Math.max(limit, 10), 20);
    const maxPages = Math.max(1, Math.ceil(limit / pageSize));
    const notes = [];
    const seen = new Set();
    await page.goto(`https://creator.xiaohongshu.com/statistics/data-analysis?type=0&page_size=${pageSize}&page_num=1`);
    for (let pageNum = 1; pageNum <= maxPages && notes.length < limit; pageNum++) {
        const apiPath = `${NOTE_ANALYZE_API_PATH}?type=0&page_size=${pageSize}&page_num=${pageNum}`;
        const fetched = await page.evaluate(`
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
    `);
        if (fetched?.status === 401) throw new AuthRequiredError('creator.xiaohongshu.com');
        const items = fetched?.data?.note_infos;
        if (!Array.isArray(items) || !items.length) break;
        const before = notes.length;
        for (const note of mapAnalyzeItems(items)) {
            if (seen.has(note.id)) continue;
            seen.add(note.id);
            notes.push(note);
        }
        if (notes.length === before || items.length < pageSize) break;
    }
    return notes.slice(0, limit);
}
export async function fetchCreatorNotes(page, limit) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new ArgumentError('limit must be a positive integer.', 'Pass --limit 10 to read the first ten notes.');
    }
    let notes = await fetchCreatorNotesByCapture(page, limit);
    if (notes.length === 0) {
        notes = await fetchCreatorNotesByApi(page, limit);
    }
    if (notes.length === 0) {
        await page.goto('https://creator.xiaohongshu.com/new/note-manager');
        const maxPageDowns = Math.max(0, Math.ceil(limit / 10) + 1);
        for (let i = 0; i <= maxPageDowns; i++) {
            const domCards = unwrapEvaluateResult(await page.evaluate(EXTRACT_NOTE_MANAGER_CARDS_JS));
            const parsedDomNotes = mapDomCards(Array.isArray(domCards) ? domCards : []).filter((note) => note.title && note.date);
            if (parsedDomNotes.length > 0) {
                notes = parsedDomNotes;
            }
            if (notes.length >= limit || (notes.length > 0 && i === 0))
                break;
            const body = await page.evaluate('() => ({ text: document.body.innerText, html: document.body.innerHTML })');
            const bodyText = typeof body?.text === 'string' ? body.text : '';
            const bodyHtml = typeof body?.html === 'string' ? body.html : '';
            const parsedNotes = parseCreatorNotesText(bodyText);
            const noteIds = parseCreatorNoteIdsFromHtml(bodyHtml);
            notes = parsedNotes.map((note, index) => {
                const id = noteIds[index] ?? '';
                return {
                    ...note,
                    id,
                    url: buildNoteDetailUrl(id),
                };
            });
            if (notes.length >= limit || i === maxPageDowns)
                break;
            await page.pressKey('PageDown');
            await page.wait(1);
        }
    }
    return notes.slice(0, limit);
}
cli({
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
    columns: ['rank', 'id', 'title', 'date', 'views', 'likes', 'collects', 'comments', 'url'],
    func: async (page, kwargs) => {
        const limit = kwargs.limit ?? 20;
        const notes = await fetchCreatorNotes(page, limit);
        if (!Array.isArray(notes) || notes.length === 0) {
            throw new EmptyResultError('xiaohongshu creator-notes', 'No notes found. Ensure you are logged into creator.xiaohongshu.com and the account has published notes.');
        }
        return notes
            .slice(0, limit)
            .map((n, i) => ({
            rank: i + 1,
            id: n.id,
            title: n.title,
            date: n.date,
            views: n.views,
            likes: n.likes,
            collects: n.collects,
            comments: n.comments,
            url: n.url,
        }));
    },
});
export const __test__ = {
    EXTRACT_NOTE_MANAGER_CARDS_JS,
    harvestAnalyzeListCaptures,
    isAnalyzeCaptureComplete,
    parseCaptureMapPayload,
};
