// Shared helpers for the Zenodo (`zenodo.org/api`) public InvenioRDM adapter.
//
// Zenodo is CERN's open-access research repository. Its public REST API needs
// no authentication for read-only search, record metadata, and open file lists.
// Setting an optional `ZENODO_TOKEN` environment variable sends a Bearer token
// to raise the anonymous rate limit.
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

export const ZENODO_API_BASE = 'https://zenodo.org/api';
export const ZENODO_WEB_BASE = 'https://zenodo.org';
const UA = 'opencli-zenodo-adapter (+https://github.com/jackwener/OpenCLI)';
const REQUEST_TIMEOUT_MS = 20_000;

export const ALLOWED_RESOURCE_TYPES = new Set([
    'publication',
    'poster',
    'presentation',
    'dataset',
    'image',
    'video',
    'software',
    'lesson',
    'physicalobject',
    'other',
]);

export const ALLOWED_SORTS = new Set(['bestmatch', 'mostrecent']);

export function requireString(value, label) {
    const s = String(value ?? '').trim();
    if (!s) {
        throw new ArgumentError(`zenodo ${label} cannot be empty`);
    }
    return s;
}

export function requireBoundedInt(value, defaultValue, maxValue, label = 'limit') {
    const raw = value ?? defaultValue;
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
        throw new ArgumentError(`zenodo ${label} must be a positive integer`);
    }
    if (n > maxValue) {
        throw new ArgumentError(`zenodo ${label} must be <= ${maxValue}`);
    }
    return n;
}

export function optionalEnum(value, allowed, label) {
    if (value === undefined || value === null || String(value).trim() === '') return undefined;
    const normalized = String(value).trim().toLowerCase();
    if (!allowed.has(normalized)) {
        throw new ArgumentError(
            `zenodo ${label} "${value}" is invalid`,
            `Allowed values: ${[...allowed].join(', ')}`,
        );
    }
    return normalized;
}

/**
 * Resolve a Zenodo record reference to its numeric record ID.
 * Accepts:
 *   - numeric record ID: `3901855`
 *   - Zenodo DOI: `10.5281/zenodo.3901855` (with optional `doi:` or `https://doi.org/` prefix)
 *   - Zenodo record URL: `https://zenodo.org/records/3901855` or `https://zenodo.org/record/3901855`
 */
export function requireRecordId(value) {
    const raw = String(value ?? '').trim();
    if (!raw) {
        throw new ArgumentError(
            'zenodo record id cannot be empty',
            'Example: opencli zenodo record 3901855 or opencli zenodo record 10.5281/zenodo.3901855',
        );
    }
    if (/^\d+$/.test(raw)) return raw;

    const doiMatch = raw.match(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)?10\.5281\/zenodo\.(\d+)$/i);
    if (doiMatch) return doiMatch[1];

    const urlMatch = raw.match(/^https?:\/\/(?:www\.)?zenodo\.org\/records?\/(\d+)(?:\/.*)?$/i);
    if (urlMatch) return urlMatch[1];

    throw new ArgumentError(
        `zenodo record id "${value}" is not recognised`,
        'Pass a numeric Zenodo record ID (e.g. 3901855), a Zenodo DOI (10.5281/zenodo.3901855), or a zenodo.org record URL.',
    );
}

export async function zenodoFetch(url, label) {
    const headers = { 'user-agent': UA, accept: 'application/json' };
    const token = process.env.ZENODO_TOKEN?.trim();
    if (token) headers.authorization = `Bearer ${token}`;

    let resp;
    try {
        resp = await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
        throw new CommandExecutionError(
            `${label} request failed: ${err?.message ?? err}`,
            'Check that zenodo.org is reachable from this network.',
        );
    }

    if (resp.status === 404) {
        throw new EmptyResultError(label, `Zenodo returned HTTP 404 (record not found).`);
    }
    if (resp.status === 401 || resp.status === 403) {
        throw new AuthRequiredError(
            'zenodo.org',
            `${label} was rejected (HTTP ${resp.status}). This record may be restricted or ZENODO_TOKEN is invalid.`,
        );
    }
    if (resp.status === 429) {
        throw new CliError(
            'RATE_LIMITED',
            `${label} returned HTTP 429 (rate limited)`,
            'Wait before retrying, or set ZENODO_TOKEN to raise the Zenodo API rate limit; no automatic retry was attempted.',
        );
    }
    if (!resp.ok) {
        throw new CommandExecutionError(`${label} returned HTTP ${resp.status}`);
    }

    let body;
    try {
        body = await resp.json();
    } catch (err) {
        throw new CommandExecutionError(`${label} returned malformed JSON: ${err?.message ?? err}`);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new CommandExecutionError(`${label} returned an unexpected JSON payload`);
    }
    return body;
}

export function formatAuthors(creators) {
    if (!Array.isArray(creators) || !creators.length) return '';
    const names = creators
        .map((c) => (c && typeof c.name === 'string' ? c.name.trim() : ''))
        .filter(Boolean);
    if (names.length <= 3) return names.join('; ');
    return `${names.slice(0, 3).join('; ')} et al. (${names.length})`;
}

export function stripHtml(raw) {
    if (typeof raw !== 'string') return '';
    return raw
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

export function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = bytes / 1024;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < units.length - 1) {
        value /= 1024;
        unitIndex += 1;
    }
    return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unitIndex]}`;
}

export function optionalCount(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function safeZenodoUrl(rawUrl, fallback = '') {
    if (typeof rawUrl === 'string' && rawUrl.trim()) {
        try {
            const parsed = new URL(rawUrl.trim());
            const host = parsed.hostname.toLowerCase();
            if (parsed.protocol === 'https:' && (host === 'zenodo.org' || host.endsWith('.zenodo.org') || host === 'doi.org')) {
                return parsed.href;
            }
        } catch { /* fall through to fallback */ }
    }
    return fallback;
}

export function normalizeSearchRow(hit, rank) {
    if (!hit || typeof hit !== 'object') {
        throw new CommandExecutionError('zenodo search row is not an object');
    }
    const id = hit.id != null ? String(hit.id).trim() : '';
    const meta = hit.metadata && typeof hit.metadata === 'object' ? hit.metadata : null;
    const title = typeof meta?.title === 'string' ? meta.title.trim() : '';
    if (!/^\d+$/.test(id) || !title) {
        throw new CommandExecutionError('zenodo search row is missing valid id or title');
    }
    const fallbackUrl = `${ZENODO_WEB_BASE}/records/${id}`;
    return {
        rank,
        id,
        doi: typeof hit.doi === 'string' ? hit.doi.trim() : '',
        title,
        authors: formatAuthors(meta.creators),
        published: typeof meta.publication_date === 'string' ? meta.publication_date.trim() : '',
        type: typeof meta.resource_type?.type === 'string' ? meta.resource_type.type.trim() : '',
        access: typeof meta.access_right === 'string' ? meta.access_right.trim() : '',
        url: safeZenodoUrl(hit.links?.self_html, fallbackUrl),
    };
}

export function normalizeRecordRow(record) {
    if (!record || typeof record !== 'object') {
        throw new CommandExecutionError('zenodo record returned a malformed payload');
    }
    const id = record.id != null ? String(record.id).trim() : '';
    const meta = record.metadata && typeof record.metadata === 'object' ? record.metadata : null;
    const title = typeof meta?.title === 'string' ? meta.title.trim() : '';
    if (!/^\d+$/.test(id) || !title) {
        throw new CommandExecutionError('zenodo record is missing valid id or title');
    }
    const keywords = Array.isArray(meta.keywords)
        ? meta.keywords.filter((k) => typeof k === 'string' && k.trim()).map((k) => k.trim()).join(', ')
        : '';
    const stats = record.stats && typeof record.stats === 'object' ? record.stats : null;
    const filesCount = Array.isArray(record.files) ? record.files.length : null;
    const fallbackUrl = `${ZENODO_WEB_BASE}/records/${id}`;
    return {
        id,
        doi: typeof record.doi === 'string' ? record.doi.trim() : '',
        title,
        authors: formatAuthors(meta.creators),
        published: typeof meta.publication_date === 'string' ? meta.publication_date.trim() : '',
        type: typeof meta.resource_type?.type === 'string' ? meta.resource_type.type.trim() : '',
        access: typeof meta.access_right === 'string' ? meta.access_right.trim() : '',
        license: typeof meta.license?.id === 'string' ? meta.license.id.trim() : '',
        downloads: optionalCount(stats?.downloads),
        views: optionalCount(stats?.views),
        files_count: filesCount,
        keywords,
        description: stripHtml(meta.description).slice(0, 500),
        url: safeZenodoUrl(record.links?.self_html, fallbackUrl),
    };
}

export function normalizeFileRow(file, index) {
    if (!file || typeof file !== 'object') {
        throw new CommandExecutionError('zenodo files entry is not an object');
    }
    const filename = typeof file.key === 'string' ? file.key.trim() : '';
    if (!filename) {
        throw new CommandExecutionError('zenodo files entry is missing filename key');
    }
    const sizeBytes = optionalCount(file.size);
    return {
        index: index + 1,
        filename,
        size: sizeBytes !== null ? formatBytes(sizeBytes) : '',
        size_bytes: sizeBytes,
        checksum: typeof file.checksum === 'string' ? file.checksum.trim() : '',
        url: safeZenodoUrl(file.links?.self, ''),
    };
}
