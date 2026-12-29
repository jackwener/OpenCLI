/**
 * Xiaohongshu search — in-site navigation and DOM-based result extraction.
 * Read rendered notes first and fall back to the active AI search store if the feed collapses.
 * Ref: https://github.com/jackwener/opencli/issues/10
 */
import { evaluateOnce, pageLifetimeCode } from '@jackwener/opencli/browser/utils';
import { pageReadError } from '../_shared/browser-errors.js';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
import { metricCount } from './note-helpers.js';
import { PINIA_ACCESS_JS } from './pinia-helpers.js';
import { unwrapEvaluateResult } from './shared.js';
import { searchXhsUsers, XHS_USER_SEARCH_COLUMNS } from './user-search.js';
const CONTENT_WAIT_SECONDS = 20;
const XHS_SEARCH_SITE = {
    site: 'xiaohongshu',
    displayName: 'Xiaohongshu',
    webHost: 'www.xiaohongshu.com',
    includeLoginModal: false,
};
const EXPLORE_URL = `https://${XHS_SEARCH_SITE.webHost}/explore`;
const SEARCH_RESULT_URL = `https://${XHS_SEARCH_SITE.webHost}/search_result`;
const SEARCH_NAVIGATION_SECONDS = 10;

const VISIBLE_LOGIN_MODAL_HELPER_JS = `
    const hasVisibleLoginModal = () => {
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
`;

/**
 * Wait for search results or login wall using MutationObserver (max 20s).
 * Returns 'content' if note items appeared, a typed wall state when login or
 * risk controls appear, or 'timeout' if none appears within the deadline.
 *
 * Note-item detection tries the legacy `section.note-item` class first
 * (still observed in many sessions, including rednote) and falls back to
 * a `<section>` element containing a `/search_result/` or `/explore/`
 * link. Issue #1506 reports the class being dropped on some xhs renders.
 */
function buildWaitForContentJs({ includeLoginModal = false } = {}) {
    return `
  new Promise((resolve) => {
    ${includeLoginModal ? VISIBLE_LOGIN_MODAL_HELPER_JS : ''}
    const findNoteCard = () => document.querySelector(
      'section.note-item, section:has(a[href*="/search_result/"]), section:has(a[href*="/explore/"])'
    );
    const detect = () => {
      const bodyText = document.body?.innerText || '';
      if (/${includeLoginModal ? '登录后查看搜索结果|请登录' : '登录后查看搜索结果'}/.test(bodyText) || document.querySelector('#login-btn')) return 'login_wall';
      if (/请求太频繁|访问频次异常|安全限制|Requests too frequent|Scan with logged-in/i.test(bodyText) ||
          location.pathname.startsWith('/website-login/captcha')) return 'security_block';
      if (findNoteCard()) return 'content';
      ${includeLoginModal ? "if (hasVisibleLoginModal()) return 'login_wall';" : ''}
      return null;
    };
    const found = detect();
    if (found) return resolve(found);
    let timer;
    const finish = (result) => {
      observer.disconnect();
      clearTimeout(timer);
      resolve(result);
    };
    const observer = new MutationObserver(() => {
      const result = detect();
      if (result) finish(result);
    });
    // Document exists before body parsing and survives body replacement.
    observer.observe(document, { childList: true, subtree: true });
    timer = setTimeout(() => finish('timeout'), ${CONTENT_WAIT_SECONDS * 1000});
  })
`;
}
const WAIT_FOR_CONTENT_JS = buildWaitForContentJs();
const DEFAULT_HARVEST_STEP = 900;
const FILTER_SETTLE_SECONDS = 8;

const SEARCH_FILTERS = [
    {
        arg: 'sort', group: '排序依据', defaultValue: 'comprehensive',
        options: { comprehensive: '综合', latest: '最新', 'most-liked': '最多点赞', 'most-commented': '最多评论', 'most-collected': '最多收藏' },
    },
    {
        arg: 'note-type', group: '笔记类型', defaultValue: 'all',
        options: { all: '不限', video: '视频', image: '图文' },
    },
    {
        arg: 'publish-time', group: '发布时间', defaultValue: 'anytime',
        options: { anytime: '不限', day: '一天内', week: '一周内', 'half-year': '半年内' },
    },
    {
        arg: 'scope', group: '搜索范围', defaultValue: 'all',
        options: { all: '不限', seen: '已看过', unseen: '未看过', following: '已关注' },
    },
    {
        arg: 'location', group: '位置距离', defaultValue: 'all',
        options: { all: '不限', 'same-city': '同城', nearby: '附近' },
    },
];

function isCollapsedRender(diag) {
    return diag.cardCount > 1 &&
        diag.feedClientHeight === 0 &&
        diag.distinctCardTops === 1;
}

function needsFreshTab({ rows, diag }, limit) {
    return isCollapsedRender(diag) && diag.stopReason !== 'site-exhausted' && usableRowCount(rows) < limit;
}

function harvestOptionsForLimit(limit) {
    return {
        maxRounds: 12 + Math.ceil((limit - 1) * 48 / 99),
        // Browser Bridge/CDP evaluates time out at 60s. Keep enough headroom
        // for serialization and transport even at --limit 100.
        budgetMs: 10_000 + Math.ceil((limit - 1) * 35_000 / 99),
        step: DEFAULT_HARVEST_STEP,
    };
}

export function noteUrlInfo(url, webHost = '') {
    if (typeof url !== 'string' || !url)
        return { key: '', signed: false };
    try {
        const parsed = new URL(url);
        const expectedHost = String(webHost || '').toLowerCase();
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || (expectedHost && parsed.hostname.toLowerCase() !== expectedHost)) {
            return { key: '', signed: false };
        }
        const match = parsed.pathname.match(/^\/(?:search_result|explore|note)\/([0-9a-f]{24})\/?$/i);
        return {
            key: match ? match[1].toLowerCase() : '',
            signed: Boolean(parsed.searchParams.get('xsec_token')?.trim()),
        };
    }
    catch {
        return { key: '', signed: false };
    }
}

export function noteKeyFromUrl(url, webHost = '') {
    return noteUrlInfo(url, webHost).key;
}

export function mergeHarvestedRow(acc, row, webHost = '') {
    const url = typeof row?.url === 'string' ? row.url : '';
    const info = noteUrlInfo(url, webHost);
    const key = info.key;
    if (!key)
        return false;
    const prev = acc.get(key);
    if (!prev) {
        acc.set(key, { ...row });
        return true;
    }
    let changed = false;
    for (const field of ['title', 'author', 'author_url', 'likes', 'collects', 'comments']) {
        if (!prev[field] && row?.[field]) {
            prev[field] = row[field];
            changed = true;
        }
    }
    if (webHost === 'www.rednote.com' && prev.likes === '0' && row?.likes && row.likes !== '0') {
        prev.likes = row.likes;
        changed = true;
    }
    if (info.signed && !noteUrlInfo(prev.url, webHost).signed) {
        prev.url = url;
        changed = true;
    }
    return changed;
}

/**
 * Counts rows that would survive the title filter applied after harvesting.
 * Masonry cards expose their link before their title, so a freshly discovered
 * card is not yet a usable result.
 */
export function usableRowCount(acc) {
    let count = 0;
    for (const row of acc.values()) {
        if (row?.title)
            count++;
    }
    return count;
}

export function shouldStopScrolling(state) {
    if (state.collected >= state.target)
        return { stop: true, reason: 'target' };
    if (state.elapsedMs >= state.budgetMs)
        return { stop: true, reason: 'budget' };
    if (state.round >= state.maxRounds)
        return { stop: true, reason: 'max-rounds' };
    if (state.idleRounds >= 3)
        return { stop: true, reason: state.atBottom ? 'exhausted' : 'wedged' };
    // No-new-row plateaus alone are not terminal. An idle round requires
    // both unchanged harvested data and unchanged scroll geometry, so a
    // slow height expansion or a still-moving viewport remains progress.
    return { stop: false, reason: '' };
}

/**
 * Extract approximate publish date from a Xiaohongshu note URL.
 * XHS note IDs follow MongoDB ObjectID format where the first 8 hex
 * characters encode a Unix timestamp (the moment the ID was generated,
 * which closely matches publish time but is not an official API field).
 * e.g. "697f6c74..." → 0x697f6c74 = 1769958516 → 2026-02-01
 */
export function noteIdToDate(url) {
    const match = url.match(/\/(?:search_result|explore|note)\/([0-9a-f]{24})(?=[?#/]|$)/i);
    if (!match)
        return '';
    const hex = match[1].substring(0, 8);
    const ts = parseInt(hex, 16);
    if (!ts || ts < 1_000_000_000 || ts > 4_000_000_000)
        return '';
    // Offset by UTC+8 (China Standard Time) so the date matches what XHS users see
    return new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 10);
}
export function stripXhsAuthorDateSuffix(value) {
    const text = (value || '').replace(/\s+/g, ' ').trim();
    const stripped = text.replace(/\s*(?:\d{1,2}天前|\d+小时前|\d+分钟前|\d+秒前|刚刚|昨天|前天|\d+周前|\d+个月前|\d{1,2}-\d{1,2}|\d{4}-\d{1,2}-\d{1,2})$/u, '').trim();
    return stripped || text;
}

// Numeric zero is evidence. A generic .count may instead be the selected
// sort metric and can never establish which field it belongs to.
function searchCounts(info, metricCount) {
    return {
        likes: metricCount(info?.likedCount ?? info?.liked_count),
        collects: metricCount(info?.collectedCount ?? info?.collected_count),
        comments: metricCount(info?.commentCount ?? info?.comment_count),
    };
}

function extractSearchRows(webHost) {
    const normalizeUrl = (href) => {
        if (!href)
            return '';
        try {
            const parsed = new URL(href, `https://${webHost}/`);
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hostname.toLowerCase() !== webHost.toLowerCase())
                return '';
            return parsed.href;
        }
        catch {
            return '';
        }
    };
    const cleanText = (value) => (value || '').replace(/\s+/g, ' ').trim();
    const isVisibleNote = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0)
            return false;
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const results = [];
    const seen = new Set();
    // Note containers: legacy `section.note-item` first, fallback to any
    // `<section>` wrapping a search-result/explore link (#1506 reports the
    // class being dropped on some xhs renders).
    const collectNoteCards = () => {
        const classMatches = document.querySelectorAll('section.note-item');
        if (classMatches.length > 0)
            return classMatches;
        const sections = new Set();
        for (const a of document.querySelectorAll('a[href*="/search_result/"], a[href*="/explore/"]')) {
            const section = a.closest('section');
            if (section)
                sections.add(section);
        }
        return sections;
    };
    for (const el of collectNoteCards()) {
        // Skip "related searches" sections
        if (el.classList?.contains('query-note-item'))
            continue;
        if (!isVisibleNote(el))
            continue;
        const titleEl = el.querySelector('.title, .note-title, a.title, .footer .title span');
        const nameEl = el.querySelector('a.author .name, .author-name, .nick-name, .name');
        const authorWrapEl = el.querySelector('a.author');
        let author = cleanText(nameEl?.textContent || '');
        if (!author && authorWrapEl) {
            const nameChild = authorWrapEl.querySelector('.name');
            author = nameChild ? cleanText(nameChild.textContent || '') : stripXhsAuthorDateSuffix(authorWrapEl.textContent || '');
        }
        // Prefer search_result link (preserves xsec_token) over generic /explore/ link
        const detailLinkEl = el.querySelector('a.cover.mask') ||
            el.querySelector('a[href*="/search_result/"]') ||
            el.querySelector('a[href*="/explore/"]') ||
            el.querySelector('a[href*="/note/"]');
        const authorLinkEl = el.querySelector('a.author, a[href*="/user/profile/"]');
        const url = normalizeUrl(detailLinkEl?.getAttribute('href') || '');
        if (!url)
            continue;
        const key = url;
        if (seen.has(key))
            continue;
        seen.add(key);
        // Fallback title: the new bare-section render keeps the note caption
        // inside the search_result anchor's first span, not in a class-named
        // .title element. Pull from there when the class-based pick is empty.
        let title = cleanText(titleEl?.textContent || '');
        if (!title) {
            const captionSpan = detailLinkEl?.querySelector('span');
            title = cleanText(captionSpan?.textContent || '');
        }
        const named = webHost === 'www.xiaohongshu.com';
        const rawLikes = cleanText(el.querySelector(named ? '.like-count' : '.count, .like-count')?.textContent);
        const likes = /^(?:赞|like|likes)$/i.test(rawLikes) ? '0' : rawLikes;
        const collects = cleanText(el.querySelector('[id="note-page-collect-board-guide"] .count, .collect-count')?.textContent);
        results.push({
            title,
            author,
            ...(named ? searchCounts({
                likedCount: likes,
                collectedCount: collects === '收藏' ? '0' : collects,
                commentCount: el.querySelector('.comment-count, .comment-wrapper .count')?.textContent,
            }) : { likes: likes || '0' }),
            url,
            author_url: normalizeUrl(authorLinkEl?.getAttribute('href') || ''),
        });
    }
    return results;
}

function isTrustedAuthorUrl(url, webHost) {
    if (url === '')
        return true;
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port &&
            parsed.hostname.toLowerCase() === webHost.toLowerCase() &&
            /^\/user\/profile\/[^/]+\/?$/i.test(parsed.pathname);
    }
    catch {
        return false;
    }
}
function requireTrustedHarvestRow(row, index, webHost) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new CommandExecutionError(`Unexpected Xiaohongshu search harvest row ${index + 1} shape; expected an object.`);
    }
    for (const field of ['title', 'author', 'likes', 'url', 'author_url']) {
        if (typeof row[field] !== 'string') {
            throw new CommandExecutionError(`Unexpected Xiaohongshu search harvest row ${index + 1} shape; expected string ${field}.`);
        }
    }
    if (webHost === XHS_SEARCH_SITE.webHost) {
        for (const key of ['collects', 'comments']) {
            if (row[key] === undefined) row[key] = '';
            if (typeof row[key] !== 'string') {
                throw new CommandExecutionError(`Invalid search count in row ${index + 1}: ${key}`);
            }
        }
    }
    if (!noteUrlInfo(row.url, webHost).key) {
        throw new CommandExecutionError(`Unexpected Xiaohongshu search harvest row ${index + 1} URL; expected a trusted note URL.`);
    }
    if (!isTrustedAuthorUrl(row.author_url, webHost)) {
        throw new CommandExecutionError(`Unexpected Xiaohongshu search harvest row ${index + 1} author URL; expected a trusted profile URL.`);
    }
    return row;
}
// Runs on both domains. Revalidate after waits and between virtualized
// frames, before changing filters or returning a batch.
export function matchesSearch(location, webHost, query) {
    if (location.origin !== 'https://' + webHost) return false;
    const ai = location.pathname === '/search_result_ai';
    if (!ai && location.pathname !== '/search_result') return false;
    const values = new URLSearchParams(location.search).getAll('keyword');
    if (values.length !== 1) return false;
    if (values[0] === query) return true;
    // The AI search route can encode the keyword twice.
    try { return ai && decodeURIComponent(values[0]) === query; } catch { return false; }
}

export function searchResult(payload) {
    const result = unwrapEvaluateResult(payload);
    if (result?.status === 'changed') {
        throw new CliError('target_navigated', 'The active search page or query changed.', 'Check the current tab before retrying.');
    }
    return result;
}

function requireHarvestPayload(payload, webHost) {
    const result = searchResult(payload);
    const diag = result?.diag;
    if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result.rows) ||
        !diag || typeof diag !== 'object' || Array.isArray(diag) ||
        typeof diag.securityBlock !== 'boolean' || typeof diag.stopReason !== 'string' ||
        !Number.isFinite(diag.scrollHeight) || diag.scrollHeight < 0 ||
        !Number.isFinite(diag.clientHeight) || diag.clientHeight < 0 ||
        !Number.isSafeInteger(diag.cardCount) || diag.cardCount < 0 ||
        !(diag.feedClientHeight === null || (Number.isFinite(diag.feedClientHeight) && diag.feedClientHeight >= 0)) ||
        !Number.isSafeInteger(diag.distinctCardTops) || diag.distinctCardTops < 0) {
        throw new CommandExecutionError('Unexpected Xiaohongshu search harvest payload shape; expected rows plus typed diagnostics.');
    }
    result.rows = result.rows.map((row, index) => requireTrustedHarvestRow(row, index, webHost));
    return result;
}
export function parseLimit(raw) {
    const parsed = Number(raw ?? 20);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
        throw new ArgumentError(`--limit must be an integer between 1 and 100, got ${JSON.stringify(raw)}`);
    }
    if (parsed < 1 || parsed > 100) {
        throw new ArgumentError(`--limit must be between 1 and 100, got ${parsed}`);
    }
    return parsed;
}

function filterLabels(values) {
    return [values].flat().map(label => label.replace(/\s+/g, '').toLowerCase());
}

function resolveSearchFilters(kwargs, filters = SEARCH_FILTERS) {
    return filters.filter(({ arg, defaultValue }) => (kwargs[arg] ?? defaultValue) !== undefined).map((definition) => {
        const value = kwargs[definition.arg] ?? definition.defaultValue;
        const option = typeof value === 'string' && Object.hasOwn(definition.options, value) ? definition.options[value] : undefined;
        if (!option) {
            throw new ArgumentError(
                `--${definition.arg} must be one of: ${Object.keys(definition.options).join(', ')}, got ${JSON.stringify(value)}`,
            );
        }
        return {
            group: filterLabels(definition.group),
            option: filterLabels(option),
            capability: value === definition.defaultValue
                ? ''
                : definition.arg === 'location'
                    ? 'location'
                    : definition.arg === 'scope'
                        ? 'account'
                        : '',
        };
    });
}

// In-page helpers shared by the in-site search script and the direct-URL
// landing check: visibility filter, and login / risk-control wall detection.
function buildSearchEntryHelpersJs({ includeLoginModal = false, webHost = XHS_SEARCH_SITE.webHost } = {}) {
    return `
        const currentResults = () => (${matchesSearch.toString()})(location, ${JSON.stringify(webHost)}, query);
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const visible = (element) => {
          if (!element || element.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
          const rect = element.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          for (let node = element; node; node = node.parentElement) {
            const style = element.ownerDocument.defaultView.getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden' ||
                (style.opacity !== '' && Number(style.opacity) < 0.01)) return false;
          }
          return true;
        };
        const matches = (selector) => Array.from(document.querySelectorAll(selector)).filter(visible);
        ${includeLoginModal ? `const hasLoginModal = () => matches('[class*="login-modal"], [class*="LoginModal"], [class*="login-container"], [class*="LoginContainer"], dialog[role="dialog"]').length > 0;` : ''}
        const blocked = () => {
          const text = document.body?.innerText || document.body?.textContent || '';
          if (location.pathname.startsWith('/website-login/captcha') ||
              /请求太频繁|访问频次异常|安全限制|Requests too frequent|Scan with logged-in/i.test(text))
            return { status: 'security_block', detail: location.pathname };
          if (/${includeLoginModal ? '登录后查看搜索结果|请登录' : '登录后查看搜索结果'}/.test(text) || matches('#login-btn').length${includeLoginModal ? ' || hasLoginModal()' : ''})
            return { status: 'auth', detail: 'login_wall' };
          return null;
        };
`;
}

// Waits until the tab shows the result page for exactly this query. Both the
// classic /search_result and the AI /search_result_ai routes are accepted; any
// other landing (explore feed, stale keyword) ends as a typed timeout.
const AWAIT_SEARCH_RESULTS_JS = `
        const deadline = Date.now() + ${SEARCH_NAVIGATION_SECONDS * 1000};
        while (Date.now() < deadline) {
          const wall = blocked();
          if (wall) return wall;
          const searchRendered = document.querySelector('.search-layout__top > .filter, .filter.ai-chat-filter, section.note-item, section:has(a[href*="/search_result/"])');
          if (currentResults() &&
              (searchRendered || document.querySelector('.search-empty-wrapper'))) {
            return { status: 'ok', detail: location.pathname };
          }
          await sleep(100);
        }
        return { status: 'timeout', detail: location.pathname };
`;

/**
 * Drive the homepage search control the way a user does. Every `layout`
 * status is returned before anything is submitted, so the caller may safely
 * try another entry path for it.
 */
function buildInSiteSearchJs(query, options = {}) {
    return `
      (async () => {
        const query = ${JSON.stringify(query)};
        ${buildSearchEntryHelpersJs(options)}
        let input = null;
        for (let attempt = 0; attempt < 50 && !input; attempt++) {
          const wall = blocked();
          if (wall) return wall;
          // Classic layout: #search-input + .search-icon. AI-search homepage: the classic pair
          // renders at 0x0 and the live control is a textarea (submit = Enter); its honeypot
          // clone is aria-hidden / near-transparent, so visible() keeps exactly one match.
          const inputs = matches('#search-input, textarea[name="aiSearchTextarea"]');
          if (inputs.length > 1) return { status: 'layout', detail: 'ambiguous_search_input' };
          input = inputs[0];
          if (!input) await sleep(100);
        }
        if (!input || !/^(INPUT|TEXTAREA)$/.test(input.tagName) || input.disabled || input.readOnly)
          return { status: 'layout', detail: 'search_input_not_available' };
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
        input.focus();
        setter.call(input, query);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(200);
        if (input.value !== query) return { status: 'layout', detail: 'search_input_not_filled' };
        const wall = blocked();
        if (wall) return wall;
        if (input.tagName === 'TEXTAREA') {
          const KeyboardEventCtor = input.ownerDocument.defaultView.KeyboardEvent;
          for (const type of ['keydown', 'keypress', 'keyup']) {
            input.dispatchEvent(new KeyboardEventCtor(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          }
        }
        else {
          const buttons = matches('.search-icon');
          if (buttons.length !== 1) return { status: 'layout', detail: 'ambiguous_or_missing_search_button' };
          const button = buttons[0];
          if (button.disabled || button.getAttribute('aria-disabled') === 'true')
            return { status: 'layout', detail: 'search_button_disabled' };
          button.click();
        }
        ${AWAIT_SEARCH_RESULTS_JS}
      })()
    `;
}

function buildAwaitDirectSearchJs(query, options = {}) {
    return `
      (async () => {
        const query = ${JSON.stringify(query)};
        ${buildSearchEntryHelpersJs(options)}
        ${AWAIT_SEARCH_RESULTS_JS}
      })()
    `;
}

function buildDirectSearchUrl(query, webHost = XHS_SEARCH_SITE.webHost) {
    const base = webHost === XHS_SEARCH_SITE.webHost ? SEARCH_RESULT_URL : `https://${webHost}/search_result`;
    return `${base}?keyword=${encodeURIComponent(query)}&source=web_search_result_notes`;
}

function buildApplySearchFiltersJs(requestedFilters, webHost, query) {
    return `
      (async () => {
        const requestedFilters = ${JSON.stringify(requestedFilters)};
        const current = () => (${matchesSearch.toString()})(window.location, ${JSON.stringify(webHost)}, ${JSON.stringify(query)});
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const text = (element) => (element?.textContent || '').replace(/\\s+/g, '').trim();
        const visible = (element) => {
          if (!element || element.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
          const rect = element.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          // A measurable box can still be a transparent instrumentation clone.
          // Check ancestors too; retain the unique-match guard for real controls.
          for (let node = element; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden' ||
                (style.opacity !== '' && Number(style.opacity) < 0.01)) return false;
          }
          return true;
        };
        const visibleMatches = (root, selector) =>
          Array.from(root.querySelectorAll(selector)).filter(visible);
        const authBlocked = () => /登录后查看搜索结果/.test(document.body?.innerText || '') ||
          visible(document.querySelector('#login-btn'));
        const locationBlocked = () => /请开启浏览器地理位置权限/.test(document.body?.innerText || '');
        const panels = () => visibleMatches(document, '.search-layout__top > .filter > .filter-panel, .filter.ai-chat-filter > .filter-panel');
        const triggers = () => visibleMatches(document, '.search-layout__top > .filter, .filter.ai-chat-filter');

        const openPanel = async () => {
          let clicked = false;
          let ambiguous = false;
          for (let attempt = 0; attempt < 16; attempt++) {
            if (authBlocked()) return { status: 'auth', detail: 'login_wall' };
            if (!current()) return { status: 'changed' };
            const currentPanels = panels();
            if (currentPanels.length === 1) return { status: 'ok', panel: currentPanels[0] };
            if (currentPanels.length > 1) return { status: 'layout', detail: 'ambiguous_filter_panel' };
            const currentTriggers = triggers();
            // The outgoing and updated triggers can briefly coexist. Only click a unique one.
            ambiguous = currentTriggers.length > 1;
            if (!clicked && currentTriggers.length === 1) {
              const trigger = currentTriggers[0];
              const labels = visibleMatches(trigger, ':scope > span').filter(el => /^(?:已?筛选|已?篩選|filters?)$/i.test(text(el)));
              const targets = labels.length ? labels : visibleMatches(trigger, ':scope > .filter-icon');
              if (targets.length !== 1) return { status: 'layout', detail: 'filter_trigger_target_not_found' };
              // An SVG fallback does not necessarily implement HTMLElement.click().
              const target = targets[0];
              if (typeof target.click === 'function') target.click();
              else target.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
              clicked = true;
            }
            await sleep(100);
          }
          return { status: 'layout', detail: ambiguous ? 'ambiguous_filter_trigger' : 'filter_panel_not_found' };
        };

        const findOption = (panel, request) => {
          const groups = visibleMatches(panel, '.filters').filter((group) => {
            const label = Array.from(group.children).find((child) => child.tagName === 'SPAN');
            return request.group.includes(text(label).toLowerCase());
          });
          if (groups.length !== 1) {
            return { status: 'layout', detail: groups.length ? 'ambiguous_group' : 'group_not_found' };
          }
          const options = visibleMatches(groups[0], '.tag-container > .tags')
            .filter((option) => request.option.includes(text(option).toLowerCase()));
          if (options.length !== 1) {
            return { status: 'layout', detail: options.length ? 'ambiguous_option' : 'option_not_found' };
          }
          return { status: 'ok', option: options[0] };
        };
        const isActive = (option) => option.classList.contains('active');
        const ready = () => visibleMatches(document, 'section.note-item, section:has(a[href*="/search_result/"]), section:has(a[href*="/explore/"]), .search-empty-wrapper').length > 0;
        const busy = () => visibleMatches(
          document,
          '.search-layout__main [aria-busy="true"], .search-layout__main [class*="skeleton"], .search-layout__main [class*="loading"]',
        ).length > 0;
        const snapshot = () => {
          const rows = visibleMatches(document, 'section.note-item, section:has(a[href*="/search_result/"]), section:has(a[href*="/explore/"])')
            .map((row) => {
              const anchor = row.querySelector('a[href*="/search_result/"], a[href*="/explore/"]');
              return [anchor?.getAttribute('href') || '', text(row)];
            });
          const feed = document.querySelector('.feeds-container');
          return JSON.stringify([
            rows,
            visibleMatches(document, '.search-empty-wrapper').length,
            document.documentElement?.scrollHeight || 0,
            feed ? feed.clientHeight : null,
          ]);
        };

        for (const request of requestedFilters) {
          const opened = await openPanel();
          if (opened.status !== 'ok') return opened;
          let found = findOption(opened.panel, request);
          if (found.status !== 'ok') {
            if (request.capability === 'location') return { status: 'location', detail: found.detail };
            if (request.capability === 'account') return { status: 'capability', detail: found.detail };
            return found;
          }
          if (isActive(found.option)) {
            continue;
          }

          const clickedAt = Date.now();
          if (!current()) return { status: 'changed' };
          found.option.click();
          // The AI layout can dismiss the panel on selection. Reopen it
          // once to read back state, without ever replaying the chip click.
          let reopened = false;
          let becameActive = false;
          while (Date.now() - clickedAt < 2500) {
            if (authBlocked()) return { status: 'auth', detail: 'login_wall' };
            if (!current()) return { status: 'changed' };
            if (locationBlocked()) return { status: 'location', detail: 'geolocation_denied' };
            const currentPanels = panels();
            if (currentPanels.length > 1) return { status: 'layout', detail: 'ambiguous_filter_panel' };
            let panel = currentPanels[0];
            if (!panel && !reopened && Date.now() - clickedAt >= 300) {
              reopened = true;
              const opened = await openPanel();
              if (opened.status !== 'ok') return opened;
              panel = opened.panel;
            }
            if (panel) {
              found = findOption(panel, request);
              if (found.status === 'ok' && isActive(found.option)) {
                becameActive = true;
                break;
              }
            }
            await sleep(100);
          }
          if (!becameActive) {
            if (request.capability === 'location') return { status: 'location', detail: 'chip_not_active' };
            if (request.capability === 'account') return { status: 'capability', detail: 'chip_not_active' };
            return { status: 'inactive', detail: request.group[0] + '/' + request.option[0] };
          }

          let stableSamples = 0;
          let previousSnapshot = '';
          while (Date.now() - clickedAt < ${FILTER_SETTLE_SECONDS * 1000}) {
            const currentSnapshot = snapshot();
            if (Date.now() - clickedAt >= 1500 && ready() && !busy()) {
              stableSamples = currentSnapshot === previousSnapshot ? stableSamples + 1 : 1;
              previousSnapshot = currentSnapshot;
              if (stableSamples >= 3) break;
            }
            else {
              stableSamples = 0;
              previousSnapshot = '';
            }
            await sleep(200);
          }
          if (stableSamples < 3) {
            return { status: 'timeout', detail: request.group[0] + '/' + request.option[0] };
          }
        }
        // A later selection can reset an earlier one. Read back the entire
        // vector once the last change has settled, without repeating a click.
        const finalPanel = await openPanel();
        if (finalPanel.status !== 'ok') return finalPanel;
        for (const request of requestedFilters) {
          const found = findOption(finalPanel.panel, request);
          if (found.status !== 'ok' || !isActive(found.option)) {
            return { status: 'inactive', detail: request.group[0] + '/' + request.option[0] };
          }
        }
        return { status: 'ok' };
      })()
    `;
}

function requireFilterApplication(payload, { site, displayName, webHost }) {
    const result = searchResult(payload);
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.status !== 'string') {
        throw new CommandExecutionError(`Unexpected ${displayName} search filter result shape.`);
    }
    if (result.status === 'ok') {
        return;
    }
    const detail = typeof result.detail === 'string' ? result.detail : result.status;
    if (result.status === 'auth') {
        throw new AuthRequiredError(webHost, `${displayName} search filters require a logged-in browser session`);
    }
    if (result.status === 'timeout') {
        throw new TimeoutError(`${site} search filter ${detail}`, FILTER_SETTLE_SECONDS);
    }
    if (result.status === 'location') {
        throw new CommandExecutionError(`${displayName} location filter was not applied (${detail}). Enable browser geolocation permission.`);
    }
    if (result.status === 'capability') {
        throw new CommandExecutionError(`${displayName} account-scoped filter was unavailable (${detail}). Verify login and account access.`);
    }
    if (result.status === 'inactive') {
        throw new CommandExecutionError(`${displayName} search filter chip did not become active (${detail}).`);
    }
    throw new CommandExecutionError(`${displayName} search filter layout did not match the expected visible panel (${detail}).`);
}
/**
 * Build a "scroll until enough or plateaued" IIFE used in place of a fixed
 * `autoScroll({ times: N })`. Xiaohongshu's search results page lazy-loads
 * ~5-7 notes per scroll, so the previous `times: 2` capped extraction at
 * ~13 items regardless of `--limit` (see #1471). This helper drives scrolls
 * dynamically:
 *
 *   - count visible `section.note-item` rows (excluding related-search
 *     `.query-note-item` rows)
 *   - if count >= targetCount → break (got enough)
 *   - if two consecutive scrolls add no new rows → break (DOM plateaued,
 *     no more lazy-load available)
 *   - hard cap at `maxScrolls` iterations (default 15) to bound runtime
 *
 * Exported so the rednote adapter (same DOM shape) can reuse it.
 */
export function buildScrollUntilJs(targetCount, maxScrolls = 15) {
    if (!Number.isSafeInteger(targetCount) || targetCount < 1) {
        throw new ArgumentError(`targetCount must be a positive integer, got ${JSON.stringify(targetCount)}`);
    }
    if (!Number.isSafeInteger(maxScrolls) || maxScrolls < 1) {
        throw new ArgumentError(`maxScrolls must be a positive integer, got ${JSON.stringify(maxScrolls)}`);
    }
    return `
      (async () => {
        const isVisibleNote = (el) => {
          if (el.classList.contains('query-note-item')) return false;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return false;
          const style = getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden';
        };
        // Note containers: legacy \`section.note-item\` first, fallback to
        // any \`<section>\` that wraps a search-result/explore note link
        // (#1506 reports the class being dropped on some xhs renders).
        const collectNoteCards = () => {
          const classMatches = document.querySelectorAll('section.note-item');
          if (classMatches.length > 0) return classMatches;
          const sections = new Set();
          for (const a of document.querySelectorAll('a[href*="/search_result/"], a[href*="/explore/"]')) {
            const section = a.closest('section');
            if (section) sections.add(section);
          }
          return sections;
        };
        const countItems = () => {
          let count = 0;
          for (const el of collectNoteCards()) {
            if (isVisibleNote(el)) count++;
          }
          return count;
        };

        let lastCount = countItems();
        let plateauRounds = 0;
        for (let i = 0; i < ${maxScrolls}; i++) {
          if (countItems() >= ${targetCount}) break;
          const lastHeight = document.body?.scrollHeight || document.documentElement?.scrollHeight || 0;
          window.scrollTo(0, lastHeight);
          await new Promise((resolve) => {
            let to;
            const ob = new MutationObserver(() => {
              if ((document.body?.scrollHeight || document.documentElement?.scrollHeight || 0) > lastHeight) {
                clearTimeout(to);
                ob.disconnect();
                setTimeout(resolve, 200);
              }
            });
            ob.observe(document, { childList: true, subtree: true });
            to = setTimeout(() => { ob.disconnect(); resolve(null); }, 2500);
          });
          const newCount = countItems();
          if (newCount === lastCount) {
            plateauRounds++;
            if (plateauRounds >= 2) break;
          } else {
            plateauRounds = 0;
            lastCount = newCount;
          }
        }
        return countItems();
      })()
    `;
}
const SEARCH_CARD_HELPERS_JS = `
    const searchCounts = info => (${searchCounts})(info, ${metricCount});
    const stripXhsAuthorDateSuffix = ${stripXhsAuthorDateSuffix};
    const extractSearchRows = ${extractSearchRows};
`;

/**
 * Build the search-result extraction IIFE. The web host is baked into the
 * `normalizeUrl` fallback so relative `/explore/...` hrefs resolve to a full
 * URL on the calling site. Exported so the rednote adapter can call it with
 * `www.rednote.com` without duplicating the selector logic.
 */
export function buildSearchExtractJs(webHost) {
    return `
      (() => {
        ${SEARCH_CARD_HELPERS_JS}
        return extractSearchRows(${JSON.stringify(webHost)});
      })()
    `;
}

// Continue the current filtered search even when the page cannot lay out its cards.
const RECOVER_AI_SEARCH_JS = `
      async (query, webHost, targetCount, deadline, rows) => {
        ${buildSearchEntryHelpersJs()}
        const keyword = new URLSearchParams(location.search).get('keyword');
        if (location.pathname !== '/search_result_ai' ||
            (keyword !== query && keyword !== encodeURIComponent(query))) return;

        const store = __xhsStore('search');
        const clean = value => typeof value === 'string' ? value.trim() : '';
        const isId = value => typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value);
        let lastSize = -1;
        let request = 'idle';
        let pageDeadline = deadline;
        for (;;) {
          const wall = blocked();
          if (wall) return wall.status;
          if (location.pathname !== '/search_result_ai' || store?.searchValue !== query ||
              !Array.isArray(store.feeds) || request === 'failed') return;

          const entries = store.feeds;
          if (request === 'pending' || store.state !== 'success' ||
              (entries.length <= lastSize && store.hasMore === true)) {
            if (Date.now() >= pageDeadline) return;
            await sleep(100);
            continue;
          }

          if (webHost === 'www.xiaohongshu.com') {
            // A same-keyword feed may still describe the previous sort.
            // Only extend a verified result prefix, even after loadMore.
            const ids = [...new Set(entries.filter(entry => isId(entry?.id) &&
              clean(entry.noteCard?.displayTitle) && clean(entry.xsecToken)).map(entry => entry.id.toLowerCase()))];
            const rendered = extractSearchRows(webHost).map(row => noteUrlInfo(row.url, webHost).key);
            const matches = prefix => prefix.length >= 2 && prefix.every((id, i) => ids[i] === id);
            if (!matches(rendered) || !matches([...rows.keys()])) return;
          }

          for (const entry of entries) {
            const { id, noteCard, xsecToken } = entry ?? {};
            const title = clean(noteCard?.displayTitle);
            const token = clean(xsecToken);
            if (!isId(id) || !title || !token) continue;
            const url = new URL('/search_result/' + id, 'https://' + webHost);
            url.searchParams.set('xsec_token', token);
            url.searchParams.set('xsec_source', '');
            const user = noteCard.user;
            mergeHarvestedRow(rows, {
              title,
              author: clean(user?.nickname) || clean(user?.nickName),
              ...(webHost === 'www.xiaohongshu.com'
                ? searchCounts(noteCard.interactInfo ?? noteCard.interact_info)
                : { likes: clean(noteCard.interactInfo?.likedCount) || '0' }),
              url: url.href,
              author_url: isId(user?.userId) ? 'https://' + webHost + '/user/profile/' + user.userId : '',
            }, webHost);
          }

          if (usableRowCount(rows) >= targetCount) return 'target';
          if (store.hasMore === false) return 'site-exhausted';
          if (store.hasMore !== true || typeof store.loadMore !== 'function' || Date.now() >= deadline) return;

          // loadMore can return before the scheduled request appends results.
          lastSize = entries.length;
          pageDeadline = Math.min(deadline, Date.now() + ${SEARCH_NAVIGATION_SECONDS * 1000});
          request = 'pending';
          Promise.resolve().then(() => store.loadMore()).then(
            () => { request = 'idle'; },
            () => { request = 'failed'; },
          );
        }
      }
`;

export function buildScrollHarvestJs(webHost, targetCount, options = {}) {
    const maxRounds = options.maxRounds ?? 30;
    const budgetMs = options.budgetMs ?? 30_000;
    const step = options.step ?? DEFAULT_HARVEST_STEP;
    if (!Number.isSafeInteger(targetCount) || targetCount < 1) {
        throw new ArgumentError(`targetCount must be a positive integer, got ${JSON.stringify(targetCount)}`);
    }
    if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) {
        throw new ArgumentError(`maxRounds must be a positive integer, got ${JSON.stringify(maxRounds)}`);
    }
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
        throw new ArgumentError(`budgetMs must be a positive number, got ${JSON.stringify(budgetMs)}`);
    }
    if (!Number.isFinite(step) || step < 0) {
        throw new ArgumentError(`step must be a non-negative number, got ${JSON.stringify(step)}`);
    }
    return `
      (async () => {
        const targetCount = ${targetCount};
        const maxRounds = ${maxRounds};
        const budgetMs = ${budgetMs};
        const configuredStep = ${step};
        const webHost = ${JSON.stringify(webHost)};
        const query = ${JSON.stringify(options.query ?? null)};
        const current = () => query === null || (${matchesSearch.toString()})(window.location, webHost, query);
        const noteUrlInfo = ${noteUrlInfo.toString()};
        const mergeHarvestedRow = ${mergeHarvestedRow.toString()};
        ${SEARCH_CARD_HELPERS_JS}
        const usableRowCount = ${usableRowCount.toString()};
        const shouldStopScrolling = ${shouldStopScrolling.toString()};
        const isCollapsedRender = ${isCollapsedRender.toString()};
        ${PINIA_ACCESS_JS}
        const recoverAiSearch = ${RECOVER_AI_SEARCH_JS};
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const rootScroller = document.scrollingElement || document.documentElement || document.body;
        const rootScrollHeight = () => Math.max(
          rootScroller?.scrollHeight || 0,
          document.documentElement?.scrollHeight || 0,
          document.body?.scrollHeight || 0
        );
        const rootClientHeight = () => Math.max(
          window.innerHeight || 0,
          rootScroller?.clientHeight || 0,
          document.documentElement?.clientHeight || 0
        );
        const innerScroller = () => {
          const element = document.querySelector('.search-layout-wrapper');
          if (!element || element.clientHeight <= 0 ||
              element.closest('[hidden], [inert], [aria-hidden="true"]') ||
              !/^(auto|scroll)$/.test(getComputedStyle(element).overflowY)) return null;
          for (let node = element; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden' ||
                (style.opacity !== '' && Number(style.opacity) < 0.01)) return null;
          }
          return rootScrollHeight() <= rootClientHeight() + 2 ? element : null;
        };
        const readScrollMetrics = () => {
          const inner = innerScroller();
          if (inner) {
            return {
              rootTop: inner.scrollTop,
              scrollTop: inner.scrollTop,
              scrollHeight: inner.scrollHeight,
              clientHeight: inner.clientHeight,
            };
          }
          const rootTop = Math.max(
            window.scrollY || window.pageYOffset || 0,
            rootScroller?.scrollTop || 0,
            document.documentElement?.scrollTop || 0,
            document.body?.scrollTop || 0
          );
          return {
            rootTop,
            scrollTop: rootTop,
            scrollHeight: rootScrollHeight(),
            clientHeight: rootClientHeight(),
          };
        };
        const driveScroll = (metrics) => {
          // Never advance farther than one viewport. A larger step can skip a
          // complete virtualized frame before it is harvested.
          const viewport = metrics.clientHeight || configuredStep;
          const scrollStep = Math.max(1, Math.min(configuredStep, viewport));
          const inner = innerScroller();
          if (inner) {
            inner.scrollTop += scrollStep;
          } else if (typeof window.scrollBy === 'function') {
            window.scrollBy(0, scrollStep);
          } else if (rootScroller) {
            rootScroller.scrollTop += scrollStep;
          }
        };
        const acc = new Map();
        const startedAt = Date.now();
        let previousMetrics = null;
        let idleRounds = 0;
        let cardCount = 0;
        let round = 0;
        let stopReason = '';
        let metrics = readScrollMetrics();
        let securityBlock = false;
        while (true) {
          round++;
          securityBlock = /请求太频繁|访问频次异常|安全限制|Requests too frequent|Scan with logged-in/i.test(document.body?.innerText || '') ||
            window.location.pathname.startsWith('/website-login/captcha');
          if (securityBlock) {
            stopReason = 'security-block';
            metrics = readScrollMetrics();
            break;
          }
          if (!current()) return { status: 'changed' };
          const currentRows = extractSearchRows(webHost);
          cardCount = currentRows.length;
          let dataChanged = false;
          for (const row of currentRows) {
            if (mergeHarvestedRow(acc, row, webHost)) dataChanged = true;
          }
          metrics = readScrollMetrics();
          const geometryChanged = previousMetrics === null ||
            metrics.scrollTop !== previousMetrics.scrollTop ||
            metrics.scrollHeight !== previousMetrics.scrollHeight ||
            metrics.clientHeight !== previousMetrics.clientHeight;
          const usable = usableRowCount(acc);
          if (previousMetrics !== null && !dataChanged && !geometryChanged) {
            idleRounds++;
          } else {
            idleRounds = 0;
          }
          const atBottom = metrics.scrollHeight <= metrics.clientHeight + 2 ||
            metrics.scrollTop + metrics.clientHeight >= metrics.scrollHeight - 8;
          const elapsedMs = Date.now() - startedAt;
          const decision = shouldStopScrolling({
            // Untitled cards are dropped after the loop, so counting them
            // toward the target would silently shrink the result set.
            collected: usable,
            target: targetCount,
            round,
            maxRounds,
            elapsedMs,
            budgetMs,
            atBottom,
            idleRounds,
          });
          if (decision.stop) {
            stopReason = decision.reason;
            break;
          }
          previousMetrics = metrics;
          driveScroll(metrics);
          // At the bottom, give lazy loading a full second before counting an
          // idle round. Mid-page frames need only a short render settle.
          await wait(atBottom ? 1000 : 500);
        }
        const classMatches = document.querySelectorAll('section.note-item');
        let diagnosticCards = classMatches;
        if (classMatches.length === 0) {
          const sections = new Set();
          for (const anchor of document.querySelectorAll('a[href*="/search_result/"], a[href*="/explore/"]')) {
            const section = anchor.closest('section');
            if (section) sections.add(section);
          }
          diagnosticCards = sections;
        }
        const distinctCardTops = new Set();
        for (const card of diagnosticCards) {
          if (card.classList?.contains('query-note-item')) continue;
          distinctCardTops.add(Math.round(card.getBoundingClientRect().top));
        }
        const feedContainer = document.querySelector('.feeds-container');
        const layout = {
          cardCount,
          feedClientHeight: feedContainer ? feedContainer.clientHeight : null,
          distinctCardTops: distinctCardTops.size,
        };
        if (query !== null && !securityBlock && usableRowCount(acc) < targetCount && isCollapsedRender(layout)) {
          const recovered = await recoverAiSearch(query, webHost, targetCount, startedAt + budgetMs, acc);
          if (recovered) stopReason = recovered;
          securityBlock = recovered === 'security_block';
        }
        if (!securityBlock && stopReason !== 'auth' && !current()) return { status: 'changed' };
        // The page already has named counts. Enrich only rendered/recovered
        // IDs for the current query, never reorder rows or install an interceptor.
        if (webHost === 'www.xiaohongshu.com' && query !== null && !securityBlock) {
          const store = __xhsStore('search');
          if (store?.searchValue === query && Array.isArray(store.feeds)) {
            for (const entry of store.feeds) {
              const row = typeof entry?.id === 'string' && acc.get(entry.id.toLowerCase());
              if (!row) continue;
              const card = entry.noteCard ?? entry.note_card;
              const counts = searchCounts(card?.interactInfo ?? card?.interact_info);
              for (const [key, value] of Object.entries(counts)) {
                if (value !== '') row[key] = value;
              }
            }
          }
        }
        return {
          rows: Array.from(acc.values()),
          collected: acc.size,
          diag: {
            usable: usableRowCount(acc),
            scrollTop: metrics.scrollTop,
            scrollHeight: metrics.scrollHeight,
            clientHeight: metrics.clientHeight,
            ...layout,
            rounds: round,
            stopReason,
            elapsedMs: Date.now() - startedAt,
            securityBlock,
          },
        };
      })()
    `;
}

export async function waitForSearchContent(page, siteConfig = XHS_SEARCH_SITE) {
    const { site, displayName, webHost, includeLoginModal } = siteConfig;
    const waitJs = includeLoginModal ? buildWaitForContentJs({ includeLoginModal: true }) : WAIT_FOR_CONTENT_JS;
    const waitResult = unwrapEvaluateResult(await page.evaluate(waitJs));
    if (waitResult === 'login_wall') {
        throw new AuthRequiredError(webHost, `${displayName} search results are blocked behind a login wall`);
    }
    if (waitResult === 'security_block') {
        throw new CliError('SECURITY_BLOCK', `${displayName} search was blocked by request-frequency or security controls.`, 'Wait before retrying or use a different logged-in browser session.');
    }
    if (waitResult === 'timeout') {
        throw new TimeoutError(`${site} search content`, CONTENT_WAIT_SECONDS);
    }
    if (waitResult !== 'content') {
        throw new CommandExecutionError(`Unexpected ${displayName} search wait payload shape.`);
    }
}

async function collectSearchHarvest(page, query, limit, requestedFilters, siteConfig = XHS_SEARCH_SITE) {
    const { displayName, webHost } = siteConfig;
    await waitForSearchContent(page, siteConfig);
    if (requestedFilters.length > 0) {
        requireFilterApplication(await evaluateOnce(page, buildApplySearchFiltersJs(requestedFilters, webHost, query)), siteConfig);
    }
    const harvestOptions = { ...harvestOptionsForLimit(limit), query };
    const harvest = requireHarvestPayload(await evaluateOnce(page, buildScrollHarvestJs(webHost, limit, harvestOptions)), webHost);
    if (harvest.diag.stopReason === 'auth') {
        throw new AuthRequiredError(webHost, `${displayName} search results are blocked behind a login wall`);
    }
    if (harvest.diag.securityBlock) {
        throw new CliError('SECURITY_BLOCK', `${displayName} search was blocked by request-frequency or security controls.`, 'Wait before retrying or use a different logged-in browser session.');
    }
    return harvest;
}

function requireSearchEntry(payload, stage, siteConfig = XHS_SEARCH_SITE) {
    const { site, displayName, webHost } = siteConfig;
    const result = unwrapEvaluateResult(payload);
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.status !== 'string') {
        throw new CommandExecutionError(`Unexpected ${displayName} ${stage} payload shape.`);
    }
    if (result.status === 'auth') {
        throw new AuthRequiredError(webHost, `${displayName} search results are blocked behind a login wall`);
    }
    if (result.status === 'security_block') {
        throw new CliError('SECURITY_BLOCK', `${displayName} search was blocked by request-frequency or security controls.`, 'Wait before retrying or use a different logged-in browser session.');
    }
    if (result.status === 'timeout') {
        throw new TimeoutError(`${site} ${stage} navigation`, SEARCH_NAVIGATION_SECONDS);
    }
    return result;
}

/**
 * Open the result page for `query`. The homepage search control is primary:
 * full-page loads of the result URL were redirected to captcha after repeated
 * use (#2562, #1224), while SPA searches from the homepage kept working.
 * Only when no homepage control could be driven (a `layout` status, returned
 * before anything is submitted) does this load the result URL directly, and
 * that landing is held to the same route, keyword, and wall checks.
 */
export async function openSearchResults(page, query, siteConfig = XHS_SEARCH_SITE) {
    const { displayName, webHost, includeLoginModal } = siteConfig;
    const exploreUrl = webHost === XHS_SEARCH_SITE.webHost ? EXPLORE_URL : `https://${webHost}/explore`;
    const entryOpts = { includeLoginModal, webHost };
    await page.goto(exploreUrl);
    const result = requireSearchEntry(await evaluateOnce(page, buildInSiteSearchJs(query, entryOpts)), 'in-site search', siteConfig);
    if (result.status === 'ok') return;
    if (result.status !== 'layout') {
        throw new CommandExecutionError(`${displayName} in-site search failed: ${result.detail || 'unknown'}`);
    }
    const layoutDetail = result.detail;
    await page.goto(buildDirectSearchUrl(query, webHost));
    const landing = requireSearchEntry(await page.evaluate(buildAwaitDirectSearchJs(query, entryOpts)), 'direct result page', siteConfig);
    if (landing.status === 'ok') return;
    throw new CommandExecutionError(
        `${displayName} search failed: homepage search unavailable (${layoutDetail}) and the direct result page did not load (${landing.detail}).`,
    );
}

async function replaceCollapsedTab(page, siteConfig = XHS_SEARCH_SITE) {
    const { displayName } = siteConfig;
    if (typeof page.getActivePage !== 'function' || typeof page.newTab !== 'function' ||
        typeof page.setActivePage !== 'function' || typeof page.selectTab !== 'function' ||
        typeof page.closeTab !== 'function') {
        throw new CommandExecutionError(
            `${displayName} search rendered in a collapsed tab, but this browser session cannot replace the failed target.`,
            'Retry the command in a Browser Bridge session that supports tab replacement.',
        );
    }
    const previousPage = page.getActivePage();
    if (!previousPage) {
        throw new CommandExecutionError(`${displayName} search cannot identify the collapsed browser target for safe replacement.`);
    }
    // openSearchResults owns the only navigation. A repeated identity must
    // never authorize closing the existing tab.
    const freshPage = await page.newTab();
    if (!freshPage || freshPage === previousPage) {
        throw new CommandExecutionError(`${displayName} search could not identify a new tab.`, 'Check the browser tab list.');
    }
    let stage = 'select the new tab';
    try {
        page.setActivePage(freshPage);
        stage = 'close the previous tab';
        await page.closeTab(previousPage);
    } catch (error) {
        if (pageLifetimeCode(error)) throw error;
        // Only retire the new page if the previous page was restored.
        try {
            await page.selectTab(previousPage);
            await page.closeTab(freshPage);
        } catch (cleanupError) {
            if (pageLifetimeCode(cleanupError)) throw cleanupError;
            throw new CommandExecutionError(`${displayName} search could not ${stage} or restore its tabs.`, 'Check the browser tab list.');
        }
        throw new CommandExecutionError(`${displayName} search could not ${stage}.`, 'The previous tab was restored.');
    }
}

export async function runSearch(page, kwargs, siteConfig = XHS_SEARCH_SITE) {
    const {
        site = 'xiaohongshu',
        displayName = 'Xiaohongshu',
        webHost = 'www.xiaohongshu.com',
        filters,
        includeLoginModal = false,
    } = siteConfig;
    const resolvedSite = { site, displayName, webHost, includeLoginModal };
    const query = String(kwargs.query ?? '').trim();
    if (!query) throw new ArgumentError(`${displayName} search requires a non-empty query.`);
    try {
        const limit = parseLimit(kwargs.limit);
        const requestedFilters = resolveSearchFilters(kwargs, filters);
        await openSearchResults(page, query, resolvedSite);
        let harvest = await collectSearchHarvest(page, query, limit, requestedFilters, resolvedSite);
        if (needsFreshTab(harvest, limit)) {
            await replaceCollapsedTab(page, resolvedSite);
            await openSearchResults(page, query, resolvedSite);
            harvest = await collectSearchHarvest(page, query, limit, requestedFilters, resolvedSite);
            if (needsFreshTab(harvest, limit)) {
                throw new CommandExecutionError(
                    `${displayName} search masonry remained collapsed after one fresh-tab recovery.`,
                    'Keep the browser automation window visible (not minimized or covered) and retry later.',
                );
            }
        }
        const rows = harvest.rows
            .filter((item) => item.title)
            .slice(0, limit);
        if (rows.length === 0) {
            throw new EmptyResultError(`${site} search`, 'No usable notes were rendered for this query.');
        }
        if (rows.length < limit && harvest.diag.stopReason !== 'target') {
            log.warn(`${displayName} search returned ${rows.length} of ${limit} requested results (stopped at ${harvest.diag.stopReason}).`);
        }
        return rows
            .map((item, i) => ({
                rank: i + 1,
                ...item,
                published_at: noteIdToDate(item.url),
            }));
    }
    catch (err) {
        if (err instanceof CliError)
            throw err;
        throw pageReadError(err, `${displayName} search failed.`, 'Check the active search page and browser connection.');
    }
}

function assertNoNoteOnlySearchFlags(kwargs) {
    const optionSources = kwargs?.__opencliOptionSources && typeof kwargs.__opencliOptionSources === 'object'
        ? kwargs.__opencliOptionSources
        : null;
    const incompatible = [];
    for (const { arg, defaultValue } of SEARCH_FILTERS) {
        const value = kwargs?.[arg];
        const explicitCli = optionSources?.[arg] === 'cli';
        const nonDefaultValue = value !== undefined && value !== defaultValue;
        if (explicitCli || nonDefaultValue) {
            incompatible.push(`--${arg}`);
        }
    }
    if (incompatible.length > 0) {
        throw new ArgumentError(
            `${incompatible.join(', ')} cannot be used with --type user (these filters apply only to note search).`,
            'Remove the note-only filter flags or omit --type user to search notes.',
        );
    }
}

export const command = cli({
    site: 'xiaohongshu',
    name: 'search',
    access: 'read',
    description: '搜索小红书笔记（--type user 时搜索用户）',
    domain: 'www.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'query', required: true, positional: true, help: 'Search keyword' },
        { name: 'type', type: 'string', default: 'notes', choices: ['notes', 'user'], help: 'notes (default) searches notes; user searches accounts and returns user_id/nickname/red_id/avatar/desc/fans/notes_count/url rows' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of results' },
        { name: 'sort', type: 'string', default: 'comprehensive', choices: ['comprehensive', 'latest', 'most-liked', 'most-commented', 'most-collected'], help: 'Sort order' },
        { name: 'note-type', type: 'string', default: 'all', choices: ['all', 'video', 'image'], help: 'Note type' },
        { name: 'publish-time', type: 'string', default: 'anytime', choices: ['anytime', 'day', 'week', 'half-year'], help: 'Publish time range' },
        { name: 'scope', type: 'string', default: 'all', choices: ['all', 'seen', 'unseen', 'following'], help: 'Search scope' },
        { name: 'location', type: 'string', default: 'all', choices: ['all', 'same-city', 'nearby'], help: 'Location distance' },
    ],
    // Union of the note-row and user-row shapes: one command emits two row
    // types (--type notes | user), and table output would otherwise drop
    // every user-only key. Shared keys (rank/title/url) appear once.
    columns: ['rank', 'title', 'author', 'likes', 'collects', 'comments', 'published_at', 'url', 'author_url',
        ...XHS_USER_SEARCH_COLUMNS.filter((c) => !['rank', 'title', 'url'].includes(c))],
    func: async (page, kwargs) => {
        const searchType = kwargs.type ?? 'notes';
        if (searchType === 'user') {
            assertNoNoteOnlySearchFlags(kwargs);
            const query = String(kwargs.query ?? '').trim();
            if (!query) {
                throw new ArgumentError('Xiaohongshu search requires a non-empty query.');
            }
            const limit = parseLimit(kwargs.limit);
            return await searchXhsUsers(page, query, limit, XHS_SEARCH_SITE.webHost);
        }
        if (searchType !== 'notes') {
            throw new ArgumentError(`--type must be one of: notes, user, got ${JSON.stringify(searchType)}`);
        }
        return runSearch(page, kwargs, XHS_SEARCH_SITE);
    },
});
export const __test__ = {
    WAIT_FOR_CONTENT_JS,
    buildInSiteSearchJs,
    buildAwaitDirectSearchJs,
    buildDirectSearchUrl,
    harvestOptionsForLimit,
    stripXhsAuthorDateSuffix,
};
