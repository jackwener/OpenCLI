/**
 * arXiv adapter utilities.
 *
 * arXiv exposes a public Atom/XML API — no key required.
 * https://info.arxiv.org/help/api/index.html
 */
import { atomEntries, readPublicFeed } from '../_shared/public-feed.js';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
export const ARXIV_BASE = 'https://export.arxiv.org/api/query';
const ARXIV_CATEGORY_PATTERN = /^[a-z]+(?:-[a-z]+)*(?:\.[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)?$/;
export async function arxivFetch(params) {
    return readPublicFeed(`${ARXIV_BASE}?${params}`, { label: 'arXiv API', seconds: 15 });
}
export function normalizeArxivLimit(value, defaultValue, maxValue, label = 'limit') {
    const raw = value ?? defaultValue;
    const limit = Number(raw);
    if (!Number.isInteger(limit) || limit <= 0) {
        throw new ArgumentError(`arxiv ${label} must be a positive integer`);
    }
    if (limit > maxValue) {
        throw new ArgumentError(`arxiv ${label} must be <= ${maxValue}`);
    }
    return limit;
}
export function normalizeArxivCategory(value) {
    const category = String(value || '').trim();
    if (!ARXIV_CATEGORY_PATTERN.test(category)) {
        throw new ArgumentError(`Invalid arXiv category "${value}". Examples: cs.CL, cs.LG, math.PR, q-bio.NC, physics.comp-ph`);
    }
    return category;
}
/** Decode the small set of XML entities arXiv emits in text fields. */
function decodeEntities(s) {
    return s
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&#39;/g, "'");
}
/** Extract the text content of the first matching XML tag. */
function extract(xml, tag) {
    const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
    return m ? m[1].trim() : '';
}
/** Extract all text contents of a repeated XML tag. */
function extractAll(xml, tag) {
    const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'g');
    const results = [];
    let m;
    while ((m = re.exec(xml)) !== null)
        results.push(m[1].trim());
    return results;
}
/** Extract the value of a named attribute from the first matching tag (open or self-closing). */
function extractAttr(xml, tag, attr) {
    const m = xml.match(new RegExp(`<${tag}\\b[^>]*?\\b${attr}="([^"]*)"`));
    return m ? m[1] : '';
}
/** Extract all values of a named attribute across repeated tags. */
function extractAllAttr(xml, tag, attr) {
    const re = new RegExp(`<${tag}\\b[^>]*?\\b${attr}="([^"]*)"`, 'g');
    const out = [];
    let m;
    while ((m = re.exec(xml)) !== null)
        out.push(m[1]);
    return out;
}
export const ARXIV_ID = /^(?:\d{4}\.\d{4,5}|[a-z][\w.-]*\/\d{7})(?:v[1-9]\d*)?$/i;

export function parseEntries(xml, { requestedId } = {}) {
    const entries = [];
    for (const e of atomEntries(xml, 'arXiv')) {
        const id = extract(e, 'id');
        const versionedId = id.match(/^https?:\/\/arxiv\.org\/abs\/(.+)$/)?.[1];
        if (!versionedId || !ARXIV_ID.test(versionedId)) throw new CommandExecutionError('arXiv returned a malformed entry ID');
        const arxivId = versionedId.replace(/v\d+$/, '');
        const linkId = /v\d+$/.test(requestedId) ? versionedId : arxivId;
        if (requestedId && linkId !== requestedId) {
            throw new CommandExecutionError('arXiv returned a different paper or revision', 'Verify the requested ID before retrying.');
        }
        // The Atom id identifies the actual revision. A related link may point elsewhere.
        const pdf = `https://arxiv.org/pdf/${versionedId}`;
        entries.push({
            id: arxivId,
            title: decodeEntities(extract(e, 'title').replace(/\s+/g, ' ')),
            authors: decodeEntities(extractAll(e, 'name').join(', ')),
            abstract: decodeEntities(extract(e, 'summary').replace(/\s+/g, ' ')),
            published: extract(e, 'published').slice(0, 10),
            updated: extract(e, 'updated').slice(0, 10),
            primary_category: extractAttr(e, 'arxiv:primary_category', 'term'),
            categories: extractAllAttr(e, 'category', 'term').join(', '),
            comment: decodeEntities(extract(e, 'arxiv:comment').replace(/\s+/g, ' ')),
            pdf,
            url: `https://arxiv.org/abs/${linkId}`,
        });
    }
    return entries;
}

// ── since / bibtex / pdf helpers ─────────────────────────────────────────────

/** arXiv reports the full match count for a query in <opensearch:totalResults>. */
export function parseTotalResults(xml) {
    const m = xml.match(/<opensearch:totalResults[^>]*>(\d+)<\/opensearch:totalResults>/);
    return m ? Number(m[1]) : 0;
}

/** Validate an arXiv ID against ARXIV_ID, normalizing uppercase version suffixes (e.g. V1 -> v1). */
export function normalizeArxivId(value) {
    const id = String(value == null ? '' : value).trim().replace(/V(\d+)$/, 'v$1');
    if (!ARXIV_ID.test(id)) {
        throw new ArgumentError(
            'Invalid arXiv ID "' + value + '". Examples: 1706.03762, 1706.03762v7, cs/0701001',
            'Use a valid arXiv ID (e.g. 1706.03762, 1706.03762v7, or cs/0701001); version numbers start at v1.',
        );
    }
    return id;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;
const DEFAULT_LOOKBACK_DAYS = 7;

/** Parse YYYY-MM-DD as UTC midnight, rejecting impossible calendar dates. */
export function parseUtcDate(value, label) {
    const s = String(value == null ? '' : value).trim();
    if (!DATE_PATTERN.test(s)) {
        throw new ArgumentError(label + ' must be YYYY-MM-DD (UTC), got "' + value + '"');
    }
    const ms = Date.parse(s + 'T00:00:00Z');
    if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== s) {
        throw new ArgumentError(label + ' is not a real calendar date: "' + s + '"');
    }
    return ms;
}

/** YYYYMMDDHHMM — the GMT stamp format arXiv's submittedDate range expects. */
function toArxivStamp(ms, endOfDay) {
    const day = new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
    return day + (endOfDay ? '2359' : '0000');
}

/**
 * Resolve --days / --from / --to into an inclusive UTC window.
 * --days counts calendar days including today, so --days 1 means "today only".
 */
export function resolveSubmittedRange(options) {
    const opts = options || {};
    const daysRaw = opts.days;
    const fromRaw = opts.from;
    const toRaw = opts.to;
    const nowMs = opts.now == null ? Date.now() : opts.now;

    const present = (v) => v !== undefined && v !== null && String(v).trim() !== '';
    const hasDays = present(daysRaw);
    const hasFrom = present(fromRaw);
    const hasTo = present(toRaw);

    if (hasDays && (hasFrom || hasTo)) {
        throw new ArgumentError('Use either --days or --from/--to, not both');
    }

    const todayMs = Date.parse(new Date(nowMs).toISOString().slice(0, 10) + 'T00:00:00Z');
    let fromMs;
    let toMs;
    let windowLabel;

    if (hasFrom || hasTo) {
        toMs = hasTo ? parseUtcDate(toRaw, '--to') : todayMs;
        fromMs = hasFrom ? parseUtcDate(fromRaw, '--from') : toMs;
        if (fromMs > toMs) {
            throw new ArgumentError('--from (' + new Date(fromMs).toISOString().slice(0, 10) + ') must not be after --to (' + new Date(toMs).toISOString().slice(0, 10) + ')');
        }
        windowLabel = new Date(fromMs).toISOString().slice(0, 10) + '..' + new Date(toMs).toISOString().slice(0, 10);
    }
    else {
        let days = DEFAULT_LOOKBACK_DAYS;
        if (hasDays) {
            days = Number(daysRaw);
            if (!Number.isInteger(days) || days <= 0) {
                throw new ArgumentError('--days must be a positive integer');
            }
        }
        toMs = todayMs;
        fromMs = todayMs - (days - 1) * DAY_MS;
        windowLabel = 'last ' + days + ' day(s)';
    }

    const from = toArxivStamp(fromMs, false);
    const to = toArxivStamp(toMs, true);
    return {
        from: from,
        to: to,
        fromDate: new Date(fromMs).toISOString().slice(0, 10),
        toDate: new Date(toMs).toISOString().slice(0, 10),
        windowLabel: windowLabel,
        // arXiv wants the raw bracketed value inside search_query; the caller encodes once.
        range: 'submittedDate:[' + from + ' TO ' + to + ']',
    };
}

// ── BibTeX (arxiv.org/bibtex/<id>) ───────────────────────────────────────────

export const ARXIV_BIBTEX_BASE = 'https://arxiv.org/bibtex/';
const ARXIV_BIBTEX_TIMEOUT_MS = 15_000;

/** Fetch the BibTeX record arXiv renders for an ID, mapping its error codes. */
export async function fetchArxivBibtex(id) {
    const encodedId = id.split('/').map(encodeURIComponent).join('/');
    const url = ARXIV_BIBTEX_BASE + encodedId;
    let resp;
    try {
        resp = await fetch(url, {
            headers: { Accept: 'text/plain,*/*' },
            signal: AbortSignal.timeout(ARXIV_BIBTEX_TIMEOUT_MS),
        });
    }
    catch (err) {
        throw new CommandExecutionError(
            'arXiv bibtex request failed: ' + (err && err.message ? err.message : String(err)),
            'Check network connectivity to arxiv.org and retry.',
        );
    }
    if (resp.status === 400) {
        throw new ArgumentError(
            'arXiv rejected "' + id + '" as a bad_id. Examples: 1706.03762, 1706.03762v7, cs/0701001',
            'Verify the arXiv ID format (e.g. 1706.03762 or cs/0701001).',
        );
    }
    if (resp.status === 404) {
        throw new EmptyResultError('arxiv bibtex', 'No BibTeX record for ' + id + '. Verify the ID with "opencli arxiv paper ' + id + '".');
    }
    if (!resp.ok) {
        throw new CommandExecutionError(
            'arXiv bibtex HTTP ' + resp.status + ' for ' + id,
            'Check arxiv.org availability and retry.',
        );
    }
    const text = (await resp.text()).trim();
    if (text.charAt(0) !== '@') {
        throw new CommandExecutionError(
            'arXiv bibtex returned a non-BibTeX payload for ' + id,
            'Verify the ID with "opencli arxiv paper ' + id + '" and retry.',
        );
    }
    return { bibtex: text, url: url };
}

/** Parse a single BibTeX entry into its cite key and fields (null when unparseable). */
export function parseBibtexEntry(text) {
    if (typeof text !== 'string') {
        return null;
    }
    const head = text.match(/@([A-Za-z]+)\s*\{\s*([^,\s{}]+)\s*,/);
    if (!head) {
        return null;
    }
    const fields = {};
    let i = head.index + head[0].length;
    let closed = false;

    while (i < text.length) {
        while (i < text.length && /\s/.test(text[i])) i++;
        if (i >= text.length) {
            break;
        }
        if (text[i] === '}') {
            closed = true;
            break;
        }

        const nameStart = i;
        while (i < text.length && /[A-Za-z0-9_-]/.test(text[i])) i++;
        const fieldName = text.slice(nameStart, i);
        if (!fieldName) {
            return null;
        }

        while (i < text.length && /\s/.test(text[i])) i++;
        if (text[i] !== '=') {
            return null;
        }
        i++;
        while (i < text.length && /\s/.test(text[i])) i++;

        let rawValue;
        if (text[i] === '{') {
            i++;
            const valStart = i;
            let depth = 1;
            while (i < text.length && depth > 0) {
                const ch = text[i];
                if (ch === '\\' && i + 1 < text.length) {
                    i += 2;
                    continue;
                }
                if (ch === '{') {
                    depth++;
                } else if (ch === '}') {
                    depth--;
                }
                i++;
            }
            if (depth !== 0) {
                return null;
            }
            rawValue = text.slice(valStart, i - 1);
        } else if (text[i] === '"') {
            i++;
            const valStart = i;
            let braceDepth = 0;
            while (i < text.length) {
                const ch = text[i];
                if (ch === '\\' && i + 1 < text.length) {
                    i += 2;
                    continue;
                }
                if (ch === '{') {
                    braceDepth++;
                } else if (ch === '}' && braceDepth > 0) {
                    braceDepth--;
                } else if (ch === '"' && braceDepth === 0) {
                    break;
                }
                i++;
            }
            if (i >= text.length || text[i] !== '"') {
                return null;
            }
            rawValue = text.slice(valStart, i);
            i++;
        } else {
            const valStart = i;
            while (i < text.length && text[i] !== ',' && text[i] !== '}' && !/\s/.test(text[i])) {
                i++;
            }
            rawValue = text.slice(valStart, i);
            if (!rawValue) {
                return null;
            }
        }

        fields[fieldName.toLowerCase()] = rawValue.replace(/\s+/g, ' ').trim();

        while (i < text.length && /\s/.test(text[i])) i++;
        if (text[i] === ',') {
            i++;
        } else if (text[i] !== '}') {
            return null;
        }
    }

    if (!closed) {
        return null;
    }
    return { entryType: head[1], citeKey: head[2], fields };
}

