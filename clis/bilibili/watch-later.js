import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { getWatchLaterVideos } from './utils.js';

const DEFAULT_LIMIT = 50;

function parseLimit(value) {
    if (value == null) return DEFAULT_LIMIT;
    if (typeof value === 'boolean') {
        throw new ArgumentError(
            `bilibili watch-later --limit must be a positive integer, got: ${String(value)}`,
            'Pass a positive integer such as --limit 20',
        );
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^[1-9]\d*$/.test(trimmed)) {
            throw new ArgumentError(
                `bilibili watch-later --limit must be a positive integer, got: ${value}`,
                'Pass a positive integer such as --limit 20',
            );
        }
        const parsed = Number(trimmed);
        if (!Number.isSafeInteger(parsed)) {
            throw new ArgumentError(
                `bilibili watch-later --limit is too large: ${value}`,
                'Pass a smaller positive integer such as --limit 50',
            );
        }
        return parsed;
    }
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) {
        return value;
    }
    throw new ArgumentError(
        `bilibili watch-later --limit must be a positive integer, got: ${String(value)}`,
        'Pass a positive integer such as --limit 20',
    );
}

cli({
    site: 'bilibili',
    name: 'watch-later',
    access: 'read',
    description: 'List videos in your Bilibili Watch Later queue (稍后再看)',
    domain: 'www.bilibili.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'limit', type: 'int', default: DEFAULT_LIMIT, help: 'Maximum number of videos to return (positive integer, default 50)' },
    ],
    columns: ['bvid', 'title', 'author', 'url'],
    func: async (page, kwargs = {}) => {
        const limit = parseLimit(kwargs?.limit);
        if (!page) {
            throw new CommandExecutionError(
                'Browser session required for bilibili watch-later',
                'Connect the Browser Bridge extension and retry.',
            );
        }
        const videos = await getWatchLaterVideos(page);
        const rows = [];
        for (const item of videos) {
            if (!item || typeof item !== 'object') continue;
            const bvid = typeof item.bvid === 'string' ? item.bvid.trim() : '';
            if (!bvid) continue;
            rows.push({
                bvid,
                title: typeof item.title === 'string' ? item.title : '',
                author: typeof item.owner?.name === 'string' ? item.owner.name : '',
                url: `https://www.bilibili.com/video/${bvid}`,
            });
            if (rows.length >= limit) break;
        }
        if (rows.length === 0) {
            throw new EmptyResultError('bilibili watch-later', 'Your Bilibili Watch Later queue is empty.');
        }
        return rows;
    },
});
