/**
 * 拼多多商品搜索 —— 读 H5 搜索页的服务端渲染数据。
 *
 * 为什么是 window.rawData 而不是抓 DOM 或重放接口：
 *  - 搜索页 SSR，结果内联在 window.rawData.stores.store.data.ssrListData.list；
 *  - 站点 DOM 类名按构建 hash 化（_1iyBHIt5 之类），卡片里也没有标题文本；
 *  - /proxy/api/search 只在客户端交互（排序/翻页）时触发，body 带运行期风控字段，
 *    重放不稳定，交给页面自己发。
 *
 * 字段语义（实测，2026-11-05，见 PR 讨论）：
 *  - priceInfo 是页面展示的那个价（pricePrefixInfo 为「券后」时就是券后价）；
 *  - price 是整数「分」，priceType=0 时 priceInfo == price/100，priceType=2（有券）时
 *    price 高于 priceInfo；与商品页 minGroupPrice 交叉核对一致，所以它是券前拼单价；
 *  - 列表项没有 normalPrice / marketPrice / linePrice，拿不到划线价。
 *
 * 已知边界：SSR 列表固定首屏 20 条，滚动加载的后续数据不写回该 store，因此 limit 上限 20。
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CliError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

const SEARCH_URL = 'https://mobile.yangkeduo.com/search_result.html';
const SSR_PAGE_SIZE = 20;

function requireQuery(value) {
  const query = String(value ?? '').trim();
  if (!query) throw new ArgumentError('query 不能为空', 'opencli pinduoduo search 手机壳');
  return query;
}

/** 分 → 元。未知价格保持空字符串，不能变成 "0.00"。 */
function toYuan(fen) {
  if (typeof fen !== 'number' && (typeof fen !== 'string' || !/^\d+$/.test(fen))) return '';
  const n = Number(fen);
  return Number.isSafeInteger(n) && n >= 0 ? (n / 100).toFixed(2) : '';
}

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();

cli({
  site: 'pinduoduo',
  name: 'search',
  access: 'read',
  description: '拼多多商品搜索（H5 首屏，需要登录态）',
  domain: 'mobile.yangkeduo.com',
  strategy: Strategy.COOKIE,
  args: [
    { name: 'query', positional: true, required: true, help: '搜索关键词' },
    { name: 'limit', type: 'int', default: 10, help: `返回条数 (1-${SSR_PAGE_SIZE}，首屏上限)` },
  ],
  columns: ['rank', 'title', 'price', 'price_label', 'group_price', 'sales', 'tags', 'goods_id', 'url'],
  navigateBefore: false,
  func: async (page, kwargs) => {
    const query = requireQuery(kwargs.query);
    const limit = Number(kwargs.limit ?? 10);
    if (!Number.isInteger(limit) || limit < 1 || limit > SSR_PAGE_SIZE) {
      throw new ArgumentError(`limit 必须是 1 到 ${SSR_PAGE_SIZE} 之间的整数`, '拼多多 H5 搜索只返回首屏数据');
    }

    await page.goto(`${SEARCH_URL}?search_key=${encodeURIComponent(query)}`);

    const state = await page.evaluate(`(async () => {
      const clean = ${clean};
      const toYuan = ${toYuan};
      const read = () => {
        if (location.hostname === 'mobile.yangkeduo.com') {
          const title = document.title.trim();
          if (/^(?:安全验证|滑块验证|验证码|访问验证)(?:\\s*[-—_]\\s*拼多多)?$/.test(title)) {
            return { blocked: true };
          }
          if (location.pathname === '/login.html' || /^登录(?:\\s*[-—_]\\s*拼多多)?$/.test(title)) {
            return { hasLogin: false };
          }
        }
        if (location.origin + location.pathname !== ${JSON.stringify(SEARCH_URL)}) return null;
        const store = window.rawData && window.rawData.stores && window.rawData.stores.store;
        if (!store || !store.data) return null;
        if (store.data.hasLogin === false) return { hasLogin: false };
        const ssr = store.data.ssrListData?.list;
        const initial = store.initialState?.list;
        const list = Array.isArray(ssr) && ssr.length ? ssr : Array.isArray(initial) ? initial : ssr;
        if (!Array.isArray(list)) return null;
        return { list: list.slice(0, ${limit}).map((item, i) => {
          const id = item?.goodsID;
          if (typeof id === 'number' ? !Number.isSafeInteger(id) || id <= 0
            : typeof id !== 'string' || !/^[1-9]\\d*$/.test(id)) return null;
          return {
            rank: i + 1,
            title: clean(item.goodsName),
            price: clean(item.priceInfo),
            price_label: clean(item.pricePrefixInfo),
            group_price: toYuan(item.price),
            sales: clean(item.salesTip),
            tags: Array.isArray(item.tagList) ? item.tagList.map(t => clean(t?.text)).filter(Boolean).join(' / ') : '',
            goods_id: String(id),
            url: 'https://mobile.yangkeduo.com/goods.html?goods_id=' + id,
          };
        }) };
      };
      for (let i = 0; i < 40; i++) {
        const s = read();
        if (s && (s.blocked || s.hasLogin === false || s.list.length)) return s;
        await new Promise(r => setTimeout(r, 500));
      }
      return read();
    })()`);

    if (state?.blocked) {
      throw new CliError('SECURITY_BLOCK', '拼多多搜索需要安全验证', '请在浏览器中自行完成验证，再重试搜索');
    }
    if (!state) {
      throw new CommandExecutionError('拼多多搜索页未加载有效的商品列表', '请在浏览器中检查登录状态和验证提示，再重试搜索');
    }
    if (state.hasLogin === false) {
      throw new AuthRequiredError(
        'mobile.yangkeduo.com',
        '拼多多搜索需要登录态',
        '在这个浏览器打开 https://mobile.yangkeduo.com 登录一次，然后重跑',
      );
    }
    if (!Array.isArray(state.list) || state.list.some(row => !/^[1-9]\d*$/.test(row?.goods_id))) {
      throw new CommandExecutionError('拼多多搜索页商品 ID 无效', '请检查搜索结果页是否加载完整');
    }
    if (!state.list.length) {
      throw new EmptyResultError(`pinduoduo search "${query}"`, '首屏没有搜索结果');
    }

    return state.list;
  },
});

export const __test__ = { requireQuery, toYuan };
