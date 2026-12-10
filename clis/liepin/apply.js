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
  name: 'apply',
  description: '对猎聘搜索结果中第 N 个岗位执行投递/打招呼（默认 --dry-run 仅预览，加 --confirm 才真实点击）',
  domain: 'www.liepin.com',
  access: 'write',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'query', positional: true, required: true, help: '职位关键词（如 Python）' },
    { name: 'city', type: 'string', default: '全国', help: '城市名称或猎聘代号（如 上海 / 020）' },
    { name: 'index', type: 'int', default: 1, help: '岗位序号（对应 liepin search 返回的 index，从 1 开始）' },
    { name: 'page', type: 'int', default: 0, help: '页码（从 0 开始）' },
    { name: 'confirm', type: 'bool', default: false, help: '设为 true 才真正点击投递按钮；默认 false 仅安全预览' },
  ],
  columns: ['index', 'title', 'company', 'buttonText', 'status'],
  func: async (page, args) => {
    const query = String(args.query || '').trim();
    const cityCode = resolveCityCode(args.city);
    const currentPage = Math.max(0, Number(args.page) || 0);
    const index = Math.max(1, Number(args.index) || 1);
    const confirm = Boolean(args.confirm);

    const url = `https://www.liepin.com/zhaopin/?city=${cityCode}&dq=${cityCode}&key=${encodeURIComponent(query)}&currentPage=${currentPage}`;
    await page.goto(url);

    for (let i = 0; i < 10; i++) {
      await page.wait(1000);
      const ready = await page.evaluate(() => {
        return document.querySelectorAll('.job-card-pc-container .search-job-card-name-text').length > 0;
      });
      if (ready) break;
    }

    const cardInfo = await page.evaluate((targetIdx) => {
      const cards = Array.from(document.querySelectorAll('.job-card-pc-container'));
      const card = cards[targetIdx - 1];
      if (!card) return null;
      card.scrollIntoView({ block: 'center' });
      card.click();
      return {
        title: (card.querySelector('.search-job-card-name-text')?.textContent || '').trim(),
        company: (card.querySelector('.search-job-card-comp-name')?.textContent || '').trim(),
      };
    }, index);

    if (!cardInfo) {
      throw new CommandExecutionError(`liepin apply: card index ${index} not found`);
    }

    await page.wait(2000);

    const action = await page.evaluate((shouldClick) => {
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], a'));
      const btn = candidates.find((el) => {
        const txt = (el.textContent || '').trim();
        return /^(聊一聊|立即沟通|投递简历|立即投递|已投递|继续沟通)$/.test(txt);
      });
      if (!btn) return { found: false, buttonText: '' };
      const buttonText = (btn.textContent || '').trim();
      if (/已投递/.test(buttonText)) {
        return { found: true, buttonText, status: 'already_applied' };
      }
      if (!shouldClick) {
        return { found: true, buttonText, status: 'dry_run_ready' };
      }
      btn.click();
      return { found: true, buttonText, status: 'clicked' };
    }, confirm);

    if (!action.found) {
      throw new CommandExecutionError(`liepin apply: apply/chat button not found for "${cardInfo.title}"`);
    }

    return [
      {
        index,
        title: cardInfo.title,
        company: cardInfo.company,
        buttonText: action.buttonText,
        status: action.status,
      },
    ];
  },
});
