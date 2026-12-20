/**
 * Xiaohongshu Creator Profile — creator account info and growth status.
 *
 * Uses the creator.xiaohongshu.com internal API (cookie auth).
 * Returns follower/following counts, total likes+collects, and
 * creator level growth info.
 *
 * Requires: logged into creator.xiaohongshu.com in Chrome.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { unwrapEvaluateResult } from './shared.js';
cli({
    site: 'xiaohongshu',
    name: 'creator-profile',
    access: 'read',
    description: '小红书创作者账号信息 (粉丝/关注/获赞/成长等级)',
    domain: 'creator.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [],
    columns: ['field', 'value'],
    func: async (page, _kwargs) => {
        await page.goto('https://creator.xiaohongshu.com/new/home');
        const data = unwrapEvaluateResult(await page.evaluate(`
      async () => {
        try {
          if (location.origin !== 'https://creator.xiaohongshu.com' || /^\\/(?:login|passport)(?:\\/|$)/.test(location.pathname)) {
            return { status: 401, error: 'HTTP 401' };
          }
          const resp = await fetch('/api/galaxy/creator/home/personal_info', {
            credentials: 'include',
          });
          if (!resp.ok) return { status: resp.status, error: 'HTTP ' + resp.status };
          return await resp.json();
        } catch (e) {
          return { error: e?.message ?? String(e) };
        }
      }
    `));
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new CommandExecutionError(
                'xiaohongshu creator-profile: unexpected evaluate response',
                'Reload creator.xiaohongshu.com/new/home in Chrome and retry.',
            );
        }
        const apiCode = typeof data.code === 'number' ? data.code : null;
        const apiMsg = typeof data.msg === 'string' ? data.msg.trim() : '';
        if (data.status === 401 || data.error === 'HTTP 401' || apiCode === -100 || apiCode === 401) {
            throw new AuthRequiredError(
                'creator.xiaohongshu.com',
                apiMsg
                    ? `Xiaohongshu Creator Center rejected the session (${apiMsg}); sign in to creator.xiaohongshu.com in Chrome and retry.`
                    : 'Sign in to creator.xiaohongshu.com in Chrome and retry.',
            );
        }
        if (data.error) {
            throw new CommandExecutionError(
                `xiaohongshu creator-profile: ${data.error}`,
                'Ensure you are logged into creator.xiaohongshu.com in Chrome and retry.',
            );
        }
        if (data.success === false || (apiCode !== null && apiCode !== 0)) {
            const detail = apiMsg && apiCode !== null
                ? `(code ${apiCode}): ${apiMsg}`
                : apiMsg
                    ? apiMsg
                    : apiCode !== null
                        ? `code ${apiCode}`
                        : 'success=false';
            throw new CommandExecutionError(
                `xiaohongshu creator-profile: personal_info API error ${detail}`,
                'Reload creator.xiaohongshu.com/new/home in Chrome and retry.',
            );
        }
        if (!data.data || typeof data.data !== 'object' || Array.isArray(data.data)) {
            throw new CommandExecutionError(
                'xiaohongshu creator-profile: unexpected response structure',
                'Reload creator.xiaohongshu.com/new/home in Chrome and verify the creator profile page loads.',
            );
        }
        const d = data.data;
        const grow = d.grow_info || {};
        return [
            { field: 'Name', value: d.name ?? '' },
            { field: 'Account ID', value: d.red_num ?? null },
            { field: 'Followers', value: d.fans_count ?? null },
            { field: 'Following', value: d.follow_count ?? null },
            { field: 'Likes & Collects', value: d.faved_count ?? null },
            { field: 'Creator Level', value: grow.level ?? null },
            {
                field: 'Level Progress',
                value: grow.fans_count == null || grow.max_fans_count == null
                    ? null
                    : `${grow.fans_count}/${grow.max_fans_count} fans`,
            },
            { field: 'Bio', value: d.personal_desc == null ? null : String(d.personal_desc).replace(/\\n/g, ' | ') },
        ];
    },
});
