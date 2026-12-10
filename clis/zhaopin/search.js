import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';

const CITY_CODES = {
  全国: '489',
  北京: '530',
  天津: '531',
  上海: '538',
  重庆: '551',
  南京: '635',
  苏州: '639',
  杭州: '653',
  武汉: '736',
  广州: '763',
  深圳: '765',
  成都: '801',
  西安: '854',
  长沙: '749',
  郑州: '719',
  合肥: '664',
  厦门: '682',
  青岛: '703',
  大连: '600',
};

function resolveCityCode(raw) {
  const s = String(raw || '').trim();
  if (!s) return '489';
  if (/^\d+$/.test(s)) return s;
  return CITY_CODES[s.replace(/市$/, '')] || '489';
}

cli({
  site: 'zhaopin',
  name: 'search',
  description: '在智联招聘按职位关键词、城市（中文名或代号）搜索岗位',
  domain: 'www.zhaopin.com',
  access: 'read',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'query', positional: true, required: true, help: '职位关键词（如 Python、数据分析）' },
    { name: 'city', type: 'string', default: '全国', help: '城市名称或智联代号（如 上海 / 538 / 北京 / 530 / 全国 / 489）' },
    { name: 'page', type: 'int', default: 1, help: '页码（从 1 开始）' },
    { name: 'limit', type: 'int', default: 10, help: '返回条数（1-30）' },
  ],
  columns: ['index', 'title', 'salary', 'city', 'tags', 'company'],
  func: async (page, args) => {
    const query = String(args.query || '').trim();
    const cityCode = resolveCityCode(args.city);
    const currentPage = Math.max(1, Number(args.page) || 1);
    const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));

    const url = currentPage > 1
      ? `https://sou.zhaopin.com/?jl=${cityCode}&kw=${encodeURIComponent(query)}&p=${currentPage}`
      : `https://sou.zhaopin.com/?jl=${cityCode}&kw=${encodeURIComponent(query)}`;
    await page.goto(url);

    for (let i = 0; i < 10; i++) {
      await page.wait(1000);
      const ready = await page.evaluate(() => {
        return document.querySelectorAll('.job-card .job-card__salary').length > 0;
      });
      if (ready) break;
    }

    const items = await page.evaluate((maxItems) => {
      const cards = Array.from(document.querySelectorAll('.job-card'));
      return cards
        .slice(0, maxItems)
        .map((card, idx) => {
          const title = (card.querySelector('.job-card__title-row .vue-clamp__text, .job-card__title-main')?.textContent || '').trim();
          const salary = (card.querySelector('.job-card__salary')?.textContent || '').trim();
          const company = (card.querySelector('.job-card__company-name')?.textContent || '').trim();
          const locEl = card.querySelector('[class*="location"], [class*="city"], [class*="address"]');
          const city = (locEl?.textContent || '').trim();
          const tags = Array.from(card.querySelectorAll('.job-card__skill-tag'))
            .map((t) => (t.textContent || '').trim())
            .filter(Boolean)
            .slice(0, 4)
            .join(' / ');
          return { index: idx + 1, title, salary, city, tags, company };
        })
        .filter((x) => x.title);
    }, limit);

    if (!items || items.length === 0) {
      throw new EmptyResultError('zhaopin search', `No jobs found for "${query}" (city=${cityCode})`);
    }
    return items;
  },
});
