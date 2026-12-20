/**
 * Xiaohongshu Creator Analytics — account-level metrics overview.
 *
 * The creator center serves the current overview from the signed
 * `/api/galaxy/v2/creator/datacenter/account/base` endpoint. A direct
 * fetch() gets 406, so this command captures the page's own signed request
 * through the shared Creator Center observer and reads its 7-day / 30-day
 * blocks.
 *
 * Requires: logged into creator.xiaohongshu.com in Chrome.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { withCreatorCapture } from './creator-capture.js';
const ACCOUNT_BASE_PATH = '/api/galaxy/v2/creator/datacenter/account/base';
const ACCOUNT_BASE_ROUTE = '/new/home';
const CAPTURE_POLL_ATTEMPTS = 20;
const CAPTURE_POLL_INTERVAL_S = 0.5;
function formatTrend(list, preferDouble = false) {
    if (!Array.isArray(list) || !list.length)
        return null;
    const values = list.map((point) => (preferDouble ? (point?.count_with_double ?? point?.count) : (point?.count ?? point?.count_with_double)));
    if (values.some((value) => value == null))
        return null;
    return values.join(' → ');
}
function parseAccountBaseCapture(capture) {
    if (!capture || typeof capture !== 'object') {
        throw new CommandExecutionError('xiaohongshu creator-stats: malformed signed account capture');
    }
    if (capture.status === 401) throw new AuthRequiredError('creator.xiaohongshu.com');
    if (capture.ok !== true) {
        throw new CommandExecutionError(`xiaohongshu creator-stats: signed account API returned HTTP ${capture.status ?? 'non-2xx'}`);
    }
    if (typeof capture.body !== 'string') {
        throw new CommandExecutionError('xiaohongshu creator-stats: signed account API returned a non-text body');
    }
    let parsed;
    try {
        parsed = JSON.parse(capture.body);
    }
    catch {
        throw new CommandExecutionError('xiaohongshu creator-stats: signed account API returned invalid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new CommandExecutionError('xiaohongshu creator-stats: signed account API returned a malformed payload');
    }
    const apiCode = typeof parsed.code === 'number' ? parsed.code : null;
    const apiMsg = typeof parsed.msg === 'string' ? parsed.msg.trim() : '';
    if (apiCode === -100 || apiCode === 401) {
        throw new AuthRequiredError(
            'creator.xiaohongshu.com',
            apiMsg
                ? `Xiaohongshu Creator Center rejected the session (${apiMsg}); sign in to creator.xiaohongshu.com and retry.`
                : undefined,
        );
    }
    if (parsed.success === false || (apiCode !== null && apiCode !== 0)) {
        const detail = apiMsg && apiCode !== null
            ? `(code ${apiCode}): ${apiMsg}`
            : apiMsg
                ? apiMsg
                : apiCode !== null
                    ? `code ${apiCode}`
                    : 'success=false';
        throw new CommandExecutionError(
            `xiaohongshu creator-stats: signed account API error ${detail}`,
            'Reload creator.xiaohongshu.com/new/home in Chrome and retry.',
        );
    }
    const data = parsed.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new CommandExecutionError('xiaohongshu creator-stats: unexpected creator stats response');
    }
    return data;
}
async function captureAccountBase(page) {
    return withCreatorCapture(page, [ACCOUNT_BASE_PATH], null, async read => {
        for (let i = 0; i < CAPTURE_POLL_ATTEMPTS; i++) {
            await page.wait(CAPTURE_POLL_INTERVAL_S);
            const map = await read();
            const capture = map?.[ACCOUNT_BASE_PATH]
                ?? Object.entries(map ?? {}).find(([key]) => key.startsWith(ACCOUNT_BASE_PATH + '?'))?.[1];
            if (capture) return parseAccountBaseCapture(capture);
        }
        return null;
    }, { route: ACCOUNT_BASE_ROUTE });
}
cli({
    site: 'xiaohongshu',
    name: 'creator-stats',
    access: 'read',
    description: '小红书创作者数据总览 (观看/曝光/完播/互动/涨粉，含每日趋势)',
    domain: 'creator.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        {
            name: 'period',
            type: 'string',
            default: 'seven',
            help: 'Stats period: seven or thirty',
            choices: ['seven', 'thirty'],
        },
    ],
    columns: ['metric', 'total', 'trend'],
    func: async (page, kwargs) => {
        const period = kwargs.period || 'seven';
        const data = await captureAccountBase(page);
        if (!data) {
            throw new CommandExecutionError('xiaohongshu creator-stats: failed to capture the signed account overview response. Are you logged into creator.xiaohongshu.com?');
        }
        // The creator API exposes period buckets as seven / thirty while some
        // older payloads used set_seven / set_thirty.
        const stats = data[`set_${period}`] ?? data[period];
        if (stats == null) {
            throw new EmptyResultError('xiaohongshu creator-stats', `No data for period "${period}". Available: ${Object.keys(data).join(', ')}`);
        }
        if (typeof stats !== 'object' || Array.isArray(stats)) {
            throw new CommandExecutionError(`Unrecognized creator stats for period "${period}"`, 'Check that the dashboard shows metrics for the selected period.');
        }
        const rows = [
            { metric: '观看数 (views)', total: stats.view_count ?? null, trend: formatTrend(stats.view_list) },
            { metric: '曝光数 (impressions)', total: stats.impl_count ?? null, trend: formatTrend(stats.impl_count_list) },
            { metric: '封面点击率 (%)', total: stats.cover_click_rate ?? null, trend: formatTrend(stats.cover_click_rate_list, true) },
            { metric: '平均观看时长 (秒)', total: stats.avg_view_time ?? null, trend: formatTrend(stats.avg_view_time_list, true) },
            { metric: '视频完播率 (%)', total: stats.video_full_view_rate ?? null, trend: formatTrend(stats.video_full_view_rate_list, true) },
            { metric: '主页访客 (home views)', total: stats.home_view_count ?? null, trend: formatTrend(stats.home_view_list) },
            { metric: '点赞数 (likes)', total: stats.like_count ?? null, trend: formatTrend(stats.like_list) },
            { metric: '收藏数 (collects)', total: stats.collect_count ?? null, trend: formatTrend(stats.collect_list) },
            { metric: '评论数 (comments)', total: stats.comment_count ?? null, trend: formatTrend(stats.comment_list) },
            { metric: '分享数 (shares)', total: stats.share_count ?? null, trend: formatTrend(stats.share_list) },
            { metric: '弹幕数 (danmaku)', total: stats.danmaku_count ?? null, trend: formatTrend(stats.danmaku_list) },
            { metric: '涨粉数 (new followers)', total: stats.rise_fans_count ?? null, trend: formatTrend(stats.rise_fans_list) },
            { metric: '净涨粉 (net followers)', total: stats.net_rise_fans_count ?? null, trend: formatTrend(stats.net_rise_fans_count_list) },
            { metric: '取消关注 (lost followers)', total: stats.loss_fans_count ?? null, trend: formatTrend(stats.loss_fans_count_list) },
            { metric: '发布笔记数 (published notes)', total: stats.publish_note_num ?? null, trend: formatTrend(stats.publish_note_num_list) },
        ];
        if (rows.every(row => row.total === null && (row.trend === null || row.trend === undefined))) {
            throw new CommandExecutionError(`Unrecognized creator stats for period "${period}"`, 'Check that the dashboard shows metrics for the selected period.');
        }
        return rows;
    },
});
