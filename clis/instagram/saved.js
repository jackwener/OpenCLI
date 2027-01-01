import { cli } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
import { gotoInstagramHome } from './_shared/navigation.js';
import { instagramRequest, readInstagramPages } from './_shared/rest.js';

const COLLECTIONS = `/api/v1/collections/list/?${new URLSearchParams({ collection_types: '["MEDIA","ALL_MEDIA_AUTO_COLLECTION"]' })}`;

async function savedPath(page, collection) {
    const wanted = String(collection ?? '').trim().toLowerCase();
    if (!wanted) return '/api/v1/feed/saved/posts/';
    const { items } = await instagramRequest(page, 'Instagram collections', COLLECTIONS);
    if (!Array.isArray(items)) throw new CommandExecutionError('Instagram collections returned a malformed response.');
    const match = items.find(c => String(c?.collection_name || '').trim().toLowerCase() === wanted);
    if (!match) {
        const names = items.map(c => c?.collection_name).filter(Boolean);
        throw new CommandExecutionError(`Collection not found: ${collection}. Available: ${names.join(', ') || '(none)'}`);
    }
    if (!match.collection_id) throw new CommandExecutionError(`Instagram collections returned no id for ${collection}.`);
    return `/api/v1/feed/collection/${encodeURIComponent(match.collection_id)}/posts/`;
}

cli({
    site: 'instagram',
    name: 'saved',
    access: 'read',
    description: 'Get your saved Instagram posts (optionally from a specific collection)',
    domain: 'www.instagram.com',
    args: [
        { name: 'limit', type: 'int', default: 20, help: 'Number of saved posts' },
        { name: 'collection', help: 'Collection name (case-insensitive). Omit for the default "All posts" feed.' },
    ],
    columns: ['index', 'user', 'caption', 'likes', 'comments', 'type'],
    browser: true,
    navigateBefore: false,
    func: async (page, { limit, collection }) => {
        if (!Number.isSafeInteger(limit) || limit < 1) throw new ArgumentError('--limit must be a positive integer.');
        await gotoInstagramHome(page);
        const found = new Map();
        let unreadable = 0;
        await readInstagramPages(page, 'Instagram saved', { path: await savedPath(page, collection), limit }, ({ items }) => {
            if (!Array.isArray(items)) throw new CommandExecutionError('Instagram saved returned a malformed response.');
            for (const item of items) {
                const media = item?.media;
                if (media) found.set(media.pk ?? media.id ?? media.code ?? media, media);
                else unreadable += 1;
            }
            return found.size;
        });
        if (unreadable) log.warn(`Instagram saved skipped ${unreadable} entries without a post.`);
        return [...found.values()].slice(0, limit).map((media, i) => ({
            index: i + 1,
            user: media.user?.username || '',
            caption: (media.caption?.text || '').replace(/\n/g, ' ').substring(0, 100),
            likes: media.like_count ?? null,
            comments: media.comment_count ?? null,
            type: media.media_type === 1 ? 'photo' : media.media_type === 2 ? 'video' : 'carousel',
        }));
    },
});
