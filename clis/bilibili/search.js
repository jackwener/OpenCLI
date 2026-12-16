import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { apiGet, requireOkPayload, httpsUrl, parseDurationText, stripHtml } from './utils.js';
cli({
    site: 'bilibili', name: 'search', access: 'read', description: 'Search Bilibili videos or users', domain: 'www.bilibili.com', strategy: Strategy.COOKIE,
    args: [
        { name: 'query', required: true, positional: true, help: 'Search keyword' },
        { name: 'type', default: 'video', help: 'video or user' },
        { name: 'page', type: 'int', default: 1, help: 'Result page' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of results' },
        { name: 'within-days', type: 'int', default: 0, help: 'Video search only: keep videos published in the last N days (0 = no limit); results stay in relevance order' },
    ],
    columns: ['rank', 'title', 'author', 'mid', 'score', 'plays', 'likes', 'danmaku', 'favorites', 'duration', 'duration_sec', 'pubdate_ts', 'url', 'cover', 'face', 'desc', 'name', 'sign', 'fans', 'videos', 'level', 'avatar'],
    func: async (page, kwargs) => {
        const { query: keyword, type = 'video', page: pageNum = 1, limit = 20 } = kwargs;
        const searchType = type === 'user' ? 'bili_user' : 'video';
        const params = { search_type: searchType, keyword, page: pageNum };
        // Same filter as the 发布时间 picker on search.bilibili.com: the API narrows by publish time
        // server-side and keeps relevance order. Filtering client-side instead would throw most of a
        // page away on narrow queries, whose top hits are usually years old.
        const withinDays = Number(kwargs['within-days'] ?? 0);
        if (!Number.isSafeInteger(withinDays) || withinDays < 0) {
            throw new ArgumentError('--within-days must be a non-negative integer.');
        }
        if (withinDays > 0) {
            if (searchType !== 'video') throw new ArgumentError('--within-days applies only to video search.');
            const now = Math.floor(Date.now() / 1000);
            const begin = now - withinDays * 86400;
            if (begin < 0) throw new ArgumentError('--within-days cannot start before the Unix epoch.');
            params.pubtime_begin_s = begin;
            params.pubtime_end_s = now;
        }
        const payload = await apiGet(page, '/x/web-interface/wbi/search/type', { params, signed: true });
        const data = requireOkPayload(payload, 'search');
        const results = data?.result ?? (data?.numResults === 0 ? [] : undefined);
        if (!Array.isArray(results)) throw new CommandExecutionError('Bilibili search did not return a result list.');
        return results.slice(0, Number(limit)).map((item, i) => {
            if (searchType === 'bili_user') {
                // title / author / score / face 是历史列名，保留；name / sign / fans /
                // videos / avatar 是同一批数据的语义化列名，数字保持数字类型。
                const toNullableInt = (value) => {
                    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
                    const n = Number(value);
                    return Number.isFinite(n) ? Math.trunc(n) : null;
                };
                const name = stripHtml(item.uname ?? '');
                const sign = (item.usign ?? '').trim();
                const fans = toNullableInt(item.fans) ?? 0;
                const videos = toNullableInt(item.videos) ?? 0;
                return {
                    rank: i + 1,
                    title: name,
                    author: sign,
                    mid: String(item.mid ?? ''),
                    score: fans,
                    name,
                    sign,
                    fans,
                    videos,
                    level: toNullableInt(item.level),
                    url: item.mid ? `https://space.bilibili.com/${item.mid}` : '',
                    face: httpsUrl(item.upic),
                    avatar: httpsUrl(item.upic),
                };
            }
            // score 是历史列名（= item.play），保留不动；plays 是同一个数的新列名。
            return {
                rank: i + 1,
                title: stripHtml(item.title ?? ''),
                author: item.author ?? '',
                mid: String(item.mid ?? ''),
                score: item.play ?? 0,
                plays: item.play ?? 0,
                likes: item.like ?? 0,
                danmaku: item.danmaku ?? 0,
                favorites: item.favorites ?? 0,
                duration: item.duration ?? '',
                duration_sec: parseDurationText(item.duration),
                pubdate_ts: item.pubdate ?? 0,
                url: item.bvid ? `https://www.bilibili.com/video/${item.bvid}` : '',
                cover: httpsUrl(item.pic),
                face: httpsUrl(item.upic),
                desc: stripHtml(item.description ?? ''),
            };
        });
    },
});
