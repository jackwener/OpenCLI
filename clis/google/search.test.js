import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const { __test__ } = await import('./search.js');
const { command, parseTbs, buildSearchUrl } = __test__;

function createPageMock(evaluateResult = { items: [] }) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(evaluateResult),
    };
}

function createDomPageMock(html, url = 'https://www.google.com/search?q=test') {
    const dom = new JSDOM(html, { url });
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn(async (source) => Function('document', `return (${source});`)(dom.window.document)),
    };
}

describe('google search', () => {
    it('declares date column and tbs argument choices', () => {
        expect(command.columns).toEqual(['type', 'title', 'url', 'date', 'snippet']);
        const tbsArg = command.args.find((arg) => arg.name === 'tbs');
        expect(tbsArg).toMatchObject({ name: 'tbs', choices: ['d', 'w', 'm', 'y'] });
    });

    it('normalizes valid --tbs values and rejects invalid ones before navigation', async () => {
        expect(parseTbs(undefined)).toBe('');
        expect(parseTbs('d')).toBe('qdr:d');
        expect(parseTbs('w')).toBe('qdr:w');
        expect(parseTbs('m')).toBe('qdr:m');
        expect(parseTbs('y')).toBe('qdr:y');
        expect(parseTbs(' qdr:W ')).toBe('qdr:w');
        expect(buildSearchUrl({ keyword: 'GLM-5 release', limit: 5, lang: 'en' }, 'qdr:m'))
            .toBe('https://www.google.com/search?q=GLM-5%20release&hl=en&num=5&tbs=qdr:m');

        const page = createPageMock({
            items: [{ type: 'result', title: 'GLM-5', url: 'https://example.com', date: '5 days ago', snippet: 'Release notes' }],
        });
        await command.func(page, { keyword: 'GLM-5 release', limit: 5, lang: 'en', tbs: 'm' });
        expect(page.goto).toHaveBeenCalledWith('https://www.google.com/search?q=GLM-5%20release&hl=en&num=5&tbs=qdr:m');

        const invalidPage = createPageMock();
        await expect(command.func(invalidPage, { keyword: 'test', limit: 5, lang: 'en', tbs: 'invalid' }))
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

    it('throws NOT_FOUND when #rso contains no extractable results', async () => {
        const page = createDomPageMock('<div id="rso"></div>');
        await expect(command.func(page, { keyword: 'empty', limit: 5, lang: 'en' }))
            .rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
});
