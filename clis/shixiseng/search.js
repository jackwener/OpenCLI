import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';

cli({
  site: 'shixiseng',
  name: 'search',
  description: '在实习僧按关键词、城市搜索实习岗位（注：网页端职位名/薪资受自定义字体混淆，公司/城市/链接为明文）',
  domain: 'www.shixiseng.com',
  access: 'read',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'query', positional: true, required: true, help: '职位关键词（如 Python）' },
    { name: 'city', type: 'string', default: '全国', help: '城市名称（如 上海、北京、全国）' },
    { name: 'page', type: 'int', default: 1, help: '页码（从 1 开始）' },
    { name: 'limit', type: 'int', default: 10, help: '返回条数（1-20）' },
  ],
  columns: ['index', 'company', 'city', 'title', 'salary', 'link'],
  func: async (page, args) => {
    const query = String(args.query || '').trim();
    const city = String(args.city || '全国').trim();
    const currentPage = Math.max(1, Number(args.page) || 1);
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 10));

    const url = `https://www.shixiseng.com/interns?page=${currentPage}&type=intern&keyword=${encodeURIComponent(query)}&city=${encodeURIComponent(city)}`;
    await page.goto(url);

    for (let i = 0; i < 10; i++) {
      await page.wait(1000);
      const ready = await page.evaluate(() => document.querySelectorAll('.intern-wrap').length > 0);
      if (ready) break;
    }

    const items = await page.evaluate((maxItems) => {
      const cards = Array.from(document.querySelectorAll('.intern-wrap'));
      return cards
        .slice(0, maxItems)
        .map((card, idx) => {
          const titleEl = card.querySelector('.intern-detail__job a.title');
          const salaryEl = card.querySelector('.intern-detail__job .day');
          const cityEl = card.querySelector('.intern-detail__job .city');
          const compEl = card.querySelector('.intern-detail__company a.title');
          return {
            index: idx + 1,
            company: (compEl?.textContent || '').trim(),
            city: (cityEl?.textContent || '').trim(),
            title: (titleEl?.textContent || '').trim(),
            salary: (salaryEl?.textContent || '').trim(),
            link: titleEl?.href || '',
          };
        })
        .filter((x) => x.link);
    }, limit);

    if (!items || items.length === 0) {
      throw new EmptyResultError('shixiseng search', `No interns found for "${query}" (city=${city})`);
    }
    return items;
  },
});
