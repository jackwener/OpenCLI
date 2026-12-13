/**
 * Xiaohongshu Creator Analytics — account-level metrics overview.
 *
 * Uses the creator.xiaohongshu.com internal API (cookie auth).
 * Returns 7-day and 30-day aggregate stats: views, likes, collects,
 * comments, shares, new followers, and daily trend data.
 *
 * Requires: logged into creator.xiaohongshu.com in Chrome.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
cli({
    site: 'xiaohongshu',
    name: 'creator-stats',
    access: 'read',
    description: '小红书创作者数据总览 (观看/点赞/收藏/评论/分享/涨粉，含每日趋势)',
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
        // Navigate to creator center for cookie context
        await page.goto('https://creator.xiaohongshu.com/new/home');
        const data = await page.evaluate(`
      async () => {
        try {
          const resp = await fetch('/api/galaxy/creator/data/note_detail_new', {
            credentials: 'include',
          });
          if (!resp.ok) return { error: 'HTTP ' + resp.status, status: resp.status };
          return await resp.json();
        } catch (e) {
          return { error: e.message };
        }
      }
    `);
        if (data?.status === 401) {
            throw new AuthRequiredError('creator.xiaohongshu.com');
        }
        if (data?.error || !data?.data || typeof data.data !== 'object' || Array.isArray(data.data)) {
            throw new CommandExecutionError(
                data?.error ? `Creator stats request failed: ${data.error}` : 'Unexpected creator stats response',
                'Check the creator dashboard in the connected browser and retry.',
            );
        }
        // The creator API currently exposes period buckets as set_seven /
        // set_thirty while older fixtures used seven / thirty.
        const stats = data.data[`set_${period}`] ?? data.data[period];
        if (stats == null) {
            throw new EmptyResultError('xiaohongshu creator-stats', `No data for period "${period}". Available: ${Object.keys(data.data).join(', ')}`);
        }
        const formatTrend = (list) => {
            if (!Array.isArray(list) || !list.length || list.some(d => d?.count == null)) return null;
            return list.map(d => d.count).join(' → ');
        };
        const rows = [
            { metric: '观看数 (views)', total: stats.view_count ?? null, trend: formatTrend(stats.view_list) },
            { metric: '平均观看时长 (avg view time ms)', total: stats.view_time_avg ?? null, trend: formatTrend(stats.view_time_list) },
            { metric: '主页访问 (home views)', total: stats.home_view_count ?? null, trend: formatTrend(stats.home_view_list) },
            { metric: '点赞数 (likes)', total: stats.like_count ?? null, trend: formatTrend(stats.like_list) },
            { metric: '收藏数 (collects)', total: stats.collect_count ?? null, trend: formatTrend(stats.collect_list) },
            { metric: '评论数 (comments)', total: stats.comment_count ?? null, trend: formatTrend(stats.comment_list) },
            { metric: '弹幕数 (danmaku)', total: stats.danmaku_count ?? null, trend: null },
            { metric: '分享数 (shares)', total: stats.share_count ?? null, trend: formatTrend(stats.share_list) },
            { metric: '涨粉数 (new followers)', total: stats.rise_fans_count ?? null, trend: formatTrend(stats.rise_fans_list) },
        ];
        if (rows.every(row => row.total === null && row.trend === null)) {
            throw new CommandExecutionError(`Unrecognized creator stats for period "${period}"`, 'Check that the dashboard shows metrics for the selected period.');
        }
        return rows;
    },
});
