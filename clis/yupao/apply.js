import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';

cli({
  site: 'yupao',
  name: 'apply',
  description: '对鱼泡直聘岗位详情页执行沟通/投递（默认安全预览，加 --confirm 才真实点击）',
  domain: 'www.yupao.com',
  access: 'write',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'url', positional: true, required: true, help: '岗位详情页链接（由 yupao search 返回）' },
    { name: 'confirm', type: 'bool', default: false, help: '设为 true 才真正点击沟通/投递；默认 false 仅预览' },
  ],
  columns: ['buttonText', 'status', 'url'],
  func: async (page, args) => {
    const url = String(args.url || '').trim();
    const confirm = Boolean(args.confirm);
    if (!url.startsWith('http')) throw new CommandExecutionError('url must start with http(s)://');

    await page.goto(url);
    await page.wait(2500);

    const action = await page.evaluate((shouldClick) => {
      const btn = Array.from(document.querySelectorAll('button, a, [role="button"]')).find((el) =>
        /^(立即沟通|聊一聊|立即投递|投递简历|已投递)$/.test((el.textContent || '').trim())
      );
      if (!btn) return { found: false, buttonText: '' };
      const buttonText = (btn.textContent || '').trim();
      if (/已投递/.test(buttonText)) return { found: true, buttonText, status: 'already_applied' };
      if (!shouldClick) return { found: true, buttonText, status: 'dry_run_ready' };
      btn.click();
      return { found: true, buttonText, status: 'clicked' };
    }, confirm);

    if (!action.found) throw new CommandExecutionError('yupao apply: apply/chat button not found');
    return [{ buttonText: action.buttonText, status: action.status, url }];
  },
});
