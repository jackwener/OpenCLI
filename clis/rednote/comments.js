/**
 * Rednote comments — delegates to the shared comments runner in
 * `../xiaohongshu/comments.js`, pinned to www.rednote.com.
 *
 * Inherits risk-control cooldown retry + typed SECURITY_BLOCK, English &
 * Chinese comment-total / reply-expander parsing, hidden-window partial-load
 * warnings (#2900), and author userId/profileUrl enrichment (#2903).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { runComments } from '../xiaohongshu/comments.js';

const REDNOTE_SIGNED_URL_HINT = 'Pass a full rednote.com note URL with xsec_token from search results or user/profile context.';
const REDNOTE_COMMENTS_SITE = {
    site: 'rednote',
    displayName: 'Rednote',
    webHost: 'www.rednote.com',
    cookieRoot: 'rednote.com',
    signedUrlHint: REDNOTE_SIGNED_URL_HINT,
    strictLimit: true,
};

export const command = cli({
    site: 'rednote',
    name: 'comments',
    access: 'read',
    description: 'Read comments from a rednote note (supports nested replies)',
    domain: 'www.rednote.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'note-id', required: true, positional: true, help: 'Full rednote note URL with xsec_token' },
        { name: 'limit', type: 'int', default: 20, help: 'Number of top-level comments (max 50)' },
        { name: 'with-replies', type: 'boolean', default: false, help: 'Include nested replies; reply_to is the direct target shown by the page' },
    ],
    columns: ['rank', 'author', 'userId', 'profileUrl', 'text', 'likes', 'time', 'is_reply', 'reply_to', 'images'],
    func: async (page, kwargs) => runComments(page, kwargs, REDNOTE_COMMENTS_SITE),
});
