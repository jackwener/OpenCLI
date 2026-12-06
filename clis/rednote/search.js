/**
 * Rednote search — international mirror of xiaohongshu/search.
 *
 * Reuses the incremental scroll-harvest and collapsed-tab recovery helpers
 * from `../xiaohongshu/search.js`; only the web host and login-gate
 * detection differ. See issue #1136 and #2901.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError } from '@jackwener/opencli/errors';
import {
    buildScrollHarvestJs,
    harvestOptionsForLimit,
    isCollapsedRender,
    noteIdToDate,
    replaceCollapsedTab,
    requireHarvestPayload,
} from '../xiaohongshu/search.js';
import { unwrapEvaluateResult } from '../xiaohongshu/shared.js';

const WEB_HOST = 'www.rednote.com';

function parseLimit(raw) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
        throw new ArgumentError(`--limit must be an integer between 1 and 100, got ${JSON.stringify(raw)}`);
    }
    if (parsed < 1 || parsed > 100) {
        throw new ArgumentError(`--limit must be between 1 and 100, got ${parsed}`);
    }
    return parsed;
}

/**
 * Wait for search results or login wall using MutationObserver (max 5s).
 *
 * Differs from xiaohongshu by detecting a full-screen login modal instead
 * of (and as a fallback, alongside) the inline `登录后查看搜索结果` text.
 * The modal detector filters hidden / zero-area elements to avoid false
 * positives on background dialogs.
 */
const WAIT_FOR_CONTENT_JS = `
  new Promise((resolve) => {
    const hasLoginModal = () => {
      const candidates = document.querySelectorAll(
        '[class*="login-modal"], [class*="LoginModal"], [class*="login-container"], [class*="LoginContainer"], dialog[role="dialog"]'
      );
      for (const el of candidates) {
        if (!(el instanceof HTMLElement)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        return true;
      }
      return false;
    };
    const detect = () => {
      if (document.querySelector('section.note-item')) return 'content';
      if (/登录后查看搜索结果|请登录/.test(document.body?.innerText || '')) return 'login_wall';
      if (hasLoginModal()) return 'login_wall';
      return null;
    };
    const found = detect();
    if (found) return resolve(found);
    const observer = new MutationObserver(() => {
      const result = detect();
      if (result) { observer.disconnect(); resolve(result); }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => { observer.disconnect(); resolve('timeout'); }, 5000);
  })
`;

async function collectRednoteHarvest(page, limit) {
    const waitResult = unwrapEvaluateResult(await page.evaluate(WAIT_FOR_CONTENT_JS));
    if (waitResult === 'login_wall') {
        throw new AuthRequiredError(WEB_HOST, 'Rednote search results are blocked behind a login wall');
    }
    const harvestOptions = harvestOptionsForLimit(limit);
    const harvest = requireHarvestPayload(
        await page.evaluate(buildScrollHarvestJs(WEB_HOST, limit, harvestOptions)),
        WEB_HOST,
        'Rednote',
    );
    if (harvest.diag.securityBlock) {
        throw new CliError(
            'SECURITY_BLOCK',
            'Rednote search was blocked by request-frequency or security controls.',
            'Wait before retrying or use a different logged-in browser session.',
        );
    }
    return harvest;
}

export const command = cli({
    site: 'rednote',
    name: 'search',
    access: 'read',
    description: 'Search rednote notes',
    domain: WEB_HOST,
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'query', required: true, positional: true, help: 'Search keyword' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of results' },
    ],
    columns: ['rank', 'title', 'author', 'likes', 'published_at', 'url', 'author_url'],
    func: async (page, kwargs) => {
        const limit = parseLimit(kwargs.limit ?? 20);
        const keyword = encodeURIComponent(kwargs.query);
        const searchUrl = `https://${WEB_HOST}/search_result?keyword=${keyword}&source=web_search_result_notes`;
        await page.goto(searchUrl);
        let harvest = await collectRednoteHarvest(page, limit);
        if (isCollapsedRender(harvest.diag)) {
            await replaceCollapsedTab(page, `https://${WEB_HOST}`, 'Rednote');
            await page.goto(searchUrl);
            harvest = await collectRednoteHarvest(page, limit);
            if (isCollapsedRender(harvest.diag)) {
                throw new CommandExecutionError(
                    'Rednote search masonry remained collapsed after one fresh-tab recovery.',
                    'Ensure the browser window is visible rather than minimized, or retry later.',
                );
            }
        }
        const rows = harvest.rows
            .filter((item) => item.title)
            .slice(0, limit);
        if (rows.length < limit) {
            console.warn(
                `[opencli:rednote] Requested ${limit} result(s) for search, collected ${rows.length} (stopReason=${harvest.diag.stopReason}).`,
            );
        }
        return rows.map((item, i) => ({
            rank: i + 1,
            ...item,
            published_at: noteIdToDate(item.url),
        }));
    },
});

export const __test__ = {
    WAIT_FOR_CONTENT_JS,
    collectRednoteHarvest,
};
