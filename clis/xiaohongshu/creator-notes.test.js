import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { __test__, parseCreatorNotesText } from './creator-notes.js';
import { summarizeCreatorNote } from './creator-notes-summary.js';
function createPageMock(evaluateResult, interceptedRequests = []) {
    const evaluate = Array.isArray(evaluateResult)
        ? vi.fn()
            .mockResolvedValueOnce(evaluateResult[0])
            .mockResolvedValue(evaluateResult[evaluateResult.length - 1])
        : vi.fn().mockResolvedValue(evaluateResult);
    const getInterceptedRequests = Array.isArray(interceptedRequests)
        ? vi.fn().mockResolvedValue(interceptedRequests)
        : vi.fn().mockResolvedValue([]);
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate,
        snapshot: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        typeText: vi.fn().mockResolvedValue(undefined),
        pressKey: vi.fn().mockResolvedValue(undefined),
        scrollTo: vi.fn().mockResolvedValue(undefined),
        getFormState: vi.fn().mockResolvedValue({ forms: [], orphanFields: [] }),
        wait: vi.fn().mockResolvedValue(undefined),
        tabs: vi.fn().mockResolvedValue([]),
        selectTab: vi.fn().mockResolvedValue(undefined),
        networkRequests: vi.fn().mockResolvedValue([]),
        consoleMessages: vi.fn().mockResolvedValue([]),
        scroll: vi.fn().mockResolvedValue(undefined),
        autoScroll: vi.fn().mockResolvedValue(undefined),
        installInterceptor: vi.fn().mockResolvedValue(undefined),
        getInterceptedRequests,
        getCookies: vi.fn().mockResolvedValue([]),
        screenshot: vi.fn().mockResolvedValue(''),
        waitForCapture: vi.fn().mockResolvedValue(undefined),
    };
}
describe('xiaohongshu creator-notes', () => {
    it('parses creator note text blocks into rows', () => {
        const bodyText = `笔记管理
全部笔记(366)
已发布
测试笔记一
发布于 2025年12月04日 19:45
148208
324
2279
465
32
权限设置
取消置顶
编辑
删除
仅自己可见
测试笔记二
发布于 2026年03月18日 12:39
10
0
0
0
0
权限设置`;
        expect(parseCreatorNotesText(bodyText)).toEqual([
            {
                id: '',
                title: '测试笔记一',
                date: '2025年12月04日 19:45',
                views: 148208,
                likes: 2279,
                collects: 465,
                comments: 324,
                url: '',
            },
            {
                id: '',
                title: '测试笔记二',
                date: '2026年03月18日 12:39',
                views: 10,
                likes: 0,
                collects: 0,
                comments: 0,
                url: '',
            },
        ]);
    });

    it('keeps an unrelated impression out of text rows and never transfers page HTML', async () => {
        const dom = new JSDOM(`<aside data-impression='{"noteId":"aaaaaaaaaaaaaaaaaaaaaaaa"}'>unrelated</aside>`, {
            url: 'https://creator.xiaohongshu.com/new/note-manager', runScripts: 'outside-only',
        });
        dom.window.document.body.innerText = '可见笔记\n发布于 2026年01月01日 10:30\n10\n2\n3\n4';
        const page = createPageMock();
        const reads = [];
        page.evaluate = async script => {
            const source = String(script);
            if (source.includes('function observeCreator')) return 'ready';
            if (source.includes('__opencliCreatorCapture.records')) return {};
            if (source.includes('await fetch(')) return { status: 406 };
            const result = dom.window.eval(source);
            const data = typeof result === 'function' ? await result() : result;
            reads.push(data);
            return data;
        };
        try {
            const command = getRegistry().get('xiaohongshu/creator-notes');
            const rows = await command.func(page, { limit: 1 });
            expect(rows).toMatchObject([{ id: '', url: '', title: '可见笔记', views: 10, comments: 2, likes: 3, collects: 4 }]);
            expect(JSON.stringify(reads)).not.toContain('unrelated');
        } finally { dom.window.close(); }
    });

    it('declares every field emitted by the summary', () => {
        const summary = getRegistry().get('xiaohongshu/creator-notes-summary');
        expect(summary.columns).toEqual(Object.keys(summarizeCreatorNote({}, [], 1)));
    });

    it('harvests captured analyze pages in page order and dedupes note ids', () => {
        const captureMap = {
            '/api/galaxy/creator/datacenter/note/analyze/list?type=0&page_size=10&page_num=2': {
                ok: true,
                body: JSON.stringify({
                    data: {
                        total: 3,
                        note_infos: [
                            { id: 'bbbbbbbbbbbbbbbbbbbbbbbb', title: 'page 2' },
                            { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'duplicate from page 2' },
                        ],
                    },
                }),
            },
            '/api/galaxy/creator/datacenter/note/analyze/list?type=0&page_size=10&page_num=1': {
                ok: true,
                body: JSON.stringify({
                    data: {
                        total: 3,
                        note_infos: [
                            { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'page 1' },
                        ],
                    },
                }),
            },
        };
        expect(__test__.harvestAnalyzeListCaptures(captureMap)).toEqual({
            total: 3,
            items: [
                { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'page 1' },
                { id: 'bbbbbbbbbbbbbbbbbbbbbbbb', title: 'page 2' },
            ],
        });
    });
    it('treats incomplete captured pagination as fallback-needed instead of partial success', () => {
        const firstPageItems = Array.from({ length: 10 }, (_, index) => ({
            id: String(index).padStart(24, '0'),
        }));
        expect(__test__.isAnalyzeCaptureComplete(firstPageItems, 25, 20)).toBe(false);
        expect(__test__.isAnalyzeCaptureComplete(firstPageItems, 25, 10)).toBe(true);
        expect(__test__.isAnalyzeCaptureComplete(firstPageItems, 0, 20)).toBe(true);
    });
    it('unwraps browser bridge capture-map envelopes', () => {
        const captureMap = {
            '/api/galaxy/creator/datacenter/note/analyze/list?page_num=1': {
                ok: true,
                body: '{"data":{"total":0,"note_infos":[]}}',
            },
        };
        expect(__test__.parseCaptureMapPayload({ session: 'site:xiaohongshu', data: JSON.stringify(captureMap) })).toEqual(captureMap);
        expect(__test__.parseCaptureMapPayload({ session: 'site:xiaohongshu', data: captureMap })).toEqual(captureMap);
    });
    it('also refuses partial direct results when the API declares more notes', async () => {
        const page = createPageMock();
        page.evaluate = async script => {
            if (script.includes('function observeCreator')) return 'ready';
            if (script.includes('__opencliCreatorCapture.records')) return {};
            if (script.includes('await fetch(')) return { data: { total: 2, note_infos: [{ id: 'aaaaaaaaaaaaaaaaaaaaaaaa' }] } };
        };
        const cmd = getRegistry().get('xiaohongshu/creator-notes');
        await expect(cmd.func(page, { limit: 2 })).rejects.toThrow(/partial results/);
    });
    it('does not fall back to partial DOM rows when captured total proves pagination is incomplete', async () => {
        const cmd = getRegistry().get('xiaohongshu/creator-notes');
        const captureMap = {
            '/api/galaxy/creator/datacenter/note/analyze/list?type=0&page_size=10&page_num=1': {
                ok: true,
                body: JSON.stringify({
                    data: {
                        total: 25,
                        note_infos: Array.from({ length: 10 }, (_, index) => ({
                            id: String(index).padStart(24, '0'),
                            title: `note ${index}`,
                        })),
                    },
                }),
            },
        };
        const page = createPageMock(undefined);
        page.evaluate = vi.fn()
            .mockResolvedValueOnce('ready')
            .mockResolvedValueOnce(JSON.stringify(captureMap))
            .mockResolvedValueOnce(false);

        await expect(cmd.func(page, { limit: 20 })).rejects.toBeInstanceOf(CommandExecutionError);
    });

    const impression = (id) => `{"noteId":"${id}","type":"normal"}`.replace(/"/g, '&quot;');
    // Sanitized shape of the current note-manager card (#2707).
    const CURRENT_CARD_HTML = `
      <div class="note-card" data-impression="${impression('6954f5e3000000001f0079f9')}">
        <div class="note-card__cover"><img src=""></div>
        <div class="note-card__info">
          <div class="note-card__title">冬日穿搭分享</div>
          <div class="note-card__time">发布于 2026年01月01日 10:30</div>
          <div class="note-card__stats">
            <span class="note-card__stat"><i></i>40104</span>
            <span class="note-card__stat"><i></i>2430</span>
            <span class="note-card__stat"><i></i>692</span>
            <span class="note-card__stat"><i></i>511</span>
            <span class="note-card__stat"><i></i>37</span>
          </div>
        </div>
      </div>`;
    const LEGACY_CARD_HTML = `
      <div class="note" data-impression="${impression('69a1b2c3000000001f00aaaa')}">
        <div class="title">旧版卡片</div>
        <div class="time_status">发布于 2025年12月31日 08:00</div>
        <div class="icon_list"><span class="icon">10</span><span class="icon">2</span><span class="icon">3</span><span class="icon">4</span><span class="icon">0</span></div>
      </div>`;
    function extractCardsFrom(html) {
        const dom = new JSDOM(`<body>${html}</body>`, { url: 'https://creator.xiaohongshu.com/new/note-manager' });
        try {
            return Function('document', `return ${__test__.EXTRACT_NOTE_MANAGER_CARDS_JS}`)(dom.window.document);
        }
        finally {
            dom.window.close();
        }
    }

    it.each([
        ['current .note-card', CURRENT_CARD_HTML, { id: '6954f5e3000000001f0079f9', title: '冬日穿搭分享', date: '2026年01月01日 10:30', views: 40104, comments: 2430, likes: 692, collects: 511 }],
        ['legacy div.note', LEGACY_CARD_HTML, { id: '69a1b2c3000000001f00aaaa', title: '旧版卡片', date: '2025年12月31日 08:00', views: 10, comments: 2, likes: 3, collects: 4 }],
    ])('extracts note-manager cards from the %s render', (_name, html, expected) => {
        expect(extractCardsFrom(html)).toEqual([expected]);
    });

    it('uses only the top-level noteId from each card impression', () => {
        const cards = extractCardsFrom(`
            <div class="note-card" data-impression='{"source":{"noteId":"aaaaaaaaaaaaaaaaaaaaaaaa"}}'></div>
            <div class="note-card" data-impression='{"noteId": "bbbbbbbbbbbbbbbbbbbbbbbb"}'></div>`);
        expect(cards.map(card => card.id)).toEqual(['', 'bbbbbbbbbbbbbbbbbbbbbbbb']);
    });

    it('returns rows from current note-manager cards when capture and direct API both fail', async () => {
        const cmd = getRegistry().get('xiaohongshu/creator-notes');
        const dom = new JSDOM(`<body>${CURRENT_CARD_HTML}</body>`, { url: 'https://creator.xiaohongshu.com/new/note-manager' });
        const page = createPageMock(undefined);
        page.evaluate = vi.fn(async (script) => {
            const source = String(script);
            if (source.includes('function extractNoteManagerCards')) {
                return Function('document', `return ${source}`)(dom.window.document);
            }
            if (source.includes('function observeCreator')) return 'ready';
            if (source.includes('__opencliCreatorCapture.records')) return {};
            if (source.includes("'HTTP ' + resp.status")) return { error: 'HTTP 406' };
            return undefined;
        });
        try {
            const rows = await cmd.func(page, { limit: 5 });
            expect(page.goto).toHaveBeenLastCalledWith('https://creator.xiaohongshu.com/new/note-manager');
            expect(rows).toEqual([{
                rank: 1,
                id: '6954f5e3000000001f0079f9',
                title: '冬日穿搭分享',
                date: '2026年01月01日 10:30',
                views: 40104,
                likes: 692,
                collects: 511,
                comments: 2430,
                shares: null,
                impressions: null,
                followers_gained: null,
                avg_watch_sec: null,
                cover_ctr: null,
                cover_url: null,
                url: 'https://creator.xiaohongshu.com/statistics/note-detail?noteId=6954f5e3000000001f0079f9',
            }]);
        }
        finally {
            dom.window.close();
        }
    });

    it('maps extra analyze-list fields for captured rows', async () => {
        const cmd = getRegistry().get('xiaohongshu/creator-notes');
        const captureMap = {
            '/api/galaxy/creator/datacenter/note/analyze/list': {
                ok: true,
                body: JSON.stringify({
                    data: {
                        total: 1,
                        note_infos: [{
                            id: '6954f5e3000000001f0079f9',
                            title: '测试笔记',
                            post_time: 1767225600000,
                            read_count: 1200,
                            like_count: 30,
                            fav_count: 20,
                            comment_count: 5,
                            share_count: 4,
                            imp_count: 9000,
                            increase_fans_count: 7,
                            view_time_avg: 12.5,
                            coverClickRate: 18.2,
                            cover_url: 'https://sns-img.example/cover.jpg',
                        }],
                    },
                }),
            },
        };
        const page = createPageMock(undefined);
        page.evaluate = vi.fn(async script => {
            const source = String(script);
            if (source.includes('function observeCreator')) return 'ready';
            if (source.includes('__opencliCreatorCapture.records')) return captureMap;
            return undefined;
        });
        const rows = await cmd.func(page, { limit: 1 });
        expect(rows).toEqual([{
            rank: 1,
            id: '6954f5e3000000001f0079f9',
            title: '测试笔记',
            date: '2026年01月01日 08:00',
            views: 1200,
            likes: 30,
            collects: 20,
            comments: 5,
            shares: 4,
            impressions: 9000,
            followers_gained: 7,
            avg_watch_sec: 12.5,
            cover_ctr: 18.2,
            cover_url: 'https://sns-img.example/cover.jpg',
            url: 'https://creator.xiaohongshu.com/statistics/note-detail?noteId=6954f5e3000000001f0079f9',
        }]);
        expect(cmd.columns.every(col => /^[a-z][a-z0-9_]*$/.test(col))).toBe(true);
    });

});

describe('Creator Center capture lifetime and identity', () => {
    const id = '6954f5e3000000001f0079f9';
    const listPath = '/api/galaxy/creator/datacenter/note/analyze/list';
    const command = getRegistry().get('xiaohongshu/creator-notes');
    it('does not accept a different host, a nested path or a query containing the endpoint', () => {
        const entry = { ok: true, body: JSON.stringify({ data: { note_infos: [{ id }] } }) };
        for (const key of ['https://other.test' + listPath, listPath + '/extra', '/redirect?next=' + listPath]) {
            expect(__test__.harvestAnalyzeListCaptures({ [key]: entry }).items).toEqual([]);
        }
    });
    it('does not build an unreadable detail link from an invalid captured ID', () => {
        const data = { note_infos: [{ id: 'abc' }] };
        expect(() => __test__.harvestAnalyzeListCaptures({ [listPath]: { ok: true, body: JSON.stringify({ data }) } }))
            .toThrow(CommandExecutionError);
    });
    it('keeps missing card metrics in their original positions', () => {
        const dom = new JSDOM('<div class="note-card"><span class="note-card__stat">0</span><span class="note-card__stat">—</span><span class="note-card__stat">8</span><span class="note-card__stat">1.2万</span></div>', { url: 'https://creator.xiaohongshu.com/new/note-manager', runScripts: 'outside-only' });
        try {
            expect(dom.window.eval(__test__.EXTRACT_NOTE_MANAGER_CARDS_JS)[0]).toMatchObject({ views: 0, comments: null, likes: 8, collects: '1.2万' });
        } finally { dom.window.close(); }
    });
    it.each([0, -2, 1.2])('rejects an invalid limit %s before touching a tab', async limit => {
        const page = createPageMock();
        await expect(command.func(page, { limit })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
    });

    it.each([false, true])('restores the page hooks and keeps unrelated data in the browser (broken=%s)', async broken => {
        const dom = new JSDOM('', { url: 'https://creator.xiaohongshu.com/statistics', runScripts: 'outside-only' });
        const { window } = dom;
        const originalXhr = window.XMLHttpRequest;
        const originalOpen = originalXhr.prototype.open;
        const fetch = window.fetch = vi.fn(async url => ({
            ok: true, status: 200, clone() { return this; },
            text: async () => JSON.stringify({ data: {
                total: broken ? 4 : 1, note_infos: [{ id, title: url.includes('/unrelated') ? 'UNRELATED' : 'Post', read_count: 0 }],
            } }),
        }));
        const reads = [];
        window.addEventListener('popstate', () => {
            void window.fetch('/api/galaxy/unrelated');
            void window.fetch(listPath + '?page_num=1&signed=private_fixture');
        });
        const page = {
            goto: vi.fn(), wait: () => new Promise(resolve => setImmediate(resolve)),
            evaluate: async source => {
                const data = await window.eval(source);
                reads.push(JSON.stringify(data));
                return data;
            },
        };
        try {
            const pending = command.func(page, { limit: 4 });
            if (broken) await expect(pending).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            else await expect(pending).resolves.toMatchObject([{ id, title: 'Post', views: 0, likes: null }]);
            expect(window.fetch).toBe(fetch);
            expect(window.XMLHttpRequest).toBe(originalXhr);
            expect(originalXhr.prototype.open).toBe(originalOpen);
            expect(reads.join('')).not.toMatch(/UNRELATED|private_fixture/);
        } finally { dom.window.close(); }
    });
});
