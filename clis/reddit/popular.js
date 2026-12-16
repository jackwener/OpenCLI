import { cli, Strategy } from '@jackwener/opencli/registry';
import { fetchRankedFeed } from './api.js';
cli({
    site: 'reddit',
    name: 'popular',
    access: 'read',
    description: 'Reddit Popular posts (/r/popular)',
    domain: 'www.reddit.com',
    navigateBefore: false,
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'limit', type: 'int', default: 20 },
    ],
    columns: ['rank', 'id', 'title', 'subreddit', 'score', 'comments', 'author', 'url', 'created_utc', 'selftext', 'post_hint', 'url_overridden_by_dest', 'preview_image_url', 'gallery_urls'],
    func: async (page, kwargs) => {
        const posts = await fetchRankedFeed(page, 'popular', '/r/popular.json', kwargs.limit ?? 20);
        return posts.map((post, i) => ({ rank: i + 1, ...post }));
    },
});
