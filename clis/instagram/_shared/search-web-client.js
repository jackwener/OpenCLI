// Instagram account search through the web client's own query.
//
// Instagram retired the reads `instagram search` used for web sessions:
// /web/search/topsearch/, /api/v1/fbsearch/account_serp/ and
// /api/v1/fbsearch/web/top_serp/ answer 404 with the app shell (#2553, #2790).
// The web client's search box loads accounts with the Relay query
// PolarisSearchBoxRefetchableQuery.
//
// Its persisted doc_id rotates, so it is not replayed. Instead, in a fresh
// document, a read-only observer is installed on XHR/fetch, the client is routed
// to /explore/search/ through the history API, the query is typed into the
// search input, and the response Instagram's own client requested is read.
// Nothing is sent that the client would not send when someone types the query.
// The route and the input are found without reading UI labels, so the read does
// not depend on the interface language.
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, TimeoutError } from '@jackwener/opencli/errors';
import { gotoInstagramHome } from './navigation.js';

export const INSTAGRAM_SEARCH_QUERY = 'PolarisSearchBoxRefetchableQuery';

/**
 * Runs in the page (embedded with `.toString()`; must stay self-contained).
 * Returns { kind: 'ok', users } or a failure kind; never throws.
 */
export async function captureInstagramSearchInPage(query, timeoutMs) {
    const FIELD = 'xdt_api__v1__fbsearch__topsearch_connection';
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const responses = [];
    const formOf = (body) => {
        try {
            if (typeof body === 'string') return new URLSearchParams(body);
            if (body && typeof body.get === 'function') return body;
        } catch { /* not a form body */ }
        return null;
    };
    const keep = (form, text, status) => {
        if (form && form.get('fb_api_req_friendly_name') === 'PolarisSearchBoxRefetchableQuery') {
            responses.push({ variables: form.get('variables') || '', text, status: typeof status === 'number' ? status : 0 });
        }
    };
    const proto = window.XMLHttpRequest.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    const originalFetch = window.fetch;
    proto.open = function (method, url) { this.__opencliUrl = String(url); return originalOpen.apply(this, arguments); };
    proto.send = function (body) {
        const form = /graphql/.test(this.__opencliUrl || '') ? formOf(body) : null;
        if (form) {
            this.addEventListener('load', () => {
                let text = '';
                try { text = String(this.responseText || ''); } catch { /* non-text responseType */ }
                keep(form, text, this.status);
            });
        }
        return originalSend.apply(this, arguments);
    };
    if (typeof originalFetch === 'function') {
        window.fetch = async function (input, init) {
            const response = await originalFetch.apply(this, arguments);
            const form = formOf(init && init.body);
            if (form) response.clone().text().then((text) => keep(form, text, response.status), () => {});
            return response;
        };
    }
    const parse = (text) => {
        for (const chunk of [text, String(text).split('\n')[0]]) {
            try { return JSON.parse(String(chunk).replace(/^for \(;;\);/, '')); } catch { /* try next form */ }
        }
        return null;
    };
    const isVisibleInput = (el) => {
        if (!el || el.hidden || el.disabled) return false;
        if (typeof el.closest === 'function' && el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
        if (typeof window.getComputedStyle === 'function') {
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
        }
        return true;
    };
    const findInput = () => {
        const inputs = [...document.querySelectorAll('input[type="text"], input[type="search"], input:not([type])')].filter(isVisibleInput);
        return inputs.find((el) => /search/i.test(el.getAttribute('aria-label') || '')) || (inputs.length === 1 ? inputs[0] : null);
    };
    try {
        if (!/(?:^|;\s*)ds_user_id=[^;]+/.test(document.cookie)) return { kind: 'auth' };
        const deadline = Date.now() + timeoutMs;
        history.pushState({}, '', '/explore/search/');
        window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
        let input = findInput();
        while (!input && Date.now() < deadline) {
            await sleep(250);
            input = findInput();
        }
        if (!input) return { kind: 'no-input' };
        input.focus();
        // React tracks the value through the prototype setter.
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, query);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        while (Date.now() < deadline) {
            await sleep(200);
            while (responses.length) {
                const { variables, text, status } = responses.shift();
                let typed = null;
                try { typed = JSON.parse(variables).data.query; } catch { /* unknown variables shape */ }
                if (typed !== null && typed !== query) continue;
                if (status === 401 || status === 403) return { kind: 'auth', status };
                if (status === 429) return { kind: 'rate-limited', status };
                const json = parse(text);
                const connection = json && json.data && json.data[FIELD];
                if (connection && typeof connection === 'object') {
                    if (!Array.isArray(connection.users)) return { kind: 'malformed' };
                    return { kind: 'ok', users: connection.users.map((item) => (item && item.user) || item) };
                }
                if (json && Array.isArray(json.errors) && json.errors.length) {
                    const error = String(json.errors[0].message || json.errors[0].summary || 'error');
                    if (/wait a few minutes|rate.?limit|too many/i.test(error)) {
                        return { kind: 'rate-limited', status, error };
                    }
                    return { kind: 'graphql-error', status, error };
                }
                if (status >= 400) return { kind: 'http-error', status };
            }
        }
        return { kind: 'timeout', error: '' };
    } catch (error) {
        return { kind: 'exception', detail: String((error && error.message) || error) };
    } finally {
        proto.open = originalOpen;
        proto.send = originalSend;
        window.fetch = originalFetch;
    }
}

function unwrapEvaluateResult(result) {
    return result && typeof result === 'object' && !Array.isArray(result) && 'data' in result && 'session' in result
        ? result.data
        : result;
}

/** Search accounts through the web client's search box. */
export async function searchInstagramUsers(page, rawQuery, { timeoutMs = 20000 } = {}) {
    const query = String(rawQuery ?? '').trim();
    if (!query) throw new ArgumentError('Instagram search query must not be empty');
    await gotoInstagramHome(page, true);
    const script = `(${captureInstagramSearchInPage.toString()})(${JSON.stringify(query)}, ${Number(timeoutMs)})`;
    let result;
    try {
        result = unwrapEvaluateResult(await page.evaluate(script));
    } catch {
        throw new CommandExecutionError('Instagram page request failed (network or browser context)', 'Check the Instagram page and retry after any temporary restriction clears.');
    }
    switch (result?.kind) {
        case 'ok':
            return result.users;
        case 'auth':
            throw new AuthRequiredError(
                'www.instagram.com',
                result.status
                    ? `Instagram search rejected session (HTTP ${result.status}); re-login to instagram.com and retry.`
                    : 'Not logged in to Instagram (no ds_user_id cookie in this browser session)',
            );
        case 'rate-limited':
            throw new CliError(
                'RATE_LIMITED',
                result.error
                    ? `Instagram rate-limited search: ${result.error}`
                    : `Instagram rate-limited search (HTTP ${result.status || 429})`,
                'Wait before retrying; no automatic retry was attempted.',
            );
        case 'graphql-error':
            throw new CommandExecutionError(
                `Instagram search returned an error: ${result.error}`,
                'Wait before retrying; no automatic retry was attempted.',
            );
        case 'http-error':
            throw new CommandExecutionError(
                `Instagram search failed with HTTP ${result.status}`,
                'Check the Instagram page and retry after any temporary restriction clears.',
            );
        case 'no-input':
            throw new CommandExecutionError('Instagram did not show a search input on /explore/search/');
        case 'malformed':
            throw new CommandExecutionError('Instagram search returned malformed users');
        case 'timeout':
            throw new TimeoutError(
                `Instagram ${INSTAGRAM_SEARCH_QUERY} for "${query}"`,
                Math.round(timeoutMs / 1000),
                result.error
                    ? `Instagram reported: ${result.error}. Wait before retrying; no automatic retry was attempted.`
                    : 'Instagram may be rate limiting this session. Wait before retrying; no automatic retry was attempted.',
            );
        case 'exception':
            throw new CommandExecutionError(`Instagram search failed: ${result.detail}`);
        default:
            throw new CommandExecutionError('Instagram returned an invalid search result');
    }
}

export function mapInstagramSearchRow(user, index) {
    const username = typeof user?.username === 'string' ? user.username : '';
    return {
        rank: index + 1,
        username,
        name: typeof user?.full_name === 'string' ? user.full_name : '',
        verified: user?.is_verified ? 'Yes' : 'No',
        // The search box query does not return is_private; leave it blank rather than guess.
        private: user?.is_private === true ? 'Yes' : user?.is_private === false ? 'No' : '',
        url: 'https://www.instagram.com/' + username,
        // Signed CDN URL: expires after a while, so download it rather than hotlink it.
        avatar_url: typeof user?.profile_pic_url === 'string' && user.profile_pic_url.startsWith('https://') ? user.profile_pic_url : '',
    };
}
