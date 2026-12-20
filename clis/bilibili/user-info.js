/**
 * Bilibili user-info — one user's public card: name / sign / fans / following /
 * level / avatar, for enriching discovery candidates.
 *
 * Two cookie APIs:
 *   /x/space/wbi/acc/info?mid=   (Wbi-signed) → name, sign, level, face, official, vip
 *   /x/relation/stat?vmid=       (plain)      → follower, following
 *
 * The relation call is separate because acc/info does not carry counts.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, BrowserConnectError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { apiGet, fetchJson, httpsUrl, isAuthLikeBilibiliError, parseCountText, resolveUid } from './utils.js';
import { parseSpaceMidUrl } from './relation.js';

export const BILIBILI_USER_INFO_COLUMNS = ['mid', 'name', 'sign', 'fans', 'following', 'level', 'avatar', 'official', 'vip', 'url'];

/** Combine acc/info and relation/stat payload data into the documented row. */
export function mapBilibiliUserInfo(mid, info, stat) {
    if (!info || typeof info !== 'object' || Array.isArray(info)) {
        throw new CommandExecutionError('Bilibili acc/info returned malformed data');
    }
    const expectedMid = String(mid);
    if (info.mid != null && String(info.mid) !== expectedMid) {
        throw new CommandExecutionError(`Bilibili acc/info returned mismatched mid: expected ${expectedMid}, got ${info.mid}`);
    }
    const resolvedMid = String(info.mid ?? expectedMid);
    const matchedStat = stat && typeof stat === 'object' && !Array.isArray(stat) && (stat.mid == null || String(stat.mid) === resolvedMid)
        ? stat
        : null;
    const official = info.official && typeof info.official === 'object' ? info.official : {};
    const vip = info.vip && typeof info.vip === 'object' ? info.vip : {};
    return {
        mid: resolvedMid,
        name: typeof info.name === 'string' ? info.name : '',
        sign: typeof info.sign === 'string' ? info.sign : '',
        fans: parseCountText(matchedStat?.follower, null),
        following: parseCountText(matchedStat?.following, null),
        level: parseCountText(info.level, null),
        avatar: httpsUrl(info.face) || null,
        official: typeof official.title === 'string' && official.title ? official.title : null,
        vip: parseCountText(vip.status, null) === 1,
        url: `https://space.bilibili.com/${resolvedMid}`,
    };
}

function normalizeMidInput(raw) {
    const text = String(raw ?? '').trim();
    if (!text) {
        throw new ArgumentError('bilibili user-info requires a mid, space URL, or username', 'Example: opencli bilibili user-info 946974');
    }
    const spaceMid = parseSpaceMidUrl(text);
    if (spaceMid) return spaceMid;
    if (/^https?:\/\//i.test(text) || /^space\.bilibili\.com(?:\/|$)/i.test(text)) {
        throw new ArgumentError(
            `Unsupported URL for bilibili user-info: ${text}`,
            'Pass a numeric mid, a https://space.bilibili.com/<mid> URL, or a username.',
        );
    }
    return text;
}

cli({
    site: 'bilibili',
    name: 'user-info',
    access: 'read',
    description: 'Bilibili 用户信息（昵称 / 签名 / 粉丝 / 关注 / 等级 / 头像）',
    domain: 'www.bilibili.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'mid', positional: true, required: true, help: '用户 mid、space.bilibili.com/<mid> 链接，或用户名（按搜索首个结果解析）' },
    ],
    columns: BILIBILI_USER_INFO_COLUMNS,
    func: async (page, kwargs) => {
        if (!page) throw new CommandExecutionError('Browser session required for bilibili user-info');
        const mid = await resolveUid(page, normalizeMidInput(kwargs.mid));
        const infoPayload = await apiGet(page, '/x/space/wbi/acc/info', { params: { mid }, signed: true });
        if (!infoPayload || typeof infoPayload !== 'object' || Array.isArray(infoPayload) || !Object.hasOwn(infoPayload, 'code')) {
            throw new CommandExecutionError('Bilibili acc/info API returned a malformed payload');
        }
        if (infoPayload.code !== 0) {
            const message = infoPayload.message ?? 'unknown error';
            if (infoPayload.code === -404) {
                throw new EmptyResultError('bilibili user-info', `User ${mid} was not found (${message}).`);
            }
            if (infoPayload.code === -352) {
                throw new CommandExecutionError(
                    `Bilibili acc/info rejected the request: ${message} (${infoPayload.code})`,
                    'Bilibili risk control (-352); retry from a logged-in browser session.',
                );
            }
            if (isAuthLikeBilibiliError(infoPayload.code, message)) {
                throw new AuthRequiredError(
                    'bilibili.com',
                    `Bilibili acc/info requires login or permission: ${message} (${infoPayload.code})`,
                    'Run: opencli bilibili login',
                );
            }
            throw new CommandExecutionError(`Bilibili acc/info API failed: ${message} (${infoPayload.code})`);
        }
        let statPayload = null;
        try {
            statPayload = await fetchJson(page, `https://api.bilibili.com/x/relation/stat?vmid=${encodeURIComponent(mid)}`);
        } catch (error) {
            if (error instanceof AuthRequiredError || error instanceof BrowserConnectError) {
                throw error;
            }
            // Secondary /x/relation/stat can return an HTML risk-control page (e.g. HTTP 412)
            // causing res.json() to throw; degrade counts to null instead of failing the card.
            statPayload = null;
        }
        if (statPayload && typeof statPayload === 'object' && !Array.isArray(statPayload) && Object.hasOwn(statPayload, 'code') && statPayload.code !== 0) {
            const statMessage = statPayload.message ?? 'unknown error';
            if (isAuthLikeBilibiliError(statPayload.code, statMessage)) {
                throw new AuthRequiredError(
                    'bilibili.com',
                    `Bilibili relation/stat requires login or permission: ${statMessage} (${statPayload.code})`,
                    'Run: opencli bilibili login',
                );
            }
        }
        const stat = statPayload && typeof statPayload === 'object' && !Array.isArray(statPayload) && statPayload.code === 0
            ? statPayload.data
            : null;
        return [mapBilibiliUserInfo(mid, infoPayload.data, stat)];
    },
});

export const __test__ = { mapBilibiliUserInfo, normalizeMidInput };
