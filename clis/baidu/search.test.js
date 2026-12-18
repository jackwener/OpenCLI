import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import './search.js';

const command = getRegistry().get('baidu/search');
const card = (url, title = '食养') => `<div class="result c-container" mu="${url}"><h3><a href="/link?id=1">${title}</a></h3><div class="c-abstract">摘要</div></div>`;
const next = '<div id="page"><a href="/s">下一页</a></div>';
function fixture(pages, redirect) {
    let i = 0, current;
    return {
        goto: vi.fn(async url => { current = redirect ? redirect(url) : url; }),
        wait: vi.fn(),
        evaluate: async script => {
            const dom = new JSDOM(`<div id="content_left">${pages[i++]}</div>`, { url: current, runScripts: 'outside-only' });
            const rows = dom.window.eval(script);
            dom.window.close();
            return rows;
        },
    };
}

describe('百度网页搜索', () => {
    it('组合参数、北京时间边界及站点校验', async () => {
        const page = fixture([card('https://fakegov.cn/x') + card('https://www.gov.cn/x.pdf')]);
        const data = await command.func(page, { query: '冬季食养', exact: true, 'start-date': '2026-12-01',
            'end-date': '2026-12-18', site: 'gov.cn', filetype: 'pdf', intitle: '指南', exclude: '广告', inurl: 'x', page: 2 });
        const params = new URL(page.goto.mock.calls[0][0]).searchParams;
        expect(params.get('wd')).toBe('"冬季食养" site:gov.cn filetype:pdf intitle:指南 inurl:x -广告');
        expect(params.get('pn')).toBe('10');
        expect(params.get('gpc')).toBe(`stf=${Date.parse('2026-12-01T00:00:00+08:00') / 1000},${Date.parse('2026-12-18T23:59:59+08:00') / 1000}|stftype=1`);
        expect(data).toEqual([{ title: '食养', url: 'https://www.gov.cn/x.pdf', snippet: '摘要', date: '', rank: 1, page: 2 }]);
    });
    it('逐页读取、去重并限制数量', async () => {
        const page = fixture([card('https://example.org/1') + next, card('https://example.org/1#x') + card('https://example.org/2') + next]);
        const rows = await command.func(page, { query: 'test', limit: 2, time: 'week' });
        expect(rows.map(r => r.url)).toEqual(['https://example.org/1', 'https://example.org/2']);
        const params = new URL(page.goto.mock.calls[1][0]).searchParams;
        expect(params.get('pn')).toBe('10');
        const [, start, end] = params.get('gpc').match(/stf=(\d+),(\d+)/);
        expect(Number(end) - Number(start)).toBe(604800);
    });
    it.each([{ time: 'week', 'start-date': '2026-01-01' }, { 'start-date': '2026-02-29', 'end-date': '2026-03-02' },
        { 'start-date': '2026-03-02', 'end-date': '2026-01-01' }, { limit: 51 }, { site: 'https://example.org' }, { page: 0 }])('发请求前拒绝无效条件 %o', async args => {
        const page = fixture([]);
        await expect(command.func(page, { query: 'test', ...args })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
    });
    it('遇到百度验证立即停止', async () => {
        const page = fixture([''], () => 'https://bioc-static.cdn.bcebos.com/pages/ds_svcp.html');
        await expect(command.func(page, { query: 'test' })).rejects.toMatchObject({ code: 'CAPTCHA_REQUIRED' });
        expect(page.goto).toHaveBeenCalledTimes(1);
    });
    it('条件丢失不能冒充筛选成功', async () => {
        const page = fixture([card('https://example.org')], () => 'https://www.baidu.com/s?wd=test');
        await expect(command.func(page, { query: 'test', time: 'day' })).rejects.toThrow(/未保留/);
    });
});
