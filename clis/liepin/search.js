import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';

const CITY_CODES = {
  全国: '410',
  北京: '010',
  上海: '020',
  天津: '030',
  重庆: '040',
  广州: '050020',
  深圳: '050090',
  南京: '060020',
  苏州: '060080',
  杭州: '070020',
  武汉: '170020',
  成都: '280020',
  西安: '270020',
  长沙: '180020',
  郑州: '150020',
  合肥: '080020',
  厦门: '090040',
  青岛: '250070',
  大连: '210040',
};

function resolveCityCode(raw) {
  const s = String(raw || '').trim();
  if (!s) return '410';
  if (/^\d+$/.test(s)) return s;
  return CITY_CODES[s.replace(/市$/, '')] || '410';
}

cli({
  site: 'liepin',
  name: 'search',
  description: '在猎聘按职位关键词、城市（中文名或代号）搜索岗位',
  domain: 'www.liepin.com',
  access: 'read',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'query', positional: true, required: true, help: '职位关键词（如 Python、产品经理）' },
    { name: 'city', type: 'string', default: '全国', help: '城市名称或猎聘代号（如 上海 / 020 / 北京 / 010 / 全国 / 410）' },
    { name: 'page', type: 'int', default: 0, help: '页码（从 0 开始）' },
    { name: 'limit', type: 'int', default: 10, help: '返回条数（1-40）' },
  ],
  columns: ['index', 'title', 'salary', 'city', 'tags', 'company'],
  func: async (page, args) => {
    const query = String(args.query || '').trim();
    const cityCode = resolveCityCode(args.city);
    const currentPage = Math.max(0, Number(args.page) || 0);
    const limit = Math.min(40, Math.max(1, Number(args.limit) || 10));

    const url = `https://www.liepin.com/zhaopin/?city=${cityCode}&dq=${cityCode}&key=${encodeURIComponent(query)}&currentPage=${currentPage}`;
    await page.goto(url);

    // Wait for job cards to render (up to 10s)
    for (let i = 0; i < 10; i++) {
      await page.wait(1000);
      const ready = await page.evaluate(() => {
        return document.querySelectorAll('.job-card-pc-container .search-job-card-name-text').length > 0;
      });
      if (ready) break;
    }

    const items = await page.evaluate((maxItems) => {
      const cards = Array.from(document.querySelectorAll('.job-card-pc-container'));
      return cards
        .slice(0, maxItems)
        .map((card, idx) => {
          const title = (card.querySelector('.search-job-card-name-text')?.textContent || '').trim();
          const salary = (card.querySelector('.search-job-card-salary')?.textContent || '').trim();
          const city = (card.querySelector('.search-job-card-location')?.textContent || '').trim();
          const company = (card.querySelector('.search-job-card-comp-name')?.textContent || '').trim();
          const tags = Array.from(card.querySelectorAll('.search-job-card-tag'))
            .map((t) => (t.textContent || '').trim())
            .filter(Boolean)
            .join(' / ');
          return { index: idx + 1, title, salary, city, tags, company };
        })
        .filter((x) => x.title);
    }, limit);

    if (!items || items.length === 0) {
      throw new EmptyResultError('liepin search', `No jobs found for "${query}" (city=${cityCode})`);
    }
    return items;
  },
});
