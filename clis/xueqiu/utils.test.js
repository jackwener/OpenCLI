import { describe, expect, it } from 'vitest';
import { formatChinaDate, stripHtml } from './utils.js';

describe('formatChinaDate', () => {
    it('returns the Asia/Shanghai date for a UTC ms at China midnight', () => {
        expect(formatChinaDate(Date.UTC(2026, 4, 7, 16, 0, 0))).toBe('2026-05-08');
    });
    it('returns the same China date for a moment late in the day', () => {
        expect(formatChinaDate(Date.UTC(2026, 4, 8, 14, 0, 0))).toBe('2026-05-08');
    });
    it('formats representative A-share and US-market bars on xueqiu Beijing dates', () => {
        expect(formatChinaDate(Date.UTC(2026, 4, 7, 16, 0, 0))).toBe('2026-05-08');
        expect(formatChinaDate(Date.UTC(2026, 4, 10, 16, 0, 0))).toBe('2026-05-11');
    });
    it('crosses the China day boundary at 16:00 UTC', () => {
        expect(formatChinaDate(Date.UTC(2026, 0, 1, 15, 59, 59))).toBe('2026-01-01');
        expect(formatChinaDate(Date.UTC(2026, 0, 1, 16, 0, 0))).toBe('2026-01-02');
    });
    it('always returns an ISO calendar date string, not a locale-shaped slash date', () => {
        expect(formatChinaDate(Date.UTC(2026, 0, 1, 16, 0, 0))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
    it('returns null for nullish input', () => {
        expect(formatChinaDate(null)).toBeNull();
        expect(formatChinaDate(undefined)).toBeNull();
    });
});

describe('stripHtml', () => {
    it('removes HTML tags', () => {
        expect(stripHtml('<p>Hello <strong>Xueqiu</strong></p>')).toBe('Hello Xueqiu');
    });
    it('decodes current named entities before trimming', () => {
        expect(stripHtml(' &nbsp;A&amp;B&lt;C&gt; &nbsp; ')).toBe('A&B<C>');
    });
    it('returns empty strings for nullish and empty input', () => {
        expect(stripHtml(null)).toBe('');
        expect(stripHtml(undefined)).toBe('');
        expect(stripHtml('')).toBe('');
    });
    it('does not insert spaces between adjacent block tags', () => {
        expect(stripHtml('<p>first</p><p>second</p>')).toBe('firstsecond');
    });
    it('does not decode numeric entities', () => {
        expect(stripHtml('&#65; &#x42;')).toBe('&#65; &#x42;');
    });
    it('does not collapse whitespace', () => {
        expect(stripHtml('a   b')).toBe('a   b');
    });
});

import { fetchXueqiuJson, responseSummary } from './utils.js';
function scriptPage(body, status = 200, contentType = 'application/json') {
    return { evaluate: async script => new Function('fetch', `return (${script})`)(async () => new Response(body, {status, headers:{'content-type':contentType}})) };
}
describe('Xueqiu page response diagnostics', () => {
    it('preserves successful payloads', async () => {
        await expect(fetchXueqiuJson(scriptPage('{"stocks":[]}'), 'https://xueqiu.com/stock/search.json')).resolves.toEqual({stocks:[]});
    });
    it.each([401,403])('classifies HTTP %s as auth', async status => {
        await expect(fetchXueqiuJson(scriptPage('{}',status),'https://xueqiu.com/test')).rejects.toMatchObject({code:'AUTH_REQUIRED'});
    });
    it('classifies explicit HTML challenge on HTTP 200 as auth', async () => {
        await expect(fetchXueqiuJson(scriptPage('<html>安全验证 captcha</html>',200,'text/html'),'https://xueqiu.com/test')).rejects.toMatchObject({code:'AUTH_REQUIRED'});
    });
    it('does not call generic HTML an authentication failure', async () => {
        await expect(fetchXueqiuJson(scriptPage('<html>unavailable</html>',200,'text/html'),'https://xueqiu.com/test')).rejects.toMatchObject({code:'COMMAND_EXEC',message:expect.stringContaining('content-type=text/html')});
    });
    it('honors HTTP failures despite success-shaped JSON', async () => {
        await expect(fetchXueqiuJson(scriptPage('{"stocks":[]}',429),'https://xueqiu.com/test')).rejects.toMatchObject({code:'COMMAND_EXEC',message:expect.stringContaining('HTTP 429')});
    });
    it('wraps page-side network exceptions as typed errors', async () => {
        await expect(fetchXueqiuJson({evaluate:async()=>{throw new TypeError('Failed to fetch');}},'https://xueqiu.com/test')).rejects.toMatchObject({code:'COMMAND_EXEC'});
    });
    it.each(['','null','[]','1','broken'])('rejects unusable JSON %s', async body => {
        await expect(fetchXueqiuJson(scriptPage(body),'https://xueqiu.com/test')).rejects.toMatchObject({code:'COMMAND_EXEC'});
    });
    it('summarizes shape without exposing response values or raw HTML', () => {
        const summary = responseSummary({status:200,contentType:'application/json',json:{token:'SECRET',message:'PRIVATE'},textSnippet:'SENSITIVE HTML'});
        expect(summary).toContain('keys=[token,message]');
        expect(summary).not.toMatch(/SECRET|PRIVATE|SENSITIVE/);
    });
});

import { getRegistry } from '@jackwener/opencli/registry';
import './hot.js';
import './search.js';
it.each(['hot','search'])('does not turn missing %s payload into empty success', async name => {
    const page = {...scriptPage('{"error_code":"changed"}'), goto:async()=>{}};
    const command = getRegistry().get(`xueqiu/${name}`);
    await expect(command.func(page,{query:'test',limit:1})).rejects.toMatchObject({code:'COMMAND_EXEC',message:expect.stringContaining('array')});
});

import './comments.js';

describe('Xueqiu discussion responses', () => {
    const comments = getRegistry().get('xueqiu/comments');
    const run = (payload, { wrapped = false, status = 200, type = 'application/json' } = {}) => {
        const page = scriptPage(typeof payload === 'string' ? payload : JSON.stringify(payload), status, type);
        return comments.func({
            goto: async () => {},
            evaluate: async script => {
                const data = await page.evaluate(script);
                return wrapped ? { session: 'fixture', data } : data;
            },
        }, { symbol: 'SH600519', limit: 1 });
    };

    it('keeps both decimal IDs from a large JSON number without rounding', async () => {
        const [row] = await run('{"list":[{"id":1900000000000000001,"user":{"id":1900000000000000003}}]}');
        expect(row).toMatchObject({
            id: '1900000000000000001', url: 'https://xueqiu.com/1900000000000000003/1900000000000000001',
        });
    });

    it.each([{ success: false }, { error_code: 'failed' }, { error: 'temporary failure' }])(
        'rejects stale rows in an unsuccessful reply (%#)', async error => {
            await expect(run({ ...error, list: [{ id: '1' }] })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        },
    );

    it('does not downgrade an interrupted page to a network warning', async () => {
        const cause = Object.assign(new Error('diagnostic-only'), { code: 'target_navigated' });
        const page = { goto: async () => {}, evaluate: async () => { throw new Error('diagnostic-only', { cause }); } };
        await expect(comments.func(page, { symbol: 'SH600519', limit: 1 })).rejects.toMatchObject({
            code: 'target_navigated', message: expect.not.stringContaining('diagnostic-only'),
        });
    });

    it('unwraps the bridge response and preserves post identity and real zeros', async () => {
        const [row] = await run({ data: { list: [{ id: '42', user: { id: 5 }, fav_count: 0 }] } }, { wrapped: true });
        expect(row).toMatchObject({ id: '42', url: 'https://xueqiu.com/5/42', likes: 0, replies: null });
        expect(Object.keys(row).sort()).toEqual([...comments.columns].sort());
    });

    it('does not use the content of a discussion as an authentication signal', async () => {
        const [row] = await run({ list: [{ id: 1, description: 'Why does the app say login required?' }] });
        expect(row.text).toContain('login required');
    });

    it('propagates server failures even when an error document mentions authentication', async () => {
        await expect(run({ message: 'forbidden', list: [] }, { status: 503 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC', message: expect.stringContaining('HTTP 503'),
        });
    });

    it.each([401, 429])('keeps HTTP %i visible inside a bridge envelope', async status => {
        await expect(run({ list: [{ id: '1' }] }, { wrapped: true, status })).rejects.toMatchObject(
            status === 401 ? { code: 'AUTH_REQUIRED' } : { code: 'COMMAND_EXEC', message: expect.stringContaining('HTTP 429') },
        );
    });

    it.each([
        ['<html>安全验证</html>', 'text/plain', 200],
        ['<textarea id="renderData"></textarea>', 'text/html', 200],
        ['<html>security challenge required</html>', 'text/html', 403],
        ['<html>login required</html>', 'text/html', 200],
    ])('classifies login or verification pages from the actual response (%s)', async (body, type, status) => {
        await expect(run(body, { type, status })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    });
});
