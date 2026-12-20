import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './creator-stats.js';

const ACCOUNT_BASE_PATH = '/api/galaxy/v2/creator/datacenter/account/base';

function captureOf(payload, { status = 200, ok = true } = {}) {
    return {
        status,
        ok,
        body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    };
}

function pageWithCapture(capture) {
    const map = capture === undefined ? {} : { [ACCOUNT_BASE_PATH]: capture };
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockImplementation((script) => {
            const source = String(script);
            if (source.includes('function observeCreator')) return 'ready';
            if (source.includes('__opencliCreatorCapture.records')) return map;
            return undefined;
        }),
    };
}

function periodStats(viewCount) {
    return {
        view_count: viewCount,
        view_list: [{ count: 1 }, { count: 2 }],
        impl_count: 900,
        impl_count_list: [{ count: 40 }, { count: 50 }],
        cover_click_rate: 17.0,
        cover_click_rate_list: [{ count: 16, count_with_double: 17.2 }],
        avg_view_time: 39.8,
        avg_view_time_list: [{ count: 38, count_with_double: 39.8 }],
        video_full_view_rate: 8.2,
        video_full_view_rate_list: [{ count: 8, count_with_double: 8.2 }],
        home_view_count: 3,
        home_view_list: [{ count: 3 }],
        like_count: 5,
        like_list: [{ count: 5 }],
        collect_count: 6,
        collect_list: [{ count: 6 }],
        comment_count: 7,
        comment_list: [{ count: 7 }],
        danmaku_count: 0,
        share_count: 8,
        share_list: [{ count: 8 }],
        rise_fans_count: 2,
        rise_fans_list: [{ count: 2 }],
        net_rise_fans_count: 1,
        net_rise_fans_count_list: [{ count: 1 }],
        loss_fans_count: 1,
        loss_fans_count_list: [{ count: 1 }],
        publish_note_num: 4,
        publish_note_num_list: [{ count: 4 }],
    };
}

describe('xiaohongshu creator-stats', () => {
    it.each([
        ['seven', 'seven', 70],
        ['thirty', 'thirty', 300],
    ])('maps %s to the current %s response bucket', async (period, bucket, views) => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        const page = pageWithCapture(captureOf({ data: { [bucket]: periodStats(views) } }));

        const rows = await command.func(page, { period });

        expect(page.goto).toHaveBeenCalledWith('https://creator.xiaohongshu.com/statistics');
        expect(rows[0]).toEqual({
            metric: '观看数 (views)',
            total: views,
            trend: '1 → 2',
        });
        expect(rows[2]).toEqual({
            metric: '封面点击率 (%)',
            total: 17,
            trend: '17.2',
        });
    });

    it('keeps real zeros distinct from missing metrics and prefers set_ buckets', async () => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        const rows = await command.func(pageWithCapture(captureOf({
            data: { set_seven: { view_count: 0 }, seven: periodStats(99) },
        })), { period: 'seven' });
        expect(rows[0].total).toBe(0);
        expect(rows[1].total).toBeNull();
    });

    it.each([
        { data: { set_seven: {} } },
        { data: { set_seven: 'invalid' } },
        { error: 'HTTP 500' },
        'not json',
    ])('rejects malformed or failed responses with a typed error', async (payload) => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        await expect(command.func(pageWithCapture(captureOf(payload)), { period: 'seven' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it('reports a 401 capture as auth required', async () => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        await expect(command.func(pageWithCapture(captureOf({}, { status: 401, ok: false })), { period: 'seven' }))
            .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    });

    it('reports a failed signed request with a typed error', async () => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        await expect(command.func(pageWithCapture(captureOf({}, { status: 500, ok: false })), { period: 'seven' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it('keeps compatibility with unprefixed response buckets', async () => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        const rows = await command.func(pageWithCapture(captureOf({ data: { seven: periodStats(70) } })), { period: 'seven' });
        expect(rows[0].total).toBe(70);
    });

    it('fails when the signed account response never arrives', async () => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        await expect(command.func(pageWithCapture(undefined), { period: 'seven' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it.each([
        { code: -100, success: false, msg: '无登录态' },
        { code: 401, success: false, msg: 'Unauthorized' },
    ])('classifies XHS auth error code $code as AUTH_REQUIRED', async (payload) => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        await expect(command.func(pageWithCapture(captureOf(payload)), { period: 'seven' }))
            .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    });

    it.each([
        [{ code: 300015, success: false, msg: '浏览器运行环境异常', data: { seven: periodStats(1) } }, /浏览器运行环境异常/],
        [{ success: false, msg: '服务暂不可用', data: { seven: periodStats(1) } }, /服务暂不可用/],
        [{ code: 500, data: { seven: periodStats(1) } }, /500/],
    ])('surfaces XHS API error fields (success=false / non-zero code) as COMMAND_EXEC', async (payload, expectedMessage) => {
        const command = getRegistry().get('xiaohongshu/creator-stats');
        await expect(command.func(pageWithCapture(captureOf(payload)), { period: 'seven' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringMatching(expectedMessage) });
    });
});
