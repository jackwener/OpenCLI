import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { requireNonEmptyQuery } from '../_shared/common.js';
import { detectJdGate, jdGateError } from './page-state.js';

const SHOP_SUFFIX_PATTERN = '(?:京东自营旗舰店|官方旗舰店|京东自营|旗舰店|专卖店|自营店)';

/**
 * Extract a clean shop name from normalized card text when no dedicated shop
 * DOM element is present. Strips preceding JD marketing badges / volume
 * metrics so CJK runs don't glue them onto the shop name (#2842).
 */
export function extractShopFromCardText(text) {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim();
    if (!normalized) return '';
    // Prefer the segment after the last price token so store words in titles
    // and secondary subsidy prices don't pollute shop matching.
    const priceIdx = normalized.lastIndexOf('¥');
    // The next badge can start with a digit, with no space after the price.
    const tail = priceIdx >= 0 ? normalized.slice(priceIdx).replace(/^¥[\d,]+(?:\.\d{1,2})?/, '') : normalized;
    const cleaned = tail
        .replace(/已售\s*\d+(?:\.\d+)?[万千百十]?\+?/g, '\n')
        .replace(/(?:\d+(?:\.\d+)?[万千百十]?\+?|[万千百十]?\+)\s*(?:条?评价|人(?:加购|付款|购买|收藏|已买|复购)|%?好评)/g, '\n')
        .replace(/好评率\s*\d+(?:\.\d+)?%|品牌超级店/g, '\n')
        .replace(/\d+天(?:加购|销量|热销|好评)?(?:飙升|增长)\d+(?:\.\d+)?倍/g, '\n')
        .replace(/(?:飙升|增长)\d+(?:\.\d+)?倍/g, '\n')
        .replace(/(?:每?满\d+减\d+|立减\d+(?:\.\d+)?元?|券后¥?[\d.]+|补贴[\d.]+元?|\d+期免息)/g, '\n')
        .replace(/(?:正品行货|带票|包邮|免邮|次日达|当日达|小时达|闪送|晚发赔|退换货运费险|运费险|价保|白条免息|百亿补贴|政府补贴|国补|补贴|赠品|新品|热卖|爆款|秒杀|广告|京东超市|PLUS|券)/g, '\n')
        .replace(/\d*(?:\.\d+)?[万千百十]\+/g, '\n');
    const shopRe = new RegExp(`([^\\s\\n]{2,25}${SHOP_SUFFIX_PATTERN})`);
    const match = cleaned.match(shopRe);
    return match ? match[1] : '';
}

async function pollSearchPageReady(page) {
    return page.evaluate(`
      (async () => {
        const detectJdGate = ${detectJdGate.toString()};
        const gateIfEmpty = () => {
          if (document.querySelectorAll('div[data-sku]').length > 0) return null;
          const gate = detectJdGate();
          return gate.isLoginPage || gate.isRateLimited || gate.hasSecurityChallenge
            ? {
                href: gate.href,
                isLoginPage: gate.isLoginPage,
                isRateLimited: gate.isRateLimited,
                hasSecurityChallenge: gate.hasSecurityChallenge,
              }
            : null;
        };
        const isGenuineEmpty = () => {
          if (document.querySelectorAll('div[data-sku]').length > 0) return false;
          const text = document.body?.innerText || document.body?.textContent || '';
          return /没有找到相关|暂无相关商品|换个关键词|没有找到.{0,12}商品/.test(text);
        };
        for (let i = 0; i < 24; i++) {
          const count = document.querySelectorAll('div[data-sku]').length;
          if (count > 0) return { count, gate: null, isGenuineEmpty: false };
          const gate = gateIfEmpty();
          if (gate) return { count: 0, gate, isGenuineEmpty: false };
          if (isGenuineEmpty()) return { count: 0, gate: null, isGenuineEmpty: true };
          await new Promise(r => setTimeout(r, 500));
        }
        return {
          count: document.querySelectorAll('div[data-sku]').length,
          gate: gateIfEmpty(),
          isGenuineEmpty: isGenuineEmpty(),
        };
      })()
    `);
}

async function extractSearchItems(page, limit) {
    return page.evaluate(`
      (() => {
        const detectJdGate = ${detectJdGate.toString()};
        const SHOP_SUFFIX_PATTERN = ${JSON.stringify(SHOP_SUFFIX_PATTERN)};
        const extractShopFromCardText = ${extractShopFromCardText.toString()};
        const normalize = v => (v || '').replace(/\\s+/g, ' ').trim();
        const items = document.querySelectorAll('div[data-sku]');
        if (items.length === 0) {
          const gate = detectJdGate();
          if (gate.isLoginPage || gate.isRateLimited || gate.hasSecurityChallenge) {
            return {
              gate: {
                href: gate.href,
                isLoginPage: gate.isLoginPage,
                isRateLimited: gate.isRateLimited,
                hasSecurityChallenge: gate.hasSecurityChallenge,
              },
            };
          }
          return { items: [] };
        }
        const results = [];
        for (const el of items) {
          const sku = el.getAttribute('data-sku') || '';
          if (!sku) continue;
          const text = normalize(el.textContent);
          if (text.length < 10) continue;

          const priceNode = el.querySelector('[class*="_price_"]');
          const priceNodeText = normalize(priceNode?.textContent);
          const priceMatch = priceNodeText.match(/¥?([\\d,.]+)/) || text.match(/¥([\\d,.]+)/);
          const price = priceMatch ? '¥' + priceMatch[1] : '';

          const titleNode = el.querySelector('[class*="_goods_title_container"] span[title], [class*="_goods_title_"] [title]');
          let title = normalize(titleNode?.getAttribute('title') || titleNode?.textContent);
          if (!title || title.length < 4) {
            const textPriceMatch = text.match(/¥([\\d,.]+)/);
            if (textPriceMatch) {
              const beforePrice = text.substring(0, text.indexOf('¥'));
              title = beforePrice.replace(/^(?:(?:广告|海外无货|京东超市|自营|秒杀|新品|预售|PLUS)\\s*)+/, '').trim();
            }
          }
          if (!title || title.length < 4) continue;

          const shopNode = el.querySelector('[class*="_name_"] [class*="_limit_"], [class*="_name_"][class*="_limit_"], [class*="_shop_"] a, .p-shop a');
          let shop = normalize(shopNode?.getAttribute('title') || shopNode?.textContent);
          if (!shop) {
            shop = extractShopFromCardText(text);
          }

          results.push({
            rank: results.length + 1,
            title: title.slice(0, 80),
            price,
            shop,
            sku,
            url: 'https://item.jd.com/' + sku + '.html',
          });
          if (results.length >= ${limit}) break;
        }
        return { items: results };
      })()
    `);
}

cli({
    site: 'jd',
    name: 'search',
    access: 'read',
    description: '京东商品搜索',
    domain: 'search.jd.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'query', positional: true, required: true, help: '搜索关键词' },
        { name: 'limit', type: 'int', default: 10, help: '返回结果数量 (max 30)' },
    ],
    columns: ['rank', 'title', 'price', 'shop', 'sku', 'url'],
    navigateBefore: false,
    func: async (page, kwargs) => {
        const limit = Number(kwargs.limit ?? 10);
        if (!Number.isInteger(limit) || limit < 1 || limit > 30) {
            throw new ArgumentError('limit must be an integer from 1 to 30', 'Use --limit 10 for the first ten products.');
        }
        const query = requireNonEmptyQuery(kwargs.query);
        const searchUrl = `https://search.jd.com/Search?keyword=${encodeURIComponent(query)}&enc=utf-8`;

        // Retry once if the first navigation lands on an unpopulated cold page
        // or transient interstitial (0 cards, no gate, no genuine zero-result).
        for (let attempt = 0; attempt < 2; attempt += 1) {
            await page.goto(searchUrl);
            const readiness = await pollSearchPageReady(page);
            if (!Number.isInteger(readiness?.count) || readiness.count < 0) {
                throw new CommandExecutionError('Invalid JD search readiness response.', 'Check the search page in your browser.');
            }
            const readyGateError = jdGateError(readiness.gate, 'JD search');
            if (readyGateError) throw readyGateError;

            if (readiness.count === 0) {
                if (readiness.isGenuineEmpty) {
                    throw new EmptyResultError('jd search', 'JD reported no matching products. Try another search term.');
                }
                continue;
            }

            if (readiness.count < limit) {
                await page.autoScroll({ times: 2, delayMs: 1200 });
            }
            const data = await extractSearchItems(page, limit);
            const gateError = jdGateError(data?.gate, 'JD search');
            if (gateError) throw gateError;
            if (!Array.isArray(data?.items)) {
                throw new CommandExecutionError('Invalid JD search response.', 'Check the search page in your browser.');
            }
            if (data.items.length > 0) return data.items;
        }
        throw new CommandExecutionError(
            'JD search did not render readable product cards after two attempts.',
            'Check the page in your browser. If products are visible, report the changed card layout.',
        );
    },
});

export const __test__ = {
    extractShopFromCardText,
};
