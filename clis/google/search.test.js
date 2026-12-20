import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';

import { getRegistry } from '@jackwener/opencli/registry';
import './search.js';

const command = getRegistry().get('google/search');

function createPageMock(evaluateResult = { items: [] }) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(evaluateResult),
    };
}

function createDomPageMock(html, url) {
    const dom = new JSDOM(html, { url: url ?? 'https://www.google.com/', runScripts: 'outside-only' });
    return {
        goto: vi.fn(async target => { if (url == null) dom.reconfigure({ url: target }); }),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn(async (source) => {
            try {
                return dom.window.eval(typeof source === 'function' ? `(${source})()` : source);
            } finally {
                dom.window.close();
            }
        }),
    };
}

describe('google search', () => {
    it('declares date column and tbs argument choices', () => {
        expect(command.columns).toEqual(['type', 'title', 'url', 'date', 'snippet']);
        const tbsArg = command.args.find((arg) => arg.name === 'tbs');
        expect(tbsArg).toMatchObject({ name: 'tbs', choices: ['d', 'w', 'm', 'y'] });
    });

    it('passes the selected time range to Google', async () => {
        const page = createPageMock({
            items: [{ type: 'result', title: 'GLM-5', url: 'https://example.com', date: '5 days ago', snippet: 'Release notes' }],
        });
        await command.func(page, { keyword: 'GLM-5 release', limit: 5, lang: 'en', tbs: 'm' });
        const url = new URL(page.goto.mock.calls[0][0]);
        expect(Object.fromEntries(url.searchParams)).toEqual({ q: 'GLM-5 release', hl: 'en', num: '5', tbs: 'qdr:m' });
    });

    it.each([{ tbs: 'invalid' }, { limit: -1 }, { limit: 101 }])('rejects %j before navigation', async (args) => {

        const invalidPage = createPageMock();
        await expect(command.func(invalidPage, { keyword: 'test', ...args }))
            .rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(invalidPage.goto).not.toHaveBeenCalled();
    });

    it('extracts per-result dates across DOM layouts and strips leading date prefixes from snippets', async () => {
        const page = createDomPageMock(`
          <div id="rso">
            <div data-hveid="featured">
              <div class="xpdopen">
                <div class="hgKElc">Featured answer text</div>
                <a href="https://featured.example.com">Featured link</a>
              </div>
            </div>
            <div data-hveid="r1">
              <a href="https://example.com/post-1"><h3>GLM-5 Release Announcement</h3></a>
              <div class="VwiC3b">
                <span class="LEwnzc"><span>Feb 11, 2026</span> — </span>
                <span>GLM-5 brings faster reasoning and longer context windows across benchmarks.</span>
              </div>
            </div>
            <div data-hveid="r2">
              <a href="https://example.com/post-2"><h3>Benchmark Comparison</h3></a>
              <div class="YrbPuc"><span>5 days ago</span></div>
              <div><span>Detailed comparison of latency, accuracy, and throughput across coding tasks.</span></div>
            </div>
            <div data-hveid="r3">
              <a href="https://example.com/post-3"><h3>Localized Update</h3></a>
              <div><span>3天前 — 中文发布说明与性能评测摘要，展示新版推理能力和多语言支持细节，以及完整的上下文窗口对比评测记录。</span></div>
            </div>
            <div data-hveid="r4">
              <a href="https://example.com/docs"><h3>API Reference Documentation</h3></a>
              <div><span>Comprehensive reference manual covering endpoints, schemas, and authentication.</span></div>
            </div>
            <div data-sgrd="true">
              <span class="CSkcDe">When was GLM-5 released?</span>
            </div>
          </div>
        `);

        const results = await command.func(page, { keyword: 'GLM-5 release', limit: 10, lang: 'en' });

        expect(results).toEqual([
            {
                type: 'snippet',
                title: 'Featured answer text',
                url: 'https://featured.example.com/',
                date: '',
                snippet: '',
            },
            {
                type: 'result',
                title: 'GLM-5 Release Announcement',
                url: 'https://example.com/post-1',
                date: 'Feb 11, 2026',
                snippet: 'GLM-5 brings faster reasoning and longer context windows across benchmarks.',
            },
            {
                type: 'result',
                title: 'Benchmark Comparison',
                url: 'https://example.com/post-2',
                date: '5 days ago',
                snippet: 'Detailed comparison of latency, accuracy, and throughput across coding tasks.',
            },
            {
                type: 'result',
                title: 'Localized Update',
                url: 'https://example.com/post-3',
                date: '3天前',
                snippet: '中文发布说明与性能评测摘要，展示新版推理能力和多语言支持细节，以及完整的上下文窗口对比评测记录。',
            },
            {
                type: 'result',
                title: 'API Reference Documentation',
                url: 'https://example.com/docs',
                date: '',
                snippet: 'Comprehensive reference manual covering endpoints, schemas, and authentication.',
            },
            {
                type: 'paa',
                title: 'When was GLM-5 released?',
                url: '',
                date: '',
                snippet: '',
            },
        ]);
    });

    it('does not pick a title date, borrow one across cards, or exceed the limit', async () => {
        const page = createDomPageMock(`<div id="rso">
            <div><div><a href="https://example.com/a"><h3>Report <span>Jan 1, 2020</span></h3></a></div></div>
            <div><a href="https://example.com/b"><h3>Two</h3></a><time>3 days ago</time></div>
        </div>`);
        const rows = await command.func(page, { keyword: 'report', limit: 1 });
        expect(rows).toHaveLength(1);
        expect(rows[0].date).toBe('');
    });

    it('keeps a short localized snippet and its adjacent time', async () => {
        const page = createDomPageMock(`<div id="rso">
          <div data-hveid="a"><a href="https://example.com/a"><h3>发布</h3></a>
          <div class="VwiC3b">3天前 — 版本说明</div></div></div>`);
        const rows = await command.func(page, { keyword: '发布' });
        expect(rows[0]).toMatchObject({ date: '3天前', snippet: '版本说明' });
    });

    it('isolates each unmarked result and its standalone date', async () => {
        const page = createDomPageMock(`<div id="rso"><div>
            <div><a href="https://example.com/a"><h3>Report <span>Jan 1, 2020</span></h3></a></div>
            <div><a href="https://example.com/b"><h3>Two</h3></a><span>3 days ago</span></div>
        </div></div>`);
        const rows = await command.func(page, { keyword: 'report' });
        expect(rows.map(row => row.date)).toEqual(['', '3 days ago']);
    });

    it('distinguishes an absent result container from an empty result list', async () => {
        await expect(command.func(createDomPageMock('<main>Consent</main>'), { keyword: 'test' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it('throws NOT_FOUND when #rso contains no extractable results', async () => {
        const page = createDomPageMock('<div id="rso"></div>');
        await expect(command.func(page, { keyword: 'empty', limit: 5, lang: 'en' }))
            .rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
});


it.each(['https://www.google.com/search?q=other', 'https://www.google.com/search?q=test', 'https://other.test/search?q=test&tbs=qdr:d'])(
    'rejects a page that lost the query, filter or origin (%#)', async url => {
        const page = createDomPageMock('<div id="rso"><a href="https://example.org/"><h3>Other</h3></a></div>', url);
        await expect(command.func(page, { keyword: 'test', tbs: 'd' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    },
);

it('does not continue after a browser lifetime error during readiness', async () => {
    const page = createPageMock({ items: [{ title: 'wrong' }] });
    page.wait.mockRejectedValueOnce(Object.assign(new Error('private'), { code: 'stale_page' }));
    await expect(command.func(page, { keyword: 'test' })).rejects.toMatchObject({ code: 'stale_page' });
    expect(page.evaluate).not.toHaveBeenCalled();
});
