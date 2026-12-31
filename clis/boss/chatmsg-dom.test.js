import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './chatmsg-dom.js';

const command = getRegistry().get('boss/chatmsg-dom');
const target = { contact: '示例联系人', company: '示例公司', job: '示例岗位', account: '示例账号' };
const contactRow = (company, job = '') => `<div class="friend-content"><div class="title-box">
  <span class="name-box"><span class="name-text">示例联系人</span><span>${company}</span></span>
  ${job ? `<span class="position-name">${job}</span>` : ''}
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

function browserPage(entries = ['另一家公司', '示例公司']) {
    const normalized = entries.map(entry => (typeof entry === 'string' ? { company: entry, job: '' } : entry));
    const { window } = new JSDOM(`
      <div class="nav-figure">示例账号</div>
      <li class="selected"><span class="label-name">全部</span></li>
      <div class="user-list-content">${normalized.map(({ company, job }) => contactRow(company, job)).join('')}</div>
      <div class="chat-conversation"></div>`, {
        url: 'https://www.zhipin.com/web/geek/chat',
        runScripts: 'outside-only',
    });
    const panel = window.document.querySelector('.chat-conversation');
    const click = vi.fn();
    for (const [i, element] of Array.from(window.document.querySelectorAll('.friend-content')).entries()) {
        element.addEventListener('click', () => click(normalized[i].company, panel, normalized[i].job));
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
        expect(page.click).toHaveBeenCalledExactlyOnceWith(target.company, page.panel, '');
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
        const error = await command.func(page, { ...target, account: '另一个账号' }).catch(err => err);
        expect(error).toBeInstanceOf(AuthRequiredError);
        expect(error.hint).toContain('opencli boss login');
        expect(page.click).not.toHaveBeenCalled();
    });

    it('treats whitespace-only --account as unset instead of raising AuthRequiredError', async () => {
        const page = browserPage();
        page.click.mockImplementation(company => { page.panel.innerHTML = header(company, target.job) + conversation; });
        const rows = await command.func(page, { ...target, account: '   ' });
        expect(rows).toHaveLength(2);
        expect(rows[0].account).toBe('示例账号');
    });

    it('matches uniquely by contact and company when --job is omitted', async () => {
        const page = browserPage();
        page.click.mockImplementation(company => { page.panel.innerHTML = header(company, target.job) + conversation; });
        const { job: _omitted, ...withoutJob } = target;
        const rows = await command.func(page, withoutJob);
        expect(page.click).toHaveBeenCalledExactlyOnceWith(target.company, page.panel, '');
        expect(rows).toHaveLength(2);
        expect(rows[0].job).toBe(target.job);
    });

    it('throws ArgumentError with a --job hint when --job is omitted and multiple threads match', async () => {
        const page = browserPage([
            { company: target.company, job: '前端工程师' },
            { company: target.company, job: '后端工程师' },
        ]);
        const { job: _omitted, ...withoutJob } = target;
        const error = await command.func(page, withoutJob).catch(err => err);
        expect(error).toBeInstanceOf(ArgumentError);
        expect(error.hint).toContain('--job');
        expect(page.click).not.toHaveBeenCalled();
    });

    it('reads card-only conversations with visible .message-item nodes that lack data-mid', async () => {
        const page = browserPage();
        page.click.mockImplementation(company => {
            page.panel.innerHTML = header(company, target.job) + `
              <div class="message-item item-system">
                <div class="message-content"><div class="resume-card">对方已查看你的附件简历</div></div>
              </div>`;
        });
        const rows = await command.func(page, target);
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(rows).toEqual([{
            account: '示例账号',
            company: target.company,
            contact: target.contact,
            job: target.job,
            message_id: '',
            direction: 'system',
            type: 'system',
            time: '',
            text: '对方已查看你的附件简历',
            status: '',
        }]);
    });

    it('does not return stale card-only messages if only the header updates', async () => {
        const cardOnly = `<div class="message-item item-system">
            <div class="message-content"><div class="resume-card">旧对话卡片</div></div>
        </div>`;
        const page = browserPage();
        page.panel.innerHTML = header('另一家公司', target.job) + cardOnly;
        page.click.mockImplementation(company => { page.panel.innerHTML = header(company, target.job) + cardOnly; });
        const error = await command.func(page, target).catch(err => err);
        expect(error).toBeInstanceOf(CommandExecutionError);
        expect(error.hint).toBeTruthy();
        expect(page.evaluate).toHaveBeenCalledTimes(6);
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

    function pageWithLateMatch(lateJob) {
        const page = browserPage([{ company: target.company, job: target.job }]);
        page.click.mockImplementation(() => {
            page.wait.mockImplementationOnce(async () => {
                const list = page.panel.ownerDocument.querySelector('.user-list-content');
                list.insertAdjacentHTML('beforeend', contactRow(target.company, lateJob));
                page.panel.innerHTML = header(target.company, target.job) + conversation;
            });
        });
        return page;
    }

    it('asks for --job if a second match loads while waiting for messages', async () => {
        const page = pageWithLateMatch('另一岗位');
        const { job: _omitted, ...withoutJob } = target;
        const error = await command.func(page, withoutJob).catch(err => err);
        expect(error).toBeInstanceOf(ArgumentError);
        expect(error.hint).toContain('--job');
        expect(page.click).toHaveBeenCalledTimes(1);
    });

    it('keeps an explicit job when a different job loads during the read', async () => {
        const page = pageWithLateMatch('另一岗位');
        const rows = await command.func(page, target);
        expect(rows).toMatchObject([{ message_id: 'test-001' }, { message_id: 'test-002' }]);
        expect(page.click).toHaveBeenCalledTimes(1);
    });

    it('stops if a second match for the explicit job loads during the read', async () => {
        const page = pageWithLateMatch(target.job);
        await expect(command.func(page, target)).rejects.toThrow(/Multiple currently loaded conversations/);
        expect(page.click).toHaveBeenCalledTimes(1);
    });
});
