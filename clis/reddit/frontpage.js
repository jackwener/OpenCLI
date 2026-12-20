import { cli, Strategy } from '@jackwener/opencli/registry';
import { fetchRankedFeed } from './api.js';
cli({
    site: 'reddit',
    name: 'frontpage',
    access: 'read',
    description: 'Reddit Frontpage / r/all',
    domain: 'www.reddit.com',
    navigateBefore: false,
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'limit', type: 'int', default: 15 },
    ],
    columns: ['title', 'subreddit', 'author', 'upvotes', 'comments', 'url', 'post_hint', 'url_overridden_by_dest', 'preview_image_url', 'gallery_urls'],
    func: async (page, kwargs) => {
        const posts = await fetchRankedFeed(page, 'frontpage', '/r/all.json', kwargs.limit ?? 15);
        return posts.map(({ id, score, created_utc, selftext, ...post }) => ({ ...post, upvotes: score }));
    },
});
