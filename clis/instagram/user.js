import { ArgumentError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { normalizeInstagramUsername, readInstagramWeb } from './_shared/web-client.js';

// Pinned collaborations may have a different post author. The matching grid request
// identifies the profile, and the response order is the order displayed by Instagram.
async function grid({ next, limit }) {
    const types = new Map([[1, 'photo'], [2, 'video'], [8, 'carousel']]);
    const rows = [];
    const ids = new Set();
    const cursors = new Set();
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    let after = null;
    for (let page = 1; page <= 5; page++) {
        const { data } = await next(after);
        const connection = data.xdt_api__v1__feed__user_timeline_graphql_connection;
        if (!Array.isArray(connection?.edges)) throw 'malformed';
        const before = rows.length;
        for (const edge of connection.edges) {
            const node = edge?.node;
            const raw = node?.pk ?? node?.id;
            if (typeof raw !== 'string' || !/^[1-9]\d*(?:_\d+)?$/.test(raw)) throw 'malformed';
            const id = raw.split('_')[0];
            if (ids.has(id)) continue;
            const type = types.get(node.media_type);
            if (!type) throw 'malformed';
            const date = new Date(node.taken_at * 1000);
            const code = typeof node.code === 'string' && /^[\w-]+$/.test(node.code) ? node.code : '';
            ids.add(id);
            rows.push({
                index: rows.length + 1,
                caption: typeof node.caption?.text === 'string' ? node.caption.text.replace(/[\r\n]+/g, ' ').slice(0, 100) : '',
                likes: count(node.like_count),
                comments: count(node.comment_count),
                type,
                date: node.taken_at && Number.isFinite(date.getTime()) ? date.toLocaleDateString() : '',
                id,
                url: code ? 'https://www.instagram.com/p/' + code + '/' : '',
            });
            if (rows.length === limit) return rows;
        }
        const info = connection.page_info;
        if (info?.has_next_page === false) {
            if (!rows.length) throw 'empty';
            return rows;
        }
        after = info?.end_cursor;
        if (info?.has_next_page !== true || !after || typeof after !== 'string') throw 'malformed';
        if (rows.length === before || cursors.has(after) || page === 5) throw 'incomplete';
        cursors.add(after);
        window.scrollTo(0, document.documentElement.scrollHeight);
    }
}

cli({
    site: 'instagram',
    name: 'user',
    access: 'read',
    description: 'Get visible posts in Instagram profile grid order',
    domain: 'www.instagram.com',
    strategy: Strategy.INTERCEPT,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'username', required: true, positional: true, help: 'Instagram username' },
        { name: 'limit', type: 'int', default: 12, help: 'Maximum number of posts, across up to five grid pages' },
    ],
    columns: ['index', 'caption', 'likes', 'comments', 'type', 'date', 'id', 'url'],
    func: async (page, kwargs) => {
        const username = normalizeInstagramUsername(kwargs.username);
        const limit = kwargs.limit ?? 12;
        if (!Number.isSafeInteger(limit) || limit < 1) throw new ArgumentError('--limit must be a positive integer.');
        return readInstagramWeb(page, {
            operation: ['PolarisProfilePostsQuery', 'PolarisProfilePostsTabContentQuery'], username, limit,
        }, grid);
    },
});
