import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { searchInstagramUsers } from './_shared/search-web-client.js';
import './search.js';

const doms = [];
afterEach(() => { for (const dom of doms.splice(0)) dom.window.close(); });

const form = (name, query) => new URLSearchParams({
    fb_api_req_friendly_name: name,
    doc_id: '1',
    variables: JSON.stringify({ data: { context: 'blended', query, search_surface: 'web_top_search' }, hasQuery: true }),
}).toString();
const connection = users => JSON.stringify({ data: { xdt_api__v1__fbsearch__topsearch_connection: { users, hashtags: [], places: [] } } });

/**
 * A page whose "Instagram client" renders a search input on a history-API route
 * change and, when a query is typed, issues the search box GraphQL request over
 * XHR, like the Polaris web client does. `reply(query)` returns the requests to
 * send: [{ name, query, response }].
 */
function fixture({ reply = () => [], label = 'Search input', renderInput = true, extraHtml = '' } = {}) {
    const dom = new JSDOM(`<body>${extraHtml}</body>`, { url: 'https://www.instagram.com/', runScripts: 'outside-only' });
    doms.push(dom);
    const { window } = dom;
    const sent = [];
    class FakeXHR {
        constructor() { this.listeners = {}; this.responseText = ''; this.status = 200; }
        open(method, url) { this.url = url; }
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
        send(body) {
            sent.push({ url: this.url, body });
            setTimeout(() => {
                this.status = this.replyStatus ?? 200;
                this.responseText = this.reply ?? '';
                for (const fn of this.listeners.load || []) fn();
            }, 10);
        }
    }
    window.XMLHttpRequest = FakeXHR;
    window.addEventListener('popstate', () => {
        if (!renderInput) return;
        const input = window.document.createElement('input');
        input.type = 'text';
        if (label) input.setAttribute('aria-label', label);
        input.addEventListener('input', () => {
            for (const request of reply(input.value)) {
                const xhr = new window.XMLHttpRequest();
                xhr.reply = request.response;
                xhr.replyStatus = request.status;
                xhr.open('POST', request.path ?? '/api/graphql');
                xhr.send(form(request.name || 'PolarisSearchBoxRefetchableQuery', request.query ?? input.value));
            }
        });
        window.document.body.append(input);
    });
    const page = { goto: vi.fn(), wait: vi.fn(), evaluate: vi.fn(async script => window.eval(script)) };
    return { window, page, sent, run: (query = 'nasa', limit = 10) => getRegistry().get('instagram/search').func(page, { query, limit }) };
}

const nasa = { username: 'nasa', full_name: 'NASA', is_verified: true, profile_pic_url: 'https://scontent.cdninstagram.com/nasa.jpg' };
const nasaEs = { username: 'nasa_es', full_name: 'NASA en Español', is_verified: true, is_private: false, profile_pic_url: 'javascript:alert(1)' };

describe('instagram search via the web client', () => {
    it('types the query on /explore/search/ and reads PolarisSearchBoxRefetchableQuery', async () => {
        const f = fixture({ reply: () => [
            { name: 'PolarisSearchNullStateQuery', response: JSON.stringify({ data: { xig_recent_searches: { recent_searches: [] } } }) },
            { response: connection([{ position: 0, user: nasa }, { position: 1, user: nasaEs }]) },
        ] });
        await expect(f.run('nasa')).resolves.toEqual([
            { rank: 1, username: 'nasa', name: 'NASA', verified: 'Yes', private: '', url: 'https://www.instagram.com/nasa', avatar_url: 'https://scontent.cdninstagram.com/nasa.jpg' },
            { rank: 2, username: 'nasa_es', name: 'NASA en Español', verified: 'Yes', private: 'No', url: 'https://www.instagram.com/nasa_es', avatar_url: '' },
        ]);
        expect(f.page.goto.mock.calls.map(c => c[0])).toEqual([expect.stringContaining('__opencli_reset='), 'https://www.instagram.com/']);
        expect(f.window.location.pathname).toBe('/explore/search/');
        expect(f.window.document.querySelector('input').value).toBe('nasa');
    });

    it('finds the input without an English label even when hidden inputs exist', async () => {
        const f = fixture({
            label: '搜索输入',
            extraHtml: '<input type="text" hidden /><div aria-hidden="true"><input type="text" /></div>',
            reply: () => [{ response: connection([{ user: nasa }]) }],
        });
        await expect(f.run('nasa')).resolves.toMatchObject([{ username: 'nasa' }]);
    });

    it('ignores responses for a different query and applies the limit', async () => {
        const f = fixture({ reply: () => [
            { query: 'nas', response: connection([{ user: { username: 'stale' } }]) },
            { response: connection([{ user: nasa }, { user: nasaEs }]) },
        ] });
        await expect(f.run('nasa', 1)).resolves.toMatchObject([{ username: 'nasa' }]);
    });

    it('restores XHR after reading', async () => {
        const f = fixture({ reply: () => [{ response: connection([{ user: nasa }]) }] });
        const send = f.window.XMLHttpRequest.prototype.send;
        await f.run();
        expect(f.window.XMLHttpRequest.prototype.send).toBe(send);
    });

    it('reports no matching accounts as EMPTY_RESULT', async () => {
        const f = fixture({ reply: () => [{ response: connection([]) }] });
        await expect(f.run('zz9q7zz9q7')).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    });

    it.each(['/accounts/login/', '/challenge/'])('stops on %s before issuing a search', async path => {
        const f = fixture();
        f.window.history.replaceState({}, '', path);
        await expect(f.run()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
        expect(f.sent).toHaveLength(0);
    });

    it('reports malformed users instead of empty success', async () => {
        const f = fixture({ reply: () => [{ response: JSON.stringify({ data: { xdt_api__v1__fbsearch__topsearch_connection: {} } }) }] });
        await expect(f.run()).rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('malformed') });
    });

    it('reports malformed user entries without usernames as COMMAND_EXEC instead of EMPTY_RESULT', async () => {
        const f = fixture({ reply: () => [{ response: connection([{ user: { full_name: 'No Username' } }]) }] });
        await expect(f.run()).rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('malformed') });
    });

    it('fails typed when no search input appears', async () => {
        const f = fixture({ renderInput: false });
        await expect(searchInstagramUsers(f.page, 'nasa', { timeoutMs: 600 })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it('fails fast as RATE_LIMITED on Instagram rate-limit GraphQL error or HTTP 429', async () => {
        const gqlRateLimit = fixture({ reply: () => [{ response: JSON.stringify({ errors: [{ message: 'Please wait a few minutes' }] }) }] });
        await expect(searchInstagramUsers(gqlRateLimit.page, 'nasa', { timeoutMs: 5000 }))
            .rejects.toMatchObject({ code: 'RATE_LIMITED', message: expect.stringContaining('Please wait a few minutes') });

        const http429 = fixture({ reply: () => [{ status: 429, response: '' }] });
        await expect(searchInstagramUsers(http429.page, 'nasa', { timeoutMs: 5000 }))
            .rejects.toMatchObject({ code: 'RATE_LIMITED' });
    });

    it('fails fast as AUTH_REQUIRED on HTTP 401/403 and COMMAND_EXEC on generic GraphQL errors', async () => {
        const http401 = fixture({ reply: () => [{ status: 401, response: '' }] });
        await expect(searchInstagramUsers(http401.page, 'nasa', { timeoutMs: 5000 }))
            .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

        const gqlErr = fixture({ reply: () => [{ response: JSON.stringify({ errors: [{ message: 'Query failed' }] }) }] });
        await expect(searchInstagramUsers(gqlErr.page, 'nasa', { timeoutMs: 5000 }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('query failed') });
    });

    it('converts a lost browser context to a typed error', async () => {
        const f = fixture();
        f.page.evaluate.mockRejectedValue(new Error('Execution context was destroyed.'));
        await expect(f.run()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    });

    it('rejects an empty query before navigating', async () => {
        const f = fixture();
        await expect(f.run('   ')).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(f.page.goto).not.toHaveBeenCalled();
    });

    it('has no homepage pre-navigation', () => {
        expect(getRegistry().get('instagram/search').navigateBefore).toBe(false);
    });
});

it('only reads search results from the expected origin and rejects invalid limits before routing', async () => {
    const f = fixture({ reply: () => [
        { path: 'https://unrelated.test/api/graphql', response: connection([{ user: nasaEs }]) },
        { path: '/api/graphql/fake', response: connection([{ user: nasaEs }]) },
        { path: '/graphql/query', response: connection([{ user: nasa }]) },
    ] });
    await expect(f.run('nasa', 1)).resolves.toMatchObject([{ username: 'nasa' }]);
    await expect(f.run('nasa', 0)).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(f.sent).toHaveLength(3);
});

it('does not expose upstream error details', async () => {
    const f = fixture({ reply: () => [{ response: JSON.stringify({ errors: [{ message: 'private detail' }] }) }] });
    const result = f.run();
    await expect(result).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    await expect(result).rejects.not.toThrow('private detail');
});

it.each([22, '../other', '  '])('rejects unchainable account handles (%#)', async username => {
    const f = fixture({ reply: () => [{ response: connection([{ user: { username } }]) }] });
    await expect(f.run('search')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});
