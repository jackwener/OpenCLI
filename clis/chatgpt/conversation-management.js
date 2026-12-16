import { ArgumentError, AuthRequiredError, CommandExecutionError, getErrorMessage } from '@jackwener/opencli/errors';
import {
    CHATGPT_DOMAIN,
    CHATGPT_URL,
    ensureChatGPTLogin,
    requireObjectEvaluateResult,
    unwrapEvaluateResult,
} from './utils.js';

const ID = '[A-Za-z0-9_-]{8,}';
const CONVERSATION_PATH = new RegExp(`^/(?:g/g-p-[A-Za-z0-9_-]+/)?c/(${ID})$`);
const ID_OR_URL = 'Conversation ID or full https://chatgpt.com conversation URL, including project URLs';
const ARCHIVED_CHATS_PATH = '/settings/archived-chats';

// Project URLs can include an optional human-readable slug. The UI links
// to the same project by its canonical ID without that slug.
function conversationRouteKey(path) {
    return path.replace(/^\/g\/(g-p-[0-9a-f]{32})(?:-[A-Za-z0-9_-]+)?\/c\//, '/g/$1/c/');
}

export const conversationTargetArg = { name: 'id', positional: true, required: true, help: ID_OR_URL };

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

// Runs in the browser. Each action resolves the current control again and
// verifies its scope in the same evaluation that activates it.
function conversationUI({ step, origin, pathPattern, path, title, archivePath }) {
    const readiness = step === 'rename-ready' || step === 'archive-ready' || step === 'sidebar-ready';
    if (readiness) step = step.slice(0, -6);
    const conversationPath = new RegExp(pathPattern);
    const routeKey = value => value.replace(/^\/g\/(g-p-[0-9a-f]{32})(?:-[A-Za-z0-9_-]+)?\/c\//, '/g/$1/c/');
    const sameRoute = (left, right) => routeKey(left) === routeKey(right);
    const controls = 'button, [role="button"], [role="menuitem"]';
    const visible = (el) => {
        if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.visibility === 'visible' && rect.width > 0 && rect.height > 0;
    };
    const matches = (scope, selector, predicate = () => true) =>
        Array.from(scope.querySelectorAll(selector)).filter(el => visible(el) && predicate(el));
    const label = el => (el.getAttribute('aria-label') || el.innerText || el.textContent || el.title || '').trim();
    const named = (scope, selector, name) => matches(scope, selector, el => name.test(label(el)));
    const unavailable = name => readiness ? { matched: false } : { error: `${name} is missing, disabled, or ambiguous.` };
    const enabled = el => el instanceof HTMLElement && !el.closest(':disabled, [aria-disabled="true"], [data-disabled]');
    const click = (nodes, name) => {
        if (nodes.length !== 1 || !enabled(nodes[0])) return unavailable(name);
        if (readiness) return { matched: true };
        nodes[0].click();
        return { ok: true };
    };
    const isConversationLink = (link, targetPath) => link.matches('a[href]') && link.origin === origin
        && !link.username && !link.password
        && !link.hash
        && (targetPath ? sameRoute(link.pathname, targetPath) : conversationPath.test(link.pathname));
    const links = (scope, targetPath) => matches(scope, 'a[href]', link => isConversationLink(link, targetPath));
    const belongsTo = (menu, trigger) => {
        const controlledId = trigger.getAttribute('aria-controls');
        if (controlledId) return menu.id === controlledId;
        const ids = (menu.getAttribute('aria-labelledby') || '').split(/\s+/);
        return trigger.id && ids.includes(trigger.id);
    };
    const menus = trigger => matches(document, '[role="menu"]', menu => belongsTo(menu, trigger));
    const dialogs = () => matches(document, 'dialog, [role="dialog"]');
    const hasHeading = (dialog, name) => (dialog.hasAttribute('aria-label') && name.test(label(dialog)))
        || named(dialog, 'h1, h2, h3, [role="heading"]', name).length === 1;
    const editors = row => matches(row, 'input:not([type]), input[type="text"]');
    const chatTitle = (link) => {
        const copy = link.cloneNode(true);
        copy.querySelectorAll(controls + ', svg').forEach(el => el.remove());
        return copy.textContent.trim();
    };

    if (location.origin !== origin) return { error: 'The browser left chatgpt.com.' };

    // The current settings surface has a dedicated, language-neutral route.
    // An exact link in its archived list is positive evidence, unlike a
    // missing sidebar row. Never interact with controls in this list.
    if (step === 'verify-archive' && location.pathname === archivePath) {
        const panel = matches(document, '[data-settings-panel-slug="archived-chats"]');
        // Archived project chats may be listed with their globally unique
        // conversation ID in a standalone /c/<id> URL.
        const archived = links(document).filter(link => (sameRoute(link.pathname, path)
            || link.pathname === `/c/${path.match(conversationPath)?.[1]}`) && link.closest('section')
            && !link.closest('nav, [role="navigation"], [data-sidebar-chatgpt-conversation-key]'));
        if (panel.length !== 1 || archived.length !== 1) return { matched: false };
        // Require an Unarchive control on the exact archived row. Do not
        // count a link to the current chat in some other settings content.
        for (let row = archived[0].parentElement; row && row !== document.body; row = row.parentElement) {
            if (links(row).length !== 1) break;
            const unarchive = matches(row, 'button[data-archived-chat-unarchive="true"]');
            if (unarchive.length) return { matched: unarchive.length === 1 && enabled(unarchive[0]) };
        }
        return { matched: false };
    }

    if (step === 'profile' || step === 'settings') {
        if (dialogs().length) return unavailable('ChatGPT profile menu');
        const profile = matches(document, '[data-testid="profile-button"]');
        if (step === 'profile') return click(profile, 'ChatGPT profile button');
        if (profile.length !== 1) return unavailable('ChatGPT profile button');
        const menu = menus(profile[0]);
        if (menu.length !== 1) return unavailable('ChatGPT profile menu');
        return click(named(menu[0], '[role="menuitem"]', /^Settings$/i), 'Settings');
    }
    if (step === 'archive-list' || step === 'verify-archive') {
        const name = step === 'archive-list' ? /^Settings$/i : /^Archived chats$/i;
        const scopes = dialogs().filter(dialog => hasHeading(dialog, name));
        if (step === 'archive-list') {
            if (scopes.length !== 1) return unavailable('Settings dialog');
            const scope = scopes[0];
            const entry = named(scope, controls, /^Archived chats$/i);
            if (entry.length) return click(entry, 'Archived chats');
            const sections = named(scope, 'h2, h3, [role="heading"], label', /^Archived chats$/i);
            if (sections.length !== 1) return unavailable('Archived chats');
            const row = sections[0].closest('li, tr, [role="row"], [role="listitem"]');
            return click(row ? named(row, controls, /^Manage$/i) : [], 'Archived chats Manage button');
        }
        if (scopes.length === 0) return { matched: false };
        if (scopes.length !== 1) return unavailable('Archived chats dialog');
        const archived = links(scopes[0], path);
        if (!archived.length) return { matched: false };
        if (archived.length !== 1) return unavailable('Archived conversation link');
        const row = archived[0].closest('li, tr, [role="row"], [role="listitem"]');
        if (!row || links(row).length !== 1) return unavailable('Archived conversation row');
        const unarchive = named(row, controls, /^Unarchive(?: conversation)?$/i);
        return { matched: unarchive.length === 1 && enabled(unarchive[0]) };
    }

    if (!sameRoute(location.pathname, path)) return { error: 'The browser left the verified conversation.' };
    if (dialogs().length) return unavailable('Conversation controls');

    const conversationId = path.match(conversationPath)?.[1];
    const rowKey = `chatgpt:conversation:${conversationId}`;
    const keyedRows = matches(document, '[data-sidebar-chatgpt-conversation-key]',
        row => row.getAttribute('data-sidebar-chatgpt-conversation-key') === rowKey);
    if (keyedRows.length > 1) return unavailable('Exact conversation row');
    // The same chat may also appear in a pinned/recents section. Prefer its
    // unique keyed row, but still require a matching conversation route.
    const candidates = keyedRows.length === 1 ? links(keyedRows[0], path)
        : links(document, path).filter(link => link.closest('nav, [role="navigation"], [data-sidebar-item="true"]'));
    if (step === 'sidebar' && candidates.length === 0) {
        if (readiness) return { matched: false };
        const toggle = matches(document, 'button[aria-controls="app-shell-sidebar"][aria-expanded="false"]');
        if (toggle.length) return click(toggle, 'Sidebar opener');
        const open = named(document, 'button', /^(?:open|show) sidebar$|^(?:打开|展开)(?:侧边栏|边栏)$/i);
        return click(open, 'Sidebar opener (the exact conversation link is not visible)');
    }
    if (step === 'verify-title' && candidates.length === 0) return { matched: false };
    // Inline rename replaces the link with an input. In that state the
    // exact row key and editor marker preserve the conversation identity.
    const editingKeyedRow = step === 'save-title' && candidates.length === 0 && keyedRows.length === 1
        && keyedRows[0].querySelector('[data-inline-rename-input="true"]');
    if (candidates.length !== 1 && !editingKeyedRow) return unavailable('Exact conversation link');
    const link = candidates[0];
    const row = editingKeyedRow ? keyedRows[0] : link.closest('[data-sidebar-chatgpt-conversation-key], [data-sidebar-item="true"], li, [role="listitem"]') || link;
    if (keyedRows.length === 1 && row !== keyedRows[0]) return unavailable('Exact conversation row');
    const rowLinks = links(row);
    if (row === link) rowLinks.push(link);
    if (rowLinks.length !== (editingKeyedRow ? 0 : 1)) return unavailable('Exact conversation row');

    if (step === 'sidebar') return readiness ? { matched: true } : { ok: true };
    if (step === 'verify-title') return { matched: editors(row).length === 0 && chatTitle(link) === title };
    if (step === 'save-title') {
        const fields = editingKeyedRow ? matches(row, 'input[data-inline-rename-input="true"]') : editors(row);
        if (fields.length !== 1 || !enabled(fields[0]) || fields[0].readOnly) return unavailable('Inline title editor');
        const input = fields[0];
        const saveName = /^(?:Save|Save title)$/i;
        const save = named(row, 'button, [role="button"]', saveName);
        if (save.length > 1 || (save.length === 1 && !enabled(save[0]))) return unavailable('Save title');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, title);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const identityPreserved = editingKeyedRow
            ? row.getAttribute('data-sidebar-chatgpt-conversation-key') === rowKey
            : link.isConnected && sameRoute(link.pathname, path);
        if (input.value !== title || !input.isConnected || !sameRoute(location.pathname, path)
            || !identityPreserved || !row.contains(input)) {
            return { error: 'The title editor changed while entering the new title.' };
        }
        if (save.length) return click(named(row, 'button, [role="button"]', saveName), 'Save title');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
        return { ok: true };
    }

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
    // Match the declared shortcut on the menu item, not translated text or
    // focus-dependent keystrokes. Nested submenus are not action candidates.
    const shortcut = step === 'rename' ? 'R' : 'A';
    const shortcutItems = matches(menu[0], '[role="menuitem"][aria-keyshortcuts]',
        item => item.closest('[role="menu"]') === menu[0]);
    if (shortcutItems.length) {
        const actions = shortcutItems.filter(item => item.getAttribute('aria-keyshortcuts').trim().toUpperCase() === shortcut);
        if (actions.length !== 1 || actions[0].matches('a[href], [aria-haspopup="menu"]')) return unavailable(step);
        const result = click(actions, step);
        return result.ok ? { ...result, shortcut: true } : result;
    }
    const name = step === 'rename' ? /^Rename$/i : /^Archive$/i;
    const actions = named(menu[0], '[role="menuitem"]', name);
    if (actions.length !== 1 || actions[0].matches('a[href]')) return unavailable(step);
    const text = (actions[0].innerText || actions[0].textContent || '').trim();
    if (text && !name.test(text)) return unavailable(step);
    return click(actions, step);
}

async function runUI(page, step, path, title, { action = false } = {}) {
    const input = { step, origin: CHATGPT_URL, pathPattern: CONVERSATION_PATH.source, path, title, archivePath: ARCHIVED_CHATS_PATH };
    const script = `(${conversationUI.toString()})(${JSON.stringify(input)})`;
    const payload = action ? await page.evaluateOnce(script) : await page.evaluate(script);
    const result = requireObjectEvaluateResult(unwrapEvaluateResult(payload), `chatgpt ${step}`);
    if (result.error) {
        throw new CommandExecutionError(result.error, 'Check the exact conversation and its controls in the ChatGPT web UI.');
    }
    if (action && result.ok !== true) throw new CommandExecutionError(`ChatGPT did not acknowledge ${step}.`);
    return result;
}

async function openTarget(page, target) {
    await page.goto(CHATGPT_URL + (target.path ?? `/c/${target.id}`), { settleMs: 2000 });
    const { url } = await ensureChatGPTLogin(page, 'Sign in to ChatGPT to manage a conversation.');
    if (typeof url !== 'string' || !URL.canParse(url)) {
        throw new CommandExecutionError('Could not verify the current ChatGPT conversation URL.');
    }
    const current = new URL(url);
    if (['auth.openai.com', 'auth0.openai.com'].includes(current.hostname)
        || (current.origin === CHATGPT_URL && /^\/auth\/(?:login|sign-?in)(?:\/|$)/i.test(current.pathname))) {
        throw new AuthRequiredError(CHATGPT_DOMAIN, 'ChatGPT redirected to sign-in.');
    }
    if (current.origin !== CHATGPT_URL || current.pathname.match(CONVERSATION_PATH)?.[1] !== target.id
        || (target.path && conversationRouteKey(current.pathname) !== conversationRouteKey(target.path))) {
        throw new CommandExecutionError('ChatGPT did not open the exact requested conversation.',
            'Open the chat in the browser and copy its complete URL.');
    }
    return current.pathname;
}

async function waitForState(page, step, path, title) {
    for (let attempt = 0; attempt < 10; attempt++) {
        if ((await runUI(page, step, path, title)).matched === true) return;
        if (attempt < 9) await page.sleep(0.5);
    }
    throw new CommandExecutionError('The expected conversation state did not appear.');
}

async function prepareSidebar(page, path, title, action) {
    // Login readiness does not imply the project/sidebar data is mounted.
    try { await waitForState(page, 'sidebar-ready', path, title); }
    catch (error) {
        if (!(error instanceof CommandExecutionError) || error.message !== 'The expected conversation state did not appear.') throw error;
    }
    await action('sidebar');
    await waitForState(page, 'sidebar-ready', path, title);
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

    const path = await openTarget(page, target);
    const action = step => runUI(page, step, path, title, { action: true });
    await prepareSidebar(page, path, title, action);
    await action('conversation-menu');

    try {
        // Native popover contents can mount after the trigger acknowledges
        // the click. Observe readiness without replaying either write action.
        await waitForState(page, `${command}-ready`, path, title);
        const result = await action(command);
        if (command === 'rename') {
            await action('save-title');
            await waitForState(page, 'verify-title', path, title);
            // Browser Bridge skips same-URL navigation. Leave the conversation
            // first so the next observation comes from a fresh page.
            await page.goto(CHATGPT_URL, { settleMs: 2000 });
            await openTarget(page, { ...target, path });
            await prepareSidebar(page, path, title, action);
            await waitForState(page, 'verify-title', path, title);
        } else if (result.shortcut === true) {
            await page.goto(CHATGPT_URL + ARCHIVED_CHATS_PATH, { settleMs: 2000 });
            await waitForState(page, 'verify-archive', path, title);
        } else {
            await action('profile');
            await action('settings');
            await action('archive-list');
            await waitForState(page, 'verify-archive', path);
        }
    } catch (error) {
        throw new CommandExecutionError(
            `ChatGPT ${command} could not be confirmed. ${getErrorMessage(error)}`,
            'Check this exact conversation in ChatGPT before running the command again.',
        );
    }

    const result = { Id: target.id, Url: CHATGPT_URL + path };
    return [command === 'rename' ? { ...result, Title: title } : { ...result, Archived: true }];
}
