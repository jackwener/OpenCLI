import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './chatmsg-dom.js';

const command = getRegistry().get('boss/chatmsg-dom');
const target = { contact: '示例联系人', company: '示例公司', job: '示例岗位', account: '示例账号' };
const contactRow = company => `<div class="friend-content"><div class="title-box">
  <span class="name-box"><span class="name-text">示例联系人</span><span>${company}</span></span>
</div></div>`;
const header = (company, job) => `<div class="user-info"><div class="base-info">
  <div class="name-content"><span class="name-text">示例联系人</span></div><span>${company}</span>
</div></div><div class="position-content"><span class="position-name">${job}</span></div>`;
const conversation = `<div class="message-item item-myself" data-mid="test-001">
  <div class="item-time"><span class="time">18:16</span></div>
  <div class="message-content"><span class="message-status">已读</span><span class="text-content">示例回复</span></div>
</div><div class="message-item item-friend" data-mid="test-002">
  <div class="item-time"><span class="time">18:22</span></div>
  <div class="message-content"><span class="text-content">好的</span></div>
</div>`;

function browserPage(companies = ['另一家公司', '示例公司']) {
    const { window } = new JSDOM(`
      <div class="nav-figure">示例账号</div>
      <li class="selected"><span class="label-name">全部</span></li>
      <div class="user-list-content">${companies.map(contactRow).join('')}</div>
      <div class="chat-conversation"></div>`, {
        url: 'https://www.zhipin.com/web/geek/chat',
        runScripts: 'outside-only',
    });
    const panel = window.document.querySelector('.chat-conversation');
    const click = vi.fn();
    for (const [i, element] of Array.from(window.document.querySelectorAll('.friend-content')).entries()) {
        element.addEventListener('click', () => click(companies[i], panel));
    }
    return {
        panel, click,
        goto: vi.fn(),
        wait: vi.fn(),
        evaluate: vi.fn((fn, ...args) => window.eval(`(${fn.toString()})(...${JSON.stringify(args)})`)),
    };
}

describe('boss chatmsg-dom', () => {
    it('opens the exact company, then verifies the job and returns distinct visible messages', async () => {
        const page = browserPage();
        page.click.mockImplementation(company => { page.panel.innerHTML = header(company, target.job) + conversation; });
        const rows = await command.func(page, target);
        expect(page.click).toHaveBeenCalledExactlyOnceWith(target.company, page.panel);
        expect(rows).toMatchObject([
            { message_id: 'test-001', direction: 'outgoing', type: 'text', time: '18:16', status: '已读', text: '示例回复' },
            { message_id: 'test-002', direction: 'incoming', type: 'text', time: '18:22', status: '', text: '好的' },
        ]);
    });

    it('stops before opening either match when the company and contact are ambiguous', async () => {
        const page = browserPage([target.company, target.company]);
        await expect(command.func(page, target)).rejects.toThrow(/Multiple currently loaded conversations/);
        expect(page.click).not.toHaveBeenCalled();
    });

    it('returns a bounded not-loaded error when the exact company is absent', async () => {
        const page = browserPage(['另一家公司']);
        await expect(command.func(page, target)).rejects.toThrow(EmptyResultError);
        expect(page.click).not.toHaveBeenCalled();
    });

    it('stops before opening the conversation when the account is different', async () => {
        const page = browserPage();
        await expect(command.func(page, { ...target, account: '另一个账号' })).rejects.toThrow(AuthRequiredError);
        expect(page.click).not.toHaveBeenCalled();
    });

    it('rejects a different job title after opening the matching contact', async () => {
        const page = browserPage();
        page.click.mockImplementation(company => { page.panel.innerHTML = header(company, '其他岗位') + conversation; });
        await expect(command.func(page, target)).rejects.toThrow(/displayed job does not match/);
    });

    it('does not return old message IDs if only the conversation header changes', async () => {
        const page = browserPage();
        page.panel.innerHTML = header('另一家公司', target.job) + conversation;
        page.click.mockImplementation(company => { page.panel.innerHTML = header(company, target.job) + conversation; });
        await expect(command.func(page, target)).rejects.toThrow(CommandExecutionError);
        expect(page.evaluate).toHaveBeenCalledTimes(6);
    });

    it('preserves visible card text and missing fields without inferring delivery', async () => {
        const page = browserPage();
        page.click.mockImplementation(company => {
            page.panel.innerHTML = header(company, target.job) + conversation + `
              <div class="message-item item-system">
                <div class="message-content"><div class="resume-card">示例附件提示</div></div>
              </div>`;
        });
        const rows = await command.func(page, target);
        expect(rows.at(-1)).toMatchObject({
            message_id: '', direction: 'system', type: 'system',
            time: '', status: '', text: '示例附件提示',
        });
    });
});
