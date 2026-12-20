import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';

export const SINCE = {
    daily: 'daily',
    weekly: 'weekly',
    monthly: 'monthly',
};

export const FETCH_TIMEOUT_MS = 15_000;

export function decodeHtmlEntities(value) {
    return String(value ?? '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&#x27;/gi, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
}

export function stripTags(value) {
    return String(value ?? '').replace(/<[^>]*>/g, '');
}

export function cleanText(value) {
    return decodeHtmlEntities(stripTags(value)).replace(/\s+/g, ' ').trim();
}

export function parseSince(value) {
    const sinceKey = String(value ?? 'daily').toLowerCase();
    const since = SINCE[sinceKey];
    if (!since) {
        throw new ArgumentError(
            `Unknown --since "${sinceKey}". Valid: ${Object.keys(SINCE).join(', ')}`,
            `Pass --since with one of: ${Object.keys(SINCE).join(', ')} (e.g. --since weekly).`,
        );
    }
    return since;
}

export function parseLimit(value, entity = 'items') {
    const n = Number(value ?? 25);
    if (!Number.isInteger(n) || n <= 0) {
        throw new ArgumentError(
            '--limit must be a positive integer',
            'Pass an integer between 1 and 25 (e.g. --limit 10).',
        );
    }
    if (n > 25) {
        throw new ArgumentError(
            `--limit must be <= 25 (GitHub Trending lists at most 25 ${entity})`,
            'Pass an integer between 1 and 25 (e.g. --limit 25).',
        );
    }
    return n;
}

export function hasExplicitEmptyTrending(html, kind) {
    const text = stripTags(html);
    return new RegExp(`don.t have any trending ${kind}`, 'i').test(text)
        || new RegExp(`no trending ${kind}`, 'i').test(text);
}

export async function fetchTrendingHtml(basePath, { language = '', since }) {
    const trimmedLang = String(language ?? '').trim();
    const path = trimmedLang ? `${basePath}/${encodeURIComponent(trimmedLang)}` : basePath;
    const url = new URL(`https://github.com${path}`);
    url.searchParams.set('since', since);

    let resp;
    try {
        resp = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; opencli/github-trending)',
                Accept: 'text/html',
            },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
    } catch (error) {
        throw new CommandExecutionError(
            `github-trending request failed: ${error?.message || error}`,
            'Check network access to github.com and retry.',
        );
    }
    if (!resp.ok) {
        const hint = resp.status === 429
            ? 'GitHub rate-limited this request; wait briefly and retry.'
            : 'Verify --language or check github.com availability and retry.';
        throw new CommandExecutionError(`github-trending request failed: HTTP ${resp.status}`, hint);
    }

    return resp.text();
}
