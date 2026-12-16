import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { fetchInstagramProfile } from './_shared/profile-web-client.js';
import './profile.js';

const doms = [];
afterEach(() => { for (const dom of doms.splice(0)) dom.window.close(); });

const form = (name, variables) => new URLSearchParams({
    fb_api_req_friendly_name: name,
    doc_id: '1',
    variables: JSON.stringify(variables),
}).toString();

const profilePayload = (user) => JSON.stringify({ data: { user } });

/**
 * A page whose simulated Polaris client reacts to `popstate` on `/<username>/`
 * by sending one or more GraphQL requests over XHR (or fetch when transport='fetch').
 */
function fixture({ reply = () => [], cookie = 'ds_user_id=1; csrftoken=t', transport = 'xhr' } = {}) {
    const dom = new JSDOM('<body></body>', { url: 'https://www.instagram.com/', runScripts: 'outside-only' });
    doms.push(dom);
    const { window } = dom;
    Object.defineProperty(window.document, 'cookie', { get: () => cookie, configurable: true });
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

    window.fetch = vi.fn(async (url, init) => {
        sent.push({ url: String(url), body: init?.body });
        const pending = window.__nextFetchReply || { status: 200, response: '' };
        return {
            status: pending.status ?? 200,
            clone() {
                return { text: async () => pending.response ?? '' };
            },
        };
    });

    window.addEventListener('popstate', () => {
        const pathUser = decodeURIComponent(window.location.pathname.replace(/^\/|\/$/g, ''));
        for (const request of reply(pathUser)) {
            const body = form(
                request.name || 'PolarisProfilePageContentQuery',
                request.variables ?? { username: request.username ?? pathUser },
            );
            const url = request.url || '/api/graphql';
            if (transport === 'fetch') {
                window.__nextFetchReply = request;
                window.fetch(url, { method: 'POST', body });
            } else {
                const xhr = new window.XMLHttpRequest();
                xhr.reply = request.response;
                xhr.replyStatus = request.status;
                xhr.open('POST', url);
                xhr.send(body);
            }
        }
    });

    const page = { goto: vi.fn(), wait: vi.fn(), evaluate: vi.fn(async (script) => window.eval(script)) };
    return {
        window,
        page,
        sent,
        run: (username = 'instagram') => getRegistry().get('instagram/profile').func(page, { username }),
    };
}

const sampleUser = {
    username: 'instagram',
    full_name: 'Instagram',
    biography: 'Discover what is next\non Instagram.',
    follower_count: 685000000,
    following_count: 120,
    media_count: 7800,
    is_verified: true,
    profile_pic_url: 'https://scontent.cdninstagram.com/ig_150.jpg',
    hd_profile_pic_url_info: { url: 'https://scontent.cdninstagram.com/ig_1080.jpg' },
};

describe('instagram profile via the web client (#2972)', () => {
    it('SPA-navigates to /<username>/ and reads PolarisProfilePageContentQuery', async () => {
        const f = fixture({
            reply: () => [
                { name: 'PolarisProfileOtherQuery', response: JSON.stringify({ data: { viewer: {} } }) },
                { response: profilePayload(sampleUser) },
            ],
        });
        await expect(f.run('@Instagram')).resolves.toEqual([{
            username: 'instagram',
            name: 'Instagram',
            bio: 'Discover what is next on Instagram.',
            followers: 685000000,
            following: 120,
            posts: 7800,
            verified: 'Yes',
            avatar_url: 'https://scontent.cdninstagram.com/ig_1080.jpg',
        }]);
        expect(f.page.goto.mock.calls.map((c) => c[0])).toEqual([
            expect.stringContaining('__opencli_reset='),
            'https://www.instagram.com/',
        ]);
        expect(f.window.location.pathname).toBe('/Instagram/');
    });

    it('reads streamed NDJSON and for(;;); prefixed responses delivered over fetch', async () => {
        const ndjson = [
            'for (;;);{"data":{"viewer":{"id":"1"}}}',
            JSON.stringify({ data: { user: { ...sampleUser, username: 'nasa', full_name: 'NASA', follower_count: 97000000 } } }),
        ].join('\n');
        const f = fixture({
            transport: 'fetch',
            reply: () => [{ response: ndjson }],
        });
        await expect(f.run('nasa')).resolves.toMatchObject([{
            username: 'nasa',
            name: 'NASA',
            followers: 97000000,
        }]);
    });

    it('ignores stale profile responses for a different username', async () => {
        const f = fixture({
            reply: () => [
                { variables: { username: 'other_user' }, response: profilePayload({ ...sampleUser, username: 'other_user' }) },
                { variables: { id: '999' }, response: profilePayload({ ...sampleUser, username: 'another_user' }) },
                { variables: { id: '123' }, response: profilePayload(sampleUser) },
            ],
        });
        await expect(f.run('instagram')).resolves.toMatchObject([{ username: 'instagram' }]);
    });

    it('restores XHR and fetch prototypes after reading and on error', async () => {
        const f = fixture({ reply: () => [{ response: profilePayload(sampleUser) }] });
        const origOpen = f.window.XMLHttpRequest.prototype.open;
        const origSend = f.window.XMLHttpRequest.prototype.send;
        const origFetch = f.window.fetch;
        await f.run('instagram');
        expect(f.window.XMLHttpRequest.prototype.open).toBe(origOpen);
        expect(f.window.XMLHttpRequest.prototype.send).toBe(origSend);
        expect(f.window.fetch).toBe(origFetch);

        const fErr = fixture({ reply: () => [{ status: 500, response: '' }] });
        const origSendErr = fErr.window.XMLHttpRequest.prototype.send;
        await expect(fetchInstagramProfile(fErr.page, 'instagram', { timeoutMs: 2000 })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(fErr.window.XMLHttpRequest.prototype.send).toBe(origSendErr);
    });

    it('reports data.user === null without errors as User not found', async () => {
        const f = fixture({ reply: () => [{ response: profilePayload(null) }] });
        await expect(f.run('ghost_user_9999')).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: 'User not found: ghost_user_9999',
        });
    });

    it('does not misclassify rate-limit or auth errors with data.user === null as User not found', async () => {
        const rateLimited = fixture({
            reply: () => [{ response: JSON.stringify({ data: { user: null }, errors: [{ message: 'Please wait a few minutes' }] }) }],
        });
        await expect(fetchInstagramProfile(rateLimited.page, 'instagram', { timeoutMs: 3000 }))
            .rejects.toMatchObject({ code: 'RATE_LIMITED' });

        const http429 = fixture({ reply: () => [{ status: 429, response: '<html>limited</html>' }] });
        await expect(fetchInstagramProfile(http429.page, 'instagram', { timeoutMs: 3000 }))
            .rejects.toMatchObject({ code: 'RATE_LIMITED', hint: expect.stringContaining('Wait before retrying') });
    });

    it('requires a non-empty ds_user_id cookie before sending requests', async () => {
        const missing = fixture({ cookie: 'csrftoken=t', reply: () => [{ response: profilePayload(sampleUser) }] });
        await expect(missing.run('instagram')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
        expect(missing.sent).toHaveLength(0);

        const empty = fixture({ cookie: 'ds_user_id=; csrftoken=t', reply: () => [{ response: profilePayload(sampleUser) }] });
        await expect(empty.run('instagram')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
        expect(empty.sent).toHaveLength(0);
    });

    it('classifies HTTP 401/403 and login HTML as AUTH_REQUIRED without leaking HTML', async () => {
        const http401 = fixture({ reply: () => [{ status: 401, response: '' }] });
        await expect(fetchInstagramProfile(http401.page, 'instagram', { timeoutMs: 3000 }))
            .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

        const loginHtml = fixture({
            reply: () => [{ status: 200, response: '<html><form action="/accounts/login/">SECRET_TOKEN</form></html>' }],
        });
        await expect(fetchInstagramProfile(loginHtml.page, 'instagram', { timeoutMs: 3000 }))
            .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

        const plainHtml = fixture({
            reply: () => [{ status: 200, response: '<html>PRIVATE_CONTENT</html>' }],
        });
        try {
            await fetchInstagramProfile(plainHtml.page, 'instagram', { timeoutMs: 3000 });
            expect.unreachable('should have thrown');
        } catch (err) {
            expect(err.code).toBe('COMMAND_EXEC');
            expect(err.message).toContain('HTML instead of JSON');
            expect(err.message).not.toContain('PRIVATE_CONTENT');
        }
    });

    it('does not report a GraphQL endpoint HTTP 404 as User not found', async () => {
        const f = fixture({ reply: () => [{ status: 404, response: '' }] });
        await expect(fetchInstagramProfile(f.page, 'instagram', { timeoutMs: 3000 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('HTTP 404'),
        });
    });

    it('rejects malformed user payloads and non-https avatar URLs', async () => {
        const malformed = fixture({ reply: () => [{ response: profilePayload({ full_name: 'Missing Username' }) }] });
        await expect(fetchInstagramProfile(malformed.page, 'instagram', { timeoutMs: 3000 }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('malformed') });

        const badPic = fixture({
            reply: () => [{
                response: profilePayload({
                    username: 'nopic',
                    full_name: '',
                    biography: '',
                    profile_pic_url: 'javascript:alert(1)',
                }),
            }],
        });
        const rows = await badPic.run('nopic');
        expect(rows[0].avatar_url).toBe('');
    });

    it('converts lost browser context to COMMAND_EXEC and times out cleanly', async () => {
        const lost = fixture();
        lost.page.evaluate.mockRejectedValue(new Error('Execution context was destroyed.'));
        await expect(lost.run('instagram')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });

        const silent = fixture({ reply: () => [] });
        await expect(fetchInstagramProfile(silent.page, 'instagram', { timeoutMs: 400 }))
            .rejects.toMatchObject({ code: 'TIMEOUT' });
    });

    it('rejects empty or invalid usernames before navigating', async () => {
        const f = fixture();
        for (const bad of ['', '   ', '@', '../etc/passwd', 'foo/bar', 'bad user']) {
            await expect(f.run(bad)).rejects.toMatchObject({ code: 'ARGUMENT' });
        }
        expect(f.page.goto).not.toHaveBeenCalled();
    });

    it('has no homepage pre-navigation', () => {
        expect(getRegistry().get('instagram/profile').navigateBefore).toBe(false);
    });
});
