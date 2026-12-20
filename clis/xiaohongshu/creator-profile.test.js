import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './creator-profile.js';

function createPageMock(evaluateResult) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(evaluateResult),
    };
}

describe('xiaohongshu creator-profile', () => {
    const command = getRegistry().get('xiaohongshu/creator-profile');

    it('unwraps browser bridge envelopes and maps profile fields including Account ID (red_num)', async () => {
        const page = createPageMock({
            session: 'site:xiaohongshu',
            data: {
                code: 0,
                success: true,
                data: {
                    name: '测试创作者',
                    red_num: '9527001',
                    fans_count: 1234,
                    follow_count: 56,
                    faved_count: 7890,
                    grow_info: { level: 3, fans_count: 1234, max_fans_count: 5000 },
                    personal_desc: '第一行\\n第二行',
                },
            },
        });

        const rows = await command.func(page, {});
        expect(page.goto).toHaveBeenCalledWith('https://creator.xiaohongshu.com/new/home');
        expect(rows).toEqual([
            { field: 'Name', value: '测试创作者' },
            { field: 'Account ID', value: '9527001' },
            { field: 'Followers', value: 1234 },
            { field: 'Following', value: 56 },
            { field: 'Likes & Collects', value: 7890 },
            { field: 'Creator Level', value: 3 },
            { field: 'Level Progress', value: '1234/5000 fans' },
            { field: 'Bio', value: '第一行 | 第二行' },
        ]);
    });

    it('reports missing optional fields as null while preserving explicit zeros', async () => {
        const page = createPageMock({
            code: 0,
            success: true,
            data: {
                name: '新号',
                fans_count: 0,
                grow_info: { level: 0 },
            },
        });

        const rows = await command.func(page, {});
        expect(rows).toEqual([
            { field: 'Name', value: '新号' },
            { field: 'Account ID', value: null },
            { field: 'Followers', value: 0 },
            { field: 'Following', value: null },
            { field: 'Likes & Collects', value: null },
            { field: 'Creator Level', value: 0 },
            { field: 'Level Progress', value: null },
            { field: 'Bio', value: null },
        ]);
    });

    it.each([
        { status: 401, error: 'HTTP 401' },
        { error: 'HTTP 401' },
        { code: -100, success: false, msg: '无登录态' },
        { code: 401, success: false, msg: 'Unauthorized' },
    ])('classifies auth failures as AuthRequiredError: %j', async (payload) => {
        const page = createPageMock({ session: 'site:xiaohongshu', data: payload });
        await expect(command.func(page, {})).rejects.toSatisfy(
            (err) => err instanceof AuthRequiredError && err.code === 'AUTH_REQUIRED' && Boolean(err.hint),
        );
    });

    it.each([
        { status: 500, error: 'HTTP 500' },
        { error: 'Failed to fetch' },
        { code: 300015, success: false, msg: '风控拦截' },
        { success: false, msg: '服务异常' },
        { code: 0, success: true, data: null },
        null,
    ])('throws CommandExecutionError with actionable hint on failure payload: %j', async (payload) => {
        const page = createPageMock(payload);
        await expect(command.func(page, {})).rejects.toSatisfy(
            (err) => err instanceof CommandExecutionError && err.code === 'COMMAND_EXEC' && Boolean(err.hint),
        );
    });

    it('detects login redirect in the in-page script and throws AuthRequiredError', async () => {
        const dom = new JSDOM('', { url: 'https://creator.xiaohongshu.com/login', runScripts: 'outside-only' });
        dom.window.fetch = vi.fn();
        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            evaluate: async (script) => {
                const fn = dom.window.eval(`(${script})`);
                return await fn();
            },
        };
        try {
            await expect(command.func(page, {})).rejects.toBeInstanceOf(AuthRequiredError);
            expect(dom.window.fetch).not.toHaveBeenCalled();
        } finally {
            dom.window.close();
        }
    });
});
