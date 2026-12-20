import { randomUUID } from 'node:crypto';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { unwrapEvaluateResult } from './shared.js';

// Shared by the in-page observer and the Node reader. Only a page number is
// needed to order results. Never return a signed request URL as a map key.
export function captureKey(raw, paths, noteId) {
    const origin = 'https://creator.xiaohongshu.com';
    if (!URL.canParse(raw, origin)) return '';
    const url = new URL(raw, origin);
    if (url.origin !== origin || url.username || url.password || !paths.includes(url.pathname)) return '';
    if (noteId) {
        const ids = [...url.searchParams.getAll('note_id'), ...url.searchParams.getAll('noteId')];
        if (ids.some(id => id !== noteId)) return '';
        return url.pathname;
    }
    const page = url.searchParams.get('page_num');
    return page == null ? url.pathname : /^[1-9]\d*$/.test(page) ? url.pathname + '?page_num=' + page : '';
}

// The dashboard signs its own requests following a client-side route change.
// Observe only the chosen endpoints and leave the original response untouched.
function observeCreator(id, paths, noteId, keyFor, route) {
    if (location.origin !== 'https://creator.xiaohongshu.com' || /^\/(?:login|passport)(?:\/|$)/.test(location.pathname)) return 'auth';
    if (!/^\/statistics(?:\/|$)/.test(location.pathname) || window.__opencliCreatorCapture) return 'unavailable';
    let targetUrl;
    try {
        if (typeof route !== 'string' || !route.trim()) return 'invalid_route';
        targetUrl = new URL(route, location.origin);
    } catch {
        return 'invalid_route';
    }
    if (targetUrl.origin !== location.origin || targetUrl.username || targetUrl.password) return 'invalid_route';
    const targetRoute = targetUrl.pathname + targetUrl.search + targetUrl.hash;
    const records = Object.create(null);
    const originalFetch = window.fetch;
    const originalOpen = XMLHttpRequest.prototype.open;
    const key = raw => keyFor(raw, paths, noteId);
    const save = (name, status, body) => {
        if (window.__opencliCreatorCapture?.id === id) records[name] = { status, ok: status >= 200 && status < 300, body };
    };
    const wrappedFetch = async function (...args) {
        const response = await originalFetch.apply(this, args);
        try {
            const name = key(args[0]?.url ?? args[0]);
            if (name && (!response.url || key(response.url) === name)) {
                response.clone().text().then(body => save(name, response.status, body)).catch(() => {});
            }
        } catch { /* Observation must not change the dashboard response. */ }
        return response;
    };
    const wrappedOpen = function (method, url, ...rest) {
        const result = originalOpen.call(this, method, url, ...rest);
        const name = key(url);
        if (name) this.addEventListener('load', () => {
            try {
                if (this.responseURL && key(this.responseURL) !== name) return;
                const body = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
                save(name, this.status, body);
            } catch { /* A non-text response cannot supply analytics. */ }
        }, { once: true });
        return result;
    };
    function restore() {
        if (window.fetch === wrappedFetch) window.fetch = originalFetch;
        if (XMLHttpRequest.prototype.open === wrappedOpen) XMLHttpRequest.prototype.open = originalOpen;
        if (window.__opencliCreatorCapture?.id === id) delete window.__opencliCreatorCapture;
        window.removeEventListener('pagehide', restore);
    }
    window.__opencliCreatorCapture = {
        id, restore,
        get records() {
            const current = new URL(location.href);
            if (noteId) {
                if (current.pathname !== '/statistics/note-detail' || current.searchParams.getAll('noteId').join() !== noteId) return null;
            } else if (current.pathname !== targetUrl.pathname) return null;
            return records;
        },
    };
    window.addEventListener('pagehide', restore, { once: true });
    window.fetch = wrappedFetch;
    XMLHttpRequest.prototype.open = wrappedOpen;
    history.pushState({}, '', targetRoute);
    window.dispatchEvent(new PopStateEvent('popstate'));
    return 'ready';
}

export function parseCaptureMapPayload(raw) {
    const payload = unwrapEvaluateResult(raw);
    try {
        const map = typeof payload === 'string' ? JSON.parse(payload) : payload;
        if (map && typeof map === 'object' && !Array.isArray(map)) return map;
    } catch { /* Surface the same error for an invalid bridge envelope. */ }
    throw new CommandExecutionError('Creator Center capture is no longer available.', 'Check the current dashboard and retry.');
}

export async function withCreatorCapture(page, paths, noteId, collect, options = {}) {
    await page.goto('https://creator.xiaohongshu.com/statistics');
    const id = JSON.stringify(randomUUID());
    const current = `window.__opencliCreatorCapture?.id === ${id}`;
    const route = options.route ?? (noteId ? '/statistics/note-detail?noteId=' + noteId : '/statistics/data-analysis?source=official');
    const read = async () => parseCaptureMapPayload(await page.evaluate(
        `${current} ? window.__opencliCreatorCapture.records : null`,
    ));
    try {
        const status = unwrapEvaluateResult(await (page.evaluateOnce ?? page.evaluate).call(page,
            `(${observeCreator})(${id}, ${JSON.stringify(paths)}, ${JSON.stringify(noteId)}, ${captureKey}, ${JSON.stringify(route)})`));
        if (status === 'auth') throw new AuthRequiredError('creator.xiaohongshu.com');
        if (status === 'invalid_route') throw new CommandExecutionError('Creator Center capture rejected a non-same-origin route.');
        if (status !== 'ready') throw new CommandExecutionError('Creator Center did not open the analytics dashboard.');
        return await collect(read);
    } finally {
        try {
            await page.evaluate(`${current} && window.__opencliCreatorCapture.restore()`);
        } catch { /* A discarded document also releases its hooks. */ }
    }
}
