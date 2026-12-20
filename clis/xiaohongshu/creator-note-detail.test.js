import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { fetchCreatorNoteDetailRows, appendAudienceRows, appendTrendRows, appendBaseRows, parseCreatorNoteDetailDomData, parseCreatorNoteDetailText } from './creator-note-detail.js';
describe('xiaohongshu creator-note-detail', () => {
    const id = '6954f5e3000000001f0079f9';
    const detail = 'https://creator.xiaohongshu.com/statistics/note-detail';
    it('keeps a metric in its declared section', () => {
        const metrics = [{ metric: '观看数', value: '100' }, { metric: '点赞数', value: '3' }];
        const rows = parseCreatorNoteDetailDomData({ sections: [{ title: '互动数据', metrics }] }, id);
        expect(rows.filter(row => row.section === '互动数据').map(row => row.metric)).toEqual(['点赞数']);
    });
    it.each([id, `${detail}?source=dashboard&noteId=${id}`])('uses only the note ID from %s', async input => {
        const page = {
            goto: vi.fn(), wait: vi.fn(),
            evaluate: async js => js.includes('function observeCreator') ? 'ready' : ({ sections: [{ title: '基础数据', metrics: [{ metric: '曝光数', value: '10' }] }] }),
        };
        const rows = await fetchCreatorNoteDetailRows(page, input);
        expect(rows[0]).toMatchObject({ metric: 'note_id', value: id });
        expect(page.goto).toHaveBeenCalledWith('https://creator.xiaohongshu.com/statistics');
    });
    it.each([
        `${detail}?noteId=${id}&noteId=${id}`, `${detail}?noteId=${id}%26extra`,
        `https://creator.xiaohongshu.com.example/statistics/note-detail?noteId=${id}`,
        `https://creator.xiaohongshu.com/other?noteId=${id}`, 'bad-id',
    ])('rejects malformed or unrelated input before navigation: %s', async input => {
        const page = { goto: vi.fn() };
        await expect(fetchCreatorNoteDetailRows(page, input)).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
    });
    it('does not install a hook or change the history on a login redirect', async () => {
        const dom = new JSDOM('', { url: 'https://creator.xiaohongshu.com/login', runScripts: 'outside-only' });
        const fetch = dom.window.fetch = vi.fn();
        const page = { goto: vi.fn(), wait: vi.fn(), evaluate: async js => dom.window.eval(js) };
        try {
            await expect(fetchCreatorNoteDetailRows(page, id)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
            expect(dom.window.location.pathname).toBe('/login');
            expect(dom.window.fetch).toBe(fetch);
        } finally { dom.window.close(); }
    });

    it('ignores a different note and restores hooks after a scoped XHR capture', async () => {
        const dom = new JSDOM('', { url: 'https://creator.xiaohongshu.com/statistics', runScripts: 'outside-only' });
        const { window } = dom;
        class FakeRequest extends window.EventTarget {
            open(_method, url) { this.responseURL = url; }
            send() {
                this.status = 200;
                this.responseText = this.responseURL.endsWith(id) ? '{"data":{"gender":[]}}' : 'unrelated';
                this.dispatchEvent(new window.Event('load'));
            }
        }
        window.XMLHttpRequest = FakeRequest;
        const open = FakeRequest.prototype.open;
        const fetch = window.fetch = vi.fn();
        window.addEventListener('popstate', () => {
            for (const value of ['bbbbbbbbbbbbbbbbbbbbbbbb', id]) {
                const xhr = new window.XMLHttpRequest();
                xhr.open('GET', '/api/galaxy/creator/datacenter/note/audience/source/detail?note_id=' + value);
                xhr.send();
            }
        });
        const captures = [];
        const page = { goto: vi.fn(), wait: vi.fn(), evaluate: async source => {
            if (source.includes('.shell-container')) return { sections: [{ title: '基础数据', metrics: [{ metric: '曝光数', value: '10' }] }] };
            const value = await window.eval(source);
            captures.push(JSON.stringify(value));
            return value;
        } };
        try {
            await expect(fetchCreatorNoteDetailRows(page, id)).resolves.toContainEqual(expect.objectContaining({ metric: '曝光数' }));
            expect(captures.join('')).toContain('gender');
            expect(captures.join('')).not.toContain('unrelated');
            expect(window.XMLHttpRequest).toBe(FakeRequest);
            expect(FakeRequest.prototype.open).toBe(open);
            expect(window.fetch).toBe(fetch);
        } finally { dom.window.close(); }
    });

    it('parses note detail page text into info and metric rows', () => {
        const bodyText = `笔记数据详情
示例内容复盘
#测试标签
#内容分析
2026-03-18 20:01
切换笔记
笔记诊断
核心数据
观看来源
观众画像
核心数据
基础数据
部分数据统计中，次日可查看
导出数据
曝光数
1733
粉丝占比 6.6%
实时
观看数
544
粉丝占比 7.2%
封面点击率
18.6%
粉丝 19.1%
平均观看时长
51.5秒
粉丝 55.8秒
涨粉数
3
按小时
按天
互动数据
数据实时更新
导出数据
点赞数
19
粉丝占比 60%
评论数
7
粉丝占比 33.3%
收藏数
10
粉丝占比 33.3%
分享数
6
粉丝占比 0%`;
        expect(parseCreatorNoteDetailText(bodyText, 'cccccccccccccccccccccccc')).toEqual([
            { section: '笔记信息', metric: 'note_id', value: 'cccccccccccccccccccccccc', extra: '' },
            { section: '笔记信息', metric: 'title', value: '示例内容复盘', extra: '' },
            { section: '笔记信息', metric: 'published_at', value: '2026-03-18 20:01', extra: '' },
            { section: '基础数据', metric: '曝光数', value: '1733', extra: '粉丝占比 6.6%' },
            { section: '基础数据', metric: '观看数', value: '544', extra: '粉丝占比 7.2%' },
            { section: '基础数据', metric: '封面点击率', value: '18.6%', extra: '粉丝 19.1%' },
            { section: '基础数据', metric: '平均观看时长', value: '51.5秒', extra: '粉丝 55.8秒' },
            { section: '基础数据', metric: '涨粉数', value: '3', extra: '' },
            { section: '互动数据', metric: '点赞数', value: '19', extra: '粉丝占比 60%' },
            { section: '互动数据', metric: '评论数', value: '7', extra: '粉丝占比 33.3%' },
            { section: '互动数据', metric: '收藏数', value: '10', extra: '粉丝占比 33.3%' },
            { section: '互动数据', metric: '分享数', value: '6', extra: '粉丝占比 0%' },
        ]);
    });
    it('parses structured note detail dom data into rows', () => {
        expect(parseCreatorNoteDetailDomData({
            title: '测试笔记一',
            infoText: '测试笔记一\n#测试标签\n2025-12-04 19:45\n切换笔记',
            sections: [
                {
                    title: '基础数据',
                    metrics: [
                        { metric: '曝光数', value: '898204', extra: '粉丝占比 0.5%' },
                        { metric: '观看数', value: '148284', extra: '粉丝占比 0.6%' },
                        { metric: '封面点击率', value: '17.1%', extra: '粉丝 19.1%' },
                        { metric: '平均观看时长', value: '30.1秒', extra: '粉丝 17.7秒' },
                        { metric: '涨粉数', value: '101', extra: '' },
                    ],
                },
                {
                    title: '互动数据',
                    metrics: [
                        { metric: '点赞数', value: '2280', extra: '粉丝占比 3.6%' },
                        { metric: '评论数', value: '319', extra: '粉丝占比 9.4%' },
                        { metric: '收藏数', value: '466', extra: '粉丝占比 9.4%' },
                        { metric: '分享数', value: '33', extra: '粉丝占比 17.7%' },
                    ],
                },
            ],
        }, 'bbbbbbbbbbbbbbbbbbbbbbbb')).toEqual([
            { section: '笔记信息', metric: 'note_id', value: 'bbbbbbbbbbbbbbbbbbbbbbbb', extra: '' },
            { section: '笔记信息', metric: 'title', value: '测试笔记一', extra: '' },
            { section: '笔记信息', metric: 'published_at', value: '2025-12-04 19:45', extra: '' },
            { section: '基础数据', metric: '曝光数', value: '898204', extra: '粉丝占比 0.5%' },
            { section: '基础数据', metric: '观看数', value: '148284', extra: '粉丝占比 0.6%' },
            { section: '基础数据', metric: '封面点击率', value: '17.1%', extra: '粉丝 19.1%' },
            { section: '基础数据', metric: '平均观看时长', value: '30.1秒', extra: '粉丝 17.7秒' },
            { section: '基础数据', metric: '涨粉数', value: '101', extra: '' },
            { section: '互动数据', metric: '点赞数', value: '2280', extra: '粉丝占比 3.6%' },
            { section: '互动数据', metric: '评论数', value: '319', extra: '粉丝占比 9.4%' },
            { section: '互动数据', metric: '收藏数', value: '466', extra: '粉丝占比 9.4%' },
            { section: '互动数据', metric: '分享数', value: '33', extra: '粉丝占比 17.7%' },
        ]);
    });
    it('appends audience source and portrait rows from API payloads', () => {
        const rows = appendAudienceRows([], {
            audienceSource: {
                source: [
                    {
                        title: '首页推荐',
                        value_with_double: 89.9,
                        info: {
                            imp_count: 1469,
                            view_count: 276,
                            interaction_count: 15,
                        },
                    },
                ],
            },
            audienceSourceDetail: {
                gender: [
                    { title: '男性', value: 82 },
                    { title: '女性', value: 18 },
                ],
                age: [
                    { title: '25-34', value: 55 },
                ],
                city: [
                    { title: '上海', value: 8 },
                ],
                interest: [
                    { title: '二次元', value: 13 },
                ],
            },
        });
        expect(rows).toEqual([
            { section: '观看来源', metric: '首页推荐', value: '89.9%', extra: '曝光 1469 · 观看 276 · 互动 15' },
            { section: '观众画像', metric: '性别/男性', value: '82%', extra: '' },
            { section: '观众画像', metric: '性别/女性', value: '18%', extra: '' },
            { section: '观众画像', metric: '年龄/25-34', value: '55%', extra: '' },
            { section: '观众画像', metric: '城市/上海', value: '8%', extra: '' },
            { section: '观众画像', metric: '兴趣/二次元', value: '13%', extra: '' },
        ]);
    });
    it('appends trend summary rows from hour/day series payloads', () => {
        const rows = appendTrendRows([], {
            audienceTrend: {
                no_data: true,
                no_data_tip_msg: '数据统计中，请稍后查看',
            },
            noteBase: {
                hour: {
                    view_list: [
                        { date: new Date('2026-03-18T21:00:00+08:00').getTime(), count: 54 },
                        { date: new Date('2026-03-18T22:00:00+08:00').getTime(), count: 51 },
                    ],
                    like_list: [
                        { date: new Date('2026-03-18T21:00:00+08:00').getTime(), count: 2 },
                    ],
                },
                day: {
                    view_list: [
                        { date: new Date('2026-03-18T00:00:00+08:00').getTime(), count: 307 },
                    ],
                },
            },
        });
        expect(rows).toEqual([
            { section: '趋势说明', metric: '观众趋势', value: '暂不可用', extra: '数据统计中，请稍后查看' },
            { section: '趋势数据', metric: '按小时/观看数', value: '2 points', extra: '03-18 21:00=54 | 03-18 22:00=51' },
            { section: '趋势数据', metric: '按小时/点赞数', value: '1 points', extra: '03-18 21:00=2' },
            { section: '趋势数据', metric: '按天/观看数', value: '1 points', extra: '2026-03-18=307' },
        ]);
    });
    it('appends completion metrics and note info from the signed noteBase payload', () => {
        const rows = appendBaseRows([
            { section: '笔记信息', metric: 'note_id', value: 'old', extra: '' },
        ], {
            noteBase: {
                full_view_rate: 8.2,
                full_view_rate_with_fans: 9.5,
                exit_view2s_rate: 27.1,
                exit_view2s_rate_with_fans: 30.2,
                finish5s_rate: 57.6,
                play60s_count: 41163,
                interaction_rate: 3.1,
                note_info: { id, cover_url: 'https://sns-img.example/cover.jpg', type: 'video' },
            },
        });
        expect(rows).toContainEqual({ section: '基础数据', metric: '完播率', value: '8.2%', extra: '粉丝 9.5%' });
        expect(rows).toContainEqual({ section: '基础数据', metric: '2秒退出率', value: '27.1%', extra: '粉丝 30.2%' });
        expect(rows).toContainEqual({ section: '基础数据', metric: '5秒留存率', value: '57.6%', extra: '' });
        expect(rows).toContainEqual({ section: '基础数据', metric: '播放60秒人数', value: '41163', extra: '' });
        expect(rows).toContainEqual({ section: '基础数据', metric: '互动率', value: '3.1%', extra: '' });
        expect(rows).toContainEqual({ section: '笔记信息', metric: 'note_id', value: id, extra: '' });
        expect(rows).toContainEqual({ section: '笔记信息', metric: 'cover_url', value: 'https://sns-img.example/cover.jpg', extra: '' });
        expect(rows).toContainEqual({ section: '笔记信息', metric: 'note_type', value: 'video', extra: '' });
    });
    it('rejects a signed noteBase response whose note id disagrees with the request', async () => {
        const page = {
            goto: vi.fn(), wait: vi.fn(),
            evaluate: async js => {
                if (js.includes('function observeCreator')) return 'ready';
                if (js.includes('__opencliCreatorCapture.records')) {
                    return { '/api/galaxy/creator/datacenter/note/base': {
                        ok: true,
                        body: JSON.stringify({ data: { note_info: { id: 'bbbbbbbbbbbbbbbbbbbbbbbb' } } }),
                    } };
                }
                return { sections: [{ title: '基础数据', metrics: [{ metric: '曝光数', value: '10' }] }] };
            },
        };
        await expect(fetchCreatorNoteDetailRows(page, id)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });
    it('rejects a signed noteBase response without a note_info id', async () => {
        const page = {
            goto: vi.fn(), wait: vi.fn(),
            evaluate: async js => {
                if (js.includes('function observeCreator')) return 'ready';
                if (js.includes('__opencliCreatorCapture.records')) {
                    return { '/api/galaxy/creator/datacenter/note/base': {
                        ok: true,
                        body: JSON.stringify({ data: { note_info: {} } }),
                    } };
                }
                return { sections: [{ title: '基础数据', metrics: [{ metric: '曝光数', value: '10' }] }] };
            },
        };
        await expect(fetchCreatorNoteDetailRows(page, id)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });
    it('includes base hard metrics on the detail page when present', () => {
        const rows = parseCreatorNoteDetailDomData({
            title: '测试',
            infoText: '',
            sections: [{ title: '基础数据', metrics: [
                { metric: '完播率', value: '8.2%', extra: '粉丝 9.5%' },
                { metric: '2秒退出率', value: '27.1%', extra: '粉丝 30.2%' },
            ] }],
        }, id);
        expect(rows).toContainEqual({ section: '基础数据', metric: '完播率', value: '8.2%', extra: '粉丝 9.5%' });
        expect(rows).toContainEqual({ section: '基础数据', metric: '2秒退出率', value: '27.1%', extra: '粉丝 30.2%' });
    });

});

it('stops when the selected Creator Center note changes while waiting', async () => {
    const dom = new JSDOM('', { url: 'https://creator.xiaohongshu.com/statistics', runScripts: 'outside-only' });
    dom.window.fetch = vi.fn();
    const page = {
        goto: vi.fn(),
        wait: () => dom.window.history.replaceState({}, '', '?noteId=bbbbbbbbbbbbbbbbbbbbbbbb'),
        evaluate: async source => source.includes('.shell-container')
            ? { sections: [{ title: '基础数据', metrics: [{ metric: '曝光数', value: '10' }] }] }
            : dom.window.eval(source),
    };
    try {
        await expect(fetchCreatorNoteDetailRows(page, '6954f5e3000000001f0079f9')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    } finally { dom.window.close(); }
});
