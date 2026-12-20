import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './chatlist.js';

const command = getRegistry().get('boss/chatlist');
const inboxUrl = 'https://www.zhipin.com/web/geek/chat';
const inboxHeader = '<div class="nav-figure">示例用户</div><li class="selected"><span class="label-name">全部</span></li>';
const contacts = `<div class="user-list-content">
  <div class="friend-content">
    <div class="title-box"><span class="name-box"><span class="name-text">示例招聘者</span><span>示例公司</span><i class="vline"></i><span>招聘经理</span></span></div>
    <span class="last-msg-text">示例消息</span><span class="time">10:30</span>
  </div>
  <div class="friend-content">
    <div class="title-box"><span class="name-text">另一个示例招聘者</span></div>
    <span class="last-msg-text">另一条示例消息</span><span class="time">09:00</span>
  </div>
</div>`;

function browserPage(html, url = inboxUrl) {
    const { window } = new JSDOM(html, { url, runScripts: 'outside-only' });
    return {
        goto: vi.fn(),
        wait: vi.fn(),
        // Execute the real browser extractor. The mock only accepts DOM functions,
        // so sending an API script through the browser would fail the test.
        evaluate: vi.fn((fn, ...args) => {
            expect(typeof fn).toBe('function');
            return window.eval(`(${fn.toString()})(...${JSON.stringify(args)})`);
        }),
    };
}

describe('boss chatlist rendered job-seeker inbox', () => {
    it('reads the rendered rows and limits results without inventing API IDs', async () => {
        const page = browserPage(inboxHeader + contacts);
        const rows = await command.func(page, { side: 'geek', source: 'dom', limit: 1 });
        expect(rows).toEqual([{
            name: '示例招聘者', company: '示例公司', job: '', title: '招聘经理', last_msg: '示例消息',
            last_time: '10:30', uid: '', security_id: '',
        }]);
        expect(page.goto).toHaveBeenCalledExactlyOnceWith(inboxUrl);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
    });

    it.each([
        '/web/user/',
        '/web/passport/zp/verify.html',
        '/web/common/security/blocktip.html',
    ])('stops with an auth error and actionable login hint at %s', async path => {
        const page = browserPage('', new URL(path, inboxUrl).href);
        const error = await command.func(page, { side: 'geek', source: 'dom' }).catch(err => err);
        expect(error).toBeInstanceOf(AuthRequiredError);
        expect(error.hint).toContain('opencli boss login');
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.evaluate).toHaveBeenCalledTimes(1);
    });

    it.each([
        '30天内暂无联系人',
        '近90天暂无联系人',
        '暂无联系人',
    ])('identifies an explicit empty inbox copy (%s)', async emptyText => {
        const page = browserPage(inboxHeader + `<div class="no-data"><span class="no-setting-text">${emptyText}</span></div>`);
        await expect(command.func(page, { side: 'geek', source: 'dom' })).rejects.toThrow(EmptyResultError);
    });

    it('does not mistake a pending render for an empty inbox', async () => {
        const page = browserPage(inboxHeader);
        const error = await command.func(page, { side: 'geek', source: 'dom' }).catch(err => err);
        expect(error).toBeInstanceOf(CommandExecutionError);
        expect(error.hint).toContain('https://www.zhipin.com/web/geek/chat');
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.evaluate).toHaveBeenCalledTimes(5);
    });

    it.each([{ side: 'boss' }, { side: 'auto' }, { page: 2 }, { 'job-id': '123' }])(
        'rejects unsupported options before navigation (%o)', async options => {
            const page = browserPage('');
            const error = await command.func(page, { side: 'geek', source: 'dom', ...options }).catch(err => err);
            expect(error).toBeInstanceOf(ArgumentError);
            expect(error.hint).toContain('opencli boss chatlist --side geek --source dom');
            expect(page.goto).not.toHaveBeenCalled();
        },
    );

    it('preserves the default API source and its IDs', async () => {
        const page = {
            goto: vi.fn(),
            wait: vi.fn(),
            evaluate: vi.fn().mockResolvedValue({
                code: 0,
                zpData: { friendList: [{ name: 'Example', encryptUid: 'example-uid', securityId: 'example-id' }] },
            }),
        };
        await expect(command.func(page, { side: 'boss' })).resolves.toMatchObject([
            { name: 'Example', uid: 'example-uid', security_id: 'example-id' },
        ]);
        expect(page.goto).toHaveBeenCalledExactlyOnceWith('https://www.zhipin.com/web/chat/index');
    });
});
