import { evaluateOnce } from '@jackwener/opencli/browser/utils';
import { AuthRequiredError, CliError, CommandExecutionError, EXIT_CODES } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
import { pageReadError } from '../../_shared/browser-errors.js';
import { unwrapBrowserResult } from '../../_shared/search-adapter.js';

// Runs in the page. Instagram answers a retired route or a logged-out request
// with an HTML document, so the body is parsed here instead of trusted as JSON.
async function requestInstagram({ path }) {
    if (location.origin !== 'https://www.instagram.com') return { kind: 'route' };
    let status;
    let text;
    try {
        const response = await fetch(path, { credentials: 'include', headers: { 'X-IG-App-ID': '936619743392459' } });
        status = response.status;
        text = await response.text();
    } catch { return { kind: 'network' }; }
    let json = null;
    try { json = JSON.parse(text); } catch { /* an HTML document */ }
    const reason = json ? String(json.message ?? '') : text;
    const failed = status >= 400 || !json || json.status === 'fail';
    // A 403 alone can also deny permission to a logged-in viewer.
    if (status === 401 || (status === 403 && json?.require_login === true)
        || (failed && status !== 404 && /accounts\/login|login_required|challenge_required|checkpoint_required/i.test(reason))) {
        return { kind: 'auth' };
    }
    if (status === 429 || (failed && /wait a few minutes|feedback_required/i.test(reason))) return { kind: 'rate' };
    if (status >= 400) return { kind: 'http', status, message: json ? reason.slice(0, 200) : '' };
    if (!json || typeof json !== 'object') return { kind: 'malformed' };
    return json.status === 'fail' ? { kind: 'rejected' } : { kind: 'ok', json };
}

/** Read an Instagram web API path from the open instagram.com page. */
export async function instagramRequest(page, label, path) {
    const hint = 'Check the account in Instagram. Wait before retrying.';
    let result;
    try {
        result = unwrapBrowserResult(await evaluateOnce(page, `(${requestInstagram.toString()})(${JSON.stringify({ path })})`));
    } catch (error) {
        throw pageReadError(error, `${label} request failed.`, hint);
    }
    switch (result?.kind) {
        case 'ok': return result.json;
        case 'auth': throw new AuthRequiredError('www.instagram.com');
        case 'rate': throw new CliError('RATE_LIMITED', 'Instagram rate-limited this request. Please wait a few minutes.', 'Wait before retrying. No automatic retry was attempted.', EXIT_CODES.TEMPFAIL);
        case 'http': throw new CommandExecutionError(`${label} failed: HTTP ${result.status}${result.message ? ` (${result.message})` : ''}`, hint);
        case 'rejected': throw new CommandExecutionError(`${label} was rejected by Instagram.`, hint);
        case 'route': throw new CommandExecutionError('Instagram did not open the requested page.', hint);
        case 'network': throw new CommandExecutionError(`${label} request failed.`, hint);
    }
    throw new CommandExecutionError(`${label} returned a malformed response.`, hint);
}

/**
 * Follow `next_max_id` until `limit` rows or the end of the list. `collect`
 * takes the rows of one page and returns how many distinct rows it has so far.
 */
export async function readInstagramPages(page, label, { path, params, limit }, collect) {
    const cursors = new Set();
    let cursor = '';
    let total = 0;
    while (true) {
        const query = new URLSearchParams(params);
        if (cursor) query.set('max_id', cursor);
        const data = await instagramRequest(page, label, query.size ? `${path}?${query}` : path);
        const before = total;
        total = collect(data);
        if (total >= limit) return;
        const flag = 'more_available' in data ? 'more_available' : 'has_more';
        const more = data[flag];
        const next = data.next_max_id ?? '';
        if (typeof next !== 'string' && typeof next !== 'number') {
            throw new CommandExecutionError(`${label} returned malformed pagination cursor`);
        }
        if (more != null && typeof more !== 'boolean') {
            throw new CommandExecutionError(`${label} returned malformed ${flag} flag`);
        }
        if (!(more ?? next !== '')) return;
        if (next === '') throw new CommandExecutionError(`${label} returned ${flag} without pagination cursor`);
        cursor = String(next);
        if (total === before || cursors.has(cursor)) {
            if (!total) throw new CommandExecutionError(`${label} returned no rows although Instagram reports more.`, 'Check the account in Instagram. Wait before retrying.');
            log.warn(`${label} stopped advancing after ${total} of ${limit} requested rows although Instagram reports more; the list is incomplete.`);
            return;
        }
        cursors.add(cursor);
        await page.sleep(0.4);
    }
}
