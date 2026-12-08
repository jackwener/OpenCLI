import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { __test__ } from './developers.js';

const { parseDevelopersHtml } = __test__;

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

describe('github-trending developers - parseDevelopersHtml', () => {
    it('parses logins, display names and popular repos across nested articles', () => {
        expect(parseDevelopersHtml(PAGE, 25)).toEqual([
            {
                username: 'tt-a1i',
                name: '',
                popularRepo: 'tt-a1i/archify',
                popularRepoDescription: 'Turn any idea & plan into a diagram',
                url: 'https://github.com/tt-a1i',
            },
            {
                username: 'koala73',
                name: 'Elie Habib',
                popularRepo: 'koala73/worldmonitor',
                popularRepoDescription: 'Real-time "global" dashboard',
                url: 'https://github.com/koala73',
            },
            {
                username: 'jay23606',
                name: 'Jay',
                popularRepo: '',
                popularRepoDescription: '',
                url: 'https://github.com/jay23606',
            },
        ]);
    });

    it('stops at the limit', () => {
        expect(parseDevelopersHtml(PAGE, 2).map((r) => r.username)).toEqual(['tt-a1i', 'koala73']);
    });

    it('returns no rows for GitHub\'s explicit empty state', () => {
        const empty = '<div class="blankslate"><h3>It looks like we don’t have any trending developers for your choices.</h3></div>';
        expect(parseDevelopersHtml(empty, 25)).toEqual([]);
    });

    it('treats a page without rows or an empty state as parser drift', () => {
        expect(() => parseDevelopersHtml('<html><body>redesigned</body></html>', 25)).toThrow(CommandExecutionError);
    });

    it('treats a row without a developer heading as parser drift', () => {
        const broken = PAGE.replace(/class="h3 lh-condensed"/g, 'class="h2"');
        expect(() => parseDevelopersHtml(broken, 25)).toThrow(/missing developer link/);
    });
});

describe('github-trending developers - command', () => {
    const command = getRegistry().get('github-trending/developers');

    it('requests the language and period page and ranks the rows', async () => {
        const fetchMock = vi.fn().mockResolvedValue(htmlResponse(PAGE));
        vi.stubGlobal('fetch', fetchMock);

        const rows = await command.func({ language: 'c++', since: 'Weekly', limit: 2 });

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://github.com/trending/developers/c%2B%2B?since=weekly');
        expect(rows.map((r) => [r.rank, r.username])).toEqual([[1, 'tt-a1i'], [2, 'koala73']]);
    });

    it('rejects invalid --since and --limit before fetching', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        await expect(command.func({ since: 'yearly' })).rejects.toBeInstanceOf(ArgumentError);
        await expect(command.func({ limit: 0 })).rejects.toBeInstanceOf(ArgumentError);
        await expect(command.func({ limit: 26 })).rejects.toBeInstanceOf(ArgumentError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('raises EmptyResultError for the explicit empty state', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse('<p>It looks like we don’t have any trending developers for your choices.</p>')));
        await expect(command.func({ language: 'cobol' })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('raises CommandExecutionError on HTTP errors', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(htmlResponse('', 429)));
        await expect(command.func({})).rejects.toThrow(/HTTP 429/);
    });
});
