import { cli, Strategy } from '@jackwener/opencli/registry';
import { pageReadError } from '../_shared/browser-errors.js';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { apiGet, resolveBvid, parsePageArg, readApiPositiveInteger, requireOkPayload, selectVideoPart } from './utils.js';

function cueTime(value) {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value);
    return NaN;
}

// Only the BV prefix is case-insensitive.
function canonicalBvid(id) {
    return String(id).replace(/^bv/i, 'BV');
}

cli({
    site: 'bilibili',
    name: 'subtitle',
    access: 'read',
    description: '获取 Bilibili 视频的字幕',
    domain: 'www.bilibili.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'bvid', required: true, positional: true, help: 'Bilibili 视频 BV ID（如 BV1xx411c7mD），或视频 URL / b23.tv 短链' },
        { name: 'lang', required: false, valueRequired: true, help: '字幕语言代码 (如 zh-CN, en-US, ai-zh)，默认取第一个' },
        { name: 'page', required: false, valueRequired: true, help: '分P 选集序号（从 1 开始）。多 P 视频取该集字幕；缺省取默认 P1' },
    ],
    columns: ['index', 'from', 'to', 'content', 'language', 'track_type'],
    func: async (page, kwargs) => {
        if (!page)
            throw new CommandExecutionError('Browser session required for bilibili subtitle');
        const selectedPage = parsePageArg(kwargs.page);
        const lang = typeof kwargs.lang === 'string' ? kwargs.lang.trim() : '';
        if (kwargs.lang != null && !lang) throw new ArgumentError('--lang requires a subtitle language code.');
        const bvid = canonicalBvid(await resolveBvid(kwargs.bvid));
        // 1. 通过 view API 拿 cid。
        //    以前的实现走 page.goto(/video/<bvid>) + window.__INITIAL_STATE__.videoData.cid，
        //    bangumi 绑定的 bvid（番剧/纪录片/电影/综艺）页面 state 不在 videoData 而在 epList，
        //    导致 SELECTOR 错。view API 接受任何 bvid（UGC + PGC 都通），且不依赖 DOM 结构。
        const hint = '请核对视频、分P 和登录状态后重试。';
        const view = await apiGet(page, '/x/web-interface/view', { params: { bvid } })
            .catch(error => { throw pageReadError(error, '获取视频信息失败', hint); });
        const video = requireOkPayload(view, 'video');
        if (video?.bvid != null && canonicalBvid(video.bvid) !== bvid) {
            throw new CommandExecutionError('视频详情返回的 BV 号与请求不匹配，请重试。');
        }
        const part = selectedPage != null
            ? selectVideoPart(video, selectedPage)
            : (Array.isArray(video?.pages) ? video.pages.find(p => String(p?.cid) === String(video.cid)) : undefined);
        const cid = selectedPage != null ? part.cid : video?.cid;
        readApiPositiveInteger(cid, 'subtitle cid');
        const payload = await apiGet(page, '/x/player/wbi/v2', { params: { bvid, cid }, signed: true })
            .catch(error => { throw pageReadError(error, '获取视频播放信息失败', hint); });
        const player = requireOkPayload(payload, 'player');
        if ((player?.bvid != null && canonicalBvid(player.bvid) !== bvid) ||
            (player?.cid != null && String(player.cid) !== String(cid))) {
            throw new CommandExecutionError('播放器返回的 BV 号或分P cid 与请求不匹配，请重试。');
        }
        const needLoginSubtitle = player?.need_login_subtitle === true;
        const subtitles = player?.subtitle?.subtitles;
        if (!Array.isArray(subtitles)) {
            throw new CommandExecutionError('获取到的字幕列表对象不符合数组格式');
        }
        if (subtitles.length === 0) {
            if (needLoginSubtitle) {
                throw new AuthRequiredError('bilibili.com', 'Bilibili subtitles are hidden behind login for this video. Please log in to bilibili.com in Chrome and retry.');
            }
            throw new EmptyResultError('bilibili subtitle', '此视频没有发现外挂或智能字幕。');
        }
        // 3. 选择目标字幕语言
        if (subtitles.some(track => typeof track?.lan !== 'string' || !track.lan.trim())) {
            throw new CommandExecutionError('字幕条目缺少有效语言代码', hint);
        }
        const target = lang ? subtitles.find(track => track.lan.toLowerCase() === lang.toLowerCase()) : subtitles[0];
        if (!target) throw new EmptyResultError('bilibili subtitle', '没有找到请求的字幕语言。省略 --lang 可读取首条字幕。');
        if (typeof target.subtitle_url !== 'string') throw new CommandExecutionError('字幕条目缺少 subtitle_url 字段', hint);
        const targetSubUrl = target.subtitle_url.trim();
        if (!targetSubUrl) {
            throw new AuthRequiredError('bilibili.com', '[风控拦截/未登录] 获取到的 subtitle_url 为空！请确保 CLI 已成功登录且风控未封锁此账号。');
        }
        const finalUrl = targetSubUrl.startsWith('//') ? 'https:' + targetSubUrl : targetSubUrl;
        if (!URL.canParse(finalUrl) || new URL(finalUrl).protocol !== 'https:') {
            throw new CommandExecutionError('字幕 URL 非法', hint);
        }
        // Only return cues or a bounded failure. Never echo a signed URL or an HTML error page.
        const items = await page.evaluate(`(async () => {
            const response = await fetch(${JSON.stringify(finalUrl)});
            if (!response.ok) return { error: true };
            const json = await response.json().catch(() => null);
            const data = Array.isArray(json) ? json : json?.body;
            return Array.isArray(data) ? { success: true, data } : { error: true };
        })()`).catch(error => { throw pageReadError(error, '字幕获取失败', hint); });
        if (items?.error) throw new CommandExecutionError('未能获取有效字幕文件', hint);
        if (!items || typeof items !== 'object' || items.success !== true) {
            throw new CommandExecutionError('字幕获取结果对象不符合预期格式');
        }
        const finalItems = items.data;
        if (!Array.isArray(finalItems)) {
            throw new CommandExecutionError('解析到的字幕列表对象不符合数组格式');
        }
        if (finalItems.length === 0) {
            throw new EmptyResultError('bilibili subtitle', '字幕文件中没有字幕片段。');
        }
        const language = String(target.lan || '');
        const aiType = target.ai_type;
        const trackType = /^ai-/i.test(language) || (typeof aiType === 'number' && aiType > 0)
            ? 'ai' : aiType === 0 ? 'cc' : null;
        // A valid CDN response can still contain another video's cues. Allow timing
        // drift and silent endings. The view duration can span multiple parts.
        const partDuration = cueTime(part?.duration);
        const duration = Number.isFinite(partDuration) && partDuration > 0 ? partDuration : cueTime(video?.duration);
        const drift = Math.max(10, duration * 0.05);
        // 5. 数据映射
        return finalItems.map((item, idx) => {
            const from = cueTime(item?.from);
            const to = cueTime(item?.to);
            if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from) {
                throw new CommandExecutionError('字幕片段缺少有效 from/to 时间戳');
            }
            if (Number.isFinite(duration) && duration > 0 && to > duration + drift) {
                throw new CommandExecutionError(`字幕结束时间 ${to}s 明显超出视频时长 ${duration}s，可能与当前分P不匹配，请重试。`);
            }
            if (typeof item.content !== 'string') throw new CommandExecutionError('字幕片段缺少有效文本', hint);
            return {
                index: idx + 1,
                from: from.toFixed(2) + 's',
                to: to.toFixed(2) + 's',
                content: item.content,
                language,
                track_type: trackType
            };
        });
    },
});
