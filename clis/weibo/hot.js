/**
 * Weibo hot search — browser cookie API.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { requireArrayEvaluateResult, unwrapEvaluateResult } from './utils.js';

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 50;
const WEIBO_LOGIN_HINT = 'Run: opencli weibo login';

function readLimit(raw) {
    if (raw === undefined || raw === null || raw === '') return DEFAULT_LIMIT;
    if (typeof raw === 'boolean') {
        throw new ArgumentError(`weibo hot limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
        throw new ArgumentError(`weibo hot limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
    return value;
}

function isValidHotItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.is_ad || item.ad_channel) return false;
    return typeof item.word === 'string' && item.word.trim().length > 0;
}

function mapHotItems(items) {
    if (!Array.isArray(items)) {
        throw new CommandExecutionError('weibo hot expected an array of hot search items');
    }
    return items
        .filter(isValidHotItem)
        .map((item, i) => {
            const word = item.word.trim();
            return {
                rank: item.realpos || (i + 1),
                word,
                hot_value: item.num || 0,
                category: item.category || '',
                label: item.label_name || '',
                url: 'https://s.weibo.com/weibo?q=' + encodeURIComponent('#' + word + '#'),
            };
        });
}

function resolveHotEvaluateResult(payload) {
    if (payload && !Array.isArray(payload) && typeof payload === 'object') {
        if (payload.auth || /\bHTTP (401|403)\b/i.test(String(payload.error ?? ''))) {
            const detail = payload.error ? `weibo hot: ${String(payload.error)}` : 'Not logged in to weibo.com';
            throw new AuthRequiredError('weibo.com', detail, WEIBO_LOGIN_HINT);
        }
    }
    return requireArrayEvaluateResult(payload, 'weibo hot');
}

export const HOT_SEARCH_SCRIPT = `(async () => {
        const isUsableItem = (item) =>
          Boolean(
            item &&
            typeof item === 'object' &&
            !item.is_ad &&
            !item.ad_channel &&
            typeof item.word === 'string' &&
            item.word.trim().length > 0
          );
        const hasUsableItems = (items) => Array.isArray(items) && items.some(isUsableItem);
        const readJson = async (path, pick) => {
          let resp;
          try {
            resp = await fetch(path, {credentials: 'include'});
          } catch (err) {
            return {error: String((err && err.message) || err || 'Network error')};
          }
          if (!resp || typeof resp !== 'object') {
            return {error: 'Empty fetch response'};
          }
          const status = Number(resp.status || 0);
          if (status === 401 || status === 403) {
            return {auth: true, error: 'HTTP ' + status};
          }
          const respUrl = String(resp.url || '');
          if (/passport\\.weibo|visitor\\.passport|\\/login(?:\\b|\\.)|\\/signin\\b/i.test(respUrl)) {
            return {auth: true, error: 'Redirected to login: ' + respUrl};
          }
          if (!resp.ok) {
            return {error: status ? 'HTTP ' + status : 'HTTP request failed'};
          }
          const contentType = typeof resp.headers?.get === 'function'
            ? String(resp.headers.get('content-type') || '')
            : '';
          let data;
          if (typeof resp.text === 'function') {
            let text;
            try {
              text = await resp.text();
            } catch (err) {
              return {error: 'Failed to read response body: ' + String((err && err.message) || err)};
            }
            const trimmed = String(text ?? '').trim();
            try {
              data = JSON.parse(trimmed);
            } catch (err) {
              if (/text\\/html/i.test(contentType) || /^<!doctype\\b|^<html\\b|^</i.test(trimmed)) {
                return {auth: true, error: 'Received HTML login response instead of JSON'};
              }
              return {error: 'Invalid JSON response: ' + String((err && err.message) || err)};
            }
          } else {
            try {
              data = await resp.json();
            } catch (err) {
              const msg = String((err && err.message) || err);
              if (/text\\/html/i.test(contentType) || /unexpected token ['"\`]?</i.test(msg)) {
                return {auth: true, error: 'Received HTML login response instead of JSON'};
              }
              return {error: 'Invalid JSON response: ' + msg};
            }
          }
          if (!data || typeof data !== 'object') {
            return {error: 'Malformed API response'};
          }
          if (data.ok === -100 || (typeof data.url === 'string' && /passport\\.weibo|\\/login\\b|\\/signin\\b/i.test(data.url))) {
            return {auth: true, error: 'Weibo session requires login'};
          }
          if (!data.ok) {
            const msg = data.msg ? String(data.msg) : '';
            if (/login|登录|cookie|unauthorized|未登录/i.test(msg)) {
              return {auth: true, error: 'API auth error: ' + msg};
            }
            return {error: msg ? 'API error: ' + msg : 'API error'};
          }
          const items = pick(data);
          if (!Array.isArray(items)) {
            return {error: 'Malformed API response: expected array list'};
          }
          return {items};
        };
        const primary = await readJson('/ajax/side/hotSearch', (d) => d.data?.realtime);
        if (hasUsableItems(primary.items)) return primary.items;
        const fallback = await readJson('/ajax/statuses/hot_band', (d) => d.data?.band_list);
        if (hasUsableItems(fallback.items)) return fallback.items;
        if (primary.error) return primary;
        if (Array.isArray(primary.items)) return primary.items;
        return fallback;
      })()`;

export const testInternals = { mapHotItems, readLimit, resolveHotEvaluateResult, HOT_SEARCH_SCRIPT };

cli({
    site: 'weibo',
    name: 'hot',
    access: 'read',
    description: '微博热搜',
    domain: 'weibo.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'limit', type: 'int', default: DEFAULT_LIMIT, help: 'Number of items (max 50)' },
    ],
    columns: ['rank', 'word', 'hot_value', 'category', 'label', 'url'],
    func: async (page, kwargs) => {
        const count = readLimit(kwargs.limit);
        await page.goto('https://weibo.com');
        const raw = resolveHotEvaluateResult(unwrapEvaluateResult(await page.evaluate(HOT_SEARCH_SCRIPT)));
        return mapHotItems(raw).slice(0, count);
    },
});
