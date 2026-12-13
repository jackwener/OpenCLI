import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
import { extractXhsUserNotes, normalizeXhsUserId } from './user-helpers.js';
/**
 * Host-agnostic IIFE that snapshots the user profile's Pinia store. Exported
 * so the rednote adapter can reuse it without copying the safeClone block.
 */
export const USER_SNAPSHOT_JS = `
    (() => {
      const safeClone = (value) => {
        try {
          return JSON.parse(JSON.stringify(value ?? null));
        } catch {
          return null;
        }
      };

      const userStore = window.__INITIAL_STATE__?.user;
      const hasUserStore = Boolean(userStore && typeof userStore === 'object');
      const rawNotes = hasUserStore ? (userStore.notes?._value || userStore.notes) : undefined;
      const rawPageData = hasUserStore ? (userStore.userPageData?._value || userStore.userPageData) : undefined;
      let hasMore = null;
      try {
        const piniaUser = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia?._s?.get?.('user');
        const rawQueries = (piniaUser?.noteQueries?._value || piniaUser?.noteQueries)
          || (hasUserStore ? (userStore.noteQueries?._value || userStore.noteQueries) : undefined);
        const firstQuery = Array.isArray(rawQueries) ? rawQueries[0] : null;
        if (typeof firstQuery?.hasMore === 'boolean') hasMore = firstQuery.hasMore;
      } catch {}
      // 登录墙检测：小红书 profile 页比 search 更吃登录态，会话失效/被风控降级时访问
      // /user/profile/<id> 会 302 到 /login（loggedIn=false）。用 indexOf 而非正则——
      // 本块是嵌在模板字符串里的 JS，正则 \\b 会被模板解析成退格符。
      const loggedInVal = hasUserStore ? (userStore.loggedIn?._value ?? userStore.loggedIn) : undefined;
      const pathName = (typeof location !== 'undefined' && location.pathname) ? location.pathname : '';
      const onLoginPage = pathName.indexOf('/login') === 0;
      const visibilityState = (typeof document !== 'undefined' && typeof document.visibilityState === 'string') ? document.visibilityState : '';
      return {
        noteGroups: safeClone(rawNotes || []),
        pageData: safeClone(rawPageData || {}),
        storePresent: hasUserStore,
        notesPresent: Array.isArray(rawNotes),
        pageDataPresent: Boolean(rawPageData && typeof rawPageData === 'object' && Object.keys(rawPageData).length > 0),
        loginWall: Boolean(onLoginPage || loggedInVal === false),
        hasMore,
        visibilityState,
      };
    })()
  `;
async function readUserSnapshot(page) {
    return await page.evaluate(USER_SNAPSHOT_JS);
}
export function assertReadableUserSnapshot(snapshot, displayName = 'Xiaohongshu') {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        throw new CommandExecutionError(`Malformed ${displayName} user snapshot`);
    }
    if (snapshot.storePresent !== true) {
        throw new CommandExecutionError(`Malformed ${displayName} user snapshot: user store was not found`);
    }
    if (snapshot.notesPresent !== true || !Array.isArray(snapshot.noteGroups)) {
        throw new CommandExecutionError(`Malformed ${displayName} user snapshot: notes array was not found`);
    }
}
/** 展平 noteGroups 后的真实笔记条数。小红书 user store 的 notes 是 [tab[], tab[], ...]
 *  形态（每个 tab 一个数组），首屏笔记在其中某个 tab 里；这里数所有 tab 里的笔记总数。 */
export function countFlatNotes(snapshot) {
    const groups = snapshot?.noteGroups;
    if (!Array.isArray(groups))
        return 0;
    let n = 0;
    for (const g of groups)
        n += Array.isArray(g) ? g.length : (g ? 1 : 0);
    return n;
}
/** 页面是否被登录墙挡（302 到 /login，或 user store loggedIn=false）。 */
export function isLoginWallSnapshot(snapshot) {
    return Boolean(snapshot && typeof snapshot === 'object' && snapshot.loginWall === true);
}
const XHS_USER_SITE = {
    site: 'xiaohongshu',
    displayName: 'Xiaohongshu',
    webHost: 'www.xiaohongshu.com',
    cookieRoot: 'xiaohongshu.com',
    emptyMessage: '该用户没有公开笔记（可能销号 / 私密 / 全部删除）。',
};
function throwLoginWallAuthRequired(siteConfig = XHS_USER_SITE) {
    throw new AuthRequiredError(
        siteConfig.cookieRoot,
        `${siteConfig.displayName} profile requires login (page redirected to /login or session expired); re-login to ${siteConfig.cookieRoot} and retry.`,
    );
}
/**
 * 读取 user 快照，带 hydration 等待 + 重试。修两个真实坑：
 *  1) 慢加载竞态：`__INITIAL_STATE__.user` 由 SSR/client bootstrap 异步注入，`page.goto` 后
 *     立刻 evaluate 会撞 hydration 窗口 → store/notes 尚未就绪。note.js / download.js 早用
 *     `page.wait` 规避，唯独 user.js 漏了 → 间歇性 "user store was not found"（2026-06-09 整批
 *     seed 全挂、2026-05-20 亦复现）。
 *  2) 笔记懒加载：`notes` 是 [tab[], ...] 形态，首屏笔记可能比 store 更晚填充。
 * 策略：先快读一次（页面已就绪则零额外延迟，保住快加载路径）；未拿到笔记**且非登录墙**就
 * `page.wait` 后重试至多 maxRetries 次。命中登录墙立即停（再等无用，交给 caller 抛 AUTH_REQUIRED）；
 * 真·空号（销号/私密/全删）走满重试后返回空快照，由下游 EmptyResultError 正确收尾。导出供测试。
 */
export async function readUserSnapshotHydrated(page, maxRetries = 8, waitSeconds = 2, checkBudget = () => {}) {
    checkBudget();
    let snapshot = await readUserSnapshot(page);
    for (let i = 0; i < maxRetries && !isLoginWallSnapshot(snapshot) && countFlatNotes(snapshot) === 0; i += 1) {
        checkBudget();
        await page.wait({ time: waitSeconds });
        checkBudget();
        snapshot = await readUserSnapshot(page);
    }
    return snapshot;
}

export async function runUser(page, kwargs, siteConfig = XHS_USER_SITE) {
    const {
        site = 'xiaohongshu',
        displayName = 'Xiaohongshu',
        webHost = 'www.xiaohongshu.com',
        emptyMessage = `No public notes found for this ${site} user.`,
    } = siteConfig;
    const commandLabel = `${site} user`;
    const userId = normalizeXhsUserId(String(kwargs.id));
    const limit = Number(kwargs.limit ?? 15);
    const timeout = Number(kwargs.timeout ?? 300);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new ArgumentError('--limit must be an integer from 1 to 1000');
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 1800) throw new ArgumentError('--timeout must be an integer from 1 to 1800 seconds');
    const deadline = Date.now() + timeout * 1000;
    const checkBudget = () => {
        if (Date.now() >= deadline) throw new TimeoutError(commandLabel, timeout, 'Profile loading exceeded the requested timeout.');
    };
    await page.goto(`https://${webHost}/user/profile/${userId}`);
    let snapshot = await readUserSnapshotHydrated(page, 8, 2, checkBudget);
    checkBudget();
    if (isLoginWallSnapshot(snapshot)) {
        // profile 页登录态失效 → 302 到 /login。绝不能误报成 "Malformed user store" /
        // EMPTY_RESULT —— 那会让下游把登录失效当解析失败 / 空号。抛 AUTH_REQUIRED。
        throwLoginWallAuthRequired(siteConfig);
    }
    assertReadableUserSnapshot(snapshot, displayName);
    const byId = new Map(extractXhsUserNotes(snapshot ?? {}, userId, webHost).map(row => [row.id, row]));
    // Bound browser work, not the validated result limit; partial stops emit a warning.
    const requestedScrolls = Math.ceil(limit / 10) + 3;
    const maxScrolls = Math.min(100, Math.max(6, requestedScrolls));
    let stagnantRounds = 0;
    let stopped = 'scroll limit';
    for (let i = 0; byId.size < limit && i < maxScrolls; i += 1) {
        if (deadline - Date.now() < 3500) { stopped = 'timeout budget'; break; }
        await page.autoScroll({ times: 1, delayMs: 1500 });
        if (Date.now() >= deadline) { stopped = 'timeout budget'; break; }
        await page.wait({ time: Math.min(2, (deadline - Date.now()) / 1000) });
        if (Date.now() >= deadline) { stopped = 'timeout budget'; break; }
        snapshot = await readUserSnapshot(page);
        if (isLoginWallSnapshot(snapshot)) throwLoginWallAuthRequired(siteConfig);
        assertReadableUserSnapshot(snapshot, displayName);
        const previousCount = byId.size;
        for (const row of extractXhsUserNotes(snapshot ?? {}, userId, webHost)) byId.set(row.id, row);
        stagnantRounds = byId.size > previousCount ? 0 : stagnantRounds + 1;
        if (stagnantRounds >= 3) { stopped = 'three scrolls without new notes'; break; }
    }
    const results = [...byId.values()];
    if (results.length < limit && results.length > 0) {
        const hasMoreHint = snapshot?.hasMore === true
            ? (snapshot?.visibilityState === 'hidden'
                ? ' (profile still has more notes, but pagination stalled while the browser window was hidden; keep the automation window visible or pass --window foreground)'
                : ' (profile still has more notes)')
            : '';
        log.warn(`Loaded ${results.length} of ${limit} requested user notes; stopped at ${stopped}${hasMoreHint}.`);
    }
    if (!results.length && stopped === 'timeout budget') {
        throw new TimeoutError(commandLabel, timeout, 'No notes were loaded within the requested timeout.');
    }
    if (results.length === 0) {
        throw new EmptyResultError(commandLabel, emptyMessage);
    }
    return results.slice(0, limit);
}

export const command = cli({
    site: 'xiaohongshu',
    name: 'user',
    access: 'read',
    description: 'Get public notes from a Xiaohongshu user profile',
    domain: 'www.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'id', type: 'string', required: true, positional: true, help: 'User id or profile URL' },
        { name: 'limit', type: 'int', default: 15, help: 'Number of notes to return (1-1000)' },
        { name: 'timeout', type: 'int', default: 300, help: 'Maximum loading time in seconds (1-1800)' },
    ],
    columns: ['id', 'title', 'type', 'likes', 'url'],
    func: async (page, kwargs) => runUser(page, kwargs, XHS_USER_SITE),
});
