import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError, selectorError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
const ROWS_PER_PAGE = 30;
const MAX_LIMIT = 60;
const SORT_MAP = {
    newest: { sortField: 'modify', sortValue: 'desc' },
    'price-asc': { sortField: 'price', sortValue: 'asc' },
    'price-desc': { sortField: 'price', sortValue: 'desc' },
    reduce: { sortField: 'reduce', sortValue: 'desc' },
    credit: { sortField: 'credit', sortValue: 'credit_desc' },
};
const PUBLISH_DAYS_CHOICES = new Set([3, 7, 14]);
function normalizeLimit(value) {
    const n = Number(value);
    if (!Number.isFinite(n))
        return 20;
    return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}
function buildSearchUrl(query) {
    return `https://www.goofish.com/search?q=${encodeURIComponent(query)}`;
}
// Parse a --min-price / --max-price argument into a non-negative number, or null when omitted.
// (`float` args are not auto-coerced by the framework, so they arrive as strings.)
function parsePriceArg(value, label) {
    if (value === undefined || value === null || value === '')
        return null;
    const n = Number(String(value).trim());
    if (!Number.isFinite(n) || n < 0) {
        throw new ArgumentError(`xianyu search ${label} must be a non-negative number`, `For example: --${label} 100000`);
    }
    return n;
}
function parseSortArg(value) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return { sortField: '', sortValue: '' };
    }
    const key = String(value).trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(SORT_MAP, key)) {
        throw new ArgumentError(
            `xianyu search sort must be one of: ${Object.keys(SORT_MAP).join(', ')}`,
            'For example: --sort newest or --sort price-asc',
        );
    }
    return SORT_MAP[key];
}
function parsePublishDaysArg(value) {
    if (value === undefined || value === null || String(value).trim() === '') {
        return null;
    }
    const raw = String(value).trim();
    if (!/^\d+$/.test(raw)) {
        throw new ArgumentError('xianyu search publish-days must be one of: 3, 7, 14', 'For example: --publish-days 3');
    }
    const days = Number(raw);
    if (!PUBLISH_DAYS_CHOICES.has(days)) {
        throw new ArgumentError('xianyu search publish-days must be one of: 3, 7, 14', 'For example: --publish-days 3');
    }
    return days;
}
// Goofish's PC search applies price and publish-days filtering server-side via
// propValueStr.searchFilter (e.g. "priceRange:<min>,<max>;publishDays:3;"). An
// omitted price bound is filled with a wide default so a single-sided range works.
function buildSearchFilter(minPrice, maxPrice, publishDays = null) {
    let filter = '';
    if (minPrice != null || maxPrice != null) {
        const lo = minPrice != null ? minPrice : 0;
        const hi = maxPrice != null ? maxPrice : 99999999;
        filter += `priceRange:${lo},${hi};`;
    }
    if (publishDays != null) {
        filter += `publishDays:${publishDays};`;
    }
    return filter;
}
// Region filtering is server-side via extraFilterValue (a JSON string) carrying a
// divisionList of {province, city} pairs. A city alone (empty province) is accepted,
// as is a province alone (empty city). Returns "{}" when no region is requested.
function buildExtraFilterValue(province, city) {
    if (!province && !city)
        return '{}';
    return JSON.stringify({
        divisionList: [{ province: province || '', city: city || '' }],
        excludeMultiPlacesSellers: '0',
        extraDivision: '',
    });
}
function buildSearchEvaluate({ keyword, searchFilter, extraFilterValue, fromFilter, sortField = '', sortValue = '', maxItems }) {
    return `
    (async () => {
      const clean = (value) => String(value ?? '').replace(/\\s+/g, ' ').trim();
      const cleanFirst = (...values) => values.map(clean).find(Boolean) || '';
      const collectFishTagEntries = (value) => {
        if (Array.isArray(value)) return value;
        if (!value || typeof value !== 'object') return [];
        const entries = [];
        for (const groupKey of ['r1', 'r2', 'r3', 'r4']) {
          const tagList = value[groupKey]?.tagList;
          if (Array.isArray(tagList)) entries.push(...tagList);
        }
        for (const [groupKey, group] of Object.entries(value)) {
          if (['r1', 'r2', 'r3', 'r4'].includes(groupKey)) continue;
          if (Array.isArray(group?.tagList)) entries.push(...group.tagList);
        }
        return entries;
      };
      const parseFishTags = (value) => {
        const entries = collectFishTagEntries(value);
        let wantCount = '';
        const badges = [];
        for (const entry of entries) {
          let text = cleanFirst(entry?.data?.content, entry?.text, entry?.title, entry?.name, entry?.label, entry?.content);
          if (!text) continue;
          if (text === 'freeShippingIcon') {
            text = '包邮';
          } else if (/^[a-z][a-zA-Z0-9]*Icon$/.test(text)) {
            continue;
          }
          const labelId = clean(entry?.data?.labelId || '');
          const wantMatch = text.match(/^(\\d+\\+?)\\s*人想要$/);
          if (wantMatch || (labelId === '9' && /人想要/.test(text))) {
            if (!wantCount) {
              wantCount = wantMatch ? wantMatch[1] : text.replace(/人想要/g, '').trim();
            }
            continue;
          }
          if (!badges.includes(text)) badges.push(text);
        }
        return { wantCount, badgeText: badges.join(' | ') };
      };
      const extractRetCode = (ret) => {
        const first = Array.isArray(ret) ? ret[0] : '';
        return clean(first).split('::')[0] || '';
      };
      const waitFor = async (predicate, timeoutMs = 6000) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (predicate()) return true;
          await new Promise((r) => setTimeout(r, 150));
        }
        return false;
      };

      const bodyText = document.body?.innerText || '';
      if (/请先登录|扫码登录|登录后/.test(bodyText)) return { error: 'auth-required' };
      if (/验证码|安全验证|异常访问/.test(bodyText)) return { error: 'blocked' };

      await waitFor(() => window.lib?.mtop?.request);
      if (!window.lib || !window.lib.mtop || typeof window.lib.mtop.request !== 'function') {
        return { error: 'mtop-not-ready' };
      }

      const searchFilter = ${JSON.stringify(searchFilter)};
      const propValueStr = searchFilter ? { searchFilter } : {};
      const rows = ${ROWS_PER_PAGE};
      const maxItems = ${maxItems};
      const maxPages = Math.ceil(maxItems / rows);
      const collected = [];

      for (let page = 1; page <= maxPages && collected.length < maxItems; page++) {
        let response;
        try {
          response = await window.lib.mtop.request({
            api: 'mtop.taobao.idlemtopsearch.pc.search',
            data: {
              pageNumber: page,
              keyword: ${JSON.stringify(keyword)},
              fromFilter: ${fromFilter ? 'true' : 'false'},
              rowsPerPage: rows,
              sortValue: ${JSON.stringify(sortValue)},
              sortField: ${JSON.stringify(sortField)},
              customDistance: '',
              gps: '',
              propValueStr,
              customGps: '',
              searchReqFromPage: 'pcSearch',
              extraFilterValue: ${JSON.stringify(extraFilterValue)},
              userPositionJson: '{}',
            },
            type: 'POST',
            v: '1.0',
            dataType: 'json',
            needLogin: false,
            needLoginPC: false,
            sessionOption: 'AutoLoginOnly',
            ecode: 0,
          });
        } catch (error) {
          const ret = error?.ret || [];
          return {
            error: 'mtop-request-failed',
            error_code: extractRetCode(ret),
            error_message: clean(Array.isArray(ret) ? ret.join(' | ') : error?.message || error),
          };
        }

        const retCode = extractRetCode(response?.ret || []);
        if (retCode && retCode !== 'SUCCESS') {
          return {
            error: 'mtop-response-error',
            error_code: retCode,
            error_message: clean((response?.ret || []).join(' | ')),
          };
        }

        if (!response?.data || !Array.isArray(response.data.resultList)) {
          return {
            error: 'malformed-response',
            error_message: 'Xianyu search response did not include a resultList array',
          };
        }

        const list = response.data.resultList;
        if (!list.length) break;

        let pageValidRows = 0;
        let pageMalformedRows = 0;
        for (const entry of list) {
          const itemNode = entry?.data?.item || {};
          const main = itemNode.main || {};
          const args = main.clickParam?.args || {};
          const ex = main.exContent || itemNode.exContent || {};
          const itemId = clean(args.item_id || args.id || '');
          const title = clean(ex.title || ex.detailParams?.title || '');
          if (!itemId || !title) {
            pageMalformedRows += 1;
            continue;
          }
          const priceYuan = clean(args.price || args.displayPrice || '');
          const city = clean(args.p_city || '');
          const area = clean(ex.area || '');
          const fishParsed = parseFishTags(ex.fishTags);
          const fallbackTagText = parseFishTags(ex.labels || ex.tags || ex.tagList || []).badgeText;
          const rawWant = clean(ex.want || '');
          const argsWant = clean(args.wantNum || '');
          const resolvedWant = fishParsed.wantCount || rawWant || (argsWant && argsWant !== '0' ? argsWant : argsWant);
          collected.push({
            item_id: itemId,
            title,
            price: priceYuan ? ('¥' + priceYuan) : '',
            condition: cleanFirst(ex.condition, ex.stuffStatus, ex.detailParams?.condition),
            brand: cleanFirst(ex.brand, ex.brandName, ex.detailParams?.brand),
            location: city || area,
            badge: cleanFirst(ex.badge, ex.creditText, ex.creditLevel, fishParsed.badgeText, fallbackTagText),
            want: resolvedWant,
            url: 'https://www.goofish.com/item?id=' + itemId,
          });
          pageValidRows += 1;
          if (collected.length >= maxItems) break;
        }

        if (!pageValidRows && pageMalformedRows) {
          return {
            error: 'malformed-row',
            error_message: 'Xianyu search result rows were missing item_id or title',
          };
        }

        if (list.length < rows) break;
      }

      return { items: collected };
    })()
  `;
}
cli({
    site: 'xianyu',
    name: 'search',
    access: 'read',
    description: '搜索闲鱼商品（支持服务端排序 / 价格区间 / 地区 / 发布时间筛选）',
    domain: 'www.goofish.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    args: [
        { name: 'query', required: true, positional: true, help: '搜索关键词' },
        { name: 'limit', type: 'int', default: 20, help: `返回结果数（最多 ${MAX_LIMIT}，自动翻页）` },
        { name: 'sort', type: 'string', help: '排序方式：newest（新发布）/ price-asc（价格升序）/ price-desc（价格降序）/ reduce（新降价）/ credit（信用优先）' },
        { name: 'publish-days', type: 'int', help: '发布时间筛选（天）：3 / 7 / 14，服务端筛选' },
        { name: 'min-price', type: 'float', help: '最低价格（元），服务端筛选' },
        { name: 'max-price', type: 'float', help: '最高价格（元），服务端筛选' },
        { name: 'province', type: 'string', help: '省份名（如 广东），服务端按地区筛选' },
        { name: 'city', type: 'string', help: '城市名（如 深圳 / 湛江），可单独使用，服务端按地区筛选' },
    ],
    columns: ['item_id', 'rank', 'title', 'price', 'condition', 'brand', 'location', 'badge', 'want', 'url'],
    func: async (page, kwargs) => {
        const query = String(kwargs.query || '').trim();
        const limit = normalizeLimit(kwargs.limit);
        const { sortField, sortValue } = parseSortArg(kwargs.sort);
        const publishDays = parsePublishDaysArg(kwargs['publish-days']);
        const minPrice = parsePriceArg(kwargs['min-price'], 'min-price');
        const maxPrice = parsePriceArg(kwargs['max-price'], 'max-price');
        if (minPrice != null && maxPrice != null && minPrice > maxPrice) {
            throw new ArgumentError('xianyu search min-price cannot be greater than max-price', `Received --min-price ${minPrice} and --max-price ${maxPrice}`);
        }
        const province = String(kwargs.province || '').trim();
        const city = String(kwargs.city || '').trim();
        const searchFilter = buildSearchFilter(minPrice, maxPrice, publishDays);
        const extraFilterValue = buildExtraFilterValue(province, city);
        const fromFilter = Boolean(searchFilter) || Boolean(sortField) || extraFilterValue !== '{}';
        await page.goto(buildSearchUrl(query));
        await page.wait(2);
        const result = await page.evaluate(buildSearchEvaluate({ keyword: query, searchFilter, extraFilterValue, fromFilter, sortField, sortValue, maxItems: limit }));
        if (result?.error === 'auth-required') {
            throw new AuthRequiredError('www.goofish.com', 'Xianyu search requires a logged-in browser session');
        }
        if (result?.error === 'blocked') {
            throw new CommandExecutionError('Xianyu returned a verification page or blocked the current browser session');
        }
        if (result?.error === 'mtop-not-ready') {
            throw selectorError('window.lib.mtop', '闲鱼页面未完成初始化，无法调用搜索接口');
        }
        if (!result || typeof result !== 'object') {
            throw new CommandExecutionError('Xianyu search returned a malformed response');
        }
        const errorCode = String(result?.error_code || '');
        const errorMessage = String(result?.error_message || '');
        if (/FAIL_SYS_SESSION_EXPIRED|SESSION_EXPIRED|FAIL_SYS_TOKEN/.test(errorCode) || /FAIL_SYS_SESSION_EXPIRED|SESSION_EXPIRED/.test(errorMessage)) {
            throw new AuthRequiredError('www.goofish.com', 'Xianyu search requires a logged-in browser session');
        }
        if (result?.error) {
            throw new CommandExecutionError(errorMessage || `Xianyu search request failed: ${result.error}`);
        }
        if (!Array.isArray(result.items)) {
            throw new CommandExecutionError('Xianyu search response did not include an items array');
        }
        const items = result.items;
        if (!items.length) {
            throw new EmptyResultError('xianyu search', '没有匹配的商品（筛选条件可能过窄，或当前关键词无结果）');
        }
        return items.map((item, index) => ({ rank: index + 1, ...item }));
    },
});
export const __test__ = {
    ROWS_PER_PAGE,
    MAX_LIMIT,
    SORT_MAP,
    normalizeLimit,
    buildSearchUrl,
    parsePriceArg,
    parseSortArg,
    parsePublishDaysArg,
    buildSearchFilter,
    buildExtraFilterValue,
    buildSearchEvaluate,
};
