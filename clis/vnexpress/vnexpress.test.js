import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { coerceAndValidateArgs } from '../../dist/src/execution.js';
import './news.js';
import './topic.js';

const run = (name, args = {}) => getRegistry().get(`vnexpress/${name}`).func(args);

const item = ({
    title = 'Tin mẫu',
    description = '<![CDATA[Mô tả mẫu]]>',
    pubDate = '<pubDate>Fri, 01 Jan 2027 17:47:20 +0700</pubDate>',
    link = 'https://vnexpress.net/tin-mau-1.html',
} = {}) => `<item><title>${title}</title><description>${description}</description>${pubDate}<link>${link}</link><guid>${link}</guid></item>`;

const feed = (...items) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Kênh mẫu</title>
    <pubDate>Fri, 01 Jan 2027 18:00:00 +0700</pubDate>
    <link>https://vnexpress.net/rss/mau.rss</link>
    ${items.join('\n')}
  </channel>
</rss>
`;

function stubFetch(body, init) {
    const fetch = vi.fn(async () => new Response(body, init));
    vi.stubGlobal('fetch', fetch);
    return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('vnexpress rows', () => {
    it('reads CDATA, drops HTML and keeps Vietnamese text', async () => {
        const fetch = stubFetch(feed(item({
            title: 'Giá nhà ở Đà Nẵng &lt; 5 tỷ',
            description: '<![CDATA[<a href="https://vnexpress.net/a.html"><img src="https://img.example/a.jpg?w=1&h=0"></a></br>Người <b>mua</b>,<br>kẻ bán &quot;chờ&quot; &#7889;]]>',
            link: 'https://vnexpress.net/a.html?x=1&amp;y=2',
        })));
        await expect(run('news')).resolves.toEqual([{
            rank: 1,
            title: 'Giá nhà ở Đà Nẵng < 5 tỷ',
            description: 'Người mua, kẻ bán "chờ" ố',
            published_at: '2027-01-01T17:47:20+07:00',
            url: 'https://vnexpress.net/a.html?x=1&y=2',
        }]);
        expect(fetch.mock.calls[0][0]).toBe('https://vnexpress.net/rss/tin-moi-nhat.rss');
    });

    it('decodes titles that the feed escapes twice', async () => {
        stubFetch(feed(item({ title: 'Lynk &amp;amp; Co' })));
        expect((await run('news'))[0].title).toBe('Lynk & Co');
    });

    it('joins separate accents into normal Vietnamese letters', async () => {
        stubFetch(feed(item({ title: 'Bộ Giáo dục'.normalize('NFD') })));
        expect((await run('news'))[0].title).toBe('Bộ Giáo dục'.normalize('NFC'));
    });

    it('keeps the Vietnamese day for articles posted after midnight', async () => {
        stubFetch(feed(item({ pubDate: '<pubDate>Fri, 01 Jan 2027 00:30:00 +0700</pubDate>' })));
        expect((await run('news'))[0].published_at).toBe('2027-01-01T00:30:00+07:00');
    });

    it('uses null for a missing date or description', async () => {
        stubFetch(feed(item({ pubDate: '', description: '<![CDATA[<img src="a.jpg">]]>' })));
        expect((await run('news'))[0]).toMatchObject({ published_at: null, description: null });
    });

    it('applies the limit in feed order', async () => {
        const fetch = stubFetch(feed(item({ title: 'Một' }), item({ title: 'Hai' }), item({ title: 'Ba' })));
        const rows = await run('topic', { topic: 'kinh-doanh', limit: 2 });
        expect(rows.map(row => [row.rank, row.title])).toEqual([[1, 'Một'], [2, 'Hai']]);
        expect(fetch.mock.calls[0][0]).toBe('https://vnexpress.net/rss/kinh-doanh.rss');
    });
});

describe('vnexpress arguments', () => {
    it.each([0, 51, 2.5])('rejects --limit %s before any request', async limit => {
        const fetch = stubFetch(feed(item()));
        await expect(run('news', { limit })).rejects.toMatchObject({ code: 'ARGUMENT' });
        await expect(run('topic', { topic: 'the-thao', limit })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(fetch).not.toHaveBeenCalled();
    });

    it('rejects unknown topics and lists the valid ones', () => {
        const { args } = getRegistry().get('vnexpress/topic');
        expect(() => coerceAndValidateArgs(args, { topic: 'khong-co-that' })).toThrow(/must be one of: .*kinh-doanh/);
        expect(coerceAndValidateArgs(args, { topic: 'kinh-doanh' })).toMatchObject({ topic: 'kinh-doanh', limit: 20 });
    });
});

describe('vnexpress failures', () => {
    it('reports an empty feed as EMPTY_RESULT', async () => {
        stubFetch(feed());
        await expect(run('news')).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    });

    const complete = feed(item(), item());
    it.each([
        ['HTTP 500', 'error', { status: 500 }],
        ['the homepage served for a dead feed', '<!DOCTYPE html><html><body>VnExpress</body></html>'],
        ['a feed cut between items', complete.slice(0, complete.indexOf('</item>') + '</item>'.length)],
        ['an unclosed item', complete.replace('</item>', '')],
        ['an article without a link', feed(item({ link: '' }))],
        ['an unreadable date', feed(item({ pubDate: '<pubDate>hôm qua</pubDate>' }))],
    ])('reports %s as COMMAND_EXEC', async (_name, body, init) => {
        stubFetch(body, init);
        await expect(run('news')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it('reports a timeout while reading the body as TIMEOUT', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            text: async () => { throw new DOMException('body timeout', 'TimeoutError'); },
        })));
        await expect(run('news')).rejects.toMatchObject({ code: 'TIMEOUT' });
    });
});
