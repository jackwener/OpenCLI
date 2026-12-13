/**
 * Rednote download — delegates to the shared media download runner in
 * `../xiaohongshu/download.js`, pinned to www.rednote.com.
 *
 * Inherits risk-control cooldown retry + typed SECURITY_BLOCK and typed
 * CommandExecutionError on malformed payloads (#2903).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { runDownload } from '../xiaohongshu/download.js';

const REDNOTE_SIGNED_URL_HINT = 'Pass a full rednote.com note URL with xsec_token from search results or user/profile context.';
const REDNOTE_DOWNLOAD_SITE = {
    site: 'rednote',
    displayName: 'Rednote',
    cookieRoot: 'rednote.com',
    allowShortLink: false,
    signedUrlHint: REDNOTE_SIGNED_URL_HINT,
    cookieQuery: { url: 'https://www.rednote.com' },
};

export const command = cli({
    site: 'rednote',
    name: 'download',
    access: 'read',
    description: 'Download images and videos from a rednote note',
    domain: 'www.rednote.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'note-id', positional: true, required: true, help: 'Full rednote note URL with xsec_token' },
        { name: 'output', default: './rednote-downloads', help: 'Output directory' },
    ],
    columns: ['index', 'type', 'status', 'size'],
    func: async (page, kwargs) => runDownload(page, kwargs, REDNOTE_DOWNLOAD_SITE),
});
