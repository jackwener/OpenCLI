/**
 * Weibo hot search — browser cookie API.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { requireArrayEvaluateResult, unwrapEvaluateResult } from './utils.js';
function mapHotItems(items) {
    return (items || []).map((item, i) => ({
        rank: item.realpos || (i + 1),
        word: item.word,
        hot_value: item.num || 0,
        category: item.category || '',
        label: item.label_name || '',
        url: 'https://s.weibo.com/weibo?q=' + encodeURIComponent('#' + item.word + '#'),
    }));
}

export const HOT_SEARCH_SCRIPT = `(async () => {
        const readJson = async (path, pick) => {
          const resp = await fetch(path, {credentials: 'include'});
          if (!resp.ok) return {error: 'HTTP ' + resp.status};
          const data = await resp.json();
          if (!data.ok) return {error: 'API error'};
          return {items: pick(data) || []};
        };
        const primary = await readJson('/ajax/side/hotSearch', (d) => d.data?.realtime);
        if (primary.items && primary.items.length > 0) return primary.items;
        const fallback = await readJson('/ajax/statuses/hot_band', (d) => d.data?.band_list);
        if (fallback.items && fallback.items.length > 0) return fallback.items;
        if (fallback.items) return primary.items ? fallback.items : [];
        return fallback;
      })()`;

export const testInternals = { mapHotItems, HOT_SEARCH_SCRIPT };

cli({
    site: 'weibo',
    name: 'hot',
    access: 'read',
    description: '微博热搜',
    domain: 'weibo.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'limit', type: 'int', default: 30, help: 'Number of items (max 50)' },
    ],
    columns: ['rank', 'word', 'hot_value', 'category', 'label', 'url'],
    func: async (page, kwargs) => {
        const count = Math.min(kwargs.limit || 30, 50);
        await page.goto('https://weibo.com');
        const raw = requireArrayEvaluateResult(unwrapEvaluateResult(await page.evaluate(HOT_SEARCH_SCRIPT)), 'weibo hot');
        return mapHotItems(raw).slice(0, count);
    },
});
