import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';

const CITY_CODES = {
  全国: '489', 北京: '530', 天津: '531', 上海: '538', 重庆: '551',
  南京: '635', 苏州: '639', 杭州: '653', 武汉: '736', 广州: '763',
  深圳: '765', 成都: '801', 西安: '854', 长沙: '749', 郑州: '719',
  合肥: '664', 厦门: '682', 青岛: '703', 大连: '600',
};

function resolveCityCode(raw) {
  const s = String(raw || '').trim();
  if (!s) return '489';
  if (/^\d+$/.test(s)) return s;
  return CITY_CODES[s.replace(/市$/, '')] || '489';
}

cli({
  site: 'zhaopin',
  name: 'apply',
  description: '对智联招聘搜索结果中第 N 个岗位执行申请/投递（默认仅预览，加 --confirm 才真实点击）',
  domain: 'www.zhaopin.com',
  access: 'write',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'query', positional: true, required: true, help: '职位关键词（如 Python）' },
    { name: 'city', type: 'string', default: '全国', help: '城市名称或智联代号（如 上海 / 538）' },
    { name: 'index', type: 'int', default: 1, help: '岗位序号（从 1 开始）' },
    { name: 'page', type: 'int', default: 1, help: '页码（从 1 开始）' },
    { name: 'confirm', type: 'bool', default: false, help: '设为 true 才真正点击申请按钮；默认 false 仅安全预览' },
  ],
  columns: ['index', 'title', 'company', 'buttonText', 'status'],
  func: async (page, args) => {
    const query = String(args.query || '').trim();
    const cityCode = resolveCityCode(args.city);
    const currentPage = Math.max(1, Number(args.page) || 1);
    const index = Math.max(1, Number(args.index) || 1);
    const confirm = Boolean(args.confirm);

    await page.goto(`https://www.zhaopin.com/jobs/?jl=${cityCode}&kw=${encodeURIComponent(query)}&p=${currentPage}`);

    for (let i = 0; i < 10; i++) {
      await page.wait(1000);
      const ready = await page.evaluate(() => document.querySelectorAll('.job-card .job-card__salary').length > 0);
      if (ready) break;
    }

    const cardInfo = await page.evaluate((targetIdx) => {
      const cards = Array.from(document.querySelectorAll('.job-card'));
      const card = cards[targetIdx - 1];
      if (!card) return null;
      card.scrollIntoView({ block: 'center' });
      card.click();
      return {
        title: (card.querySelector('.job-card__title-row .vue-clamp__text, .job-card__title-main')?.textContent || '').trim(),
        company: (card.querySelector('.job-card__company-name')?.textContent || '').trim(),
      };
    }, index);

    if (!cardInfo) throw new CommandExecutionError(`zhaopin apply: card index ${index} not found`);
    await page.wait(2000);

    const action = await page.evaluate((shouldClick) => {
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], a'));
      const btn = candidates.find((el) => /^(申请职位|立即投递|立即沟通|聊一聊|已申请|已投递)$/.test((el.textContent || '').trim()));
      if (!btn) return { found: false, buttonText: '' };
      const buttonText = (btn.textContent || '').trim();
      if (/已申请|已投递/.test(buttonText)) return { found: true, buttonText, status: 'already_applied' };
      if (!shouldClick) return { found: true, buttonText, status: 'dry_run_ready' };
      btn.click();
      return { found: true, buttonText, status: 'clicked' };
    }, confirm);

    if (!action.found) throw new CommandExecutionError(`zhaopin apply: apply button not found for "${cardInfo.title}"`);
    return [{ index, title: cardInfo.title, company: cardInfo.company, buttonText: action.buttonText, status: action.status }];
  },
});
