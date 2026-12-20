/**
 * Xiaohongshu user-info — profile card metadata for one user.
 *
 * The profile page (/user/profile/<id>) server-renders the user store, so the
 * data is read straight from `__INITIAL_STATE__.user.userPageData` (the same
 * store `xiaohongshu user` reads notes from). No signed API call is needed.
 *
 *   basicInfo     → nickname, redId, desc, images/imageb (avatar), ipLocation
 *   interactions  → [{type:'follows'}, {type:'fans'}, {type:'interaction'}]
 *   extraInfo     → fstatus: 'none' | 'follows' | 'fans' | 'both'
 *
 * notes_count is not exposed by the web profile page and is emitted as null.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, CliError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { pageReadError } from '../_shared/browser-errors.js';
import { assertExpectedPageUrl, normalizeXhsAvatar, parseXhsCount, PINIA_ACCESS_JS, requireXhsUserId, xhsProfileUrl } from './pinia-helpers.js';
import { unwrapEvaluateResult } from './shared.js';

const HYDRATION_RETRIES = 8;
const HYDRATION_WAIT_SECONDS = 1.5;
const PENDING_FETCH_STATUSES = new Set(['pending', 'loading', 'fetching']);
const FAILED_FETCH_STATUSES = new Set(['rejected', 'error', 'fail', 'failed']);
const AUTH_ERROR_CODES = new Set([-100, 401]);
const SECURITY_BLOCK_CODES = new Set([300015, 300017, 429, 461]);
const NOT_FOUND_MESSAGE_RE = /用户不存在|账号已注销|账户已注销|查无此人|user not found|account.*deleted/i;

/**
 * Snapshot the profile store. Reads both the Pinia store (preferred; always
 * the live reactive object) and the SSR `__INITIAL_STATE__` fallback.
 */
export const USER_INFO_SNAPSHOT_JS = `
  (() => {
    ${PINIA_ACCESS_JS}
    const store = __xhsStore('user');
    const state = (window.__INITIAL_STATE__ && window.__INITIAL_STATE__.user) || null;
    const pick = (obj, key) => {
      if (!obj) return undefined;
      const value = obj[key];
      return value && typeof value === 'object' && '_value' in value ? value._value : value;
    };
    const pageData = __xhsClone(store ? store.userPageData : pick(state, 'userPageData')) || null;
    const fetching = __xhsClone(store ? store.userFetchingStatus : pick(state, 'userFetchingStatus'));
    const pathName = (typeof location !== 'undefined' && location.pathname) || '';
    const href = (typeof location !== 'undefined' && location.href) || '';
    const onLoginPage = pathName === '/login' || pathName.indexOf('/login/') === 0;
    const bodyText = (document.body && (document.body.innerText || document.body.textContent)) || '';
    const securityBlock = pathName === '/website-login/captcha' || pathName.indexOf('/website-login/captcha/') === 0
      || pathName === '/website-login/error' || pathName.indexOf('/website-login/error/') === 0
      || /error_code=(?:300015|300017|300031)(?:&|$)/.test(href)
      || /请求太频繁|访问频次异常|安全限制|浏览器运行环境异常/.test(bodyText);
    return {
      storePresent: Boolean(store || state),
      pageData,
      fetchingStatus: typeof fetching === 'string' ? fetching : null,
      loginWall: __xhsLoggedOut() || onLoginPage,
      securityBlock,
      pathName,
      href,
    };
  })()
`;

function isPlainObject(value) {
    return value != null && typeof value === 'object' && !Array.isArray(value);
}

export function isUserFetchingPending(status) {
    return typeof status === 'string' && PENDING_FETCH_STATUSES.has(status.trim().toLowerCase());
}

function isUserFetchingFailed(status) {
    return typeof status === 'string' && FAILED_FETCH_STATUSES.has(status.trim().toLowerCase());
}

function parseResultFailure(result) {
    if (!isPlainObject(result)) {
        return { failed: false, numericCode: null, rawCodeText: '', message: '' };
    }
    const rawCode = result.code;
    const rawCodeText = rawCode !== undefined && rawCode !== null ? String(rawCode).trim() : '';
    const numericCode = rawCodeText !== '' ? Number(rawCodeText) : null;
    const hasNonZeroCode = rawCodeText !== '' && (numericCode === null || !Number.isFinite(numericCode) || numericCode !== 0);
    const failed = hasNonZeroCode || result.success === false;
    const message = String(result.message ?? result.msg ?? '').trim();
    return {
        failed,
        numericCode: numericCode !== null && Number.isFinite(numericCode) ? numericCode : null,
        rawCodeText,
        message,
    };
}

export function hasUserPageData(snapshot) {
    return isPlainObject(snapshot?.pageData) && isPlainObject(snapshot.pageData.basicInfo)
        && Object.keys(snapshot.pageData.basicInfo).length > 0;
}

function interactionCount(pageData, type) {
    const list = Array.isArray(pageData?.interactions) ? pageData.interactions : [];
    const hit = list.find((item) => item && item.type === type);
    return hit ? parseXhsCount(hit.count ?? hit.i18nCount) : null;
}

/**
 * Map a profile snapshot into the documented row. Every documented key is
 * present; unavailable values are `null`.
 */
export function mapXhsUserInfo(pageData, userId, webHost = 'www.xiaohongshu.com') {
    if (!isPlainObject(pageData) || !isPlainObject(pageData.basicInfo)) {
        throw new CommandExecutionError('Malformed Xiaohongshu user snapshot: basicInfo was not found');
    }
    const basic = pageData.basicInfo;
    const fstatus = typeof pageData.extraInfo?.fstatus === 'string' ? pageData.extraInfo.fstatus : null;
    const desc = typeof basic.desc === 'string' ? basic.desc.trim() : '';
    return {
        user_id: userId,
        nickname: typeof basic.nickname === 'string' ? basic.nickname : '',
        red_id: typeof basic.redId === 'string' && basic.redId ? basic.redId : (typeof basic.red_id === 'string' && basic.red_id ? basic.red_id : null),
        desc: desc || null,
        fans: interactionCount(pageData, 'fans'),
        follows: interactionCount(pageData, 'follows'),
        likes_collects: interactionCount(pageData, 'interaction'),
        notes_count: null,
        following: fstatus === null ? null : (fstatus === 'follows' || fstatus === 'both'),
        follow_status: fstatus,
        ip_location: typeof basic.ipLocation === 'string' && basic.ipLocation ? basic.ipLocation : null,
        avatar: normalizeXhsAvatar(basic.imageb || basic.images || basic.image),
        url: xhsProfileUrl(userId, webHost),
    };
}

export async function readXhsUserInfoSnapshot(page, maxRetries = HYDRATION_RETRIES, waitSeconds = HYDRATION_WAIT_SECONDS) {
    let snapshot = unwrapEvaluateResult(await page.evaluate(USER_INFO_SNAPSHOT_JS));
    for (let i = 0; i < maxRetries; i += 1) {
        if (!isPlainObject(snapshot)) {
            break;
        }
        if (snapshot.loginWall === true || snapshot.securityBlock === true) {
            break;
        }
        if (!isUserFetchingPending(snapshot.fetchingStatus)) {
            const resultInfo = parseResultFailure(snapshot.pageData?.result);
            if (hasUserPageData(snapshot) || isUserFetchingFailed(snapshot.fetchingStatus) || resultInfo.failed) {
                break;
            }
        }
        await page.wait({ time: waitSeconds });
        snapshot = unwrapEvaluateResult(await page.evaluate(USER_INFO_SNAPSHOT_JS));
    }
    if (!isPlainObject(snapshot)) {
        throw new CommandExecutionError('Malformed Xiaohongshu user snapshot');
    }
    return snapshot;
}

export async function fetchXhsUserInfo(page, userId, webHost = 'www.xiaohongshu.com') {
    try {
        await page.goto(xhsProfileUrl(userId, webHost));
        const snapshot = await readXhsUserInfoSnapshot(page);
        const parsedHref = assertExpectedPageUrl(snapshot.href, webHost, 'xiaohongshu/user-info', 'profile host');
        if (snapshot.loginWall === true || /^\/login(?:\/|$)/i.test(parsedHref.pathname)) {
            throw new AuthRequiredError(webHost, 'Xiaohongshu profile requires login (page redirected to /login or session expired); re-login and retry.');
        }
        if (snapshot.securityBlock === true || /^\/website-login\/(?:captcha|error)(?:\/|$)/i.test(parsedHref.pathname)) {
            throw new CliError(
                'SECURITY_BLOCK',
                'Xiaohongshu profile request was blocked by request-frequency or security controls.',
                'Wait before retrying or use a different logged-in browser session.',
            );
        }
        const matchedHrefProfile = parsedHref.pathname.match(/^\/user\/profile\/([a-zA-Z0-9]{8,32})\/?$/);
        const snapshotPath = typeof snapshot.pathName === 'string' && snapshot.pathName ? snapshot.pathName : parsedHref.pathname;
        const matchedSnapshotProfile = snapshotPath.match(/^\/user\/profile\/([a-zA-Z0-9]{8,32})\/?$/);
        if (matchedHrefProfile?.[1] !== userId || matchedSnapshotProfile?.[1] !== userId) {
            const actual = matchedHrefProfile?.[1] !== userId ? parsedHref.pathname : snapshotPath;
            throw new CommandExecutionError(`xiaohongshu/user-info: expected profile ${userId}, got ${actual || '<empty>'}`);
        }
        if (isUserFetchingPending(snapshot.fetchingStatus)) {
            throw new TimeoutError(
                'xiaohongshu user-info',
                HYDRATION_RETRIES * HYDRATION_WAIT_SECONDS,
                `Profile data for user ${userId} was still loading (${snapshot.fetchingStatus}); retry to avoid reading stale profile data.`,
            );
        }
        const resultInfo = parseResultFailure(snapshot.pageData?.result);
        if (resultInfo.numericCode !== null && AUTH_ERROR_CODES.has(resultInfo.numericCode)) {
            throw new AuthRequiredError(
                webHost,
                `Xiaohongshu profile request requires login (code ${resultInfo.numericCode}${resultInfo.message ? `: ${resultInfo.message}` : ''}); re-login and retry.`,
            );
        }
        if (resultInfo.numericCode !== null && SECURITY_BLOCK_CODES.has(resultInfo.numericCode)) {
            throw new CliError(
                'SECURITY_BLOCK',
                `Xiaohongshu profile request was blocked by risk control (code ${resultInfo.numericCode}${resultInfo.message ? `: ${resultInfo.message}` : ''}).`,
                'Wait before retrying or use a different logged-in browser session.',
            );
        }
        if (resultInfo.failed) {
            if (!hasUserPageData(snapshot) && NOT_FOUND_MESSAGE_RE.test(resultInfo.message)) {
                throw new EmptyResultError('xiaohongshu user-info', `User ${userId} was not found or is unavailable (${resultInfo.message}).`);
            }
            const codeLabel = resultInfo.rawCodeText ? `code ${resultInfo.rawCodeText}` : 'request failed';
            throw new CommandExecutionError(
                `Xiaohongshu profile request failed (${codeLabel}${resultInfo.message ? `: ${resultInfo.message}` : ''}).`,
            );
        }
        if (!hasUserPageData(snapshot)) {
            if (isUserFetchingFailed(snapshot.fetchingStatus)) {
                throw new CommandExecutionError(`Xiaohongshu profile request failed (status: ${snapshot.fetchingStatus}).`);
            }
            if (snapshot.storePresent !== true) {
                throw new CommandExecutionError('Malformed Xiaohongshu user snapshot: user store was not found');
            }
            throw new EmptyResultError('xiaohongshu user-info', `No profile data was rendered for user ${userId} (account may be deleted or private).`);
        }
        return mapXhsUserInfo(snapshot.pageData, userId, webHost);
    }
    catch (err) {
        if (err instanceof CliError) {
            throw err;
        }
        throw pageReadError(err, 'Xiaohongshu user-info failed.', 'Check the active profile page and browser connection.');
    }
}

export const XHS_USER_INFO_COLUMNS = ['user_id', 'nickname', 'red_id', 'desc', 'fans', 'follows', 'likes_collects', 'notes_count', 'following', 'follow_status', 'ip_location', 'avatar', 'url'];

cli({
    site: 'xiaohongshu',
    name: 'user-info',
    access: 'read',
    description: '小红书用户信息（昵称 / 小红书号 / 简介 / 粉丝 / 关注 / 获赞与收藏 / 头像）',
    domain: 'www.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'user-id', type: 'string', required: true, positional: true, help: 'User ID (e.g. 5d8f88dc0000000001005d3a) or profile URL' },
    ],
    columns: XHS_USER_INFO_COLUMNS,
    func: async (page, kwargs) => {
        const userId = requireXhsUserId(kwargs['user-id'], 'xiaohongshu/user-info');
        return [await fetchXhsUserInfo(page, userId)];
    },
});

export const __test__ = { HYDRATION_RETRIES, HYDRATION_WAIT_SECONDS };
