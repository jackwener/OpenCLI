import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, getErrorMessage } from '@jackwener/opencli/errors';
import { CHATGPT_DOMAIN, CHATGPT_URL, unwrapEvaluateResult } from './utils.js';

const ID = '[A-Za-z0-9_-]{8,}';
const CONVERSATION_PATH = new RegExp(`^/(?:g/g-p-[A-Za-z0-9_-]+/)?c/(${ID})$`);
const ID_OR_URL = 'Conversation ID or full https://chatgpt.com conversation URL, including project URLs';
const AUTH_PATH = /^\/auth\/(?:login|sign-?in)(?:\/|$)/i;
const SIGN_IN = 'Sign in to ChatGPT to manage a conversation.';
const UNCHANGED = 'The conversation was not changed.';
const UNCONFIRMED_HINT = 'Check this exact conversation in ChatGPT before running the command again.';
const RESULT_UNKNOWN = 'command_result_unknown';
// Bridge errors raised before any page code ran: the request was never sent.
const NOT_DISPATCHED = new Set(['command_expired', 'attach_failed', 'tab_gone']);

export const conversationTargetArg = { name: 'id', positional: true, required: true, help: ID_OR_URL };
// Opening the chat, the UI steps and the confirmation polling can exceed the
// default browser command ceiling on a slow page.
export const conversationTimeoutArg = { name: 'timeout', type: 'int', default: 180, help: 'Max seconds for the command, including verification' };

function parseTarget(value) {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (new RegExp(`^${ID}$`).test(raw)) return { id: raw, path: null };

    // Validate the literal route before URL normalization. Query and fragment
    // are not part of the chat identity and are not passed to navigation.
    const path = raw.match(/^https:\/\/chatgpt\.com(\/[^?#]*)/i)?.[1];
    const id = path?.match(CONVERSATION_PATH)?.[1];
    if (id) return { id, path };

    throw new ArgumentError(`Expected a ${ID_OR_URL.toLowerCase()}.`,
        'Use https://chatgpt.com/c/<id> or https://chatgpt.com/g/g-p-<project>/c/<id>.');
}

// Runs in the browser. Checks the page's own ChatGPT session and, given an
// ID, reads that conversation or applies `patch` to it through the endpoint
// the ChatGPT web app itself uses. The conversation ID is the only identity.
// Redirects are refused, so no request can move to another conversation,
// and the browser cache is bypassed, so every read is the saved record.
async function conversationApi({ origin, authPath, id, patch }) {
    const options = { credentials: 'include', cache: 'no-store', redirect: 'error' };
    // A sign-in page is a signed-out session, before or after the write.
    if (/^auth0?\.openai\.com$/.test(location.hostname)
        || (location.origin === origin && new RegExp(authPath, 'i').test(location.pathname))) return { auth: true };
    if (location.origin !== origin) return { error: 'The browser left chatgpt.com.' };
    let accessToken;
    try {
        const session = await fetch('/api/auth/session', options);
        if (session.status === 401 || session.status === 403) return { auth: true };
        if (session.status === 429) return { status: 429 };
        if (!session.ok) return { error: `ChatGPT session check failed (HTTP ${session.status}).` };
        const body = await session.json();
        if (!body || typeof body !== 'object') return { error: 'ChatGPT returned an unreadable session.' };
        // A readable session without a user is ChatGPT's signed-out state.
        if (!body.user?.id || typeof body.accessToken !== 'string' || !body.accessToken) return { auth: true };
        accessToken = body.accessToken;
    } catch (error) {
        return { error: `ChatGPT session check failed: ${error?.message ?? error}` };
    }
    if (!id) return { ok: true };

    const url = `/backend-api/conversation/${encodeURIComponent(id)}`;
    const headers = { authorization: `Bearer ${accessToken}` };
    if (patch) {
        let response;
        // From here on the request may have reached ChatGPT.
        try {
            response = await fetch(url, { ...options, method: 'PATCH', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(patch) });
        } catch (error) {
            return { sent: true, reason: `The request failed: ${error?.message ?? error}` };
        }
        const body = await response.json().catch(() => null);
        if (response.status === 401) return { auth: true, sent: true };
        if (response.ok && body?.success === true) return { ok: true };
        return { sent: true, status: response.status };
    }
    let response;
    try { response = await fetch(url, { ...options, headers }); }
    catch (error) { return { error: `ChatGPT conversation read failed: ${error?.message ?? error}` }; }
    if (response.status === 401) return { auth: true };
    if (response.status === 403 || response.status === 404 || response.status === 429) return { status: response.status };
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.conversation_id !== id || typeof body.title !== 'string' || typeof body.is_archived !== 'boolean') {
        return { error: `ChatGPT returned HTTP ${response.status} without a complete conversation record.` };
    }
    return { ok: true, conversation: { title: body.title, archived: body.is_archived, project: body.gizmo_id } };
}

// Runs in the browser. Each action resolves the current control again and
// verifies its scope in the same evaluation that activates it. Controls are
// located by route, data attributes, ARIA relations and declared keyboard
// shortcuts only, never by translated text or menu position.
function conversationUI({ step, origin, pathPattern, id, title }) {
    const readiness = step.endsWith('-ready');
    if (readiness) step = step.slice(0, -6);
    // ChatGPT may move a chat between /c/<id> and its project route, with or
    // without a project slug; the conversation ID stays the same.
    const conversationPath = new RegExp(pathPattern);
    const idOf = pathname => pathname.match(conversationPath)?.[1];
    const visible = (el) => {
        if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.visibility === 'visible' && rect.width > 0 && rect.height > 0;
    };
    const matches = (scope, selector, predicate = () => true) =>
        Array.from(scope.querySelectorAll(selector)).filter(el => visible(el) && predicate(el));
    const unavailable = name => readiness ? { matched: false } : { error: `${name} is missing, disabled, or ambiguous.` };
    const enabled = el => el instanceof HTMLElement && !el.closest(':disabled, [aria-disabled="true"], [data-disabled]');
    const click = (nodes, name) => {
        if (nodes.length !== 1 || !enabled(nodes[0])) return unavailable(name);
        if (readiness) return { matched: true };
        nodes[0].click();
        return { ok: true };
    };
    const links = scope => matches(scope, 'a[href]', link => link.origin === origin
        && !link.username && !link.password && !link.hash && conversationPath.test(link.pathname));
    const belongsTo = (menu, trigger) => {
        const controlledId = trigger.getAttribute('aria-controls');
        if (controlledId) return menu.id === controlledId;
        const ids = (menu.getAttribute('aria-labelledby') || '').split(/\s+/);
        return trigger.id && ids.includes(trigger.id);
    };
    const menus = trigger => matches(document, '[role="menu"]', menu => belongsTo(menu, trigger));
    // Any open text field blocks an action; only the marked one is ever edited.
    const editors = row => matches(row, 'input:not([type]), input[type="text"]');

    if (location.origin !== origin) return { error: 'The browser left chatgpt.com.' };
    if (idOf(location.pathname) !== id) return { error: 'The browser left the requested conversation.' };
    if (matches(document, 'dialog, [role="dialog"]').length) return unavailable('Conversation controls');

    // The sidebar row keyed by the conversation ID is the only accepted scope.
    // Without it nothing acts; a pinned/recents duplicate makes it ambiguous.
    const rowKey = `chatgpt:conversation:${id}`;
    const keyedRows = matches(document, '[data-sidebar-chatgpt-conversation-key]',
        row => row.getAttribute('data-sidebar-chatgpt-conversation-key') === rowKey);
    if (keyedRows.length > 1) return unavailable('Exact conversation row');
    if (keyedRows.length === 0) {
        if (step !== 'sidebar' || readiness) return unavailable('Exact conversation row');
        const toggles = matches(document, 'button[aria-controls="app-shell-sidebar"][aria-expanded="false"]');
        return click(toggles, 'Sidebar opener (the exact conversation row is not visible)');
    }
    const row = keyedRows[0];
    const rowLinks = links(row);
    const link = rowLinks.length === 1 && idOf(rowLinks[0].pathname) === id ? rowLinks[0] : null;

    // Inline rename replaces the link with the marked input. The row key
    // keeps the conversation identity while the link is gone.
    if (step === 'save-title') {
        const fields = rowLinks.length > (link ? 1 : 0) ? [] : matches(row, 'input[data-inline-rename-input="true"]');
        if (fields.length !== 1 || !enabled(fields[0]) || fields[0].readOnly) return unavailable('Inline title editor');
        if (readiness) return { matched: true };
        const input = fields[0];
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, title);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        if (input.value !== title || !input.isConnected || idOf(location.pathname) !== id || !row.isConnected
            || row.getAttribute('data-sidebar-chatgpt-conversation-key') !== rowKey || !row.contains(input)) {
            return { error: 'The title editor changed while entering the new title.' };
        }
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        return { ok: true };
    }
    if (!link) return unavailable('Exact conversation link');
    if (step === 'sidebar') return readiness ? { matched: true } : { ok: true };

    const triggers = matches(row, 'button[aria-haspopup="menu"], [role="button"][aria-haspopup="menu"]',
        node => !node.closest('[role="menu"]') && node.getAttribute('role') !== 'menuitem');
    if (triggers.length !== 1 || !enabled(triggers[0])) return unavailable('Conversation options button');
    const menu = menus(triggers[0]);
    if (step === 'conversation-menu') {
        if (menu.length || triggers[0].getAttribute('aria-expanded') === 'true' || editors(row).length) {
            return unavailable('Closed conversation options button');
        }
        return click(triggers, 'Conversation options button');
    }
    if (step !== 'rename' && step !== 'archive') return { error: 'Unsupported conversation action.' };
    if (menu.length !== 1 || editors(row).length) return unavailable('Conversation options menu');
    // Match the shortcut declared on the menu item, not translated text,
    // item order or focus-dependent keystrokes. Submenus and links never act.
    const shortcut = step === 'rename' ? 'R' : 'A';
    const actions = matches(menu[0], '[role="menuitem"][aria-keyshortcuts]', item => item.closest('[role="menu"]') === menu[0]
        && item.getAttribute('aria-keyshortcuts').trim().toUpperCase() === shortcut);
    if (actions.length !== 1 || actions[0].matches('a[href], [aria-haspopup="menu"]')) {
        return unavailable(`${step === 'rename' ? 'Rename' : 'Archive'} menu item with shortcut ${shortcut}`);
    }
    return click(actions, step);
}

const browserScript = (fn, input) => `(${fn.toString()})(${JSON.stringify(input)})`;
const apiScript = input => browserScript(conversationApi, { origin: CHATGPT_URL, authPath: AUTH_PATH.source, ...input });
const typedError = error => error instanceof CliError && error.code !== RESULT_UNKNOWN && error.code !== 'COMMAND_EXEC';

// Before the write nothing has changed, whatever the bridge reports.
function beforeWrite(step, error) {
    if (error instanceof CliError && error.code !== RESULT_UNKNOWN && !NOT_DISPATCHED.has(error.code)) return error;
    return new CommandExecutionError(`ChatGPT did not complete ${step}. ${getErrorMessage(error)}`, UNCHANGED);
}

// After the write, typed errors such as AuthRequiredError and TimeoutError
// keep their meaning. Anything else leaves the result unknown; the write is
// never replayed.
function unconfirmed(command, error) {
    if (typedError(error)) return error;
    return new CliError(RESULT_UNKNOWN, `ChatGPT ${command} could not be confirmed. ${getErrorMessage(error)}`, UNCONFIRMED_HINT);
}

async function evaluate(page, step, script) {
    try { return unwrapEvaluateResult(await page.evaluate(script)); }
    catch (error) { throw beforeWrite(step, error); }
}

// ChatGPT limits requests. Asking again only extends the limit, so the
// command stops at once, before or after the write.
function checkRateLimit(result) {
    if (result?.status === 429) {
        throw Object.assign(new CommandExecutionError('ChatGPT is limiting requests (HTTP 429).',
            `${UNCHANGED} Wait a few minutes, then run the command again.`), { status: 429 });
    }
}

// Signed out, ChatGPT either redirects to a sign-in route or serves a
// session without a user. Both are checked; page text is never read.
async function requireSession(page) {
    const result = await evaluate(page, 'the sign-in check', apiScript({}));
    if (result?.auth === true) throw new AuthRequiredError(CHATGPT_DOMAIN, SIGN_IN);
    checkRateLimit(result);
    if (result?.ok !== true) throw new CommandExecutionError(result?.error ?? 'Could not check the ChatGPT session.');
}

// Reads the saved record. A 403/404 or an incomplete record is a
// CommandExecutionError that carries the HTTP status when there is one.
async function readConversation(page, id) {
    const result = await evaluate(page, 'the conversation check', apiScript({ id }));
    if (result?.auth === true) throw new AuthRequiredError(CHATGPT_DOMAIN, SIGN_IN);
    checkRateLimit(result);
    if (result?.status === 403 || result?.status === 404) {
        throw Object.assign(new CommandExecutionError(
            `ChatGPT does not give the signed-in account access to this conversation (HTTP ${result.status}).`,
            `Check the ID or URL and the signed-in account. ${UNCHANGED}`), { status: result.status });
    }
    const state = result?.conversation;
    if (result?.ok !== true || typeof state?.title !== 'string' || typeof state?.archived !== 'boolean') {
        throw new CommandExecutionError(result?.error ?? 'ChatGPT returned no conversation state.');
    }
    return state;
}

// Reading changes nothing, so a read that failed in transit (for example while
// ChatGPT moves the page to the chat's final route) is tried again before the
// write. Sign-in, access, request-limit and timeout errors end it at once.
async function readBeforeWrite(page, id) {
    for (let attempt = 1; ; attempt++) {
        try { return await readConversation(page, id); }
        catch (error) {
            if (attempt >= 5 || typedError(error) || error.status) throw error;
            await page.sleep(1);
        }
    }
}

// A UI step before the write. A missing control may also mean that the
// session ended between steps, so that is checked before reporting it.
async function runUI(page, step, target) {
    const input = { step, origin: CHATGPT_URL, pathPattern: CONVERSATION_PATH.source, id: target.id, title: target.title };
    const readiness = step.endsWith('-ready');
    let result;
    try {
        const script = browserScript(conversationUI, input);
        result = unwrapEvaluateResult(await (readiness ? page.evaluate(script) : page.evaluateOnce(script)));
    } catch (error) { throw beforeWrite(step, error); }
    if (readiness ? typeof result?.matched === 'boolean' && !result.error : result?.ok === true) return result;
    await requireSession(page);
    throw new CommandExecutionError(result?.error ?? `ChatGPT did not complete ${step}.`,
        `${UNCHANGED} Check its controls in the ChatGPT web UI.`);
}

async function waitFor(page, step, target, what, attempts = 10) {
    for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt) await page.sleep(0.5);
        if ((await runUI(page, `${step}-ready`, target)).matched) return;
    }
    await requireSession(page);
    throw new CommandExecutionError(`ChatGPT did not show ${what}.`, `${UNCHANGED} Check its controls in the ChatGPT web UI.`);
}

async function openPage(page, path) {
    try { await page.goto(CHATGPT_URL + path, { settleMs: 2000 }); }
    catch (error) { throw beforeWrite('opening the page', error); }
    await requireSession(page);
    const url = await evaluate(page, 'reading the page URL', 'location.href');
    if (typeof url !== 'string' || !URL.canParse(url) || new URL(url).origin !== CHATGPT_URL) {
        throw new CommandExecutionError('Could not verify the current ChatGPT URL.');
    }
    return new URL(url);
}

// The one write of a command, sent at most once. Returns null when ChatGPT
// acknowledged it, otherwise why the outcome is open.
async function writeOnce(page, step, script) {
    let result;
    try { result = unwrapEvaluateResult(await page.evaluateOnce(script)); }
    catch (error) {
        if (NOT_DISPATCHED.has(error?.code)) throw beforeWrite(step, error);
        if (typedError(error)) throw error;
        return error;
    }
    if (result?.ok === true) return null;
    if (result?.auth === true) throw new AuthRequiredError(CHATGPT_DOMAIN, SIGN_IN);
    if (result?.sent === true) {
        return Object.assign(new Error(result.reason ?? `ChatGPT answered ${step} with HTTP ${result.status}.`), { status: result.status });
    }
    // The page scripts report errors before they activate or send anything.
    if (typeof result?.error === 'string') {
        await requireSession(page);
        throw new CommandExecutionError(result.error, UNCHANGED);
    }
    return new Error(`ChatGPT returned no result for ${step}.`);
}

// A 4xx answer other than 408 (request timeout) refuses the request.
const refusal = status => status >= 400 && status < 500 && status !== 408;

// Confirms the write from ChatGPT's own record of the exact conversation,
// also when its receipt was lost. A refusal is reported as such only if the
// last read of the window returned a valid record that still shows no change.
async function confirm(page, command, id, done, lost) {
    let reason = lost ?? new Error('ChatGPT did not report the change.');
    let lastReadValid = false;
    for (let attempt = 0; attempt < 15; attempt++) {
        if (attempt) await page.sleep(1);
        try {
            const state = await readConversation(page, id);
            if (done(state)) return state;
            lastReadValid = true;
        } catch (error) {
            if (typedError(error)) throw error;
            lastReadValid = false;
            // Lost access or a request limit ends the confirmation; a read
            // during navigation is retried.
            if (error.status === 403 || error.status === 429) throw unconfirmed(command, error);
            if (error.status || !reason.status) reason = error;
        }
    }
    if (refusal(lost?.status) && lastReadValid) {
        throw new CommandExecutionError(`ChatGPT refused ${command} (HTTP ${lost.status}).`,
            `The saved conversation record still shows no change. ${UNCHANGED}`);
    }
    throw unconfirmed(command, reason);
}

function outputRow(id, state, field) {
    const project = typeof state.project === 'string' && /^g-p-[A-Za-z0-9]+$/.test(state.project) ? `/g/${state.project}` : '';
    return { conversation_id: id, conversation_url: `${CHATGPT_URL}${project}/c/${id}`, [field]: field === 'title' ? state.title : state.archived };
}

async function renameOrArchive(page, command, target) {
    const field = command === 'rename' ? 'title' : 'archived';
    // ChatGPT may redirect any chat URL, including /c/<id>, to its project
    // route, so only the conversation ID of the opened route is compared.
    const opened = await openPage(page, target.path ?? `/c/${target.id}`);
    if (opened.pathname.match(CONVERSATION_PATH)?.[1] !== target.id) {
        throw new CommandExecutionError('ChatGPT did not open the exact requested conversation.',
            'Open the chat in the browser and copy its complete URL.');
    }
    const before = await readBeforeWrite(page, target.id);
    if (command === 'rename' ? before.title === target.title : before.archived) return outputRow(target.id, before, field);
    if (before.archived) {
        throw new CommandExecutionError('An archived conversation has no sidebar row to rename it from.', `Unarchive it first. ${UNCHANGED}`);
    }

    // Login readiness does not imply the project/sidebar data is mounted.
    try { await waitFor(page, 'sidebar', target, 'the exact conversation row', 30); }
    catch (error) {
        if (!(error instanceof CommandExecutionError)) throw error;
        await runUI(page, 'sidebar', target);
        await waitFor(page, 'sidebar', target, 'the exact conversation row');
    }
    await runUI(page, 'conversation-menu', target);
    // Popover contents can mount after the trigger acknowledges the click.
    await waitFor(page, command, target, `the ${command} menu item`);
    if (command === 'rename') {
        await runUI(page, 'rename', target);
        await waitFor(page, 'save-title', target, 'the inline title editor');
    }
    const step = command === 'rename' ? 'save-title' : 'archive';
    const input = { step, origin: CHATGPT_URL, pathPattern: CONVERSATION_PATH.source, id: target.id, title: target.title };
    const lost = await writeOnce(page, command, browserScript(conversationUI, input));
    const after = await confirm(page, command, target.id, state => (command === 'rename' ? state.title === target.title : state.archived), lost);
    return outputRow(target.id, after, field);
}

// Archived chats have no sidebar row, and no restore control in the UI is
// bound to a conversation ID: rows of the Archived chats list carry no ID
// marker, and a row can even lack its link. Unarchive therefore sends the
// same ID-keyed request as that list's restore button.
async function unarchive(page, target) {
    await openPage(page, '/');
    const before = await readBeforeWrite(page, target.id);
    if (!before.archived) return outputRow(target.id, before, 'archived');
    const lost = await writeOnce(page, 'unarchive',
        apiScript({ id: target.id, patch: { is_archived: false } }));
    const after = await confirm(page, 'unarchive', target.id, state => !state.archived, lost);
    return outputRow(target.id, after, 'archived');
}

export async function manageConversation(page, command, args) {
    const target = parseTarget(args.id);
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    if (command === 'rename' && (!title || /[\r\n]/.test(title))) {
        throw new ArgumentError('The new title must be a nonblank single line.');
    }
    if (typeof page.evaluateOnce !== 'function') {
        throw new CommandExecutionError('ChatGPT conversation management requires a browser with evaluateOnce support.');
    }
    const row = command === 'unarchive' ? await unarchive(page, target) : await renameOrArchive(page, command, { ...target, title });
    return [row];
}
