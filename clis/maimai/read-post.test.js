import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { describe, it, expect, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { parsePostUrl, fetchPostHtml, readPostHtml } from './post-shared.js';
import './read-post.js';

const url = 'https://maimai.cn/community/gossip-detail/123?egid=example-egid&gid=123';
const fixture = name => readFileSync(new URL(`./__fixtures__/${name}.html`, import.meta.url), 'utf8');
async function browserRead(html, response = {}) {
  const dom = new JSDOM('', { url, runScripts: 'outside-only' });
  dom.window.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, url, text: async () => html, ...response });
  dom.window.AbortController = AbortController;
  try { return await dom.window.eval(`(${fetchPostHtml.toString()})`)({ url }); }
  finally { dom.window.close(); }
}

describe('maimai read-post', () => {
  it('registers a read-only browser command with JSON by default', () => {
    const command = getRegistry().get('maimai/read-post');
    expect(command).toMatchObject({ access: 'read', browser: true, navigateBefore: false, defaultFormat: 'json' });
  });
  it('maps the initial page navigation failure to a safe typed command error', async () => {
    const page = { goto: vi.fn().mockRejectedValue(new Error('SECRET browser details')), evaluate: vi.fn() };
    await expect(getRegistry().get('maimai/read-post').func(page, { url })).rejects.toMatchObject({ code: 'COMMAND_EXEC', message: 'Maimai navigation failed' });
    expect(page.evaluate).not.toHaveBeenCalled();
  });
  it('requires a matching, authenticated-site detail URL and removes unrelated parameters', () => {
    expect(parsePostUrl(`${url}&token=secret#x`).url).toBe(url);
    for (const input of ['123', url.replace('https:', 'http:'), url.replace('maimai.cn', 'evil.example'),
      url.replace('gid=123', 'gid=2'), `${url}&egid=second`, url.replace('maimai.cn', 'user@maimai.cn'),
      'https://maimai.cn/community/gossip-detail/1']) {
      expect(() => parsePostUrl(input)).toThrow(ArgumentError);
    }
  });
  it.each([
    'javascript:alert(1)', 'data:text/html,test',
    url.replace('maimai.cn', 'maimai.cn.evil.example'),
    url.replace('maimai.cn', 'maimai.cn@evil.example'),
    url.replace('maimai.cn', 'maimai.cn:444'),
    url.replace('gossip-detail/', 'gossip-detail%2f'),
    `${url}&gid=123`, `${url}&egid=a`,
  ])('rejects malicious or ambiguous detail URLs before browser use: %s', async input => {
    const page = { goto: vi.fn(), evaluate: vi.fn() };
    await expect(getRegistry().get('maimai/read-post').func(page, { url: input })).rejects.toBeInstanceOf(ArgumentError);
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });
  it('reads the independent title, keeps paragraphs and authored ellipsis, excludes UI and scripts', async () => {
    const result = await browserRead(fixture('post-title'));
    expect(result).toMatchObject({ kind: 'ok', title: '经历了裁员，汇报一下现在面试进度：', body_text: '美团：简历挂\n\n快手：二面中\n\n未完待续…' });
    expect(result.content_text).toBe(`${result.title}\n\n${result.body_text}`);
    expect(JSON.stringify(result)).not.toMatch(/加载中|privateIdentity|must not appear/);
  });
  it('keeps unmasked detail text and topic without inventing a title', async () => {
    expect(await browserRead(fixture('post-no-title'))).toMatchObject({
      kind: 'ok', title: null, body_text: '#AI搜索#\n抓回来一堆垃圾信息还硬说这是答案', contains_media: true,
    });
  });
  it('preserves paragraph, list and line-break boundaries without collecting controls', async () => {
    const result = await browserRead('<div class="bg-background px-6 mb-6"><div class="whitespace-pre-wrap break-words"><p>第一段<span>行内</span></p><p>第二段<br>下一行</p><div>块一</div><div>块二</div><ul><li>甲</li><li>乙</li></ul><textarea>privateIdentity</textarea><span hidden>hidden</span><button>发送</button></div></div>');
    expect(result.body_text).toBe('第一段行内\n\n第二段\n下一行\n\n块一\n块二\n甲\n乙');
    expect(JSON.stringify(result)).not.toMatch(/privateIdentity|hidden|发送/);
  });
  it('does not confuse an author avatar with post media and recognizes image-only rich text', async () => {
    const avatar = '<div class="bg-background px-6 mb-6"><div data-sentry-component="Avatar"><img src="/avatar.jpg"></div></div>';
    expect(await browserRead(avatar)).toMatchObject({ kind: 'structure', reason: 'missing_body' });
    const emoji = '<div class="bg-background px-6 mb-6"><div class="whitespace-pre-wrap break-words"><img src="/emoji.png" alt="笑脸"></div></div>';
    expect(await browserRead(emoji)).toMatchObject({ kind: 'ok', status: 'media_only', body_text: '', contains_media: true });
  });
  it('does not interpret authored deletion or access text as a page status', async () => {
    const html = '<div class="bg-background px-6 mb-6"><div class="whitespace-pre-wrap break-words">帖子已删除？这里讨论仅员工可见的帖子。</div></div>';
    expect(await browserRead(html)).toMatchObject({ kind: 'ok', status: 'ok', body_text: '帖子已删除？这里讨论仅员工可见的帖子。' });
  });
  it('rejects missing or ambiguous structure instead of returning whole-page text', async () => {
    expect(await browserRead('<body>首页 评论 加载中</body>')).toMatchObject({ kind: 'structure' });
    expect(await browserRead(fixture('post-title') + fixture('post-no-title'))).toMatchObject({ kind: 'structure' });
    expect(await browserRead(fixture('post-title').replace('whitespace-pre-wrap', 'changed'))).toMatchObject({ kind: 'structure' });
  });
  it('distinguishes media-only, deleted, permission and login states', async () => {
    expect(await browserRead('<div class="bg-background px-6 mb-6"><video></video></div>')).toMatchObject({ kind: 'ok', status: 'media_only', body_text: '' });
    expect(await browserRead('<main><h1>帖子已删除</h1></main>')).toMatchObject({ kind: 'unavailable', status: 'deleted_or_missing' });
    expect(await browserRead('<main><h1>无权查看</h1></main>')).toMatchObject({ kind: 'unavailable', status: 'access_denied' });
    expect(await browserRead('<input type="password">')).toMatchObject({ kind: 'auth' });
    expect(await browserRead('', { status: 401, ok: false })).toMatchObject({ kind: 'auth' });
    expect(await browserRead('', { url: 'https://maimai.cn/login' })).toMatchObject({ kind: 'auth' });
    expect(await browserRead('', { status: 429, ok: false })).toMatchObject({ kind: 'http', status: 429 });
  });
  it('maps safe errors and retries only transient reads', async () => {
    for (const [kind, ErrorType] of [['auth', AuthRequiredError], ['timeout', TimeoutError], ['structure', CommandExecutionError]]) {
      const page = { evaluate: vi.fn().mockResolvedValue({ kind }) };
      await expect(readPostHtml(page, parsePostUrl(url))).rejects.toBeInstanceOf(ErrorType);
      expect(page.evaluate).toHaveBeenCalledTimes(kind === 'timeout' ? 2 : 1);
    }
    const result = { kind: 'ok', status: 'ok', title: null, body_text: '正文', content_text: '正文', fetched_at: '2026-11-21T00:00:00.000Z' };
    const page = { evaluate: vi.fn().mockResolvedValueOnce({ kind: 'network' }).mockResolvedValueOnce({ ...result, auth_info: 'secret' }) };
    const output = await readPostHtml(page, parsePostUrl(url));
    expect(output).toMatchObject({ body_text: '正文', text_source: 'detail_html' });
    expect(output).not.toHaveProperty('auth_info');
  });
  it('recovers the same page context after wrong origin and hides transport exception details', async () => {
    const post = parsePostUrl(url);
    const page = { goto: vi.fn(), evaluate: vi.fn().mockResolvedValueOnce({ kind: 'wrong_origin' }).mockResolvedValueOnce({ kind: 'ok', status: 'ok', body_text: '正文', content_text: '正文' }) };
    await expect(readPostHtml(page, post)).resolves.toMatchObject({ body_text: '正文' });
    expect(page.goto).toHaveBeenCalledWith('https://maimai.cn/community/home/recommended', { waitUntil: 'load' });
    expect(page.evaluate).toHaveBeenCalledTimes(2);
    const failed = { evaluate: vi.fn().mockRejectedValue(new Error('privateIdentity cookie=secret')) };
    await expect(readPostHtml(failed, post)).rejects.toThrow('Maimai post: network');
    expect(failed.evaluate).toHaveBeenCalledTimes(2);
  });
  it('maps wrong-origin recovery navigation failures without exposing transport details', async () => {
    const post = parsePostUrl(url);
    const page = { goto: vi.fn().mockRejectedValue(new Error('SECRET browser cookie')), evaluate: vi.fn().mockResolvedValue({ kind: 'wrong_origin' }) };
    await expect(readPostHtml(page, post)).rejects.toMatchObject({ code: 'COMMAND_EXEC', message: 'Maimai navigation failed' });
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });
  it('does not imply unread comments are empty', async () => {
    const page = { goto: vi.fn(), evaluate: vi.fn().mockResolvedValue({ kind: 'ok', status: 'ok', body_text: '正文', content_text: '正文' }) };
    const result = await getRegistry().get('maimai/read-post').func(page, { url });
    expect(result.comments).toEqual({ status: 'not_requested' });
  });
  it('includes requested comments with independent completion metadata', async () => {
    const page = { goto: vi.fn(), evaluate: vi.fn()
      .mockResolvedValueOnce({ kind: 'ok', status: 'ok', body_text: '正文', content_text: '正文' })
      .mockResolvedValueOnce({ kind: 'ok', main: 'a'.repeat(40), replies: 'b'.repeat(40) })
      .mockResolvedValueOnce({ kind: 'ok', items: [{ id: '123', body_text: '评论', reply_count: 0, reply_previews: [] }], more: false, folded_count: 0 }),
    };
    const result = await getRegistry().get('maimai/read-post').func(page, { url, comments: true });
    expect(result).toMatchObject({ body_text: '正文', comments: { status: 'read', count: 1, partial: false, pagination: { exhausted: true } } });
  });
  it.each([
    [{ kind: 'auth' }, 'AUTH_REQUIRED', 'Log in'],
    [{ kind: 'http', status: 429 }, 'COMMAND_EXEC', 'HTTP 429'],
  ])('preserves post text and explicit comment failures (%j)', async (failure, code, message) => {
    const page = { goto: vi.fn(), evaluate: vi.fn()
      .mockResolvedValueOnce({ kind: 'ok', status: 'ok', body_text: '正文', content_text: '正文' })
      .mockResolvedValueOnce(failure),
    };
    const result = await getRegistry().get('maimai/read-post').func(page, { url, comments: true });
    expect(result).toMatchObject({ body_text: '正文', comments: { status: 'error', partial: true, error: { code, message: expect.stringContaining(message) } } });
    expect(result.comments).not.toHaveProperty('items');
  });
  it('validates comment bounds before navigating and skips unavailable posts', async () => {
    const page = { goto: vi.fn(), evaluate: vi.fn().mockResolvedValue({ kind: 'unavailable', status: 'deleted_or_missing' }) };
    await expect(getRegistry().get('maimai/read-post').func(page, { url, comments: true, 'max-comments': 201 })).rejects.toBeInstanceOf(ArgumentError);
    expect(page.goto).not.toHaveBeenCalled();
    const result = await getRegistry().get('maimai/read-post').func(page, { url, comments: true });
    expect(result.comments).toEqual({ status: 'not_read', reason: 'post_unavailable', partial: true });
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });
});
