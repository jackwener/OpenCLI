import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';

import { __test__ } from './search.js';

function runExtractorInDom(html, url = 'https://www.sogou.com/iweixin?tab=weixin_vertical&s_from=result_up&query=test') {
    const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
    return dom.window.eval(__test__.buildExtractSearchResultsEvaluate());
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

    it('preserves legacy weixin.sogou.com .news-list fallback and flags malformed cards', async () => {
        const document = {
            body: { innerText: 'Article title Summary' },
            querySelector: vi.fn(() => null),
            querySelectorAll: vi.fn((selector) => {
                if (selector !== '.news-list li')
                    return [];
                return [
                    {
                        querySelector: vi.fn((cardSelector) => {
                            if (cardSelector === 'h3 a[href]') {
                                return {
                                    textContent: 'Article title',
                                    getAttribute: vi.fn(() => '/link?url=abc'),
                                };
                            }
                            if (cardSelector === 'p.txt-info')
                                return { textContent: 'Summary' };
                            if (cardSelector === '.s-p .s2')
                                return { textContent: '2小时前' };
                            return null;
                        }),
                    },
                    {
                        querySelector: vi.fn(() => null),
                    },
                ];
            }),
        };
        const window = {
            location: { origin: 'https://weixin.sogou.com', href: 'https://weixin.sogou.com/weixin?query=test', pathname: '/weixin' },
            URL,
        };
        const script = __test__.buildExtractSearchResultsEvaluate();
        const payload = Function('document', 'window', 'URL', `return ${script};`)(document, window, URL);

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

    it('builds www.sogou.com/iweixin URLs and unwraps Browser Bridge envelopes', () => {
        expect(__test__.normalizePage(undefined)).toBe(1);
        expect(__test__.normalizeLimit(undefined)).toBe(10);
        expect(__test__.normalizeLimit(10)).toBe(10);
        expect(() => __test__.normalizeLimit(11)).toThrow(/out of range/);
        expect(__test__.buildSearchUrl('听写', 1)).toBe('https://www.sogou.com/iweixin?tab=weixin_vertical&s_from=result_up&query=%E5%90%AC%E5%86%99');
        expect(__test__.buildSearchUrl('AI tools', 2)).toBe('https://www.sogou.com/iweixin?tab=weixin_vertical&s_from=result_up&query=AI+tools&page=2');
        expect(__test__.unwrapEvaluatePayload({ session: 's1', data: { rows: [] } })).toEqual({ rows: [] });
    });
});
