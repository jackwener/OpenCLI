import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import { pageLifetimeCode } from '@jackwener/opencli/browser/utils';
import { pageReadError } from '../_shared/browser-errors.js';
import { requireBoundedInteger, requireSearchQuery } from '../_shared/search-adapter.js';

const PERIODS = ['d', 'w', 'm', 'y'];

cli({
    site: 'google',
    name: 'search',
    access: 'read',
    description: 'Search Google',
    domain: 'google.com',
    strategy: Strategy.PUBLIC,
    browser: true,
    args: [
        { name: 'keyword', positional: true, required: true, help: 'Search query' },
        { name: 'limit', type: 'int', default: 10, help: 'Number of results (1-100)' },
        { name: 'lang', default: 'en', help: 'Language short code (e.g. en, zh)' },
        { name: 'tbs', valueRequired: true, choices: PERIODS, help: 'Time range filter: d (past day), w (past week), m (past month), y (past year)' },
    ],
    columns: ['type', 'title', 'url', 'date', 'snippet'],
    func: async (page, args) => {
        const query = requireSearchQuery(args.keyword);
        const limit = requireBoundedInteger(args.limit, 10, 1, 100, '--limit');
        const url = new URL('https://www.google.com/search');
        url.searchParams.set('q', query);
        url.searchParams.set('hl', args.lang || 'en');
        url.searchParams.set('num', String(limit));
        if (args.tbs != null) {
            if (!PERIODS.includes(args.tbs)) throw new ArgumentError('--tbs must be one of d, w, m, y.');
            url.searchParams.set('tbs', `qdr:${args.tbs}`);
        }
        const hint = 'Verify the search query, time range and page in Google before retrying.';
        await page.goto(url.href).catch(e => { throw pageReadError(e, 'Google search navigation failed.', hint); });
        try {
            await page.wait({ selector: '#rso a h3', timeout: 5 });
        } catch (error) {
            if (pageLifetimeCode(error)) throw pageReadError(error, 'Google search was interrupted.', hint);
            // A page with only a featured answer may have no ordinary result links.
            await page.wait(2);
        }
        const result = await page.evaluate(String.raw`(() => {
            const current = new URL(location.href);
            const period = ${JSON.stringify(args.tbs ?? null)};
            if (!['https://www.google.com', 'https://google.com'].includes(current.origin)
                || current.pathname !== '/search' || current.searchParams.get('q') !== ${JSON.stringify(query)}
                || (period && !current.searchParams.get('tbs')?.split(',').includes('qdr:' + period))) return { changed: true };
            const rso = document.querySelector('#rso');
            if (!rso) return { missing: true };
            const rows = [];
            const seen = new Set();
            const text = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();

            // Prefer semantic date labels. Only split a free-text prefix when it looks like a date.
            const datePrefix = /^(.{1,40}?)\s+(?:—|–|-|·)\s+(.+)$/u;
            const dateLike = /^(?:today|yesterday|\d+\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?) ago|\d+\s*(?:秒|分钟|分鐘|小时|小時|天|周|星期|个月|個月|年)前|\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|\d{1,2}月\d{1,2}日|(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?)\s+\d{4})$/i;
            function readSnippet(card) {
                const label = Array.from(card.querySelectorAll('time, .LEwnzc, .YrbPuc, .r0bn4c.rQMQod'))
                    .find(node => !node.closest('a,h3') && !node.querySelector('h3,a[href]'));
                let date = (text(label) || label?.getAttribute('datetime') || '').replace(/\s*[—–·-]\s*$/, '');
                if (!date) {
                    for (const node of card.querySelectorAll('span')) {
                        if (node.closest('a,h3') || node.childElementCount) continue;
                        const value = text(node);
                        if (dateLike.test(value)) {
                            date = value;
                            break;
                        }
                    }
                }
                let snippet = text(card.querySelector('.VwiC3b, [data-sncf]'));
                if (!snippet) {
                    for (const node of card.querySelectorAll('span, div')) {
                        if (node.closest('a,h3') || node.querySelector('h3, a[href]')) continue;
                        const candidate = text(node);
                        if (candidate.length < 40 || candidate.length > 500 || candidate.includes('›') || /https?:\/\//.test(candidate.slice(0, 60))) continue;
                        snippet = candidate;
                        break;
                    }
                }
                const prefix = datePrefix.exec(snippet);
                if (prefix && (date === prefix[1] || dateLike.test(prefix[1]))) {
                    if (!date) date = prefix[1];
                    if (date === prefix[1]) snippet = prefix[2];
                }
                return { date, snippet: snippet.slice(0, 300) };
            }

            const featured = rso.querySelector('.xpdopen .hgKElc, .IZ6rdc');
            if (featured) {
                const block = featured.closest('[data-hveid]') || featured.parentElement;
                const url = block.querySelector('a[href]')?.href || '';
                if (url) seen.add(url);
                rows.push({ type: 'snippet', title: text(featured).slice(0, 200), url, date: '', snippet: '' });
            }

            for (const heading of rso.querySelectorAll('a[href] h3')) {
                const link = heading.closest('a[href]');
                const url = link.href;
                if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
                if (/(^|\.)google\.com$/.test(link.hostname) && link.pathname === '/search') continue;
                seen.add(url);

                // Never take a date from an ancestor containing another result.
                let card = link;
                for (let depth = 0; depth < 6; depth++) {
                    const parent = card.parentElement;
                    if (!parent || parent === rso || parent.querySelectorAll('a[href] h3').length > 1) break;
                    card = parent;
                    if (card.matches('[data-hveid], .tF2Cxc')) break;
                }
                rows.push({ type: 'result', title: text(heading), url, ...readSnippet(card) });
            }
            for (const question of document.querySelectorAll('[data-sgrd="true"] span.CSkcDe')) {
                rows.push({ type: 'paa', title: text(question), url: '', date: '', snippet: '' });
            }
            return { items: rows };
        })()`).catch(e => { throw pageReadError(e, 'Google search extraction failed.', hint); });
        if (result?.changed) throw new CommandExecutionError('Google did not retain the requested search.', hint);
        if (!Array.isArray(result?.items)) {
            throw new CommandExecutionError('Google search did not expose a result list.', 'Check whether the browser is showing a verification or consent page.');
        }
        if (result.items.length === 0) {
            throw new CliError('NOT_FOUND', 'No search results found', 'Try a different keyword or time range.');
        }
        return result.items.slice(0, limit);
    },
});
