import { ArgumentError } from '@jackwener/opencli/errors';

export const CREATOR_NOTE_URL = 'https://creator.xiaohongshu.com/statistics/note-detail';

export function creatorNoteId(input) {
    const raw = String(input ?? '').trim();
    const url = URL.canParse(raw) ? new URL(raw) : null;
    const ids = url ? url.searchParams.getAll('noteId') : [raw];
    if ((!url || (!url.username && !url.password && url.origin + url.pathname === CREATOR_NOTE_URL))
        && ids.length === 1 && /^[a-f0-9]{24}$/i.test(ids[0])) {
        return ids[0];
    }
    throw new ArgumentError('Invalid creator note ID or URL', 'Pass the 24-digit hex ID or detail URL from xiaohongshu creator-notes.');
}

/** Extract a bare note ID from a full URL or raw ID string. */
export function parseNoteId(input) {
    const trimmed = input.trim();
    const path = URL.canParse(trimmed) ? new URL(trimmed).pathname : trimmed;
    const match = path.match(/^\/(?:explore|note|search_result|discovery\/item|user\/profile\/[^/?#]+)\/([a-f0-9]+)\/?$/i);
    return match ? match[1] : trimmed;
}

export function metricCount(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
    if (typeof value !== 'string') return '';
    const text = value.trim();
    return /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:(?:\.\d+)?[万亿kKmMwW])?\+?$/.test(text) ? text : '';
}

export const XHS_SIGNED_URL_HINT = 'Pass a full Xiaohongshu note URL with xsec_token from search results or user/profile context.';

/**
 * Build the best navigation URL for a note.
 *
 * XHS note detail pages now require a valid signed URL for reliable access.
 * Bare note IDs no longer resolve deterministically, so callers must provide
 * a full note URL with xsec_token or, for downloads only, an xhslink short link.
 *
 * `options.cookieRoot` overrides the default `xiaohongshu.com` cookie root —
 * the rednote adapter passes `'rednote.com'` so the same validator accepts
 * `www.rednote.com` URLs without duplicating this function.
 * `options.signedUrlHint` overrides the default hint surfaced on rejection.
 */
export function buildNoteUrl(input, options = {}) {
    const {
        allowShortLink = false,
        commandName = 'xiaohongshu note',
        cookieRoot = 'xiaohongshu.com',
        signedUrlHint = XHS_SIGNED_URL_HINT,
    } = options;
    const trimmed = input.trim();
    const message = `${commandName} now requires a full signed URL`;
    const hint = allowShortLink
        ? `${signedUrlHint} For downloads, xhslink short links are also supported.`
        : signedUrlHint;

    if (URL.canParse(trimmed)) {
        const url = new URL(trimmed);
        if (url.username || url.password || url.port) throw new ArgumentError(message, hint);
        if (allowShortLink && ['https:', 'http:'].includes(url.protocol) && url.hostname === 'xhslink.com'
            && url.pathname.length > 1) return trimmed;
        const tokens = url.searchParams.getAll('xsec_token');
        if (url.protocol === 'https:' && [cookieRoot, 'www.' + cookieRoot].includes(url.hostname)
            && /^[a-f0-9]+$/i.test(parseNoteId(url.pathname)) && tokens.length === 1 && tokens[0].trim()) return trimmed;
    }
    throw new ArgumentError(message, hint);
}
