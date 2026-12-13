/**
 * Rednote note — delegates to the shared note runner in
 * `../xiaohongshu/note.js`, pinned to www.rednote.com.
 *
 * Inherits risk-control cooldown retry + typed SECURITY_BLOCK, loginWall and
 * notFound handling, and interaction-bar count polling with localized zero
 * label support (#2903).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { runNote } from '../xiaohongshu/note.js';

const REDNOTE_SIGNED_URL_HINT = 'Pass a full rednote.com note URL with xsec_token from search results or user/profile context.';
const REDNOTE_NOTE_SITE = {
    site: 'rednote',
    displayName: 'Rednote',
    webHost: 'www.rednote.com',
    cookieRoot: 'rednote.com',
    allowedHosts: ['rednote.com', 'www.rednote.com'],
    signedUrlHint: REDNOTE_SIGNED_URL_HINT,
};

export const command = cli({
    site: 'rednote',
    name: 'note',
    access: 'read',
    description: 'Read note body and engagement counts from a rednote note',
    domain: 'www.rednote.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'note-id', required: true, positional: true, help: 'Full rednote note URL with xsec_token' },
    ],
    columns: ['field', 'value'],
    func: async (page, kwargs) => runNote(page, kwargs, REDNOTE_NOTE_SITE),
});
