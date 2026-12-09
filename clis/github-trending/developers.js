// github-trending developers — developers from https://github.com/trending/developers (public HTML, no auth).
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

const SINCE = {
    daily: 'daily',
    weekly: 'weekly',
    monthly: 'monthly',
};

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function decodeHtmlEntities(value) {
    return String(value ?? '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&#x27;/gi, "'")
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
}

function stripTags(value) {
    return String(value ?? '').replace(/<[^>]*>/g, '');
}

function cleanText(value) {
    return decodeHtmlEntities(stripTags(value)).replace(/\s+/g, ' ').trim();
}

function hasExplicitEmptyTrending(html) {
    return /don.t have any trending developers/i.test(stripTags(html));
}

// Each developer row is `<article class="Box-row ...">` and contains a nested
// `<article>` for the popular repo, so rows are split at each Box-row start
// instead of matching up to the first `</article>`.
function splitRows(html) {
    const starts = Array.from(html.matchAll(/<article\b[^>]*class="[^"]*\bBox-row\b[^"]*"[^>]*>/g))
        .map((match) => match.index);
    return starts.map((start, i) => html.slice(start, i + 1 < starts.length ? starts[i + 1] : undefined));
}

function parseDevelopersHtml(html, limit) {
    const text = String(html ?? '');
    const blocks = splitRows(text);
    const rows = [];

    if (blocks.length === 0) {
        if (hasExplicitEmptyTrending(text)) return rows;
        throw new CommandExecutionError('github-trending parser drift: no developer rows found');
    }

    for (const block of blocks) {
        const heading = block.match(/<h1\b[^>]*class="h3 lh-condensed"[^>]*>([\s\S]*?)<\/h1>/);
        const loginMatch = heading?.[1].match(/href="\/([^"/?#]+)"/);
        if (!loginMatch) {
            throw new CommandExecutionError('github-trending parser drift: missing developer link');
        }
        const username = decodeHtmlEntities(loginMatch[1]).trim();
        if (!LOGIN_RE.test(username)) {
            throw new CommandExecutionError(`github-trending parser drift: invalid developer login "${username}"`);
        }

        // GitHub shows the login under the heading only when the account has a
        // display name; otherwise the heading itself is the login.
        const hasDisplayName = /<p\b[^>]*class="f4 text-normal mb-1"[^>]*>/.test(block);
        const name = hasDisplayName ? cleanText(heading[1]) : '';

        const repoHeading = block.match(/<h1\b[^>]*class="h4 lh-condensed"[^>]*>([\s\S]*?)<\/h1>/);
        let popularRepo = '';
        let popularRepoDescription = '';
        if (repoHeading) {
            const repoMatch = repoHeading[1].match(/href="\/([^"?#]+)"/);
            popularRepo = repoMatch ? decodeHtmlEntities(repoMatch[1]).trim() : '';
            if (!REPO_RE.test(popularRepo)) {
                throw new CommandExecutionError(`github-trending parser drift: invalid popular repository "${popularRepo}" for ${username}`);
            }
            const descMatch = block.slice(repoHeading.index + repoHeading[0].length)
                .match(/^\s*<div\b[^>]*class="f6 color-fg-muted mt-1"[^>]*>([\s\S]*?)<\/div>/);
            popularRepoDescription = descMatch ? cleanText(descMatch[1]) : '';
        }

        rows.push({
            username,
            name,
            popularRepo,
            popularRepoDescription,
            url: `https://github.com/${username}`,
        });
        if (rows.length >= limit) break;
    }
    return rows;
}

cli({
    site: 'github-trending',
    name: 'developers',
    access: 'read',
    description: 'GitHub Trending developers (public, no login). Filter by --language and --since.',
    domain: 'github.com',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'since', type: 'string', default: 'daily', help: 'Time range: daily / weekly / monthly' },
        { name: 'language', type: 'string', default: '', help: 'Filter by programming language slug, e.g. python, rust, "c++"' },
        { name: 'limit', type: 'int', default: 25, help: 'Number of developers to return (max 25)' },
    ],
    columns: ['rank', 'username', 'name', 'popularRepo', 'popularRepoDescription', 'url'],
    func: async (args) => {
        const sinceKey = String(args.since ?? 'daily').toLowerCase();
        const since = SINCE[sinceKey];
        if (!since) {
            throw new ArgumentError(`Unknown --since "${sinceKey}". Valid: ${Object.keys(SINCE).join(', ')}`);
        }

        const n = Number(args.limit ?? 25);
        if (!Number.isInteger(n) || n <= 0) {
            throw new ArgumentError('--limit must be a positive integer');
        }
        if (n > 25) {
            throw new ArgumentError('--limit must be <= 25 (GitHub Trending lists at most 25 developers)');
        }
        const limit = n;

        const language = String(args.language ?? '').trim();
        const path = language ? `/trending/developers/${encodeURIComponent(language)}` : '/trending/developers';
        const url = new URL(`https://github.com${path}`);
        url.searchParams.set('since', since);

        let resp;
        try {
            resp = await fetch(url, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (compatible; opencli/github-trending)',
                    Accept: 'text/html',
                },
            });
        } catch (error) {
            throw new CommandExecutionError(`github-trending request failed: ${error?.message || error}`);
        }
        if (!resp.ok) {
            throw new CommandExecutionError(`github-trending request failed: HTTP ${resp.status}`);
        }

        const html = await resp.text();
        const rows = parseDevelopersHtml(html, limit);
        if (rows.length === 0) {
            throw new EmptyResultError('github-trending', language
                ? `no trending developers for language "${language}" (${since})`
                : `no trending developers (${since})`);
        }

        return rows.map((row, index) => ({ rank: index + 1, ...row }));
    },
});

export const __test__ = { parseDevelopersHtml };
