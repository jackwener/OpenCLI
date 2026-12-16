import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { archiveCommand } from './archive.js';
import { renameCommand } from './rename.js';

const origin = 'https://chatgpt.com';
const id = 'synthetic-01';
const normalPath = `/c/${id}`;
const projectPath = `/g/g-p-12345678-fixture/c/${id}`;
const otherPath = '/c/synthetic-010';
const title = 'Shared fixture title';

function fixture({ path = normalPath, renameResult = 'persisted', archiveResult = 'exact' } = {}) {
    const dom = new JSDOM('', { url: origin, runScripts: 'outside-only' });
    const { document, HTMLElement } = dom.window;
    HTMLElement.prototype.getBoundingClientRect = function () {
        return this.closest('[style="display:none"]') ? { width: 0, height: 0 } : { width: 120, height: 36 };
    };
    const persist = vi.fn();
    const archive = vi.fn();
    const deleteChat = vi.fn();
    const unarchive = vi.fn();
    let savedTitle = title;
    let archived = false;
    const find = (selector) => document.querySelector(selector);
    const evaluate = async script => ({ session: 'synthetic', data: dom.window.eval(script) });
    const render = () => {
        document.body.innerHTML = `
            <div id="prompt-textarea"></div>
            <nav>
                <a data-sidebar-item="true" href="${otherPath}">${title}
                    <button aria-haspopup="menu" aria-controls="other-menu">Options</button>
                </a>
                ${archived ? '' : `<a data-sidebar-item="true" href="${path}" id="target">
                    <span></span><button aria-haspopup="menu" aria-controls="target-menu">Options</button>
                </a>`}
                <button data-testid="profile-button" aria-controls="profile-menu">Profile</button>
            </nav>
            <div role="menu" id="other-menu">
                <button role="menuitem">Rename</button>
                <button role="menuitem">Archive</button>
                <button role="menuitem">Delete</button>
            </div>`;
        find('#other-menu').addEventListener('click', deleteChat);
        if (!archived) {
            find('#target span').textContent = savedTitle;
            find('#target button').addEventListener('click', () => {
                document.body.insertAdjacentHTML('beforeend', `<div role="menu" id="target-menu">
                    <button role="menuitem">Rename</button>
                    <button role="menuitem">Archive</button>
                    <button role="menuitem">Delete</button>
                </div>`);
                find('#target-menu button:nth-child(3)').addEventListener('click', deleteChat);
                find('#target-menu button').addEventListener('click', () => {
                    find('#target-menu').remove();
                    find('#target span').innerHTML = '<input type="text">';
                    const editor = find('#target input');
                    editor.addEventListener('keydown', (event) => {
                        if (event.key !== 'Enter') return;
                        persist(editor.value);
                        if (renameResult === 'persisted') savedTitle = editor.value;
                        if (renameResult !== 'unchanged') editor.parentElement.textContent = editor.value;
                    });
                });
                find('#target-menu button:nth-child(2)').addEventListener('click', () => {
                    archive();
                    archived = archiveResult !== 'unchanged';
                    render();
                });
            });
        }
        find('[data-testid="profile-button"]').addEventListener('click', () => {
            document.body.insertAdjacentHTML('beforeend',
                '<div role="menu" id="profile-menu"><button role="menuitem">Settings</button></div>');
            find('#profile-menu button').addEventListener('click', () => {
                find('#profile-menu').remove();
                document.body.insertAdjacentHTML('beforeend',
                    '<div role="dialog" aria-label="Settings"><button>Archived chats</button></div>');
                find('[role="dialog"] button').addEventListener('click', () => {
                    find('[role="dialog"]').outerHTML = `<div role="dialog" aria-label="Archived chats">
                        <ul>
                            <li><a href="${otherPath}">${title}</a><button aria-label="Unarchive conversation"></button><button>Delete</button></li>
                            ${archived && archiveResult === 'exact' ? `<li><a href="${path}">${title}</a>
                                <button aria-label="Unarchive conversation"></button><button>Delete</button></li>` : ''}
                        </ul>
                    </div>`;
                    document.querySelectorAll('[aria-label="Unarchive conversation"]').forEach(button => button.addEventListener('click', unarchive));
                    document.querySelectorAll('[role="dialog"] button:not([aria-label])').forEach(button => button.addEventListener('click', deleteChat));
                });
            });
        });
    };
    const goto = vi.fn(async url => {
        dom.reconfigure({ url });
        render();
    });
    const page = { goto, evaluate: vi.fn(evaluate), evaluateOnce: vi.fn(evaluate), sleep: vi.fn() };
    return { page, find, dom, persist, archive, deleteChat, unarchive };
}

describe('ChatGPT conversation management', () => {
    it.each(['zh', 'de', 'fr'].flatMap(locale => [false, true].map(project => [locale, project])))('uses declared shortcuts and keyed rows on modern %s UI (project=%s)', async (locale, project) => {
        const labels = { zh: ['置顶', '重命名', '归档', '移至项目'], de: ['Anheften', 'Umbenennen', 'Archivieren', 'In Projekt verschieben'], fr: ['Épingler', 'Renommer', 'Archiver', 'Déplacer vers un projet'] }[locale];
        const path = project ? `/g/g-p-${'1'.repeat(32)}-fixture/c/${id}` : normalPath;
        const linkPath = project ? `/g/g-p-${'1'.repeat(32)}/c/${id}` : normalPath;
        const target = project ? origin + path : id;
        const dom = new JSDOM('', { url: origin, runScripts: 'outside-only' });
        const { document, HTMLElement } = dom.window;
        HTMLElement.prototype.getBoundingClientRect = () => ({ width: 120, height: 36 });
        let savedTitle = title;
        let archived = false;
        const persist = vi.fn();
        const archive = vi.fn();
        const deleteChat = vi.fn();
        const render = () => {
            document.body.innerHTML = '<div id="prompt-textarea"></div>';
            if (dom.window.location.pathname === '/settings/archived-chats') {
                document.body.innerHTML += `<button data-settings-panel-slug="archived-chats">${labels[2]}</button><section>${archived ? `<div><a href="${normalPath}">${savedTitle}</a><button data-archived-chat-unarchive="true">Unarchive</button></div>` : ''}</section>`;
                return;
            }
            document.body.innerHTML += `<a href="#content">Skip</a><nav>${archived ? '' : `<div role="listitem" data-sidebar-chatgpt-conversation-key="chatgpt:conversation:${id}"><a href="${linkPath}">${savedTitle}</a><button aria-haspopup="menu" aria-controls="target-menu">Options</button></div>${project ? `<div data-sidebar-item="true"><a href="${linkPath}">${savedTitle}</a><button id="decoy" aria-haspopup="menu">Options</button></div>` : ''}`}</nav>`;
            document.querySelector('#decoy')?.addEventListener('click', deleteChat);
            const row = document.querySelector('[data-sidebar-chatgpt-conversation-key]');
            row?.querySelector('button').addEventListener('click', () => {
                row.insertAdjacentHTML('beforeend', `<div role="menu" id="target-menu"><button role="menuitem" aria-keyshortcuts="P">${labels[0]} P</button><button role="menuitem" aria-keyshortcuts="R">${labels[1]} R</button><button role="menuitem" aria-haspopup="menu">${labels[3]}</button><button role="menuitem" aria-keyshortcuts="A">${labels[2]} A</button><button role="menuitem">Delete</button></div>`);
                row.querySelector('[aria-keyshortcuts="R"]').addEventListener('click', () => {
                    row.innerHTML = '<input data-inline-rename-input="true">';
                    const input = row.querySelector('input');
                    input.addEventListener('keydown', e => {
                        if (e.key !== 'Enter') return;
                        savedTitle = input.value;
                        persist(savedTitle);
                        render();
                    });
                });
                row.querySelector('[aria-keyshortcuts="A"]').addEventListener('click', () => { archived = true; archive(); render(); });
                row.querySelector('[role="menuitem"]:last-child').addEventListener('click', deleteChat);
            });
        };
        const evaluate = async script => dom.window.eval(script);
        const page = { evaluate, evaluateOnce: evaluate, sleep: vi.fn(), goto: async url => { dom.reconfigure({ url }); render(); } };
        await expect(renameCommand.func(page, { id: target, title: 'Modern title' })).resolves.toEqual([{ Id: id, Url: origin + path, Title: 'Modern title' }]);
        await expect(archiveCommand.func(page, { id: target })).resolves.toEqual([{ Id: id, Url: origin + path, Archived: true }]);
        expect(persist.mock.calls).toEqual([['Modern title']]);
        expect(archive).toHaveBeenCalledTimes(1);
        expect(deleteChat).not.toHaveBeenCalled();
        dom.window.close();
    });

    it.each([
        '/c/synthetic-01', 'https://example.test/c/synthetic-01', 'http://chatgpt.com/c/synthetic-01',
        'https://sub.chatgpt.com/c/synthetic-01', 'https://chatgpt.com@elsewhere.test/c/synthetic-01',
        'https://chatgpt.com/c/synthetic-01/extra', 'https://chatgpt.com/extra/../c/synthetic-01',
        'https://chatgpt.com/g/g-p-12345678-fixture', 'https://chatgpt.com/share/synthetic-01', 'abc',
    ])('rejects invalid targets before browsing (%s)', async (target) => {
        const { page } = fixture();
        await expect(archiveCommand.func(page, { id: target })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
        expect(page.evaluateOnce).not.toHaveBeenCalled();
    });

    it.each(['', ' \t ', 'first\nsecond'])('rejects an unusable title before browsing (%j)', async (newTitle) => {
        const { page } = fixture();
        await expect(renameCommand.func(page, { id, title: newTitle })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
    });

    it.each([normalPath, projectPath])('renames and freshly verifies the exact chat among conflicting titles (%s)', async (path) => {
        const f = fixture({ path });
        const target = path === normalPath ? id : `${origin}${path}?source=fixture#fragment`;
        const url = origin + path;
        await expect(renameCommand.func(f.page, { id: target, title: 'New  title 中文' }))
            .resolves.toEqual([{ Id: id, Url: url, Title: 'New  title 中文' }]);
        expect(f.persist.mock.calls).toEqual([['New  title 中文']]);
        expect(f.page.goto.mock.calls.map(([url]) => url)).toEqual([url, origin, url]);
        expect(f.deleteChat).not.toHaveBeenCalled();
        expect(f.find(`a[href="${otherPath}"]`).textContent).toContain(title);
    });

    it.each([
        ['https://auth.openai.com/log-in', 'AUTH_REQUIRED'],
        [origin + '/auth/login', 'AUTH_REQUIRED'],
        [origin + otherPath, 'COMMAND_EXEC'],
        [origin + normalPath, 'COMMAND_EXEC'],
    ])('fails before interaction when a project URL redirects to %s', async (url, code) => {
        const f = fixture({ path: projectPath });
        f.page.goto.mockImplementationOnce(async () => f.dom.reconfigure({ url }));
        await expect(archiveCommand.func(f.page, { id: origin + projectPath })).rejects.toMatchObject({ code });
        expect(f.page.evaluateOnce).not.toHaveBeenCalled();
    });

    it.each([
        ['duplicate exact link', 'sidebar', f => f.find('nav').append(f.find('#target').cloneNode(true)), /Exact conversation link/],
        ['disabled menu', 'conversation-menu', f => { f.find('#target button').disabled = true; }, /Conversation options button/],
        ['missing menu', 'conversation-menu', f => f.find('#target button').remove(), /Conversation options button/],
        ['unassociated menu', 'archive', f => f.find('#target-menu').removeAttribute('id'), /Conversation options menu/],
        ['disabled archive', 'archive', f => { f.find('#target-menu button:nth-child(2)').disabled = true; }, /archive is missing, disabled, or ambiguous/],
        ['archive replaced by delete', 'archive', f => { f.find('#target-menu button:nth-child(2)').textContent = 'Delete'; }, /archive is missing, disabled, or ambiguous/],
        ['mislabelled delete', 'archive', f => {
            const item = f.find('#target-menu button:nth-child(2)');
            item.setAttribute('aria-label', 'Archive');
            item.textContent = 'Delete';
        }, /archive is missing, disabled, or ambiguous/],
        ['ambiguous archive', 'archive', f => {
            const item = f.find('#target-menu button:nth-child(2)');
            item.after(item.cloneNode(true));
        }, /archive is missing, disabled, or ambiguous/],
    ])('fails closed with %s', async (_label, step, mutate, expected) => {
        const f = fixture();
        const evaluate = f.page.evaluateOnce.getMockImplementation();
        f.page.evaluateOnce.mockImplementation(async script => {
            if (script.includes(`"step":"${step}"`)) mutate(f);
            return evaluate(script);
        });
        await expect(archiveCommand.func(f.page, { id })).rejects.toThrow(expected);
        expect(f.archive).not.toHaveBeenCalled();
        expect(f.deleteChat).not.toHaveBeenCalled();
    });

    it('does not submit a disabled editor', async () => {
        const f = fixture();
        const evaluate = f.page.evaluateOnce.getMockImplementation();
        f.page.evaluateOnce.mockImplementation(async script => {
            if (/"step":"save-title"/.test(script)) f.find('#target input').readOnly = true;
            return evaluate(script);
        });
        await expect(renameCommand.func(f.page, { id, title: 'New title' })).rejects.toThrow(/Inline title editor/);
        expect(f.persist).not.toHaveBeenCalled();
    });

    it.each(['unchanged', 'optimistic'])('reports unconfirmed rename when the result is %s', async (renameResult) => {
        const f = fixture({ renameResult });
        await expect(renameCommand.func(f.page, { id, title: 'New title' })).rejects.toThrow(/rename could not be confirmed/);
        expect(f.persist.mock.calls).toEqual([['New title']]);
    });

    it.each([normalPath, projectPath])('archives and confirms only the exact linked chat (%s)', async (path) => {
        const f = fixture({ path });
        const url = origin + path;
        const target = path === normalPath ? id : url;
        await expect(archiveCommand.func(f.page, { id: target })).resolves.toEqual([{ Id: id, Url: url, Archived: true }]);
        expect(f.archive).toHaveBeenCalledTimes(1);
        expect(f.deleteChat).not.toHaveBeenCalled();
        expect(f.unarchive).not.toHaveBeenCalled();
    });

    it.each(['unchanged', 'removed'])('rejects an archive without positive exact-row evidence (%s)', async (archiveResult) => {
        const f = fixture({ archiveResult });
        await expect(archiveCommand.func(f.page, { id })).rejects.toThrow(/archive could not be confirmed/);
        expect(f.archive).toHaveBeenCalledTimes(1);
        expect(f.deleteChat).not.toHaveBeenCalled();
        expect(f.unarchive).not.toHaveBeenCalled();
    });

    it('does not replay an archive when the bridge loses the result', async () => {
        const f = fixture();
        const evaluate = f.page.evaluateOnce.getMockImplementation();
        f.page.evaluateOnce.mockImplementation(async script => {
            const result = await evaluate(script);
            if (/"step":"archive"/.test(script)) throw new Error('result lost');
            return result;
        });
        await expect(archiveCommand.func(f.page, { id })).rejects.toThrow(/archive could not be confirmed.*result lost/);
        expect(f.archive).toHaveBeenCalledTimes(1);
        expect(f.deleteChat).not.toHaveBeenCalled();
    });
});
