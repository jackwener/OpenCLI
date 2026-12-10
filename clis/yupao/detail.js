import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';

cli({
  site: 'yupao',
  name: 'detail',
  description: '读取鱼泡直聘岗位详情页的完整描述与联系/投递按钮状态',
  domain: 'www.yupao.com',
  access: 'read',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'url', positional: true, required: true, help: '岗位详情页链接（由 yupao search 返回）' },
  ],
  columns: ['title', 'actionButton', 'jd', 'url'],
  func: async (page, args) => {
    const url = String(args.url || '').trim();
    if (!url.startsWith('http')) throw new CommandExecutionError('url must start with http(s)://');

    await page.goto(url);
    await page.wait(2500);

    const detail = await page.evaluate(() => {
      const title = (document.querySelector('h1, [class*="job-title"]')?.textContent || document.title || '').trim();
      const jdEl = document.querySelector('[class*="job-desc"], [class*="detail-content"], main') || document.body;
      const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .map((el) => (el.textContent || '').trim())
        .filter((t) => /立即沟通|聊一聊|投递|拨打电话|联系/.test(t));
      return {
        title,
        actionButton: btns[0] || '',
        jd: (jdEl?.innerText || '').trim().replace(/\s+\n/g, '\n').slice(0, 1500),
      };
    });

    return [{ title: detail.title, actionButton: detail.actionButton, jd: detail.jd, url }];
  },
});
