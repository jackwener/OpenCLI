import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { ArgumentError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import { awaitWechatArticle, normalizeWechatUrl } from './download.js';

describe('normalizeWechatUrl', () => {
    const canonical = 'https://mp.weixin.qq.com/s/oBz-oik0i9YM2Uia_aadjw';

    it('returns the input unchanged when already canonical', () => {
        expect(normalizeWechatUrl(canonical)).toBe(canonical);
    });

    it('returns empty string for empty / nullish input', () => {
        expect(normalizeWechatUrl('')).toBe('');
        expect(normalizeWechatUrl(null)).toBe('');
        expect(normalizeWechatUrl(undefined)).toBe('');
    });

    it('strips ASCII straight double quotes', () => {
        expect(normalizeWechatUrl(`"${canonical}"`)).toBe(canonical);
    });

    it('strips ASCII straight single quotes', () => {
        expect(normalizeWechatUrl(`'${canonical}'`)).toBe(canonical);
    });

    it('strips CJK curly double quotes (U+201C / U+201D)', () => {
        // Wrap the URL in left/right curly double quotes — common when
        // copy-pasting from WeChat / macOS smart-quote substitution.
        expect(normalizeWechatUrl(`“${canonical}”`)).toBe(canonical);
    });

    it('strips CJK curly single quotes (U+2018 / U+2019)', () => {
        expect(normalizeWechatUrl(`‘${canonical}’`)).toBe(canonical);
    });

    it('strips CJK corner brackets 「 」 (U+300C / U+300D)', () => {
        expect(normalizeWechatUrl(`「${canonical}」`)).toBe(canonical);
    });

    it('strips CJK white corner brackets 『 』 (U+300E / U+300F)', () => {
        expect(normalizeWechatUrl(`『${canonical}』`)).toBe(canonical);
    });

    it('strips German-style double quotes „ ‟ (U+201E / U+201F)', () => {
        expect(normalizeWechatUrl(`„${canonical}‟`)).toBe(canonical);
    });

    it('strips single guillemets ‹ › (U+2039 / U+203A)', () => {
        expect(normalizeWechatUrl(`‹${canonical}›`)).toBe(canonical);
    });

    it('strips double guillemets « » (U+00AB / U+00BB)', () => {
        expect(normalizeWechatUrl(`«${canonical}»`)).toBe(canonical);
    });

    it('strips wrapping angle brackets < >', () => {
        expect(normalizeWechatUrl(`<${canonical}>`)).toBe(canonical);
    });

    it('handles whitespace around the wrapping quotes', () => {
        expect(normalizeWechatUrl(`   “${canonical}”   `)).toBe(canonical);
    });

    it('strips one-sided trailing smart quotes from pasted URL text', () => {
        expect(normalizeWechatUrl(`${canonical}”`)).toBe(canonical);
        expect(normalizeWechatUrl(`${canonical}」`)).toBe(canonical);
        expect(normalizeWechatUrl(`${canonical}>`)).toBe(canonical);
    });

    it('strips one-sided leading smart quotes from pasted URL text', () => {
        expect(normalizeWechatUrl(`“${canonical}`)).toBe(canonical);
        expect(normalizeWechatUrl(`「${canonical}`)).toBe(canonical);
        expect(normalizeWechatUrl(`<${canonical}`)).toBe(canonical);
    });

    it('strips asymmetric boundary quote punctuation without touching the URL body', () => {
        expect(normalizeWechatUrl(`“${canonical}"`)).toBe(canonical);
    });

    it('does not strip encoded quote-like characters inside the URL', () => {
        const withEncodedQuote = 'https://mp.weixin.qq.com/s/oBz-oik0i9YM2Uia_aadjw?note=%E2%80%9D#frag';
        expect(normalizeWechatUrl(withEncodedQuote)).toBe(withEncodedQuote);
    });

    it('removes backslash escapes inserted by some shells', () => {
        const escaped = 'https\\://mp.weixin.qq.com/s/oBz-oik0i9YM2Uia_aadjw';
        expect(normalizeWechatUrl(escaped)).toBe(canonical);
    });

    it('decodes &amp; HTML entity', () => {
        const html = 'https://mp.weixin.qq.com/s?foo=1&amp;bar=2';
        expect(normalizeWechatUrl(html)).toBe('https://mp.weixin.qq.com/s?foo=1&bar=2');
    });

    it('handles bare mp.weixin.qq.com hostname (no protocol)', () => {
        expect(normalizeWechatUrl('mp.weixin.qq.com/s/oBz-oik0i9YM2Uia_aadjw')).toBe(canonical);
    });

    it('handles //mp.weixin.qq.com/... protocol-relative URL', () => {
        expect(normalizeWechatUrl('//mp.weixin.qq.com/s/oBz-oik0i9YM2Uia_aadjw')).toBe(canonical);
    });

    it('forces https:// for mp.weixin.qq.com http:// links', () => {
        const http = 'http://mp.weixin.qq.com/s/oBz-oik0i9YM2Uia_aadjw';
        expect(normalizeWechatUrl(http)).toBe(canonical);
    });
});

const VERIFICATION_PAYLOAD = { title: '', errorHint: 'environment verification required', contentHtml: '' };
const ARTICLE_PAYLOAD = { title: 'Article', errorHint: '', contentHtml: '<p>body</p>' };

describe('awaitWechatArticle', () => {
    it('returns immediately when the article is readable', async () => {
        const extract = vi.fn().mockResolvedValue(ARTICLE_PAYLOAD);
        const wait = vi.fn().mockResolvedValue(undefined);
        const data = await awaitWechatArticle(extract, wait, { timeoutMs: 15000, pollIntervalS: 1 });
        expect(data).toBe(ARTICLE_PAYLOAD);
        expect(extract).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
    });

    it('polls through a captcha that auto-resolves (#2045)', async () => {
        const extract = vi.fn()
            .mockResolvedValueOnce(VERIFICATION_PAYLOAD)
            .mockResolvedValueOnce(VERIFICATION_PAYLOAD)
            .mockResolvedValueOnce(ARTICLE_PAYLOAD);
        const wait = vi.fn().mockResolvedValue(undefined);
        const data = await awaitWechatArticle(extract, wait, { timeoutMs: 15000, pollIntervalS: 1 });
        expect(data).toBe(ARTICLE_PAYLOAD);
        expect(extract).toHaveBeenCalledTimes(3);
        expect(wait).toHaveBeenCalledTimes(2);
        expect(wait).toHaveBeenCalledWith(1);
    });

    it('returns the verification payload when the budget is exhausted', async () => {
        const extract = vi.fn().mockResolvedValue(VERIFICATION_PAYLOAD);
        const wait = vi.fn().mockResolvedValue(undefined);
        const data = await awaitWechatArticle(extract, wait, { timeoutMs: 0 });
        expect(data).toBe(VERIFICATION_PAYLOAD);
        expect(extract).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
    });

    it('waits through the empty render between verification and article', async () => {
        const extract = vi.fn()
            .mockResolvedValueOnce(VERIFICATION_PAYLOAD)
            .mockResolvedValueOnce({ title: '', errorHint: '', contentHtml: '' })
            .mockResolvedValueOnce(ARTICLE_PAYLOAD);
        const wait = vi.fn().mockResolvedValue(undefined);
        expect(await awaitWechatArticle(extract, wait)).toBe(ARTICLE_PAYLOAD);
        expect(wait).toHaveBeenCalledTimes(2);
    });

    it('bounds the last wait and reports unresolved empty renders as verification timeout', async () => {
        vi.useFakeTimers();
        try {
            const extract = vi.fn().mockResolvedValueOnce(VERIFICATION_PAYLOAD)
                .mockResolvedValue({ title: '', errorHint: '', contentHtml: '' });
            const wait = vi.fn(async seconds => { vi.advanceTimersByTime(seconds * 1000); });
            expect(await awaitWechatArticle(extract, wait, { timeoutMs: 500 })).toBe(VERIFICATION_PAYLOAD);
            expect(wait).toHaveBeenCalledExactlyOnceWith(0.5);
        } finally {
            vi.useRealTimers();
        }
    });

    it('stops on a terminal access error after verification', async () => {
        const terminal = { errorHint: 'article deleted', contentHtml: '' };
        const extract = vi.fn().mockResolvedValueOnce(VERIFICATION_PAYLOAD).mockResolvedValue(terminal);
        expect(await awaitWechatArticle(extract, vi.fn())).toBe(terminal);
        expect(extract).toHaveBeenCalledTimes(2);
    });

    it('honours the custom poll interval', async () => {
        const extract = vi.fn()
            .mockResolvedValueOnce(VERIFICATION_PAYLOAD)
            .mockResolvedValueOnce(ARTICLE_PAYLOAD);
        const wait = vi.fn().mockResolvedValue(undefined);
        await awaitWechatArticle(extract, wait, { timeoutMs: 15000, pollIntervalS: 2 });
        expect(wait).toHaveBeenCalledWith(2);
    });
});

function createWeixinPage(payload) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(payload),
    };
}

describe('weixin download command (#2045)', () => {
    const canonical = 'https://mp.weixin.qq.com/s/oBz-oik0i9YM2Uia_aadjw';
    const baseArgs = { url: canonical, output: '/tmp/opencli-weixin-test', 'download-images': false };

    it('reports the gate only after the verification budget is spent', async () => {
        const page = createWeixinPage(VERIFICATION_PAYLOAD);
        const rows = await getRegistry().get('weixin/download').func(page, { ...baseArgs, 'verification-timeout': 0 });
        expect(rows[0].status).toContain('did not clear within 0s');
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
    });

    it('rejects an out-of-range --verification-timeout before navigating', async () => {
        const page = createWeixinPage(ARTICLE_PAYLOAD);
        await expect(getRegistry().get('weixin/download').func(page, { ...baseArgs, 'verification-timeout': 121 }))
            .rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });
});

describe('weixin untitled article download', () => {
    let output;

    afterEach(() => {
        if (output) fs.rmSync(output, { recursive: true, force: true });
        output = undefined;
    });

    async function downloadFixture({ slug = 'untitled-post', url = `https://mp.weixin.qq.com/s/${slug}`, landed = url, inspect, title = '', publishTime = '11月9日', createTime = '2026-11-09 18:08:10', body = '<p>Untitled body</p>' } = {}) {
        output ??= fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-weixin-'));
        const dom = new JSDOM(`<html><body>
            <script>var create_time = "${createTime}";</script>
            <h1 id="activity-name">${title}</h1>
            <span id="js_name">Test account</span>
            <span id="publish_time">${publishTime}</span>
            ${body ? `<div id="js_content">${body}</div>` : ''}
        </body></html>`, { url: landed, runScripts: 'outside-only' });
        const page = createWeixinPage(null);
        page.evaluate.mockImplementation(code => dom.window.eval(code));
        try {
            const [row] = await getRegistry().get('weixin/download').func(page, {
                url,
                output,
                'download-images': false,
            });
            inspect?.(dom.window.document, page);
            return row;
        } finally {
            dom.window.close();
        }
    }

    it('keeps the live article intact while replacing code blocks and lazy images', async () => {
        const body = '<div class="code-snippet__fix"><pre data-lang="js"><code>let n = 1;</code></pre></div>'
            + '<img data-src="https://mmbiz.qpic.cn/a.png"><div class="reward_area">reward</div>';
        const row = await downloadFixture({ body, inspect: doc => {
            expect(doc.getElementById('js_content').innerHTML).toBe(body);
        } });
        const markdown = fs.readFileSync(row.saved, 'utf8');
        expect(markdown).toContain('let n = 1;');
        expect(markdown).not.toContain('reward');
    });

    it.each(['https://mp.weixin.qq.com/s/other', 'https://example.org/s/untitled-post'])(
        'does not write a different article after navigation to %s', async landed => {
            await expect(downloadFixture({ landed })).rejects.toThrow(/different|match/i);
            expect(fs.readdirSync(output)).toEqual([]);
        },
    );

    it('uses only stable long-link parameters for the filename and attribution', async () => {
        const url = 'https://mp.weixin.qq.com/s?__biz=MTE%3D&mid=12&idx=1&sn=abce';
        const link = url + '&key=private&scene=1#wechat_redirect';
        const first = await downloadFixture({ url: link, landed: url,
            inspect: (_, page) => expect(page.goto).toHaveBeenCalledWith(link) });
        expect(fs.readFileSync(first.saved, 'utf8')).not.toContain('private');
        const second = await downloadFixture({ url: 'https://mp.weixin.qq.com/s/?sn=abce&idx=1&__biz=MTE%3D&mid=12' });
        expect(first.title).toBe(second.title);
        expect((await downloadFixture({ url: url.replace('idx=1', 'idx=2') })).title).not.toEqual(first.title);
    });

    it.each(['/cgi-bin/appmsg', '/s?__biz=MTE&mid=12&idx=1&idx=2'])('rejects non-article or ambiguous path %s', async path => {
        const page = createWeixinPage(null);
        await expect(getRegistry().get('weixin/download').func(page, {
            url: 'https://mp.weixin.qq.com' + path, 'verification-timeout': 0,
        })).rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('exports an untitled post with a precise time and source identity', async () => {
        const row = await downloadFixture();
        expect(row.status).toBe('success');
        expect(row.title).toMatch(/^2026-11-09_18-08_[a-f0-9]{12}$/);
        const markdown = fs.readFileSync(row.saved, 'utf8');
        expect(markdown).toContain(`# ${row.title}\n`);
        expect(markdown).toContain('Test account');
        expect(markdown).toContain('2026-11-09 18:08:10');
        expect(markdown).toContain('https://mp.weixin.qq.com/s/untitled-post');
        expect(markdown).toContain('Untitled body');
        expect(path.basename(row.saved)).toBe(`${row.title}.md`);
    });

    it('keeps different posts published in the same minute in separate files', async () => {
        const first = await downloadFixture({ slug: 'first', body: '<p>First body</p>' });
        const second = await downloadFixture({ slug: 'second', body: '<p>Second body</p>' });
        expect(first.status).toBe('success');
        expect(second.status).toBe('success');
        expect(first.saved).not.toBe(second.saved);
        expect(fs.readFileSync(first.saved, 'utf8')).toContain('First body');
        expect(fs.readFileSync(second.saved, 'utf8')).toContain('Second body');
    });

    it('uses a stable URL fallback when precise publication time is missing', async () => {
        const first = await downloadFixture({ createTime: '' });
        const second = await downloadFixture({ createTime: '' });
        expect(first.status).toBe('success');
        expect(first.title).toMatch(/^Untitled_[a-f0-9]{12}$/);
        expect(first.saved).toBe(second.saved);
    });

    it('keeps the same path across shared links and changing date labels', async () => {
        const first = await downloadFixture({ publishTime: '昨天 18:08', slug: 'same?scene=1#wechat_redirect' });
        const second = await downloadFixture({ publishTime: '2026年11月9日 18:08', slug: 'same' });
        expect(first.title).toMatch(/^2026-11-09_18-08_[a-f0-9]{12}$/);
        expect(second.saved).toBe(first.saved);
    });

    it('treats a whitespace-only title as untitled', async () => {
        const row = await downloadFixture({ title: '   ' });
        expect(row.status).toBe('success');
        expect(row.title).toMatch(/^2026-11-09_18-08_[a-f0-9]{12}$/);
    });

    it('preserves an explicit article title', async () => {
        const row = await downloadFixture({ title: 'Original title' });
        expect(row.status).toBe('success');
        expect(row.title).toBe('Original title');
        expect(path.basename(row.saved)).toBe('Original_title.md');
    });

    it('still rejects a page with no article body', async () => {
        const row = await downloadFixture({ body: '' });
        expect(row.status).toBe('failed — no content');
        expect(row.saved).toBe('-');
        expect(fs.readdirSync(output)).toEqual([]);
    });
});
