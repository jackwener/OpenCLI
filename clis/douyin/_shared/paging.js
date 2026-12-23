import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';

const PAGE_PAUSE_S = 0.5;
export const MAX_PAGES = 500;

/** Unix seconds → `YYYY-MM-DD HH:mm:ss` in China time. */
export function formatChinaTime(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return '';
    return new Date(n * 1000).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai', hour12: false });
}

/** Parse a finite numeric count, returning null when absent or invalid (keeps explicit 0 as 0). */
export function numericOrNull(value) {
    if (value == null || value === '' || typeof value === 'boolean') return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
}

export function requireCount(value, def, max, name = 'limit') {
    const raw = value == null || value === '' ? def : value;
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 1 || n > max) throw new ArgumentError(`--${name} must be an integer between 1 and ${max}`);
    return n;
}

/**
 * Walk a cursor-paged Douyin list until it runs out, `want` rows are kept,
 * the cursor stops advancing, or `maxPages` is reached.
 * `fetchPage(cursor)` returns the raw JSON.
 * `pauseS` is the gap between pages (0 when `fetchPage` paces itself).
 */
export async function walkPages(page, fetchPage, listKey, want, onItem, pauseS = PAGE_PAUSE_S, maxPages = MAX_PAGES) {
    let cursor = 0;
    let kept = 0;
    for (let fetched = 1; fetched <= maxPages; fetched++) {
        const data = await fetchPage(cursor);
        const list = data?.[listKey];
        if (list != null && !Array.isArray(list)) throw new CommandExecutionError(`Malformed Douyin response: ${listKey} is not a list`);
        for (const item of list ?? []) {
            if (kept >= want) return { pages: fetched, kept, truncated: false };
            if (onItem(item)) kept++;
        }
        const next = Number(data?.cursor);
        if (kept >= want || !data?.has_more || !list?.length || !Number.isFinite(next) || next <= cursor) {
            return { pages: fetched, kept, truncated: false };
        }
        if (fetched >= maxPages) {
            process.stderr.write(`Warning: Douyin pagination reached page cap (${maxPages} pages, ${kept} rows kept); results may be truncated.\n`);
            return { pages: fetched, kept, truncated: true };
        }
        cursor = next;
        if (pauseS > 0) await page.wait({ time: pauseS });
    }
    return { pages: 0, kept: 0, truncated: false };
}
