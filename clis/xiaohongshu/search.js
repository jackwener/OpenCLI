/**
 * Xiaohongshu search — in-site navigation and DOM-based result extraction.
 * Read rendered notes first and fall back to the active AI search store if the feed collapses.
 * Xiaohongshu counts use named fields from the page's search responses when available.
 * Ref: https://github.com/jackwener/opencli/issues/10
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
import { PINIA_ACCESS_JS } from './pinia-helpers.js';
import { unwrapEvaluateResult } from './shared.js';
const CONTENT_WAIT_SECONDS = 20;
const XHS_SEARCH_SITE = {
    site: 'xiaohongshu',
    displayName: 'Xiaohongshu',
    webHost: 'www.xiaohongshu.com',
    applyFilters: true,
    includeLoginModal: false,
};
const EXPLORE_URL = `https://${XHS_SEARCH_SITE.webHost}/explore`;
const SEARCH_RESULT_URL = `https://${XHS_SEARCH_SITE.webHost}/search_result`;
const SEARCH_NAVIGATION_SECONDS = 10;
const SEARCH_RESPONSE_PATH = '/api/sns/web/v2/search/notes';
const SEARCH_FEED_PREFIX_LIMIT = 20;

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
        if (parsed.protocol !== 'https:' || (expectedHost && parsed.hostname.toLowerCase() !== expectedHost)) {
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
    for (const field of ['title', 'author', 'author_url']) {
        if (!prev[field] && row?.[field]) {
            prev[field] = row[field];
            changed = true;
        }
    }
    if (webHost === 'www.xiaohongshu.com') {
        for (const field of ['likes', 'collects', 'comments']) {
            if (!prev[field] && row?.[field]) {
                prev[field] = row[field];
                changed = true;
            }
        }
    } else if ((!prev.likes || prev.likes === '0') && row?.likes && row.likes !== '0') {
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

function normalizeSearchCount(value) {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
    }
    if (typeof value !== 'string') return '';
    const count = value.trim();
    return /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:(?:\.\d+)?(?:万|亿|[kKmMwW]))?$/.test(count) ? count : '';
}

function applySearchMetrics(rows, captures) {
    if (!Array.isArray(captures)) {
        throw new CommandExecutionError('Unexpected Xiaohongshu search response captures; expected an array.');
    }
    const byId = new Map();
    for (const response of captures) {
        if (response?.success !== true || response.code !== 0 || !Array.isArray(response.data?.items)) continue;
        for (const item of response.data.items) {
            if (item?.model_type !== 'note' || typeof item.id !== 'string' || !/^[0-9a-f]{24}$/i.test(item.id)) continue;
            const info = item.note_card?.interact_info;
            if (!info || typeof info !== 'object' || Array.isArray(info)) continue;
            const key = item.id.toLowerCase();
            const metrics = byId.get(key) || {};
            for (const [field, source] of [['likes', 'liked_count'], ['collects', 'collected_count'], ['comments', 'comment_count']]) {
                const count = normalizeSearchCount(info[source]);
                if (count !== '') metrics[field] = count;
            }
            byId.set(key, metrics);
        }
    }
    return rows.map((row) => {
        const metrics = byId.get(noteKeyFromUrl(row.url, XHS_SEARCH_SITE.webHost));
        return {
            ...row,
            likes: metrics?.likes ?? row.likes,
            collects: metrics?.collects ?? row.collects ?? '',
            comments: metrics?.comments ?? row.comments ?? '',
        };
    });
}

function extractSearchRows(webHost) {
    const namedCounts = webHost === 'www.xiaohongshu.com';
    const normalizeUrl = (href) => {
        if (!href)
            return '';
        try {
            const parsed = new URL(href, `https://${webHost}/`);
            if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== webHost.toLowerCase())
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
        // The generic .count on Xiaohongshu can display the selected sort metric.
        const likesEl = el.querySelector(namedCounts ? '.like-count' : '.count, .like-count, .like-wrapper .count');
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
        const rawLikes = cleanText(likesEl?.textContent || '');
        const zeroLikeLabel = /^(?:赞|like|likes)$/i.test(rawLikes);
        const likes = namedCounts
            ? (zeroLikeLabel ? '0' : normalizeSearchCount(rawLikes))
            : ((!rawLikes || zeroLikeLabel) ? '0' : rawLikes);
        const rawCollects = namedCounts
            ? cleanText(el.querySelector('[id="note-page-collect-board-guide"] .count')?.textContent || '')
            : '';
        results.push({
            title,
            author,
            likes,
            ...(namedCounts ? {
                collects: rawCollects === '收藏' ? '0' : normalizeSearchCount(rawCollects),
                comments: '',
            } : {}),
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
        return parsed.protocol === 'https:' &&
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
    if (!noteUrlInfo(row.url, webHost).key) {
        throw new CommandExecutionError(`Unexpected Xiaohongshu search harvest row ${index + 1} URL; expected a trusted note URL.`);
    }
    if (!isTrustedAuthorUrl(row.author_url, webHost)) {
        throw new CommandExecutionError(`Unexpected Xiaohongshu search harvest row ${index + 1} author URL; expected a trusted profile URL.`);
    }
    return row;
}
function requireHarvestPayload(payload, webHost) {
    const result = unwrapEvaluateResult(payload);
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

function resolveSearchFilters(kwargs) {
    return SEARCH_FILTERS.map((definition) => {
        const value = kwargs[definition.arg] ?? definition.defaultValue;
        const option = typeof value === 'string' ? definition.options[value] : undefined;
        if (!option) {
            throw new ArgumentError(
                `--${definition.arg} must be one of: ${Object.keys(definition.options).join(', ')}, got ${JSON.stringify(value)}`,
            );
        }
        return {
            group: definition.group,
            option,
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
function buildSearchEntryHelpersJs({ includeLoginModal = false } = {}) {
    return `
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
          const keyword = new URLSearchParams(location.search).get('keyword');
          // The AI route percent-encodes the keyword twice, so one decode is still encoded.
          let decodedKeyword = keyword;
          try { decodedKeyword = keyword === null ? null : decodeURIComponent(keyword); } catch { decodedKeyword = keyword; }
          const resultPath = location.pathname === '/search_result' || location.pathname === '/search_result_ai';
          if (resultPath && (keyword === query || decodedKeyword === query) &&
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

function searchFeedEntryId(entry) {
    const id = entry?.id;
    return typeof id === 'string' && /^[0-9a-f]{24}$/i.test(id) ? id.toLowerCase() : null;
}

const FILTER_CONTROLS_JS = `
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
        const panels = () => visibleMatches(document, '.search-layout__top > .filter > .filter-panel, .filter.ai-chat-filter > .filter-panel');
        const triggers = () => visibleMatches(document, '.search-layout__top > .filter, .filter.ai-chat-filter');

        const findOption = (panel, request) => {
          const groups = visibleMatches(panel, '.filters').filter((group) => {
            const label = Array.from(group.children).find((child) => child.tagName === 'SPAN');
            return text(label) === request.group;
          });
          if (groups.length !== 1) {
            return { status: 'layout', detail: groups.length ? 'ambiguous_group' : 'group_not_found' };
          }
          const options = visibleMatches(groups[0], '.tag-container > .tags')
            .filter((option) => text(option) === request.option);
          if (options.length !== 1) {
            return { status: 'layout', detail: options.length ? 'ambiguous_option' : 'option_not_found' };
          }
          return { status: 'ok', option: options[0] };
        };
        const isActive = (option) => option.classList.contains('active');
`;

function buildApplySearchFiltersJs(requestedFilters, clickedIndex = -1, clickTarget = null) {
    return `
      (async () => {
        const requestedFilters = ${JSON.stringify(requestedFilters)};
        const clickedIndex = ${clickedIndex};
        const clickTarget = ${JSON.stringify(clickTarget)};
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        ${FILTER_CONTROLS_JS}
        const authBlocked = () => /登录后查看搜索结果/.test(document.body?.innerText || '') ||
          visible(document.querySelector('#login-btn'));
        const blocked = () => {
          const bodyText = document.body?.innerText || document.body?.textContent || '';
          if (window.location.pathname.startsWith('/website-login/captcha') ||
              /请求太频繁|访问频次异常|安全限制|Requests too frequent|Scan with logged-in/i.test(bodyText))
            return { status: 'security_block', detail: window.location.pathname };
          if (authBlocked()) return { status: 'auth', detail: 'login_wall' };
          return null;
        };
        const locationBlocked = () => /请开启浏览器地理位置权限/.test(document.body?.innerText || '');
        if (clickTarget) {
          const wall = blocked();
          if (wall) return wall;
          const visiblePanels = panels();
          if (visiblePanels.length !== 1) return { status: 'layout', detail: 'filter_panel_changed' };
          const found = findOption(visiblePanels[0], requestedFilters[clickTarget.index]);
          const hit = document.elementFromPoint(clickTarget.x, clickTarget.y);
          if (found.status !== 'ok' || !hit || !found.option.contains(hit) || isActive(found.option)) {
            return { status: 'layout', detail: 'hit_target_changed' };
          }
          ${PINIA_ACCESS_JS}
          const feeds = __xhsStore('search')?.feeds;
          const feedId = ${searchFeedEntryId.toString()};
          const previousFeedIds = Array.isArray(feeds)
            ? feeds.slice(0, ${SEARCH_FEED_PREFIX_LIMIT}).map(feedId)
            : null;
          return { status: 'ok', previousFeedIds };
        }
        const openPanel = async (deadline = Date.now() + 1600) => {
          const clicked = new WeakSet();
          while (Date.now() < deadline) {
            const wall = blocked();
            if (wall) return wall;
            const currentPanels = panels();
            if (currentPanels.length === 1) return { status: 'ok', panel: currentPanels[0] };
            if (currentPanels.length > 1) return { status: 'layout', detail: 'ambiguous_filter_panel' };
            const currentTriggers = triggers();
            if (currentTriggers.length > 1) return { status: 'layout', detail: 'ambiguous_filter_trigger' };
            if (currentTriggers.length === 1 && !clicked.has(currentTriggers[0])) {
              clicked.add(currentTriggers[0]);
              currentTriggers[0].click();
            }
            await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
          }
          return { status: 'layout', detail: 'filter_panel_not_found' };
        };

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

        for (const [index, request] of requestedFilters.entries()) {
          const opened = await openPanel();
          if (opened.status !== 'ok') return opened;
          let found = findOption(opened.panel, request);
          if (found.status !== 'ok') {
            if (request.capability === 'location') return { status: 'location', detail: found.detail };
            if (request.capability === 'account') return { status: 'capability', detail: found.detail };
            return found;
          }
          if (isActive(found.option) && index !== clickedIndex) {
            continue;
          }
          if (index < clickedIndex) return { status: 'inactive', detail: request.group + '/' + request.option };
          if (index !== clickedIndex) {
            const rect = found.option.getBoundingClientRect();
            const x = Math.round(rect.left + rect.width / 2);
            const y = Math.round(rect.top + rect.height / 2);
            const hit = document.elementFromPoint(x, y);
            if (!hit || !found.option.contains(hit)) return { status: 'layout', detail: 'hit_target_mismatch' };
            return { status: 'click', index, x, y };
          }

          const clickedAt = Date.now();
          const activationDeadline = clickedAt + 2500;
          let becameActive = false;
          while (Date.now() < activationDeadline) {
            const wall = blocked();
            if (wall) return wall;
            if (locationBlocked()) return { status: 'location', detail: 'geolocation_denied' };
            // Selecting a chip may close the panel and replace its trigger.
            // Reacquire the rendered controls before checking the selection.
            const reopened = await openPanel(activationDeadline);
            if (reopened.status !== 'ok') return reopened;
            found = findOption(reopened.panel, request);
            if (found.status === 'ok' && isActive(found.option)) {
              becameActive = true;
              break;
            }
            await sleep(100);
          }
          if (!becameActive) {
            if (request.capability === 'location') return { status: 'location', detail: 'chip_not_active' };
            if (request.capability === 'account') return { status: 'capability', detail: 'chip_not_active' };
            return { status: 'inactive', detail: request.group + '/' + request.option };
          }

          let stableSamples = 0;
          let previousSnapshot = '';
          while (Date.now() - clickedAt < ${FILTER_SETTLE_SECONDS * 1000}) {
            const wall = blocked();
            if (wall) return wall;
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
            return { status: 'timeout', detail: request.group + '/' + request.option };
          }
          const finalPanel = await openPanel();
          if (finalPanel.status !== 'ok') return finalPanel;
          const finalFound = findOption(finalPanel.panel, request);
          if (!finalFound || finalFound.status !== 'ok' || !isActive(finalFound.option)) {
            return { status: 'inactive', detail: request.group + '/' + request.option };
          }
        }
        // A later remount must not silently reset a filter applied earlier.
        const finalPanel = await openPanel();
        if (finalPanel.status !== 'ok') return finalPanel;
        for (const request of requestedFilters) {
          const found = findOption(finalPanel.panel, request);
          if (found.status !== 'ok') return found;
          if (!isActive(found.option)) return { status: 'inactive', detail: request.group + '/' + request.option };
        }
        return { status: 'ok' };
      })()
    `;
}

function requireFilterApplication(payload) {
    const result = unwrapEvaluateResult(payload);
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.status !== 'string') {
        throw new CommandExecutionError('Unexpected Xiaohongshu search filter result shape.');
    }
    if (result.status === 'ok') {
        return;
    }
    const detail = typeof result.detail === 'string' ? result.detail : 'unknown';
    if (result.status === 'auth') {
        throw new AuthRequiredError('www.xiaohongshu.com', 'Xiaohongshu search filters require a logged-in browser session');
    }
    if (result.status === 'security_block') {
        throw new CliError('SECURITY_BLOCK', 'Xiaohongshu search was blocked by request-frequency or security controls.', 'Wait before retrying.');
    }
    if (result.status === 'timeout') {
        throw new TimeoutError(`xiaohongshu search filter ${detail}`, FILTER_SETTLE_SECONDS);
    }
    if (result.status === 'location') {
        throw new CommandExecutionError(`Xiaohongshu location filter was not applied (${detail}); enable browser geolocation permission.`);
    }
    if (result.status === 'capability') {
        throw new CommandExecutionError(`Xiaohongshu account-scoped filter was unavailable (${detail}); verify login and account access.`);
    }
    if (result.status === 'inactive') {
        throw new CommandExecutionError(`Xiaohongshu search filter chip did not become active (${detail}).`);
    }
    throw new CommandExecutionError(`Xiaohongshu search filter layout did not match the expected visible panel (${detail}).`);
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
/**
 * Build the search-result extraction IIFE. The web host is baked into the
 * `normalizeUrl` fallback so relative `/explore/...` hrefs resolve to a full
 * URL on the calling site. Exported so the rednote adapter can call it with
 * `www.rednote.com` without duplicating the selector logic.
 */
export function buildSearchExtractJs(webHost) {
    return `
      (() => {
        const stripXhsAuthorDateSuffix = ${stripXhsAuthorDateSuffix.toString()};
        const normalizeSearchCount = ${normalizeSearchCount.toString()};
        const extractSearchRows = ${extractSearchRows.toString()};
        return extractSearchRows(${JSON.stringify(webHost)});
      })()
    `;
}

// Continue the current filtered search even when the page cannot lay out its cards.
const RECOVER_AI_SEARCH_JS = `
      async (query, webHost, targetCount, deadline, rows, recoveryFilters, previousFeedIds) => {
        ${buildSearchEntryHelpersJs()}
        ${PINIA_ACCESS_JS}
        const keyword = new URLSearchParams(location.search).get('keyword');
        if (location.pathname !== '/search_result_ai' ||
            (keyword !== query && keyword !== encodeURIComponent(query))) return;

        const store = __xhsStore('search');
        const namedCounts = webHost === 'www.xiaohongshu.com';
        const clean = value => typeof value === 'string' ? value.trim() : '';
        const isId = value => typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value);
        const filtersStillActive = () => {
          ${FILTER_CONTROLS_JS}
          const visiblePanels = panels();
          return visiblePanels.length === 1 && recoveryFilters.every(request => {
            const found = findOption(visiblePanels[0], request);
            return found.status === 'ok' && isActive(found.option);
          });
        };
        // Tie recovery to the already rendered result order. A pre-click
        // feed with the same keyword is not evidence for the new selection.
        const renderedIds = Array.from(rows.keys());
        const feedId = ${searchFeedEntryId.toString()};
        const matchesRendered = entries => {
          const currentIds = Array.from(new Set(extractSearchRows(webHost)
            .map(row => noteUrlInfo(row.url, webHost).key)
            .filter(Boolean)));
          return currentIds.length >= 2 &&
            currentIds.every((id, index) => id === feedId(entries[index])) &&
            renderedIds.every((id, index) => id === feedId(entries[index]));
        };
        const sameAsPrevious = entries => previousFeedIds === null ||
          (previousFeedIds.length > 0 && previousFeedIds.slice(0, entries.length)
            .every((id, index) => id === feedId(entries[index])));
        let verifiedPrefix = null;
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

          if (namedCounts) {
            if (!matchesRendered(entries) || (recoveryFilters.length > 0 && !filtersStillActive())) return;
            if (previousFeedIds !== undefined && sameAsPrevious(entries)) return;
            if (verifiedPrefix && !verifiedPrefix.every((id, index) => id === feedId(entries[index]))) return;
            verifiedPrefix = entries.map(feedId);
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
            const info = noteCard.interactInfo;
            mergeHarvestedRow(rows, {
              title,
              author: clean(user?.nickname) || clean(user?.nickName),
              likes: namedCounts ? normalizeSearchCount(info?.likedCount) : (clean(info?.likedCount) || '0'),
              ...(namedCounts ? {
                collects: normalizeSearchCount(info?.collectedCount),
                comments: normalizeSearchCount(info?.commentCount),
              } : {}),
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
        const recoveryFilters = ${JSON.stringify(options.recoveryFilters ?? [])};
        const previousFeedIds = ${JSON.stringify(options.previousFeedIds)};
        const noteUrlInfo = ${noteUrlInfo.toString()};
        const mergeHarvestedRow = ${mergeHarvestedRow.toString()};
        const stripXhsAuthorDateSuffix = ${stripXhsAuthorDateSuffix.toString()};
        const normalizeSearchCount = ${normalizeSearchCount.toString()};
        const extractSearchRows = ${extractSearchRows.toString()};
        const usableRowCount = ${usableRowCount.toString()};
        const shouldStopScrolling = ${shouldStopScrolling.toString()};
        const isCollapsedRender = ${isCollapsedRender.toString()};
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
          const recovered = await recoverAiSearch(query, webHost, targetCount, startedAt + budgetMs, acc, recoveryFilters, previousFeedIds);
          if (recovered) stopReason = recovered;
          securityBlock = recovered === 'security_block';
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

async function applySearchFilters(page, requestedFilters) {
    let clickedIndex = -1;
    let previousFeedIds;
    while (true) {
        const result = unwrapEvaluateResult(await page.evaluate(buildApplySearchFiltersJs(requestedFilters, clickedIndex)));
        if (result?.status !== 'click') {
            requireFilterApplication(result);
            return previousFeedIds;
        }
        if (!Number.isInteger(result.index) || result.index <= clickedIndex || result.index >= requestedFilters.length ||
            !Number.isFinite(result.x) || !Number.isFinite(result.y)) {
            throw new CommandExecutionError('Unexpected Xiaohongshu search filter click target.');
        }
        if (typeof page.nativeClick !== 'function') {
            throw new CommandExecutionError('Xiaohongshu search filters require a trusted native click.');
        }
        await page.nativeClick(result.x, result.y, async () => {
            const checked = unwrapEvaluateResult(await page.evaluate(
                buildApplySearchFiltersJs(requestedFilters, clickedIndex, result),
            ));
            requireFilterApplication(checked);
            previousFeedIds = checked.previousFeedIds ?? null;
        });
        clickedIndex = result.index;
    }
}

async function collectSearchHarvest(page, query, limit, requestedFilters, siteConfig, captureInstalled) {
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
    const previousFeedIds = requestedFilters.length > 0 ? await applySearchFilters(page, requestedFilters) : undefined;
    const nonDefault = requestedFilters.some((request, index) => {
        const filter = SEARCH_FILTERS[index];
        return request.option !== filter.options[filter.defaultValue];
    });
    const harvestOptions = {
        ...harvestOptionsForLimit(limit),
        query,
        recoveryFilters: requestedFilters,
        // A preselected non-default option cannot prove that a cached feed
        // belongs to the current filter. Use the existing fresh-tab fallback.
        previousFeedIds: nonDefault ? (previousFeedIds ?? null) : previousFeedIds,
    };
    const harvest = requireHarvestPayload(await page.evaluate(buildScrollHarvestJs(webHost, limit, harvestOptions)), webHost);
    if (harvest.diag.stopReason === 'auth') {
        throw new AuthRequiredError(webHost, `${displayName} search results are blocked behind a login wall`);
    }
    if (harvest.diag.securityBlock) {
        throw new CliError('SECURITY_BLOCK', `${displayName} search was blocked by request-frequency or security controls.`, 'Wait before retrying or use a different logged-in browser session.');
    }
    if (webHost === XHS_SEARCH_SITE.webHost) {
        let captures = [];
        if (captureInstalled) {
            try {
                const result = await page.getInterceptedRequests();
                if (Array.isArray(result)) captures = result;
            } catch {
                log.warn('Could not read captured Xiaohongshu counts. Returning available page counts.');
            }
        }
        harvest.rows = applySearchMetrics(harvest.rows, captures);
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

async function prepareSearchCapture(page, webHost) {
    if (webHost !== XHS_SEARCH_SITE.webHost) return false;
    try {
        await page.installInterceptor(SEARCH_RESPONSE_PATH);
        // Drain previous captures before submitting any new query.
        await page.getInterceptedRequests();
        return true;
    } catch {
        log.warn('Could not start Xiaohongshu count capture. Returning available page counts.');
        return false;
    }
}

/**
 * Open the result page for `query`. The homepage search control is primary:
 * full-page loads of the result URL were redirected to captcha after repeated
 * use (#2562, #1224), while SPA searches from the homepage kept working.
 * Only when no homepage control could be driven (a `layout` status, returned
 * before anything is submitted) does this load the result URL directly, and
 * that landing is held to the same route, keyword, and wall checks.
 */
async function openSearchResults(page, query, siteConfig = XHS_SEARCH_SITE) {
    const { displayName, webHost, includeLoginModal } = siteConfig;
    const exploreUrl = webHost === XHS_SEARCH_SITE.webHost ? EXPLORE_URL : `https://${webHost}/explore`;
    const entryOpts = { includeLoginModal };
    await page.goto(exploreUrl);
    const captureInstalled = await prepareSearchCapture(page, webHost);
    const result = requireSearchEntry(await page.evaluate(buildInSiteSearchJs(query, entryOpts)), 'in-site search', siteConfig);
    if (result.status === 'ok') return captureInstalled;
    if (result.status !== 'layout') {
        throw new CommandExecutionError(`${displayName} in-site search failed: ${result.detail || 'unknown'}`);
    }
    const layoutDetail = result.detail;
    await page.goto(buildDirectSearchUrl(query, webHost));
    const landing = requireSearchEntry(await page.evaluate(buildAwaitDirectSearchJs(query, entryOpts)), 'direct result page', siteConfig);
    if (landing.status === 'ok') {
        // The navigation's initial response may already have arrived.
        return prepareSearchCapture(page, webHost);
    }
    throw new CommandExecutionError(
        `${displayName} search failed: homepage search unavailable (${layoutDetail}) and the direct result page did not load (${landing.detail}).`,
    );
}

async function replaceCollapsedTab(page, url, siteConfig = XHS_SEARCH_SITE) {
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
    let freshPage;
    try {
        freshPage = await page.newTab(url);
        if (!freshPage) {
            throw new Error('newTab returned no page identity');
        }
        page.setActivePage(freshPage);
        await page.closeTab(previousPage);
    }
    catch (error) {
        const cleanupErrors = [];
        if (freshPage) {
            let restoredPrevious = false;
            try {
                await page.selectTab(previousPage);
                restoredPrevious = true;
            }
            catch (cleanupError) {
                cleanupErrors.push(cleanupError?.message ?? String(cleanupError));
            }
            if (restoredPrevious) {
                try {
                    await page.closeTab(freshPage);
                }
                catch (cleanupError) {
                    cleanupErrors.push(cleanupError?.message ?? String(cleanupError));
                }
            }
            else {
                // If the old target disappeared despite the original error,
                // keep the fresh preferred target bound for --keep-tab.
                page.setActivePage(freshPage);
            }
        }
        const cleanupContext = cleanupErrors.length > 0
            ? ` Cleanup also failed: ${cleanupErrors.join('; ')}.`
            : '';
        throw new CommandExecutionError(
            `Failed to replace collapsed ${displayName} search tab: ${error?.message ?? String(error)}.${cleanupContext}`,
        );
    }
}

export async function runSearch(page, kwargs, siteConfig = XHS_SEARCH_SITE) {
    const {
        site = 'xiaohongshu',
        displayName = 'Xiaohongshu',
        webHost = 'www.xiaohongshu.com',
        applyFilters = true,
        includeLoginModal = false,
    } = siteConfig;
    const resolvedSite = { site, displayName, webHost, applyFilters, includeLoginModal };
    const exploreUrl = webHost === XHS_SEARCH_SITE.webHost ? EXPLORE_URL : `https://${webHost}/explore`;
    try {
        const limit = parseLimit(kwargs.limit);
        const requestedFilters = applyFilters ? resolveSearchFilters(kwargs) : [];
        let captureInstalled = await openSearchResults(page, kwargs.query, resolvedSite);
        let harvest = await collectSearchHarvest(page, kwargs.query, limit, requestedFilters, resolvedSite, captureInstalled);
        if (needsFreshTab(harvest, limit)) {
            await replaceCollapsedTab(page, exploreUrl, resolvedSite);
            captureInstalled = await openSearchResults(page, kwargs.query, resolvedSite);
            harvest = await collectSearchHarvest(page, kwargs.query, limit, requestedFilters, resolvedSite, captureInstalled);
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
        throw new CommandExecutionError(`${displayName} search failed: ${err?.message ?? String(err)}`);
    }
}

export const command = cli({
    site: 'xiaohongshu',
    name: 'search',
    access: 'read',
    description: '搜索小红书笔记',
    domain: 'www.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'query', required: true, positional: true, help: 'Search keyword' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of results' },
        { name: 'sort', type: 'string', default: 'comprehensive', choices: ['comprehensive', 'latest', 'most-liked', 'most-commented', 'most-collected'], help: 'Sort order' },
        { name: 'note-type', type: 'string', default: 'all', choices: ['all', 'video', 'image'], help: 'Note type' },
        { name: 'publish-time', type: 'string', default: 'anytime', choices: ['anytime', 'day', 'week', 'half-year'], help: 'Publish time range' },
        { name: 'scope', type: 'string', default: 'all', choices: ['all', 'seen', 'unseen', 'following'], help: 'Search scope' },
        { name: 'location', type: 'string', default: 'all', choices: ['all', 'same-city', 'nearby'], help: 'Location distance' },
    ],
    columns: ['rank', 'title', 'author', 'likes', 'collects', 'comments', 'published_at', 'url'],
    func: async (page, kwargs) => runSearch(page, kwargs, XHS_SEARCH_SITE),
});
export const __test__ = {
    WAIT_FOR_CONTENT_JS,
    buildInSiteSearchJs,
    buildAwaitDirectSearchJs,
    buildDirectSearchUrl,
    harvestOptionsForLimit,
    stripXhsAuthorDateSuffix,
    normalizeSearchCount,
    applySearchMetrics,
};
