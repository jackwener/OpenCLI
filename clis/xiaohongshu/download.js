/**
 * Xiaohongshu download — download images and videos from a note.
 *
 * Usage:
 *   opencli xiaohongshu download <signed-note-url-or-shortlink> --output ./xhs
 *
 * Accepts a full xiaohongshu.com URL with xsec_token or an xhslink short link.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { NOTE_MEDIA_JS, mediaUrl, validatedNoteMedia } from './note-media.js';
import { probeVideoEntry } from './mp4-entry.js';
import { downloadMedia } from '@jackwener/opencli/download/media-download';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { readXhsDetailPage } from './risk-control.js';
import { buildNoteUrl, parseNoteId } from './note-helpers.js';

export function buildDownloadExtractJs(noteId, cookieRoot = 'xiaohongshu.com') {
    const expected = /^[a-f0-9]+$/i.test(noteId) ? noteId : '';
    return String.raw`(() => {
        const securityBlock = /安全限制|访问链接异常/.test(document.body?.innerText || '')
            || /website-login\/error|error_code=300017|error_code=300031/.test(location.href);
        if (securityBlock) return { securityBlock };
        const allowed = ${JSON.stringify(['https://' + cookieRoot, 'https://www.' + cookieRoot])};
        const noteId = (${parseNoteId})(location.pathname);
        const expected = ${JSON.stringify(expected)};
        if (!allowed.includes(location.origin) || !/^[a-f0-9]{24}$/i.test(noteId)
            || (expected && expected !== noteId)) return { noteId: '', media: [] };
        const root = document.querySelector('#noteContainer') || document;
        return { noteId, ...${NOTE_MEDIA_JS}(noteId, root) };
    })()`;
}

const XHS_DOWNLOAD_SITE = {
    site: 'xiaohongshu',
    displayName: 'Xiaohongshu',
    cookieRoot: 'xiaohongshu.com',
    allowShortLink: true,
};

export async function runDownload(page, kwargs, siteConfig = XHS_DOWNLOAD_SITE) {
    const {
        site = 'xiaohongshu',
        displayName = 'Xiaohongshu',
        cookieRoot = 'xiaohongshu.com',
        allowShortLink = true,
        signedUrlHint,
    } = siteConfig;
    const commandLabel = `${site} download`;
    const rawInput = String(kwargs['note-id']);
    const output = kwargs.output;
    const noteId = parseNoteId(rawInput);
    // readXhsDetailPage paces the navigation and retries once through a
    // cooldown if risk control soft-blocks the page (throws SECURITY_BLOCK
    // when still blocked after the retry).
    const data = await readXhsDetailPage(page, {
        url: buildNoteUrl(rawInput, {
            allowShortLink,
            commandName: commandLabel,
            cookieRoot,
            ...(signedUrlHint ? { signedUrlHint } : {}),
        }),
        extractJs: buildDownloadExtractJs(noteId, cookieRoot),
        siteName: displayName,
        securityHelp: /^https?:\/\//.test(rawInput)
            ? 'The page may be temporarily restricted. Try again later or from a different session.'
            : 'Try using a full URL from search results (with xsec_token) instead of a bare note ID.',
        settleMinS: 1,
        settleMaxS: 3,
    });
    if (!data || typeof data !== 'object' || !Array.isArray(data.media)) {
        throw new CommandExecutionError(`${displayName} media extraction returned malformed payload.`);
    }
    const resolvedNoteId = data.noteId;
    if (typeof resolvedNoteId !== 'string' || !/^[a-f0-9]{24}$/i.test(resolvedNoteId)
        || (/^[a-f0-9]+$/i.test(noteId) && resolvedNoteId !== noteId)) {
        throw new CommandExecutionError(`${displayName} did not resolve the requested note. Check the signed URL.`);
    }
    const media = validatedNoteMedia(data.media, displayName);
    if (data.hasVideo && !media.some(item => item.type === 'video')) {
        const url = mediaUrl(data.probe?.url);
        const result = url ? await probeVideoEntry(url, data.probe.size) : null;
        if (result?.status === 'identified') {
            media.unshift({ type: 'video', url });
        } else {
            const reason = result?.reason || (data.unsupportedStream ? 'unsupported video stream' : 'no usable video source');
            throw new CommandExecutionError(displayName + ': ' + reason + '. No files downloaded.',
                'Inspect the note with ' + site + ' note. Cover images alone do not represent the video.');
        }
    }
    if (media.length === 0) {
        throw new EmptyResultError(commandLabel, `No downloadable media found on this ${site === 'rednote' ? 'rednote ' : ''}note.`);
    }
    // CDN URLs carry their own authorization. Do not export the user's session.
    return downloadMedia(media, {
        output,
        subdir: resolvedNoteId,
        filenamePrefix: resolvedNoteId,
        allowHttpUrl: url => Boolean(mediaUrl(url)),
        timeout: 60000,
    });
}

export const command = cli({
    site: 'xiaohongshu',
    name: 'download',
    access: 'read',
    description: '下载小红书笔记中的图片和视频',
    domain: 'www.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'note-id', positional: true, required: true, help: 'Full Xiaohongshu note URL with xsec_token, or xhslink short link' },
        { name: 'output', default: './xiaohongshu-downloads', help: 'Output directory' },
    ],
    columns: ['index', 'type', 'status', 'size'],
    func: async (page, kwargs) => runDownload(page, kwargs, XHS_DOWNLOAD_SITE),
});
