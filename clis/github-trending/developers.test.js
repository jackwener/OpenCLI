import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { decodeHtmlEntities } from './utils.js';
import { __test__ } from './developers.js';
import './repos.js';

const { parseDevelopersHtml, splitRows } = __test__;

// Trimmed from the server-rendered https://github.com/trending/developers markup,
// including its `class="..." >` spacing and the nested popular-repo <article>.
function row({ login, rank, name, repo, description }) {
    const heading = name ?? login;
    const loginLine = name
        ? `<p class="f4 text-normal mb-1"> <a href="/${login}" class="Link--secondary Link">${login}</a> </p>`
        : '';
    const popular = repo
        ? `<div class="mt-2 tmp-mb-3 my-md-0" > <article> <div class="f6 color-fg-muted text-uppercase mb-1">Popular repo</div>
<h1 class="h4 lh-condensed"> <a style="max-width: 175px;" href="/${repo}" class="css-truncate css-truncate-target Link"> ${repo.split('/')[1]}</a> </h1>
<div class="f6 color-fg-muted mt-1"> ${description} </div> </article> </div>`
        : `<div class="f5 color-fg-muted my-2 my-md-0"> <p class="tmp-mb-3 d-flex flex-items-center"> <span class="sr-only">Works for Acme</span> </p> </div>`;
    return `<article class="Box-row d-flex" id="pa-${login}">
<a href="#pa-${login}" class="Link color-fg-muted f6">${rank}</a>
<div class="tmp-mx-3"> <a href="/${login}" class="Link"><img class="rounded avatar-user" alt="@${login}" /></a> </div>
<div class="d-sm-flex flex-auto"> <div class="col-sm-8 d-md-flex"> <div class="col-md-6">
<h1 class="h3 lh-condensed" > <a href="/${login}" class="Link">${heading}</a> </h1> ${loginLine}
</div> <div class="col-md-6"> ${popular} </div> </div>
<div class="col-sm-4 d-flex flex-sm-justify-end tmp-ml-sm-3"> <a class="btn btn-sm btn-block" href="/login?return_to=%2Ftrending%2Fdevelopers">Follow</a> </div>
</div> </article>`;
}

const PAGE = `<main><div class="Box">
${row({ login: 'tt-a1i', rank: 1, repo: 'tt-a1i/archify', description: 'Turn any idea &amp; plan into a diagram' })}
${row({ login: 'koala73', rank: 2, name: 'Elie Habib', repo: 'koala73/worldmonitor', description: 'Real-time &quot;global&quot; dashboard' })}
${row({ login: 'jay23606', rank: 3, name: 'Jay' })}
</div></main>`;

function htmlResponse(body, status = 200) {
    return { ok: status >= 200 && status < 300, status, text: async () => body };
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('github-trending utils - decodeHtmlEntities', () => {
    it('decodes &amp; last so double-encoded entities are not unescaped twice', () => {
        expect(decodeHtmlEntities('&amp;lt;script&amp;gt; &amp;quot;a&amp;quot; &amp;amp;')).toBe('&lt;script&gt; &quot;a&quot; &amp;');
    });
});

describe('github-trending developers - parseDevelopersHtml', () => {
    it('parses logins, display names and popular repos across nested articles', () => {
        expect(parseDevelopersHtml(PAGE, 25)).toEqual([
            {
                username: 'tt-a1i',
                name: '',
                popular_repo: 'tt-a1i/archify',
                popular_repo_description: 'Turn any idea & plan into a diagram',
                url: 'https://github.com/tt-a1i',
            },
            {
                username: 'koala73',
                name: 'Elie Habib',
                popular_repo: 'koala73/worldmonitor',
                popular_repo_description: 'Real-time "global" dashboard',
                url: 'https://github.com/koala73',
            },
            {
                username: 'jay23606',
                name: 'Jay',
                popular_repo: '',
                popular_repo_description: '',
                url: 'https://github.com/jay23606',
            },
        ]);
    });

    it('bounds the final Box-row so page footer HTML cannot corrupt the last developer', () => {
        const pageWithFooter = `<main><div class="Box">
${row({ login: 'tt-a1i', rank: 1, repo: 'tt-a1i/archify', description: 'Diagram tool' })}
${row({ login: 'bare-dev', rank: 2 })}
</div></main>
<footer class="footer">
  <p class="f4 text-normal mb-1"><a href="/footer-login">footer-login</a></p>
  <article>
    <h1 class="h4 lh-condensed"><a href="/footer-org/footer-repo">footer-repo</a></h1>
    <div class="f6 color-fg-muted mt-1">Footer noise</div>
  </article>
</footer>`;

        const blocks = splitRows(pageWithFooter);
        expect(blocks).toHaveLength(2);
        expect(blocks[1]).not.toContain('footer-repo');
        expect(blocks[1]).not.toContain('footer-login');

        expect(parseDevelopersHtml(pageWithFooter, 25)[1]).toEqual({
            username: 'bare-dev',
            name: '',
            popular_repo: '',
            popular_repo_description: '',
            url: 'https://github.com/bare-dev',
        });
    });

    it('stops at the limit', () => {
        expect(parseDevelopersHtml(PAGE, 2).map((r) => r.username)).toEqual(['tt-a1i', 'koala73']);
    });

    it('returns no rows for GitHub\'s explicit empty state', () => {
        const empty = '<div class="blankslate"><h3>It looks like we don’t have any trending developers for your choices.</h3></div>';
        expect(parseDevelopersHtml(empty, 25)).toEqual([]);
    });

    it('treats a page without rows or an empty state as parser drift with an actionable hint', () => {
        try {
            parseDevelopersHtml('<html><body>redesigned</body></html>', 25);
            expect.fail('expected CommandExecutionError');
        } catch (err) {
            expect(err).toBeInstanceOf(CommandExecutionError);
            expect(err.hint).toBeTruthy();
        }
    });

    it('treats a row without a developer heading as parser drift', () => {
        const broken = PAGE.replace(/class="h3 lh-condensed"/g, 'class="h2"');
        expect(() => parseDevelopersHtml(broken, 25)).toThrow(/missing developer link/);
    });
});

describe('github-trending developers - command', () => {
    const command = getRegistry().get('github-trending/developers');

    it('requests the language and period page with a timeout signal and ranks the rows', async () => {
        const fetchMock = vi.fn().mockResolvedValue(htmlResponse(PAGE));
        vi.stubGlobal('fetch', fetchMock);

        const rows = await command.func({ language: 'c++', since: 'Weekly', limit: 2 });

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://github.com/trending/developers/c%2B%2B?since=weekly');
        expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
        expect(rows.map((r) => [r.rank, r.username, r.popular_repo])).toEqual([
            [1, 'tt-a1i', 'tt-a1i/archify'],
            [2, 'koala73', 'koala73/worldmonitor'],
        ]);
    });

    it('rejects invalid --since and --limit with actionable hints before fetching', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        for (const badArgs of [{ since: 'yearly' }, { limit: 0 }, { limit: 26 }]) {
            await expect(command.func(badArgs)).rejects.toSatisfy(
                (err) => err instanceof ArgumentError && typeof err.hint === 'string' && err.hint.length > 0,
            );
        }
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('raises EmptyResultError for the explicit empty state', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse('<p>It looks like we don’t have any trending developers for your choices.</p>')));
        await expect(command.func({ language: 'cobol' })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('raises CommandExecutionError with hint on HTTP errors', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse('', 429)));
        await expect(command.func({})).rejects.toSatisfy(
            (err) => err instanceof CommandExecutionError && /HTTP 429/.test(err.message) && Boolean(err.hint),
        );
    });

    it('repos command avoids double-decoding entities via shared utils', async () => {
        const reposCommand = getRegistry().get('github-trending/repos');
        const repoPage = `<article class="Box-row">
<h2><a href="/acme/demo">acme / demo</a></h2>
<p class="col-9 color-fg-muted my-1 pr-4">Escaped &amp;lt;tag&amp;gt; &amp;amp; text</p>
<span itemprop="programmingLanguage">TypeScript</span>
<a href="/acme/demo/stargazers">1,234</a>
<a href="/acme/demo/forks">56</a>
<span>78 stars today</span>
</article>`;
        const fetchMock = vi.fn().mockResolvedValue(htmlResponse(repoPage));
        vi.stubGlobal('fetch', fetchMock);

        const rows = await reposCommand.func({ limit: 1 });
        expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
        expect(rows[0].description).toBe('Escaped &lt;tag&gt; &amp; text');
    });
});
