// github-trending developers — developers from https://github.com/trending/developers (public HTML, no auth).
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import {
    cleanText,
    decodeHtmlEntities,
    fetchTrendingHtml,
    hasExplicitEmptyTrending,
    parseLimit,
    parseSince,
} from './utils.js';

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PARSER_DRIFT_HINT = 'GitHub Trending HTML structure may have changed; check https://github.com/trending/developers and update the adapter if needed.';

// Each developer row is `<article class="Box-row ...">` and contains a nested
// `<article>` for the popular repo, so track <article> tag depth to slice each
// row cleanly up to its matching `</article>` without bleeding into page footer.
function splitRows(html) {
    const starts = Array.from(html.matchAll(/<article\b[^>]*class="[^"]*\bBox-row\b[^"]*"[^>]*>/g));
    return starts.map((match, i) => {
        const start = match.index;
        const contentStart = start + match[0].length;
        const nextStart = i + 1 < starts.length ? starts[i + 1].index : html.length;
        const segment = html.slice(contentStart, nextStart);
        const tagRe = /<\/?article\b[^>]*>/gi;
        let depth = 1;
        let tagMatch;
        while ((tagMatch = tagRe.exec(segment)) !== null) {
            if (tagMatch[0].startsWith('</')) {
                depth -= 1;
                if (depth === 0) {
                    return html.slice(start, contentStart + tagMatch.index + tagMatch[0].length);
                }
            } else if (!tagMatch[0].endsWith('/>')) {
                depth += 1;
            }
        }
        const boundary = segment.search(/<\/main\b|<footer\b/i);
        const end = boundary === -1 ? nextStart : contentStart + boundary;
        return html.slice(start, end);
    });
}

function parseDevelopersHtml(html, limit) {
    const text = String(html ?? '');
    const blocks = splitRows(text);
    const rows = [];

    if (blocks.length === 0) {
        if (hasExplicitEmptyTrending(text, 'developers')) return rows;
        throw new CommandExecutionError('github-trending parser drift: no developer rows found', PARSER_DRIFT_HINT);
    }

    for (const block of blocks) {
        const heading = block.match(/<h1\b[^>]*class="h3 lh-condensed"[^>]*>([\s\S]*?)<\/h1>/);
        const loginMatch = heading?.[1].match(/href="\/([^"/?#]+)"/);
        if (!loginMatch) {
            throw new CommandExecutionError('github-trending parser drift: missing developer link', PARSER_DRIFT_HINT);
        }
        const username = decodeHtmlEntities(loginMatch[1]).trim();
        if (!LOGIN_RE.test(username)) {
            throw new CommandExecutionError(`github-trending parser drift: invalid developer login "${username}"`, PARSER_DRIFT_HINT);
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
                throw new CommandExecutionError(
                    `github-trending parser drift: invalid popular repository "${popularRepo}" for ${username}`,
                    PARSER_DRIFT_HINT,
                );
            }
            const descMatch = block.slice(repoHeading.index + repoHeading[0].length)
                .match(/^\s*<div\b[^>]*class="f6 color-fg-muted mt-1"[^>]*>([\s\S]*?)<\/div>/);
            popularRepoDescription = descMatch ? cleanText(descMatch[1]) : '';
        }

        rows.push({
            username,
            name,
            popular_repo: popularRepo,
            popular_repo_description: popularRepoDescription,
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
    columns: ['rank', 'username', 'name', 'popular_repo', 'popular_repo_description', 'url'],
    func: async (args) => {
        const since = parseSince(args.since);
        const limit = parseLimit(args.limit, 'developers');
        const language = String(args.language ?? '').trim();
        const html = await fetchTrendingHtml('/trending/developers', { language, since });

        const rows = parseDevelopersHtml(html, limit);
        if (rows.length === 0) {
            throw new EmptyResultError('github-trending', language
                ? `no trending developers for language "${language}" (${since})`
                : `no trending developers (${since})`);
        }

        return rows.map((row, index) => ({
            rank: index + 1,
            username: row.username,
            name: row.name,
            popular_repo: row.popular_repo,
            popular_repo_description: row.popular_repo_description,
            url: row.url,
        }));
    },
});

export const __test__ = { parseDevelopersHtml, splitRows };
