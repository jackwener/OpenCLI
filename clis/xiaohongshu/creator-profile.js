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
        const data = await page.evaluate(`
      async () => {
        try {
          const resp = await fetch('/api/galaxy/creator/home/personal_info', {
            credentials: 'include',
          });
          if (!resp.ok) return { error: 'HTTP ' + resp.status };
          return await resp.json();
        } catch (e) {
          return { error: e.message };
        }
      }
    `);
        if (data?.error) {
            throw new Error(data.error + '. Are you logged into creator.xiaohongshu.com?');
        }
        if (!data?.data) {
            throw new Error('Unexpected response structure');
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
