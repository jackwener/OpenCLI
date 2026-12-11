import { cli, Strategy } from '@jackwener/opencli/registry';
import { getWatchLaterVideos } from './utils.js';

cli({
    site: 'bilibili',
    name: 'watch-later',
    access: 'read',
    description: 'List videos in your Bilibili Watch Later queue (稍后再看)',
    domain: 'www.bilibili.com',
    strategy: Strategy.COOKIE,
    columns: ['bvid', 'title', 'author', 'url'],
    func: async (page) => {
        const videos = await getWatchLaterVideos(page);
        return videos.map(({ bvid, title, owner }) => ({
            bvid, title, author: owner?.name ?? '', url: `https://www.bilibili.com/video/${bvid}`,
        }));
    },
});
