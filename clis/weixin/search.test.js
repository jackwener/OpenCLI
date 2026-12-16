import { getRegistry } from '@jackwener/opencli/registry';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { __test__ } from './search.js';

function runExtractorInDom(html, url = 'https://www.sogou.com/iweixin?tab=weixin_vertical&s_from=result_up&query=test') {
    const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
    try {
        return dom.window.eval(__test__.buildExtractSearchResultsEvaluate());
    } finally {
        dom.window.close();
    }
}

describe('weixin search command', () => {
    it('extracts www.sogou.com/iweixin result cards with CSS-module hashed anchors (#2957)', () => {
        const html = `
            <!doctype html>
            <html><body>
              <ol class="results js-results">
                <li class="js-result-card-data result-card-wrap">
                  <article class="result-card">
                    <a class="index-module-scss-module__thumb" href="https://mp.weixin.qq.com/s/abc123"></a>
                    <h3 class="index-module-scss-module__title">
                      <a class="index-module-scss-module__link" href="https://mp.weixin.qq.com/s/abc123">听写练习方法总结</a>
                    </h3>
                    <p class="index-module-scss-module__snippet">通过分段听写提升英语听力效率。</p>
                    <div class="index-module-scss-module__meta">公众号名 <span>2026-12-10</span></div>
                  </article>
                </li>
                <li class="js-result-card-data result-card-wrap">
                  <article class="result-card">
                    <a class="index-module-scss-module__link" href="https://mp.weixin.qq.com/s/def456">精听与听写的区别</a>
                    <p>每天 15 分钟精听复盘。</p>
                    <time>3小时前</time>
                  </article>
                </li>
              </ol>
            </body></html>
        `;
        const payload = runExtractorInDom(html);
        expect(payload).toEqual({
            layout: 'iweixin',
            blocked: false,
            empty: false,
            cardCount: 2,
            invalidCount: 0,
            rows: [
                {
                    title: '听写练习方法总结',
                    url: 'https://mp.weixin.qq.com/s/abc123',
                    summary: '通过分段听写提升英语听力效率。',
                    publish_time: '2026-12-10',
                },
                {
                    title: '精听与听写的区别',
                    url: 'https://mp.weixin.qq.com/s/def456',
                    summary: '每天 15 分钟精听复盘。',
                    publish_time: '3小时前',
                },
            ],
        });
    });

    it('detects www.sogou.com/captcha/ redirects as blocked even without Chinese captcha text (#2957)', () => {
        const payload = runExtractorInDom(
            '<!doctype html><html><body><div>Please verify</div></body></html>',
            'https://www.sogou.com/captcha/index.html?from=iweixin',
        );
        expect(payload.blocked).toBe(true);
        expect(payload.rows).toEqual([]);
    });

    it('rejects off-domain or non-http links via URL allowlist rather than returning untrusted URLs', () => {
        const html = `
            <!doctype html>
            <html><body>
              <ol class="results js-results">
                <li class="result-card-wrap">
                  <article class="result-card">
                    <h3><a href="https://evil.example/phish">Bad link</a></h3>
                  </article>
                </li>
              </ol>
            </body></html>
        `;
        const payload = runExtractorInDom(html);
        expect(payload.cardCount).toBe(1);
        expect(payload.invalidCount).toBe(1);
        expect(payload.rows).toEqual([]);
    });

    it('keeps dates and verification terms in article titles out of page metadata', () => {
        const payload = runExtractorInDom(`
            <article class="result-card">
                <h3><a href="https://mp.weixin.qq.com/s/text">2026-09-01 验证码使用指南</a></h3>
                <p>昨天的新闻</p>
            </article>`);
        expect(payload.blocked).toBe(false);
        expect(payload.rows[0].publish_time).toBe('');
    });

    it('uses the article link even when an unrelated anchor comes first and deduplicates cards', () => {
        const card = `<article class="result-card">
            <a href="https://www.sogou.com/other?query=mp.weixin.qq.com">Other</a>
            <a href="https://mp.weixin.qq.com/s/real">Article</a>
        </article>`;
        const payload = runExtractorInDom(card + card);
        expect(payload.invalidCount).toBe(0);
        expect(payload.rows.map(row => row.title)).toEqual(['Article']);
    });

    it('preserves legacy Sogou cards and flags malformed results', () => {
        const payload = runExtractorInDom(`<ul class="news-list">
            <li><h3><a href="/link?url=abc">Article title</a></h3>
                <p class="txt-info">Summary</p><div class="s-p"><span class="s2">2小时前</span></div></li>
            <li><h3>Missing link</h3></li>
        </ul>`, 'https://weixin.sogou.com/weixin?query=test');
        expect(payload).toMatchObject({
            layout: 'legacy',
            blocked: false,
            empty: false,
            cardCount: 2,
            invalidCount: 1,
            rows: [
                {
                    title: 'Article title',
                    url: 'https://weixin.sogou.com/link?url=abc',
                    summary: 'Summary',
                    publish_time: '2小时前',
                },
            ],
        });
    });

    it('builds www.sogou.com/iweixin URLs', () => {
        expect(__test__.normalizePage(undefined)).toBe(1);
        expect(__test__.normalizeLimit(undefined)).toBe(10);
        expect(__test__.normalizeLimit(10)).toBe(10);
        expect(() => __test__.normalizeLimit(11)).toThrow(/out of range/);
        expect(__test__.buildSearchUrl('听写', 1)).toBe('https://www.sogou.com/iweixin?tab=weixin_vertical&s_from=result_up&query=%E5%90%AC%E5%86%99');
        expect(__test__.buildSearchUrl('AI tools', 2)).toBe('https://www.sogou.com/iweixin?tab=weixin_vertical&s_from=result_up&query=AI+tools&page=2');
    });
});


it.each(['https://www.sogou.com/iweixin?query=test', 'https://www.sogou.com/iweixin?query=other&page=3'])(
    'does not number cards from the wrong result page (%#)', async url => {
        const page = { goto: async () => {}, wait: async () => {}, evaluate: async script => {
            const dom = new JSDOM('<article class="result-card"><h3><a href="https://mp.weixin.qq.com/s/fixture">Result</a></h3></article>',
                { url, runScripts: 'outside-only' });
            try { return dom.window.eval(script); } finally { dom.window.close(); }
        } };
        await expect(getRegistry().get('weixin/search').func(page, { query: 'test', page: 3 })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    },
);

it('does not leak or downgrade an interrupted search', async () => {
    const page = { goto: async () => { throw Object.assign(new Error('private'), { code: 'target_navigated' }); } };
    const error = await getRegistry().get('weixin/search').func(page, { query: 'test' }).catch(e => e);
    expect(error.code).toBe('target_navigated');
    expect(error.hint).not.toContain('private');
});
