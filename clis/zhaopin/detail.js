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
  name: 'detail',
  description: '读取智联招聘搜索结果中第 N 个岗位的完整 JD 与投递按钮状态',
  domain: 'www.zhaopin.com',
  access: 'read',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'query', positional: true, required: true, help: '职位关键词（如 Python）' },
    { name: 'city', type: 'string', default: '全国', help: '城市名称或智联代号（如 上海 / 538）' },
    { name: 'index', type: 'int', default: 1, help: '岗位序号（对应 zhaopin search 返回的 index，从 1 开始）' },
    { name: 'page', type: 'int', default: 1, help: '页码（从 1 开始）' },
  ],
  columns: ['index', 'title', 'salary', 'company', 'actionButton', 'jd'],
  func: async (page, args) => {
    const query = String(args.query || '').trim();
    const cityCode = resolveCityCode(args.city);
    const currentPage = Math.max(1, Number(args.page) || 1);
    const index = Math.max(1, Number(args.index) || 1);

    await page.goto(`https://www.zhaopin.com/jobs/?jl=${cityCode}&kw=${encodeURIComponent(query)}&p=${currentPage}`);

    for (let i = 0; i < 10; i++) {
      await page.wait(1000);
      const ready = await page.evaluate(() => document.querySelectorAll('.job-card .job-card__salary').length > 0);
      if (ready) break;
    }

    const clicked = await page.evaluate((targetIdx) => {
      const cards = Array.from(document.querySelectorAll('.job-card'));
      const card = cards[targetIdx - 1];
      if (!card) return null;
      card.scrollIntoView({ block: 'center' });
      card.click();
      return {
        title: (card.querySelector('.job-card__title-row .vue-clamp__text, .job-card__title-main')?.textContent || '').trim(),
        salary: (card.querySelector('.job-card__salary')?.textContent || '').trim(),
        company: (card.querySelector('.job-card__company-name')?.textContent || '').trim(),
      };
    }, index);

    if (!clicked) throw new CommandExecutionError(`zhaopin detail: card index ${index} not found`);
    await page.wait(2000);

    const detail = await page.evaluate(() => {
      const panel = document.querySelector('[class*="job-detail"], [class*="detail-panel"], [class*="position-detail"]') || document.body;
      const buttons = Array.from(panel.querySelectorAll('button, [role="button"], a'))
        .map((el) => (el.textContent || '').trim())
        .filter((t) => /申请职位|立即投递|立即沟通|聊一聊|已申请|已投递/.test(t));
      const jdEl = document.querySelector('[class*="describtion"], [class*="description"], [class*="job-desc"]') || panel;
      return {
        actionButton: buttons[0] || '',
        jd: (jdEl?.innerText || '').trim().replace(/\s+\n/g, '\n').slice(0, 1200),
      };
    });

    return [{ index, title: clicked.title, salary: clicked.salary, company: clicked.company, actionButton: detail.actionButton, jd: detail.jd }];
  },
});
