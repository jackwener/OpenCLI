/**
 * Xiaohongshu search suggestions.
 *
 * The search results page carries two query-expansion surfaces that `search`
 * drops: a refinement tab row under the filter bar (the first, active tab is
 * the base query itself) and one or more "大家都在搜" blocks interleaved with
 * the note cards. Both render identically on the classic `/search_result` and
 * the AI-search `/search_result_ai` layouts, and neither needs any interaction
 * beyond the in-site search that `search` already performs.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CliError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { pageReadError } from '../_shared/browser-errors.js';
import { matchesSearch, openSearchResults, parseLimit, searchResult, waitForSearchContent } from './search.js';

const XHS_WEB_HOST = 'www.xiaohongshu.com';
const VALID_SUGGEST_TYPES = new Set(['refinement', 'trending']);

export function buildSuggestExtractJs(query, webHost = XHS_WEB_HOST) {
    const trimmedQuery = String(query ?? '').trim();
    if (!trimmedQuery) {
        throw new ArgumentError('Xiaohongshu suggest requires a non-empty query.');
    }
    return `
      (() => {
        const current = () => (${matchesSearch.toString()})(window.location, ${JSON.stringify(webHost)}, ${JSON.stringify(trimmedQuery)});
        if (!current()) return { status: 'changed' };
        const text = (element) => (element?.textContent || '').replace(/\\s+/g, ' ').trim();
        const visible = (element) => {
          if (!element || element.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
          const rect = element.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const view = element.ownerDocument?.defaultView || window;
          for (let node = element; node; node = node.parentElement) {
            const style = view.getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
                (style.opacity !== '' && Number(style.opacity) < 0.01)) return false;
          }
          return true;
        };
        const rows = [];
        const seen = new Set();
        const push = (suggestion, type) => {
          if (!suggestion || seen.has(type + '\\u0000' + suggestion)) return;
          seen.add(type + '\\u0000' + suggestion);
          rows.push({ suggestion, type });
        };
        for (const tab of document.querySelectorAll('.tab-scroll-container .content-container .tab')) {
          // The active tab is the base query ("综合"), not a suggestion.
          if (tab.classList.contains('active') || !visible(tab)) continue;
          push(text(tab), 'refinement');
        }
        for (const item of document.querySelectorAll('.query-note-wrapper .query-note-item')) {
          if (!visible(item)) continue;
          for (const label of item.querySelectorAll('.item-text')) {
            if (!visible(label)) continue;
            push(text(label), 'trending');
          }
        }
        return rows;
      })()
    `;
}

function requireSuggestRows(payload) {
    const rows = searchResult(payload);
    if (!Array.isArray(rows)) {
        throw new CommandExecutionError('Unexpected Xiaohongshu suggest payload shape.');
    }
    for (const row of rows) {
        if (!row || typeof row !== 'object' || typeof row.suggestion !== 'string' || !row.suggestion.trim() || !VALID_SUGGEST_TYPES.has(row.type)) {
            throw new CommandExecutionError('Unexpected Xiaohongshu suggest row shape.');
        }
    }
    return rows;
}

export const command = cli({
    site: 'xiaohongshu',
    name: 'suggest',
    access: 'read',
    description: '搜索联想：结果页的细分标签与“大家都在搜”',
    domain: XHS_WEB_HOST,
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'query', required: true, positional: true, help: 'Search keyword' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of suggestions' },
    ],
    columns: ['rank', 'suggestion', 'type'],
    func: async (page, kwargs) => {
        const query = String(kwargs.query ?? '').trim();
        if (!query) {
            throw new ArgumentError('Xiaohongshu suggest requires a non-empty query.');
        }
        const limit = parseLimit(kwargs.limit);
        try {
            await openSearchResults(page, query);
            await waitForSearchContent(page);
            const rows = requireSuggestRows(await page.evaluate(buildSuggestExtractJs(query)));
            if (rows.length === 0) {
                throw new EmptyResultError('xiaohongshu suggest', 'The result page rendered neither refinement tags nor trending queries for this keyword.');
            }
            return rows.slice(0, limit).map((row, index) => ({
                rank: index + 1,
                suggestion: row.suggestion,
                type: row.type,
            }));
        }
        catch (err) {
            if (err instanceof CliError)
                throw err;
            throw pageReadError(err, 'Xiaohongshu suggest failed.', 'Check the active search page and browser connection.');
        }
    },
});
