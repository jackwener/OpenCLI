import { CommandExecutionError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
function normalize(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}
function stripHtml(value) {
    return value.replace(/<[^>]+>/g, '');
}
async function searchSinaBlog(keyword, limit) {
    const url = new URL('https://search.sina.com.cn/api/search');
    url.searchParams.set('q', keyword);
    url.searchParams.set('tp', 'mix');
    url.searchParams.set('sort', '0');
    url.searchParams.set('page', '1');
    url.searchParams.set('size', String(Math.max(limit, 10)));
    url.searchParams.set('from', 'search_result');
    const resp = await fetch(url, {
        headers: {
            'User-Agent': 'Mozilla/5.0',
            Accept: 'application/json',
        },
        signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok)
        throw new CommandExecutionError(`Sina blog search failed: HTTP ${resp.status}`);
    const data = await resp.json();
    const list = data?.data?.list;
    if (!Array.isArray(list)) throw new CommandExecutionError('Sina blog search returned an unexpected result format');
    return list
        .filter((item) => normalize(item?.url).includes('blog.sina.com.cn/s/blog_'))
        .slice(0, limit)
        .map((item, index) => ({
        rank: index + 1,
        title: normalize(stripHtml(item?.title || '')),
        author: normalize(item?.media_show || item?.author),
        date: normalize(item?.time || item?.dataTime),
        description: normalize(item?.intro || item?.searchSummary).slice(0, 150),
        url: normalize(item?.url),
    }));
}
cli({
    site: 'sinablog',
    name: 'search',
    access: 'read',
    description: '搜索新浪博客文章（通过新浪搜索）',
    domain: 'blog.sina.com.cn',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'keyword', required: true, positional: true, help: '搜索关键词' },
        { name: 'limit', type: 'int', default: 20, help: '返回的文章数量' },
    ],
    columns: ['rank', 'title', 'author', 'date', 'description', 'url'],
    func: async (args) => searchSinaBlog(args.keyword, Math.max(1, Math.min(Number(args.limit) || 20, 50))),
});
