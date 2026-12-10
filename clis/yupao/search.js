import { cli, Strategy } from '@jackwener/opencli/registry';
import { EmptyResultError } from '@jackwener/opencli/errors';

cli({
  site: 'yupao',
  name: 'search',
  description: '在鱼泡直聘按关键词搜索招工/招聘岗位',
  domain: 'www.yupao.com',
  access: 'read',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'query', positional: true, required: true, help: '岗位关键词（如 Python、电工、客服）' },
    { name: 'page', type: 'int', default: 1, help: '页码（从 1 开始）' },
    { name: 'limit', type: 'int', default: 10, help: '返回条数（1-30）' },
  ],
  columns: ['index', 'title', 'salary', 'city', 'link'],
  func: async (page, args) => {
    const query = String(args.query || '').trim();
    const currentPage = Math.max(1, Number(args.page) || 1);
    const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));

    const url = `https://www.yupao.com/zhaogong/?keywords=${encodeURIComponent(query)}&page=${currentPage}`;
    await page.goto(url);

    for (let i = 0; i < 10; i++) {
      await page.wait(1000);
      const ready = await page.evaluate(() => document.querySelectorAll('a[href*="/zhaogong/"], [class*="job-item"], [class*="list-item"]').length > 3);
      if (ready) break;
    }

    const items = await page.evaluate((maxItems) => {
      const cards = Array.from(document.querySelectorAll('[class*="job-card"], [class*="job-item"], [class*="recruit-item"]'));
      if (cards.length > 0) {
        return cards
          .slice(0, maxItems)
          .map((card, idx) => {
            const linkEl = card.querySelector('a[href]') || card.closest('a[href]');
            const titleEl = card.querySelector('[class*="title"], h3, h4') || linkEl;
            const salaryEl = card.querySelector('[class*="salary"], [class*="price"], [class*="wage"]');
            const cityEl = card.querySelector('[class*="city"], [class*="area"], [class*="addr"]');
            return {
              index: idx + 1,
              title: (titleEl?.textContent || '').trim().slice(0, 60),
              salary: (salaryEl?.textContent || '').trim(),
              city: (cityEl?.textContent || '').trim(),
              link: linkEl?.href || '',
            };
          })
          .filter((x) => x.title);
      }

      const links = Array.from(document.querySelectorAll('a[href*="/zhaogong/"]'));
      const seen = new Set();
      const out = [];
      for (const a of links) {
        const href = a.href || '';
        const text = (a.innerText || '').trim().replace(/\s+/g, ' ');
        if (!href || text.length < 4 || seen.has(href)) continue;
        seen.add(href);
        out.push({ index: out.length + 1, title: text.slice(0, 60), salary: '', city: '', link: href });
        if (out.length >= maxItems) break;
      }
      return out;
    }, limit);

    if (!items || items.length === 0) {
      throw new EmptyResultError('yupao search', `No jobs found for "${query}"`);
    }
    return items;
  },
});
