import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { apiGet, requireOkPayload, httpsUrl, isBvid, parseCountText, parseDurationText, readApiPositiveInteger, stripHtml } from './utils.js';
cli({
    site: 'bilibili', name: 'search', access: 'read', description: 'Search Bilibili videos or users', domain: 'www.bilibili.com', strategy: Strategy.COOKIE,
    args: [
        { name: 'query', required: true, positional: true, help: 'Search keyword' },
        { name: 'type', default: 'video', choices: ['video', 'user'], help: 'video or user' },
        { name: 'page', type: 'int', default: 1, help: 'Result page' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of results' },
        { name: 'within-days', type: 'int', default: 0, help: 'Video search only: keep videos published in the last N days (0 = no limit); results stay in relevance order' },
    ],
    columns: ['rank', 'title', 'author', 'mid', 'bvid', 'score', 'plays', 'likes', 'danmaku', 'favorites', 'duration', 'duration_sec', 'pubdate_ts', 'url', 'cover', 'face', 'desc', 'name', 'sign', 'fans', 'videos', 'level', 'avatar'],
    func: async (page, kwargs) => {
        const { query: keyword, type = 'video', page: pageNum = 1, limit = 20 } = kwargs;
        if (typeof keyword !== 'string' || !keyword.trim()) throw new ArgumentError('A search query is required.');
        if (!['video', 'user'].includes(type)) throw new ArgumentError('--type must be video or user.');
        if (![pageNum, limit].every(n => Number.isSafeInteger(n) && n > 0)) {
            throw new ArgumentError('--page and --limit must be positive integers.');
        }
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
        // Video search also returns paid courses (type: "ketang") with no BVID. Skip rows that
        // declare another kind, and keep the strict BVID check for rows that are videos or untyped.
        const rows = searchType === 'video'
            ? results.filter(item => item?.type == null || item.type === 'video')
            : results;
        return rows.slice(0, limit).map((item, i) => {
            const mid = item?.mid == null ? '' : String(readApiPositiveInteger(item.mid, 'user ID'));
            if (searchType === 'bili_user') {
                if (!mid || typeof item?.uname !== 'string') throw new CommandExecutionError('Bilibili returned an invalid user result.');
                // title / author / score / face 是历史列名，保留；name / sign / fans /
                // videos / level / avatar 是同一批数据的语义化列名，数字保持数字类型，缺失为 null。
                const name = stripHtml(item.uname ?? '');
                const sign = (item.usign ?? '').trim();
                const fans = parseCountText(item.fans, null);
                const videos = parseCountText(item.videos, null);
                const face = httpsUrl(item.upic);
                return {
                    rank: i + 1,
                    title: name,
                    author: sign,
                    mid,
                    score: fans,
                    name,
                    sign,
                    fans,
                    videos,
                    level: parseCountText(item.level, null),
                    url: `https://space.bilibili.com/${mid}`,
                    face,
                    avatar: face,
                };
            }
            if (!isBvid(item?.bvid) || typeof item.title !== 'string') {
                throw new CommandExecutionError('Bilibili returned an invalid video result.', 'Check the video search results on Bilibili.');
            }
            const plays = parseCountText(item.play, null);
            return {
                rank: i + 1,
                title: stripHtml(item.title ?? ''),
                author: item.author ?? '',
                mid,
                bvid: item.bvid,
                score: plays,
                plays,
                likes: parseCountText(item.like, null),
                danmaku: parseCountText(item.danmaku, null),
                favorites: parseCountText(item.favorites, null),
                duration: item.duration ?? '',
                duration_sec: parseDurationText(item.duration),
                pubdate_ts: parseCountText(item.pubdate, null),
                url: `https://www.bilibili.com/video/${item.bvid}`,
                cover: httpsUrl(item.pic),
                face: httpsUrl(item.upic),
                desc: stripHtml(item.description ?? ''),
            };
        });
    },
});
