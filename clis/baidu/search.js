import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CliError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

const periods = ['all', 'day', 'week', 'month', 'year'];
const types = ['all', 'pdf', 'doc', 'xls', 'ppt', 'rtf', 'txt'];
const day = 86400;

function midnight(value) {
    const ms = Date.parse(`${value}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(ms)
        || new Date(ms).toISOString().slice(0, 10) !== value) throw new ArgumentError('日期须为有效的 YYYY-MM-DD');
    return ms / 1000 - 8 * 3600;
}

function range(args, now) {
    const period = args.time ?? 'all';
    const start = args['start-date'];
    const end = args['end-date'];
    if (!periods.includes(period)) throw new ArgumentError('无效的时间范围');
    if (start != null || end != null) {
        if (!start || !end || period !== 'all') throw new ArgumentError('需同时指定起止日期，且不可叠加相对时间');
        const from = midnight(start), to = midnight(end) + day - 1;
        if (to < from) throw new ArgumentError('开始日期不能晚于结束日期');
        return [from, to];
    }
    if (period === 'all') return null;
    if (period === 'day' || period === 'week') return [now - (period === 'day' ? 1 : 7) * day, now];
    // 按北京时间回退自然月或年；月末向前截到目标月份的最后一天。
    const date = new Date((now + 8 * 3600) * 1000);
    const n = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() - (period === 'month' ? 1 : 12), 1);
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(n, last));
    return [date.getTime() / 1000 - 8 * 3600, now];
}

function searchURL(args) {
    const query = String(args.query ?? '').trim();
    if (!query) throw new ArgumentError('请提供搜索词');
    const site = String(args.site ?? '').toLowerCase();
    if (site && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(site)) {
        throw new ArgumentError('--site 仅接受域名，不含协议、路径或空格');
    }
    const type = args.filetype ?? 'all';
    if (!types.includes(type)) throw new ArgumentError('无效的文件类型');
    const exact = args.exact === true || args.exact === 'true';
    if (exact && query.includes('"')) throw new ArgumentError('精确匹配的搜索词不能包含双引号');
    const parts = [exact ? `"${query}"` : query];
    if (site) parts.push(`site:${site}`);
    if (type !== 'all') parts.push(`filetype:${type}`);
    for (const [key, prefix] of [['intitle', 'intitle:'], ['inurl', 'inurl:'], ['exclude', '-']]) {
        if (args[key] == null) continue;
        const value = String(args[key]).trim();
        if (!value || value.includes('"')) throw new ArgumentError(`--${key} 需要非空且不含双引号的值`);
        parts.push(prefix + (/\s/.test(value) ? `"${value}"` : value));
    }
    const url = new URL('https://www.baidu.com/s');
    url.searchParams.set('wd', parts.join(' '));
    const interval = range(args, Math.floor(Date.now() / 1000));
    if (interval) url.searchParams.set('gpc', `stf=${interval[0]},${interval[1]}|stftype=1`);
    return url;
}

// 只解析搜索页，不打开结果链接，不处理或尝试通过验证码。
const readPage = String.raw`(() => {
    const current = new URL(location.href);
    if (current.hostname === 'bioc-static.cdn.bcebos.com' || current.hostname === 'wappass.baidu.com'
        || /百度安全验证|安全验证码/.test(document.title) || document.querySelector('#vcode-spin, #verify-wrap')) return { blocked: true };
    if (current.origin !== 'https://www.baidu.com' || current.pathname !== '/s') return { changed: true };
    const body = document.body?.innerText || '';
    if (/访问过于频繁|请求过于频繁/.test(body.slice(0, 160))) return { limited: true };
    const text = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
    const rows = [];
    for (const el of document.querySelectorAll('#content_left .c-container, #content_left .result, #content_left .result-op')) {
        const link = el.querySelector('h3 a[href]');
        if (!text(link) || el.closest('[data-tuiguang], [data-adid]') || el.querySelector('.ec-tuiguang, .c-ad-label')) continue;
        const target = el.getAttribute('mu') || el.getAttribute('data-landurl') || link.href;
        if (!/^https?:\/\//i.test(target)) continue;
        const snippet = text(el.querySelector('.c-abstract, [class*="content-right"], [class*="abstract"], .c-span-last'));
        rows.push({title: text(link), url: target, snippet: snippet.slice(0, 600),
            date: text(el.querySelector('time, .c-color-gray2, [class*="date-text"]'))});
    }
    const next = [...document.querySelectorAll('#page a, .page-inner a')].some(a => text(a).includes('下一页'));
    return { rows, next, empty: /没有找到与|抱歉，没有找到/.test(body), url: current.href };
})()`;

cli({
    site: 'baidu', name: 'search', access: 'read', description: '百度网页搜索（时间范围为检索条件，不保证原文发布时间）',
    domain: 'www.baidu.com', strategy: Strategy.PUBLIC, browser: true, navigateBefore: false,
    args: [
        { name: 'query', positional: true, required: true, help: '关键词' },
        { name: 'limit', type: 'int', default: 10, help: '最多返回条数，1–50' },
        { name: 'page', type: 'int', default: 1, help: '起始页，1–100' },
        { name: 'time', choices: periods, default: 'all', help: '相对时间范围' },
        { name: 'start-date', valueRequired: true, help: '开始日期 YYYY-MM-DD（北京时间）' },
        { name: 'end-date', valueRequired: true, help: '结束日期 YYYY-MM-DD（含当天）' },
        { name: 'site', valueRequired: true, help: '限定域名，例如 gov.cn' },
        { name: 'filetype', choices: types, default: 'all', help: '文件类型' },
        { name: 'exact', type: 'bool', default: false, help: '精确匹配' },
        { name: 'intitle', valueRequired: true, help: '标题包含' },
        { name: 'inurl', valueRequired: true, help: '网址包含' },
        { name: 'exclude', valueRequired: true, help: '排除词或短语' },
    ],
    columns: ['rank', 'title', 'url', 'snippet', 'date', 'page'],
    func: async (page, args) => {
        const limit = Number(args.limit ?? 10), first = Number(args.page ?? 1);
        if (!Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(first) || first < 1 || first > 100) {
            throw new ArgumentError('--limit 须为 1–50，--page 须为 1–100');
        }
        const target = searchURL(args);
        const seen = new Set(), items = [];
        for (let n = first; n <= Math.min(100, first + 4); n++) {
            target.searchParams.set('pn', String((n - 1) * 10));
            await page.goto(target.href);
            await page.wait(1);
            const result = await page.evaluate(readPage);
            if (result?.blocked) throw new CliError('CAPTCHA_REQUIRED', '百度安全验证，请本人在官方页面完成验证');
            if (result?.limited) throw new CliError('RATE_LIMITED', '百度访问过于频繁，请稍后再试');
            if (!result?.url || result.changed) throw new CommandExecutionError('无法确认百度搜索结果页面');
            const actual = new URL(result.url);
            for (const [key, value] of target.searchParams) {
                if (key === 'pn' && value === '0' && !actual.searchParams.has(key)) continue;
                if (actual.searchParams.get(key) !== value) throw new CommandExecutionError('百度未保留搜索条件或页码');
            }
            if (result.empty && !result.rows.length) break;
            if (!result.rows.length) throw new CommandExecutionError('未识别到百度结果卡片，请检查页面状态');
            const before = items.length;
            for (const row of result.rows) {
                let url;
                try { url = new URL(row.url); } catch { continue; }
                if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
                const site = args.site?.toLowerCase();
                if (site && url.hostname !== site && !url.hostname.endsWith(`.${site}`)) continue;
                url.hash = '';
                if (seen.has(url.href)) continue;
                seen.add(url.href);
                items.push({ ...row, url: url.href, rank: items.length + 1, page: n });
                if (items.length === limit) return items;
            }
            if (!result.next || items.length === before) break;
        }
        if (!items.length) throw new EmptyResultError('baidu search', '没有可核实的匹配结果');
        return items;
    },
});
