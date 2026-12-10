import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';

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
  name: 'detail',
  description: '读取猎聘搜索结果中第 N 个岗位的完整 JD、HR 信息与投递按钮状态',
  domain: 'www.liepin.com',
  access: 'read',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'query', positional: true, required: true, help: '职位关键词（如 Python）' },
    { name: 'city', type: 'string', default: '全国', help: '城市名称或猎聘代号（如 上海 / 020）' },
    { name: 'index', type: 'int', default: 1, help: '岗位序号（对应 liepin search 返回的 index，从 1 开始）' },
    { name: 'page', type: 'int', default: 0, help: '页码（从 0 开始）' },
  ],
  columns: ['index', 'title', 'salary', 'city', 'company', 'actionButton', 'jd'],
  func: async (page, args) => {
    const query = String(args.query || '').trim();
    const cityCode = resolveCityCode(args.city);
    const currentPage = Math.max(0, Number(args.page) || 0);
    const index = Math.max(1, Number(args.index) || 1);

    const url = `https://www.liepin.com/zhaopin/?city=${cityCode}&dq=${cityCode}&key=${encodeURIComponent(query)}&currentPage=${currentPage}`;
    await page.goto(url);

    for (let i = 0; i < 10; i++) {
      await page.wait(1000);
      const ready = await page.evaluate(() => {
        return document.querySelectorAll('.job-card-pc-container .search-job-card-name-text').length > 0;
      });
      if (ready) break;
    }

    const clicked = await page.evaluate((targetIdx) => {
      const cards = Array.from(document.querySelectorAll('.job-card-pc-container'));
      const card = cards[targetIdx - 1];
      if (!card) return null;
      card.scrollIntoView({ block: 'center' });
      card.click();
      return {
        title: (card.querySelector('.search-job-card-name-text')?.textContent || '').trim(),
        salary: (card.querySelector('.search-job-card-salary')?.textContent || '').trim(),
        city: (card.querySelector('.search-job-card-location')?.textContent || '').trim(),
        company: (card.querySelector('.search-job-card-comp-name')?.textContent || '').trim(),
      };
    }, index);

    if (!clicked) {
      throw new CommandExecutionError(`liepin detail: card index ${index} not found`);
    }

    await page.wait(2000);

    const detail = await page.evaluate(() => {
      const panel =
        document.querySelector('[class*="job-detail-container"], [class*="job-detail-right"], [class*="search-job-detail"]') ||
        document.body;
      const buttons = Array.from(panel.querySelectorAll('button, [role="button"], a'))
        .map((el) => (el.textContent || '').trim())
        .filter((t) => /投递|沟通|聊一聊|已投递|继续沟通/.test(t));
      const jdEl =
        document.querySelector('[class*="job-intro"], [class*="job-desc"], [class*="job-duty"], [data-selector="job-intro-content"]') ||
        panel;
      const jdText = (jdEl?.innerText || '').trim().replace(/\s+\n/g, '\n').slice(0, 1200);
      return {
        actionButton: buttons[0] || '',
        jd: jdText,
      };
    });

    return [
      {
        index,
        title: clicked.title,
        salary: clicked.salary,
        city: clicked.city,
        company: clicked.company,
        actionButton: detail.actionButton,
        jd: detail.jd,
      },
    ];
  },
});
