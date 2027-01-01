import { cli } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { gotoInstagramHome } from './_shared/navigation.js';
import { readInstagramPages } from './_shared/rest.js';

// Media objects are nested across mixed layout shapes (one_by_two_item.clips.
// items[].media, fill_items[].media, etc.), so walk each sectional item and
// collect every distinct node.media. See #2091.
function collectMedia(node, found, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) return;
    const media = node.media;
    if (media && typeof media === 'object' && !Array.isArray(media)) {
        const key = media.pk ?? media.id ?? media.code;
        if (key != null && !found.has(key)) found.set(key, media);
    }
    for (const [key, value] of Object.entries(node)) {
        // A carousel's children carry their own .media and are not separate posts.
        if (key !== 'media') collectMedia(value, found, depth + 1);
    }
}

cli({
    site: 'instagram',
    name: 'explore',
    access: 'read',
    description: 'Instagram explore/discover trending posts',
    domain: 'www.instagram.com',
    args: [
        { name: 'limit', type: 'int', default: 20, help: 'Number of posts' },
    ],
    columns: ['rank', 'user', 'caption', 'likes', 'comments', 'type'],
    browser: true,
    navigateBefore: false,
    func: async (page, { limit }) => {
        if (!Number.isSafeInteger(limit) || limit < 1) throw new ArgumentError('--limit must be a positive integer.');
        await gotoInstagramHome(page);
        const found = new Map();
        const request = { path: '/api/v1/discover/topical_explore/', params: { is_prefetch: 'false', module: 'explore_popular' }, limit };
        await readInstagramPages(page, 'Instagram explore', request, ({ sectional_items: sections }) => {
            if (!Array.isArray(sections)) throw new CommandExecutionError('Instagram explore returned a malformed response.');
            collectMedia(sections, found);
            return found.size;
        });
        if (!found.size) throw new EmptyResultError('instagram explore', 'Instagram returned no explore posts.');
        return [...found.values()].slice(0, limit).map((media, i) => ({
            rank: i + 1,
            user: media.user?.username || '',
            caption: (media.caption?.text || '').replace(/\n/g, ' ').substring(0, 100),
            // Clips/reels report engagement via play_count rather than like_count.
            likes: media.like_count ?? media.play_count ?? null,
            comments: media.comment_count ?? null,
            type: media.media_type === 1 ? 'photo' : media.media_type === 2 ? 'video' : 'carousel',
        }));
    },
});
