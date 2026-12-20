import { cli } from '@jackwener/opencli/registry';
import { fetchRankedFeed } from './api.js';
cli({
    site: 'reddit',
    name: 'hot',
    access: 'read',
    description: 'Reddit 热门帖子',
    domain: 'www.reddit.com',
    navigateBefore: false,
    args: [
        {
            name: 'subreddit',
            default: '',
            help: 'Subreddit name (e.g. programming). Empty for frontpage',
        },
        { name: 'limit', type: 'int', default: 20, help: 'Number of posts (1-100)' },
    ],
    columns: ['rank', 'title', 'subreddit', 'score', 'comments', 'postId', 'author', 'url', 'post_hint', 'url_overridden_by_dest', 'preview_image_url', 'gallery_urls'],
    func: async (page, kwargs) => {
        const sub = String(kwargs.subreddit ?? '').trim();
        const path = sub ? '/r/' + encodeURIComponent(sub) + '/hot.json' : '/hot.json';
        const posts = await fetchRankedFeed(page, 'hot', path, kwargs.limit ?? 20);
        return posts.map(({ id, created_utc, selftext, ...post }, i) => ({
            rank: i + 1, ...post, postId: id,
        }));
    },
});
