import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { archiveCommand } from './archive.js';
import { renameCommand } from './rename.js';
import { unarchiveCommand } from './unarchive.js';

const origin = 'https://chatgpt.com';
const id = 'synthetic-target-01';
const twinId = 'synthetic-twin-02';
const project = `g-p-${'1'.repeat(32)}`;
const projectPath = `/g/${project}/c/${id}`;
const sluggedProjectPath = `/g/${project}-fixture-project/c/${id}`;
const sharedTitle = 'Shared fixture title';

// Labels are rendered but never relied on. The last locale uses nonsense
// text, and its Delete item even carries the English "Archive" label.
const LOCALES = {
    en: { rename: 'Rename', archive: 'Archive', pin: 'Pin', move: 'Move to project', del: 'Delete' },
    zh: { rename: '重命名', archive: '归档', pin: '置顶', move: '移至项目', del: '删除' },
    de: { rename: 'Umbenennen', archive: 'Archivieren', pin: 'Anheften', move: 'In Projekt verschieben', del: 'Löschen' },
    fr: { rename: 'Renommer', archive: 'Archiver', pin: 'Épingler', move: 'Déplacer vers un projet', del: 'Supprimer' },
    ja: { rename: '名前を変更する', archive: 'アーカイブする', pin: 'ピン留めする', move: 'プロジェクトに移動する', del: '削除する' },
    decoy: { rename: 'Delete', archive: 'Delete', pin: 'Rename', move: 'Archive', del: 'Archive' },
};

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

/**
 * A minimal model of the current ChatGPT web app: keyed sidebar rows, Radix
 * menus with declared shortcuts, an inline rename input, the session
 * endpoint and the conversation endpoint that holds the saved state. Two
 * chats share a title.
 */
function fixture({
    locale = 'en', inProject = false, archived = [], renameResult = 'persisted', archiveResult = 'archived',
    unarchiveResult = 'restored', redirectToProject = false, loggedIn = true, collapsed = false, hiddenGuestMarker = false,
} = {}) {
    const labels = LOCALES[locale];
    const dom = new JSDOM('', { url: origin, runScripts: 'outside-only' });
    const { document, HTMLElement } = dom.window;
    // JSDOM has no layout; rendered text is the text content here.
    Object.defineProperty(HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
    HTMLElement.prototype.getBoundingClientRect = function () {
        return this.closest('[style*="display:none"]') ? { width: 0, height: 0 } : { width: 120, height: 36 };
    };
    const chats = new Map([
        [id, { title: sharedTitle, archived: archived.includes(id), project: inProject ? project : null, route: inProject ? projectPath : `/c/${id}` }],
        [twinId, { title: sharedTitle, archived: archived.includes(twinId), project: inProject ? project : null, route: inProject ? `/g/${project}/c/${twinId}` : `/c/${twinId}` }],
    ]);
    const spies = { persist: vi.fn(), archive: vi.fn(), unarchive: vi.fn(), destroy: vi.fn(), twin: vi.fn(), patch: vi.fn() };
    // session: 200 | 'anonymous' | 'html' | 'throw' | other HTTP status. read: null | 'no-archived-field' | 403 | 404.
    const state = { session: loggedIn ? 200 : 'anonymous', read: null, patchRedirectTo: null, fetches: [] };
    let pendingRedirect = null;
    const find = selector => document.querySelector(selector);

    const fetch = async (url, init = {}) => {
        const { pathname } = new URL(url, dom.window.location.href);
        state.fetches.push({ pathname, method: init.method ?? 'GET', cache: init.cache, redirect: init.redirect });
        if (pathname === '/api/auth/session') {
            if (state.session === 'throw') throw new TypeError('Failed to fetch');
            if (state.session === 'anonymous') return json(200, {});
            if (state.session === 'html') return { status: 200, ok: true, json: async () => { throw new SyntaxError('Unexpected token <'); } };
            if (state.session !== 200) return json(state.session, {});
            return json(200, { user: { id: 'user-1' }, accessToken: 'token-1' });
        }
        const chatId = decodeURIComponent(pathname.match(/^\/backend-api\/conversation\/([^/]+)$/)?.[1] ?? '');
        if (init.headers?.authorization !== 'Bearer token-1') return json(401, {});
        const chat = chats.get(chatId);
        if (!chat) return json(404, { detail: 'not found' });
        if (init.method === 'PATCH') {
            if (state.patchRedirectTo) {
                // A browser refuses to follow a redirect under redirect: 'error'.
                if (init.redirect === 'error') throw new TypeError('Failed to fetch');
                return fetch(`/backend-api/conversation/${state.patchRedirectTo}`, { ...init });
            }
            const patch = JSON.parse(init.body);
            spies.patch(chatId, patch);
            (chatId === id ? spies.unarchive : spies.twin)(chatId);
            if (unarchiveResult === 'refused') return json(429, { detail: 'rate limited' });
            if (unarchiveResult === 'server-error') return json(500, {});
            if (unarchiveResult === 'committed-500') { chat.archived = patch.is_archived; return json(500, {}); }
            if (unarchiveResult === 'committed-408') { chat.archived = patch.is_archived; return json(408, {}); }
            if (unarchiveResult !== 'unchanged') chat.archived = patch.is_archived;
            return json(200, { success: true });
        }
        if (state.readFailures > 0) { state.readFailures--; throw new dom.window.TypeError('Failed to fetch'); }
        if (typeof state.read === 'number') return json(state.read, { detail: 'no access' });
        const record = { conversation_id: chatId, title: chat.title, is_archived: chat.archived, gizmo_id: chat.project };
        if (state.read === 'no-archived-field') delete record.is_archived;
        return json(200, record);
    };
    dom.window.fetch = fetch;

    const row = ([chatId, chat]) => `
        <div role="listitem" data-sidebar-chatgpt-conversation-key="chatgpt:conversation:${chatId}">
            <div data-sidebar-archive-chatgpt-id="${chatId}" role="group">
                <div data-thread-title-trigger="true"><a data-interactive-row-link="true" href="${chat.route}"><span>${chat.ui ?? chat.title}</span></a></div>
                <div role="presentation"><button type="button" aria-haspopup="menu" aria-expanded="false" id="trigger-${chatId}">⋯</button></div>
            </div>
        </div>`;
    const menu = chatId => `
        <div role="menu" id="menu-${chatId}" aria-labelledby="trigger-${chatId}">
            <div role="menuitem" aria-keyshortcuts="P" data-act="pin">${labels.pin}<span aria-hidden="true">P</span></div>
            <div role="menuitem" aria-keyshortcuts="R" data-act="rename">${labels.rename}<span aria-hidden="true">R</span></div>
            <div role="menuitem" aria-haspopup="menu" data-act="move">${labels.move}</div>
            <div role="menuitem" aria-keyshortcuts="A" data-act="archive">${labels.archive}<span aria-hidden="true">A</span></div>
            <div role="menuitem" data-act="delete">${labels.del}</div>
        </div>`;

    const render = () => {
        const listed = [...chats].filter(([, chat]) => !chat.archived);
        document.body.innerHTML = `
            <button type="button" aria-controls="app-shell-sidebar" aria-expanded="${!collapsed}">sidebar</button>
            <nav${collapsed ? ' style="display:none"' : ''}>${listed.map(row).join('')}</nav>
            <main><div id="prompt-textarea"></div></main>
            ${hiddenGuestMarker ? '<div hidden><button data-login-button="" data-mobile-auth-entry-action="login">Log in</button></div>' : ''}`;
        find('button[aria-controls]').addEventListener('click', (event) => {
            event.currentTarget.setAttribute('aria-expanded', 'true');
            find('nav').removeAttribute('style');
        });
        for (const [chatId] of listed) {
            const keyed = find(`[data-sidebar-chatgpt-conversation-key="chatgpt:conversation:${chatId}"]`);
            keyed.querySelector('button[aria-haspopup="menu"]').addEventListener('click', () => {
                if (chatId !== id) spies.twin(chatId);
                keyed.insertAdjacentHTML('beforeend', menu(chatId));
                const items = keyed.querySelector('[role="menu"]');
                items.querySelector('[data-act="delete"]').addEventListener('click', spies.destroy);
                items.querySelector('[data-act="archive"]').addEventListener('click', () => {
                    (chatId === id ? spies.archive : spies.twin)(chatId);
                    if (archiveResult !== 'unchanged') chats.get(chatId).archived = true;
                    // ChatGPT leaves an archived chat for a new one.
                    dom.reconfigure({ url: `${origin}/` });
                    render();
                });
                items.querySelector('[data-act="rename"]').addEventListener('click', () => {
                    items.remove();
                    keyed.querySelector('[data-thread-title-trigger]').innerHTML =
                        `<input dir="auto" data-inline-rename-input="true" value="${chats.get(chatId).title}">`;
                    const input = keyed.querySelector('input');
                    input.addEventListener('keydown', (event) => {
                        if (event.key !== 'Enter') return;
                        (chatId === id ? spies.persist : spies.twin)(input.value);
                        if (renameResult === 'persisted') chats.get(chatId).title = input.value;
                        if (renameResult === 'optimistic') chats.get(chatId).ui = input.value;
                        render();
                    });
                });
            });
        }
    };

    const evaluate = async (script) => {
        if (pendingRedirect) {
            dom.reconfigure({ url: origin + pendingRedirect });
            pendingRedirect = null;
            render();
        }
        return { session: 'synthetic', data: await dom.window.eval(script) };
    };
    const goto = vi.fn(async (url) => {
        if (state.session === 'anonymous') {
            // Signed out, ChatGPT shows its guest home, which has a composer.
            dom.reconfigure({ url: `${origin}/` });
            document.body.innerHTML = '<main><div id="prompt-textarea"></div></main>'
                + '<button data-login-button="" data-mobile-auth-entry-action="login">Anmelden</button>';
            return;
        }
        dom.reconfigure({ url });
        // A chat opened by ID can later move to its project route, with a slug.
        if (redirectToProject && new URL(url).pathname === `/c/${id}`) pendingRedirect = sluggedProjectPath;
        render();
    });
    const page = { goto, evaluate: vi.fn(evaluate), evaluateOnce: vi.fn(evaluate), sleep: vi.fn(async () => {}), wait: vi.fn(async () => {}) };
    // Runs a change before each matching browser call, as if the page had
    // just rendered that way.
    const before = (method, pattern, change) => {
        const original = page[method].getMockImplementation();
        page[method].mockImplementation(async (script) => {
            if (pattern.test(script)) change();
            return original(script);
        });
    };
    // Replaces the result of matching browser calls, after running them.
    const replace = (method, pattern, outcome) => {
        const original = page[method].getMockImplementation();
        page[method].mockImplementation(async (script) => {
            const result = await original(script);
            return pattern.test(script) ? outcome(result) : result;
        });
    };
    return { page, dom, find, chats, spies, state, before, replace };
}

const noCollateral = (f) => {
    expect(f.spies.destroy).not.toHaveBeenCalled();
    expect(f.spies.twin).not.toHaveBeenCalled();
    expect(f.chats.get(twinId)).toMatchObject({ title: sharedTitle, archived: false });
};
const conversationFetches = f => f.state.fetches.filter(({ pathname }) => pathname.startsWith('/backend-api/'));
const writes = (f, step) => f.page.evaluateOnce.mock.calls.filter(([script]) => script.includes(`"step":"${step}"`)).length;
const ARCHIVE_WRITE = /"step":"archive"/;
const UNARCHIVE_WRITE = /"patch":\{"is_archived":false\}/;

describe('ChatGPT conversation management', () => {
    const matrix = Object.keys(LOCALES).flatMap(locale => [false, true].map(inProject => [locale, inProject]));

    it.each(matrix)('renames, archives and unarchives the exact chat without relying on labels (%s, project=%s)', async (locale, inProject) => {
        const f = fixture({ locale, inProject });
        const url = origin + (inProject ? projectPath : `/c/${id}`);
        const target = inProject ? `${origin}${sluggedProjectPath}?model=x#frag` : id;

        await expect(renameCommand.func(f.page, { id: target, title: '  Neuer Titel 新标题  ' }))
            .resolves.toEqual([{ conversation_id: id, conversation_url: url, title: 'Neuer Titel 新标题' }]);
        expect(f.spies.persist.mock.calls).toEqual([['Neuer Titel 新标题']]);
        expect(f.chats.get(id).title).toBe('Neuer Titel 新标题');

        await expect(archiveCommand.func(f.page, { id: target }))
            .resolves.toEqual([{ conversation_id: id, conversation_url: url, archived: true }]);
        expect(f.spies.archive).toHaveBeenCalledTimes(1);
        expect(f.chats.get(id).archived).toBe(true);

        await expect(unarchiveCommand.func(f.page, { id: target }))
            .resolves.toEqual([{ conversation_id: id, conversation_url: url, archived: false }]);
        expect(f.spies.patch.mock.calls).toEqual([[id, { is_archived: false }]]);
        expect(f.chats.get(id).archived).toBe(false);
        noCollateral(f);
    });

    it('declares snake_case output columns and access metadata', () => {
        expect(renameCommand.columns).toEqual(['conversation_id', 'title', 'conversation_url']);
        expect(archiveCommand.columns).toEqual(['conversation_id', 'archived', 'conversation_url']);
        expect(unarchiveCommand.columns).toEqual(['conversation_id', 'archived', 'conversation_url']);
        for (const command of [renameCommand, archiveCommand, unarchiveCommand]) expect(command.access).toBe('write');
    });

    it.each([['by ID', id], ['by a plain /c/ URL', `${origin}/c/${id}`]])(
        'follows a project chat opened %s to its project route', async (_label, target) => {
            const f = fixture({ inProject: true, redirectToProject: true });
            await expect(renameCommand.func(f.page, { id: target, title: 'Moved title' }))
                .resolves.toEqual([{ conversation_id: id, conversation_url: origin + projectPath, title: 'Moved title' }]);
            await expect(archiveCommand.func(f.page, { id: target })).resolves.toMatchObject([{ archived: true }]);
            await expect(unarchiveCommand.func(f.page, { id: target }))
                .resolves.toEqual([{ conversation_id: id, conversation_url: origin + projectPath, archived: false }]);
            noCollateral(f);
        });

    it('opens a collapsed sidebar through its single opener', async () => {
        const f = fixture({ collapsed: true });
        await expect(archiveCommand.func(f.page, { id })).resolves.toMatchObject([{ archived: true }]);
        expect(f.spies.archive).toHaveBeenCalledTimes(1);
    });

    describe('changes nothing when the chat is already in the requested state', () => {
        it('archive of an archived chat', async () => {
            const f = fixture({ archived: [id] });
            await expect(archiveCommand.func(f.page, { id })).resolves.toEqual([{ conversation_id: id, conversation_url: `${origin}/c/${id}`, archived: true }]);
            expect(f.page.evaluateOnce).not.toHaveBeenCalled();
        });

        it('unarchive of a listed chat', async () => {
            const f = fixture();
            await expect(unarchiveCommand.func(f.page, { id })).resolves.toEqual([{ conversation_id: id, conversation_url: `${origin}/c/${id}`, archived: false }]);
            expect(f.spies.patch).not.toHaveBeenCalled();
            expect(f.page.evaluateOnce).not.toHaveBeenCalled();
        });

        it('rename to the current title', async () => {
            const f = fixture();
            await expect(renameCommand.func(f.page, { id, title: sharedTitle })).resolves.toMatchObject([{ title: sharedTitle }]);
            expect(f.page.evaluateOnce).not.toHaveBeenCalled();
        });
    });

    it.each([
        '/c/synthetic-target-01', 'https://example.test/c/synthetic-target-01', 'http://chatgpt.com/c/synthetic-target-01',
        'https://sub.chatgpt.com/c/synthetic-target-01', 'https://chatgpt.com@elsewhere.test/c/synthetic-target-01',
        'https://chatgpt.com/c/synthetic-target-01/extra', 'https://chatgpt.com/extra/../c/synthetic-target-01',
        `https://chatgpt.com/g/${project}`, 'https://chatgpt.com/share/synthetic-target-01', 'abc', sharedTitle,
    ])('rejects a target that is not an exact conversation before browsing (%s)', async (target) => {
        for (const command of [archiveCommand, unarchiveCommand]) {
            const f = fixture();
            await expect(command.func(f.page, { id: target })).rejects.toMatchObject({ code: 'ARGUMENT' });
            expect(f.page.goto).not.toHaveBeenCalled();
        }
    });

    it.each(['', ' \t ', 'first\nsecond'])('rejects an unusable title before browsing (%j)', async (title) => {
        const f = fixture();
        await expect(renameCommand.func(f.page, { id, title })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(f.page.goto).not.toHaveBeenCalled();
    });

    describe('authentication', () => {
        const commands = [
            ['rename', renameCommand, { id, title: 'New title' }],
            ['archive', archiveCommand, { id }],
            ['unarchive', unarchiveCommand, { id }],
        ];

        it.each(commands)('%s reports AuthRequiredError when signed-out ChatGPT shows its guest home', async (_name, command, args) => {
            const f = fixture({ loggedIn: false, archived: [id] });
            await expect(command.func(f.page, args)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
            expect(f.page.evaluateOnce).not.toHaveBeenCalled();
        });

        it.each(commands)('%s reports AuthRequiredError on a sign-in redirect', async (_name, command, args) => {
            const f = fixture({ archived: [id] });
            f.page.goto.mockImplementationOnce(async () => f.dom.reconfigure({ url: 'https://auth.openai.com/log-in' }));
            await expect(command.func(f.page, args)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
            expect(f.page.evaluateOnce).not.toHaveBeenCalled();
        });

        it.each(commands)('%s does not treat hidden sign-in markers on a signed-in page as signed out', async (_name, command, args) => {
            const f = fixture({ hiddenGuestMarker: true, archived: command === unarchiveCommand ? [id] : [] });
            await expect(command.func(f.page, args)).resolves.toHaveLength(1);
        });

        it('reports AuthRequiredError when the session ends after opening the chat and before any write', async () => {
            const f = fixture();
            f.before('evaluateOnce', /"step":"conversation-menu"/, () => {
                f.state.session = 401;
                f.dom.window.document.body.innerHTML = '<main></main>';
            });
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
            expect(f.spies.archive).not.toHaveBeenCalled();
        });

        it.each([['rename', renameCommand, { id, title: 'New title' }, []], ['unarchive', unarchiveCommand, { id }, [id]]])(
            'keeps AuthRequiredError when the session ends right after %s', async (_name, command, args, archived) => {
                const f = fixture({ archived });
                f.replace('evaluateOnce', /"step":"save-title"|is_archived/, (result) => { f.state.session = 401; return result; });
                await expect(command.func(f.page, args)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
                expect(f.spies.persist.mock.calls.length + f.spies.patch.mock.calls.length).toBe(1);
            });

        it('does not mistake a chat titled like the sign-in page for a signed-out session', async () => {
            const f = fixture();
            await expect(renameCommand.func(f.page, { id, title: 'Welcome to ChatGPT' }))
                .resolves.toMatchObject([{ conversation_id: id, title: 'Welcome to ChatGPT' }]);
            await expect(archiveCommand.func(f.page, { id })).resolves.toMatchObject([{ archived: true }]);
            await expect(unarchiveCommand.func(f.page, { id })).resolves.toMatchObject([{ archived: false }]);
        });
    });

    describe('fails closed before any write', () => {
        const mutateMenu = mutate => f => f.before('evaluateOnce', /"step":"(?:rename|archive)"/, () => mutate(f.find(`#menu-${id}`)));

        it.each([
            ['no declared shortcuts (text-only menu)', menu => menu.querySelectorAll('[aria-keyshortcuts]').forEach(item => item.removeAttribute('aria-keyshortcuts'))],
            ['an ambiguous shortcut', menu => menu.querySelector('[data-act="delete"]').setAttribute('aria-keyshortcuts', 'A')],
            ['a shortcut on a submenu', menu => {
                menu.querySelector('[data-act="archive"]').removeAttribute('aria-keyshortcuts');
                menu.querySelector('[data-act="move"]').setAttribute('aria-keyshortcuts', 'A');
            }],
            ['a disabled action', menu => menu.querySelector('[data-act="archive"]').setAttribute('aria-disabled', 'true')],
            ['an unassociated menu', menu => menu.removeAttribute('aria-labelledby')],
        ])('archive with %s', async (_label, mutate) => {
            const f = fixture({ locale: 'decoy' });
            mutateMenu(mutate)(f);
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.spies.archive).not.toHaveBeenCalled();
            noCollateral(f);
        });

        it('rename with only a text label', async () => {
            const f = fixture({ locale: 'en' });
            mutateMenu(menu => menu.querySelector('[data-act="rename"]').removeAttribute('aria-keyshortcuts'))(f);
            await expect(renameCommand.func(f.page, { id, title: 'New title' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.spies.persist).not.toHaveBeenCalled();
        });

        it('with two sidebar rows keyed to the same chat', async () => {
            const f = fixture();
            f.before('evaluate', /"step":/, () => {
                const nav = f.find('nav');
                const keyed = f.find(`[data-sidebar-chatgpt-conversation-key="chatgpt:conversation:${id}"]`);
                if (nav && keyed && nav.querySelectorAll(`[data-sidebar-chatgpt-conversation-key$="${id}"]`).length === 1) nav.append(keyed.cloneNode(true));
            });
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(writes(f, 'archive')).toBe(0);
            noCollateral(f);
        });

        it('when only an unkeyed sidebar link and menu point at the chat', async () => {
            const f = fixture();
            const unkey = () => f.find(`[data-sidebar-chatgpt-conversation-key$=":${id}"]`)?.removeAttribute('data-sidebar-chatgpt-conversation-key');
            f.before('evaluate', /"step":/, unkey);
            f.before('evaluateOnce', /"step":/, unkey);
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.spies.archive).not.toHaveBeenCalled();
            noCollateral(f);
        });

        it('with two collapsed sidebar openers', async () => {
            const f = fixture({ collapsed: true });
            f.before('evaluateOnce', /"step":"sidebar"/, () => {
                if (f.dom.window.document.querySelectorAll('button[aria-controls]').length === 1) {
                    f.find('button[aria-controls]').insertAdjacentHTML('afterend',
                        '<button type="button" aria-controls="app-shell-sidebar" aria-expanded="false">other</button>');
                }
            });
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.find('nav').getAttribute('style')).toBe('display:none');
            expect(f.spies.archive).not.toHaveBeenCalled();
        });

        it('with a read-only title editor', async () => {
            const f = fixture();
            const readOnly = () => { const input = f.find('input[data-inline-rename-input]'); if (input) input.readOnly = true; };
            f.before('evaluate', /"step":"save-title-ready"/, readOnly);
            await expect(renameCommand.func(f.page, { id, title: 'New title' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.spies.persist).not.toHaveBeenCalled();
        });

        it('rename when the row shows the chat link and an unmarked text field', async () => {
            const f = fixture();
            f.before('evaluate', /"step":"save-title-ready"/, () => {
                f.find('input[data-inline-rename-input]')?.replaceWith(
                    Object.assign(f.dom.window.document.createElement('a'), { href: `/c/${id}`, textContent: sharedTitle }),
                    Object.assign(f.dom.window.document.createElement('input'), { value: 'search' }));
            });
            await expect(renameCommand.func(f.page, { id, title: 'New title' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.find(`[data-sidebar-chatgpt-conversation-key$=":${id}"] input`).value).toBe('search');
            expect(f.spies.persist).not.toHaveBeenCalled();
        });

        it('rename of an archived chat', async () => {
            const f = fixture({ archived: [id] });
            await expect(renameCommand.func(f.page, { id, title: 'New title' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC', message: expect.stringMatching(/archived/),
            });
            expect(f.page.evaluateOnce).not.toHaveBeenCalled();
        });

        it.each([['archive', archiveCommand], ['unarchive', unarchiveCommand]])('%s of an ID the account does not have', async (_name, command) => {
            const f = fixture();
            await expect(command.func(f.page, { id: 'synthetic-missing-03' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.page.evaluateOnce).not.toHaveBeenCalled();
        });

        it.each(['command_expired', 'attach_failed', 'tab_gone'])('when the write request is never sent (%s)', async (code) => {
            for (const [command, pattern, archived] of [[archiveCommand, ARCHIVE_WRITE, []], [unarchiveCommand, UNARCHIVE_WRITE, [id]]]) {
                const f = fixture({ archived });
                const evaluateOnce = f.page.evaluateOnce.getMockImplementation();
                f.page.evaluateOnce.mockImplementation(async (script) => {
                    if (pattern.test(script)) throw Object.assign(new Error('not dispatched'), { code });
                    return evaluateOnce(script);
                });
                await expect(command.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
                expect(f.spies.archive).not.toHaveBeenCalled();
                expect(f.spies.patch).not.toHaveBeenCalled();
            }
        });

        it.each([
            ['a lost result', () => { throw Object.assign(new Error('result lost'), { code: 'command_result_unknown' }); }],
            ['no receipt', () => ({ session: 'synthetic', data: null })],
        ])('archive when opening the menu returns %s', async (_label, outcome) => {
            const f = fixture();
            f.replace('evaluateOnce', /"step":"conversation-menu"/, outcome);
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.spies.archive).not.toHaveBeenCalled();
        });

        it('when opening the page loses its result', async () => {
            const f = fixture();
            f.page.goto.mockRejectedValueOnce(Object.assign(new Error('navigation lost'), { code: 'command_result_unknown' }));
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        });

        it('unarchive when the session read inside the write script fails before the request', async () => {
            const f = fixture({ archived: [id] });
            f.before('evaluateOnce', UNARCHIVE_WRITE, () => { f.state.session = 'throw'; });
            await expect(unarchiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.spies.patch).not.toHaveBeenCalled();
        });

        it('archive when the page moves to sign-in right before the click', async () => {
            const f = fixture();
            f.before('evaluateOnce', ARCHIVE_WRITE, () => f.dom.reconfigure({ url: 'https://auth.openai.com/log-in' }));
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
            expect(f.spies.archive).not.toHaveBeenCalled();
        });

        it('when the session endpoint returns an unreadable page instead of a session', async () => {
            const f = fixture();
            f.state.session = 'html';
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.page.evaluateOnce).not.toHaveBeenCalled();
        });

        it('unarchive that ChatGPT refuses', async () => {
            const f = fixture({ archived: [id], unarchiveResult: 'refused' });
            await expect(unarchiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringMatching(/HTTP 429/) });
            expect(f.chats.get(id).archived).toBe(true);
        });
    });

    describe('reads only the exact, current record', () => {
        it('sends every request without following redirects or using the browser cache', async () => {
            const f = fixture();
            await renameCommand.func(f.page, { id, title: 'New title' });
            await archiveCommand.func(f.page, { id });
            await unarchiveCommand.func(f.page, { id });
            expect(f.state.fetches.length).toBeGreaterThan(6);
            for (const request of f.state.fetches) expect(request).toMatchObject({ cache: 'no-store', redirect: 'error' });
        });

        it('never lets an unarchive request move to another conversation through a redirect', async () => {
            const f = fixture({ archived: [id, twinId] });
            f.state.patchRedirectTo = twinId;
            await expect(unarchiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'command_result_unknown' });
            expect(f.chats.get(twinId).archived).toBe(true);
            expect(f.spies.twin).not.toHaveBeenCalled();
            expect(conversationFetches(f).filter(({ method }) => method === 'PATCH')).toHaveLength(1);
        });

        it('stops before any write when the record lacks is_archived', async () => {
            for (const [command, args, archived] of [[unarchiveCommand, { id }, [id]], [archiveCommand, { id }, []]]) {
                const f = fixture({ archived });
                f.state.read = 'no-archived-field';
                await expect(command.func(f.page, args)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
                expect(f.page.evaluateOnce).not.toHaveBeenCalled();
            }
        });

        it('does not confirm an unarchive from a record without is_archived', async () => {
            const f = fixture({ archived: [id] });
            f.replace('evaluateOnce', UNARCHIVE_WRITE, (result) => { f.state.read = 'no-archived-field'; return result; });
            await expect(unarchiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'command_result_unknown' });
            expect(f.spies.patch).toHaveBeenCalledTimes(1);
        });

        it('ends confirmation with the access error when the account loses the chat after the write', async () => {
            const f = fixture();
            f.replace('evaluateOnce', ARCHIVE_WRITE, (result) => { f.state.read = 403; return result; });
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({
                code: 'command_result_unknown', message: expect.stringMatching(/HTTP 403/),
            });
            expect(f.page.sleep.mock.calls.length).toBeLessThan(15);
        });
    });

    describe('confirms from the saved conversation state', () => {
        it.each(['unchanged', 'optimistic'])('reports an unknown result for a rename that is %s', async (renameResult) => {
            const f = fixture({ renameResult });
            await expect(renameCommand.func(f.page, { id, title: 'New title' })).rejects.toMatchObject({
                code: 'command_result_unknown', message: expect.stringMatching(/rename could not be confirmed/),
            });
            expect(f.spies.persist).toHaveBeenCalledTimes(1);
        });

        it('reports an unknown result for an archive that did not take effect, even after the page left the chat', async () => {
            const f = fixture({ archiveResult: 'unchanged' });
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'command_result_unknown' });
            expect(f.spies.archive).toHaveBeenCalledTimes(1);
            expect(f.dom.window.location.pathname).toBe('/');
            noCollateral(f);
        });

        it('reports an unknown result, not a refusal, when no valid record can be read after a 4xx answer', async () => {
            for (const unarchiveResult of ['committed-408', 'refused']) {
                const f = fixture({ archived: [id], unarchiveResult });
                f.replace('evaluateOnce', UNARCHIVE_WRITE, (result) => { f.state.read = 503; return result; });
                await expect(unarchiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'command_result_unknown' });
                expect(f.spies.patch).toHaveBeenCalledTimes(1);
            }
        });

        it('does not treat HTTP 408 as a refusal', async () => {
            const f = fixture({ archived: [id], unarchiveResult: 'committed-408' });
            await expect(unarchiveCommand.func(f.page, { id })).resolves.toMatchObject([{ archived: false }]);
        });

        it('keeps AuthRequiredError when the page moves to sign-in right after the archive click', async () => {
            const f = fixture();
            f.replace('evaluateOnce', ARCHIVE_WRITE, (result) => { f.dom.reconfigure({ url: 'https://auth.openai.com/log-in' }); return result; });
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
            expect(f.spies.archive).toHaveBeenCalledTimes(1);
            expect(writes(f, 'archive')).toBe(1);
        });

        it('retries a read that failed in transit before the write, and writes once', async () => {
            for (const [command, args, spy] of [[renameCommand, { id, title: 'Renamed' }, 'save-title'], [archiveCommand, { id }, 'archive']]) {
                const f = fixture();
                f.state.readFailures = 2;
                await expect(command.func(f.page, args)).resolves.toHaveLength(1);
                expect(writes(f, spy)).toBe(1);
            }
            const f = fixture({ archived: [id] });
            f.state.readFailures = 2;
            await expect(unarchiveCommand.func(f.page, { id })).resolves.toMatchObject([{ archived: false }]);
            expect(f.spies.unarchive).toHaveBeenCalledTimes(1);
        });

        it('fails without a write when the read before the write keeps failing in transit', async () => {
            const f = fixture({ archived: [id] });
            f.state.readFailures = 99;
            await expect(unarchiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
            expect(f.spies.unarchive).not.toHaveBeenCalled();
        });

        it('stops at once without a write when ChatGPT limits requests before the write', async () => {
            const f = fixture({ archived: [id] });
            f.state.read = 429;
            const error = await unarchiveCommand.func(f.page, { id }).catch(e => e);
            expect(error).toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('HTTP 429') });
            expect(error.hint).toMatch(/was not changed/);
            expect(f.spies.unarchive).not.toHaveBeenCalled();
            expect(f.state.fetches.filter(r => r.pathname.startsWith('/backend-api/') && r.method === 'GET')).toHaveLength(1);
        });

        it.each([['conversation', 'read'], ['session', 'session']])('stops confirming when ChatGPT limits %s requests after the write', async (_, key) => {
            const f = fixture({ archived: [id] });
            let afterWrite = 0;
            f.replace('evaluateOnce', UNARCHIVE_WRITE, (result) => { f.state[key] = 429; afterWrite = f.state.fetches.length; return result; });
            await expect(unarchiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'command_result_unknown', message: expect.stringContaining('HTTP 429') });
            expect(f.spies.patch).toHaveBeenCalledTimes(1);
            expect(f.state.fetches.length - afterWrite).toBeLessThanOrEqual(2);
        });

        it('accepts an unarchive that ChatGPT saved although it answered HTTP 500', async () => {
            const f = fixture({ archived: [id], unarchiveResult: 'committed-500' });
            await expect(unarchiveCommand.func(f.page, { id })).resolves.toMatchObject([{ archived: false }]);
            expect(f.spies.patch).toHaveBeenCalledTimes(1);
        });

        it.each(['unchanged', 'server-error'])('reports an unknown result for an unarchive that is %s', async (unarchiveResult) => {
            const f = fixture({ archived: [id], unarchiveResult });
            await expect(unarchiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'command_result_unknown' });
            expect(f.spies.patch).toHaveBeenCalledTimes(1);
        });

        const lostReceipts = [
            ['a rejected call', () => { throw new Error('result lost'); }],
            ['an unknown-outcome error', () => { throw Object.assign(new Error('result lost'), { code: 'command_result_unknown' }); }],
            ['undefined', () => undefined],
            ['null', () => null],
            ['empty data', () => ({ session: 'synthetic', data: null })],
            ['an object without ok', () => ({ session: 'synthetic', data: {} })],
        ];

        it.each(lostReceipts)('accepts a write whose receipt is %s once the saved state shows it, without replaying it', async (_label, outcome) => {
            for (const [command, pattern, archived, spy] of [[archiveCommand, ARCHIVE_WRITE, [], 'archive'], [unarchiveCommand, UNARCHIVE_WRITE, [id], 'patch']]) {
                const f = fixture({ archived });
                f.replace('evaluateOnce', pattern, outcome);
                await expect(command.func(f.page, { id })).resolves.toMatchObject([{ archived: !archived.length }]);
                expect(f.spies[spy]).toHaveBeenCalledTimes(1);
                expect(f.page.evaluateOnce.mock.calls.filter(([script]) => pattern.test(script))).toHaveLength(1);
            }
        });

        it.each(lostReceipts)('reports an unknown result when the receipt is %s and the state never changes', async (_label, outcome) => {
            const f = fixture({ archiveResult: 'unchanged' });
            f.replace('evaluateOnce', ARCHIVE_WRITE, outcome);
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'command_result_unknown' });
            expect(writes(f, 'archive')).toBe(1);
        });

        it('keeps a TimeoutError raised while confirming', async () => {
            const f = fixture({ archiveResult: 'unchanged' });
            const evaluate = f.page.evaluate.getMockImplementation();
            f.page.evaluate.mockImplementation(async (script) => {
                if (f.spies.archive.mock.calls.length && script.includes('"id":"synthetic-target-01"') && !script.includes('"step"')) {
                    const { TimeoutError } = await import('@jackwener/opencli/errors');
                    throw new TimeoutError('chatgpt archive', 180);
                }
                return evaluate(script);
            });
            await expect(archiveCommand.func(f.page, { id })).rejects.toMatchObject({ code: 'TIMEOUT' });
        });

        it('keeps confirming while the page is still navigating after the write', async () => {
            const f = fixture();
            let failures = 2;
            const evaluate = f.page.evaluate.getMockImplementation();
            f.page.evaluate.mockImplementation(async (script) => {
                if (f.spies.archive.mock.calls.length && !script.includes('"step"') && failures-- > 0) throw new Error('Execution context was destroyed.');
                return evaluate(script);
            });
            await expect(archiveCommand.func(f.page, { id })).resolves.toMatchObject([{ archived: true }]);
        });
    });
});
