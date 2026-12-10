import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';

cli({
  site: 'shixiseng',
  name: 'detail',
  description: '读取实习僧岗位详情页的完整 JD 与投递按钮状态',
  domain: 'www.shixiseng.com',
  access: 'read',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'url', positional: true, required: true, help: '岗位详情页链接（由 shixiseng search 返回）' },
  ],
  columns: ['company', 'actionButton', 'jd', 'url'],
  func: async (page, args) => {
    const url = String(args.url || '').trim();
    if (!url.startsWith('http')) throw new CommandExecutionError('url must start with http(s)://');

    await page.goto(url);
    await page.wait(2500);

    const detail = await page.evaluate(() => {
      const company = (document.querySelector('.com-name, .company-name')?.textContent || '').trim();
      const jd = (document.querySelector('.job_detail, .job_part')?.innerText || '').trim().slice(0, 1500);
      const btns = Array.from(document.querySelectorAll('button, a, div'))
        .map((el) => (el.textContent || '').trim())
        .filter((t) => /^(投个简历|立即投递|已投递|继续沟通)$/.test(t));
      return { company, actionButton: btns[0] || '', jd };
    });

    return [{ company: detail.company, actionButton: detail.actionButton, jd: detail.jd, url }];
  },
});
