import { evaluateOnce, pageLifetimeCode } from '@jackwener/opencli/browser/utils';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { unwrapBrowserResult } from '../../_shared/search-adapter.js';
import { gotoInstagramHome } from './navigation.js';

export const instagramHandle = /^(?=.*[a-z0-9_])[a-z0-9._]{1,30}$/i;

export function normalizeInstagramUsername(value) {
    const username = String(value ?? '').trim().replace(/^@/, '');
    if (!instagramHandle.test(username)) {
        throw new ArgumentError('Invalid Instagram username.', 'Use letters, numbers, underscores and periods.');
    }
    return username;
}

// Runs entirely in the page. Observe only the web client's own matching operation.
// The bridge receives projected rows or a fixed failure kind, never the request or a raw response.
async function observeQuery({ operation, username, query, limit, timeoutMs }, read) {
    const origin = 'https://www.instagram.com';
    const route = username ? '/' + username + '/' : '/explore/search/';
    const login = () => /^\/(?:accounts\/login|challenge|checkpoint)(?:\/|$)/.test(location.pathname)
        || document.querySelector('form[action*="/accounts/login/"],input[autocomplete="current-password"]');
    if (location.origin !== origin) return { kind: 'route' };
    if (login()) return { kind: 'auth' };
    const matches = (raw) => {
        try {
            const url = new URL(raw, location.href);
            return url.origin === origin && /^\/(?:api\/graphql|graphql\/query)\/?$/.test(url.pathname);
        } catch { return false; }
    };
    const names = new Set(Array.isArray(operation) ? operation : [operation]);
    const request = (body) => {
        try {
            const form = typeof body === 'string' ? new URLSearchParams(body) : body;
            const name = form?.get('fb_api_req_friendly_name');
            if (!names.has(name)) return null;
            const vars = JSON.parse(form.get('variables') || '{}');
            if (!username) return vars.data?.query === query ? {} : null;
            const handle = vars.username ?? vars.data?.username;
            if (handle == null && name === 'PolarisProfilePageContentQuery') return {};
            if (typeof handle === 'string' && handle.toLowerCase() === username.toLowerCase()) {
                return { username, after: vars.after ?? null };
            }
        } catch { /* a different request shape */ }
        return null;
    };
    const queue = [];
    const urls = new WeakMap();
    const proto = window.XMLHttpRequest.prototype;
    const open = proto.open;
    const send = proto.send;
    const fetch = window.fetch;
    function observeOpen(method, url) {
        urls.set(this, matches(url));
        return open.apply(this, arguments);
    }
    function observeSend(body) {
        const target = urls.get(this) && request(body);
        if (target) this.addEventListener('load', () => {
            if (this.responseURL && !matches(this.responseURL)) return;
            if (this.responseType && !['text', 'json'].includes(this.responseType)) return;
            const text = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
            queue.push({ target, text, status: this.status, parsed: this.responseType === 'json' });
        }, { once: true });
        return send.apply(this, arguments);
    }
    async function observeFetch(input, init) {
        const target = matches(input?.url ?? input) && request(init?.body);
        const response = await fetch.apply(this, arguments);
        if (target && (!response.url || matches(response.url))) {
            try {
                response.clone().text().then(text => queue.push({ target, text, status: response.status }), () => {});
            } catch { /* leave the original response untouched */ }
        }
        return response;
    }
    const deadline = Date.now() + timeoutMs;
    const wait = () => new Promise(resolve => setTimeout(resolve, 120));
    const next = async (after = null) => {
        while (Date.now() < deadline) {
            if (login()) throw 'auth';
            if (location.origin !== origin || location.pathname.toLowerCase() !== route.toLowerCase()) throw 'route';
            if (!queue.length) { await wait(); continue; }
            const { target, text, status, parsed } = queue.shift();
            if ((target.after ?? null) !== after) continue;
            if (status === 401 || status === 403) throw 'auth';
            if (status === 429) throw 'rate';
            if (status >= 400) throw 'http';
            if (/^\s*</.test(text)) throw /accounts\/login|challenge_required|checkpoint_required/i.test(text) ? 'auth' : 'malformed';
            const raw = String(text).replace(/^for \(;;\);/, '');
            const parse = part => JSON.parse(part, (key, value, context) => {
                if ((key !== 'pk' && key !== 'id') || typeof value !== 'number') return value;
                // An XHR JSON object was already rounded by the browser. Only
                // the original response text can recover the source digits.
                if (!parsed && context?.source) return context.source;
                return Number.isSafeInteger(value) ? String(value) : null;
            });
            let records;
            try { records = [parse(raw)]; }
            catch {
                try { records = raw.split('\n').filter(line => line.trim()).map(parse); }
                catch { throw 'malformed'; }
            }
            let data;
            for (const json of records) {
                if (!json || (json.errors != null && !Array.isArray(json.errors))) throw 'malformed';
                const messages = [json.message, ...(json.errors ?? []).map(error => error?.message)];
                if (json.challenge || messages.some(m => /login_required|challenge_required|checkpoint_required/i.test(m))) throw 'auth';
                if (messages.some(m => /wait a few minutes|rate.?limit|too many/i.test(m))) throw 'rate';
                if (json.errors?.length || json.status === 'fail') throw 'graphql';
                if (json.extensions && !('data' in json) && Object.keys(json).length === 1) continue;
                if (data || !json.data || json.incremental || json.hasNext === true) throw 'malformed';
                data = json.data;
            }
            if (!data) throw 'malformed';
            return { data, target };
        }
        throw 'timeout';
    };
    try {
        proto.open = observeOpen;
        proto.send = observeSend;
        if (typeof fetch === 'function') window.fetch = observeFetch;
        history.pushState({}, '', route);
        window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
        return { kind: 'ok', rows: await read({ username, query, limit, next, wait, deadline }) };
    } catch (error) {
        return { kind: typeof error === 'string' ? error : 'invalid' };
    } finally {
        if (proto.open === observeOpen) proto.open = open;
        if (proto.send === observeSend) proto.send = send;
        if (window.fetch === observeFetch) window.fetch = fetch;
    }
}

export async function readInstagramWeb(page, options, read) {
    if (!page) throw new CommandExecutionError('An Instagram browser tab is required.');
    const settings = { timeoutMs: 20000, ...options };
    await gotoInstagramHome(page, true);
    let result;
    try {
        result = unwrapBrowserResult(await evaluateOnce(page, `(${observeQuery.toString()})(${JSON.stringify(settings)}, ${read.toString()})`));
    } catch (error) {
        const code = pageLifetimeCode(error);
        const hint = 'Check the target page in your browser before retrying.';
        if (code) throw new CliError(code, 'Instagram page request interrupted.', hint);
        throw new CommandExecutionError('Instagram page request failed.', hint);
    }
    const hint = 'Check the requested page in Instagram. Wait before retrying.';
    switch (result?.kind) {
        case 'ok':
            if (Array.isArray(result.rows)) return result.rows;
            break;
        case 'auth': throw new AuthRequiredError('www.instagram.com');
        case 'rate': throw new CliError('RATE_LIMITED', 'Instagram rate-limited this request. Please wait a few minutes.', 'Wait before retrying. No automatic retry was attempted.');
        case 'empty': throw new EmptyResultError('Instagram', 'The requested content is unavailable to this viewer.');
        case 'timeout': throw new TimeoutError('Instagram page response', settings.timeoutMs / 1000, hint);
        case 'route': throw new CommandExecutionError('Instagram did not open the requested page.', hint);
        case 'graphql': throw new CommandExecutionError('Instagram GraphQL query failed.', hint);
        case 'incomplete': throw new CommandExecutionError('The Instagram grid stopped advancing or reached five pages.', 'Retry with a smaller --limit.');
        case 'malformed': throw new CommandExecutionError('Instagram returned a malformed response.', hint);
    }
    throw new CommandExecutionError('Could not verify the requested Instagram data.', hint);
}
