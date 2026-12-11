/**
 * Xiaohongshu note — read full note content from a public note page.
 *
 * Extracts title, author, description text, and engagement metrics
 * (likes, collects, comment count) via DOM extraction.
 *
 * Requires a full Xiaohongshu note URL with xsec_token.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, CliError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { parseNoteId, buildNoteUrl } from './note-helpers.js';
import { readXhsDetailPage } from './risk-control.js';
/**
 * Host-agnostic IIFE that scrapes note title / author / counts / tags from a
 * rendered note detail page. Exported so the rednote adapter can reuse the
 * exact same selector set without copying it.
 */
export const NOTE_EXTRACT_JS = `
      (() => {
        const bodyText = document.body?.innerText || ''
        const loginWall = /登录后查看|请登录/.test(bodyText)
        const notFound = /页面不见了|笔记不存在|无法浏览/.test(bodyText)
        const securityBlock = /安全限制|访问链接异常/.test(bodyText)
          || /website-login\\/error|error_code=300017|error_code=300031/.test(location.href)

        const clean = (el) => (el?.textContent || '').replace(/\\s+/g, ' ').trim()

        // Scope the note's own fields to #noteContainer — the detail panel.
        // The page also renders a recommendation feed next to the note, and
        // every card in that feed carries a .title. querySelector returns the
        // FIRST match in document order, so for a note that has no title of
        // its own (#detail-title absent) the unscoped selector fell through to
        // .title and reported an unrelated recommendation card's title as this
        // note's title. Same class of bug as the .interact-container scoping
        // below.
        const scope = document.querySelector('#noteContainer')
        const title = scope
          ? clean(scope.querySelector('#detail-title, .title'))
          : clean(document.querySelector('#detail-title'))
        const desc = scope
          ? clean(scope.querySelector('#detail-desc, .desc, .note-text'))
          : clean(document.querySelector('#detail-desc, .note-text'))
        const author = scope
          ? clean(scope.querySelector('.username, .author-wrapper .name'))
          : clean(document.querySelector('.username, .author-wrapper .name'))
        // Scope to .interact-container — the post's main interaction bar.
        // Without scoping, .like-wrapper / .chat-wrapper also match each
        // comment's like/reply buttons in the comment section, and
        // querySelector returns the FIRST match (a comment's count, not the
        // post's). The post's true counts live inside .interact-container.
        const likeNode = document.querySelector('.interact-container .like-wrapper .count')
        const likes = clean(likeNode)
        const likesPresent = Boolean(likeNode)
        const collects = clean(document.querySelector('.interact-container .collect-wrapper .count'))
        const comments = clean(document.querySelector('.interact-container .chat-wrapper .count'))

        // Try to extract tags/topics
        const tags = []
        document.querySelectorAll('#detail-desc a.tag, #detail-desc a[href*="search_result"]').forEach(el => {
          const t = (el.textContent || '').trim()
          if (t) tags.push(t)
        })

        // Media / meta fields from the same detail panel (issue #2953).
        // Scoped to #noteContainer like the fields above so recommendation
        // cards in the feed cannot leak their images/date into the result.
        const root = scope || document
        const images = [...new Set(
          [...root.querySelectorAll('.swiper-slide img')]
            .map(el => el.currentSrc || el.getAttribute('src') || '')
            .filter(Boolean)
        )]
        const videoEl = root.querySelector('video')
        const hasVideo = Boolean(videoEl)
        const videoUrl = videoEl
          ? (videoEl.currentSrc || videoEl.getAttribute('src') || videoEl.querySelector('source')?.getAttribute('src') || '')
          : ''
        const videoPoster = videoEl ? (videoEl.getAttribute('poster') || '') : ''
        const dateEl = root.querySelector('.date, .bottom-container .date, time[datetime]')
        const date = dateEl
          ? (dateEl.getAttribute('datetime') || clean(dateEl))
          : ''
        const ipMatch = clean(root).match(/IP属地[:：]\\s*(\\S+)/)
        const ipLocation = ipMatch ? ipMatch[1] : clean(root.querySelector('.ip-container, .location, [class*="ip-detail"]'))

        return { pageUrl: location.href, securityBlock, loginWall, notFound, title, desc, author, likes, likesPresent, collects, comments, tags, images, hasVideo, videoUrl, videoPoster, date, location: ipLocation }
      })()
    `;
// A loaded bar renders a zero collect/comment count as its localized label,
// and a zero like count as either its label ('赞' / 'Like') or an empty string.
// So an empty like count only means 0 once the other two counts have loaded;
// anything else unrecognised is unknown, never 0 — the body can render before the bar.
const ZERO_LABEL_PATTERNS = {
    likes: /^(?:赞|like|likes)$/i,
    collects: /^(?:收藏|collect|collects|favorite|favorites|save|saves|star|stars)$/i,
    comments: /^(?:评论|comment|comments)$/i,
};
const COUNT_FIELDS = Object.keys(ZERO_LABEL_PATTERNS);
const COUNT_POLL_ATTEMPTS = 10;
const COUNT_POLL_INTERVAL_S = 1;
const XHS_NOTE_SITE = {
    site: 'xiaohongshu',
    displayName: 'Xiaohongshu',
    webHost: 'www.xiaohongshu.com',
    cookieRoot: 'xiaohongshu.com',
    allowedHosts: ['xiaohongshu.com', 'www.xiaohongshu.com'],
};
function unloadedCounts(d) {
    const recognised = (field) => {
        const val = String(d[field] || '').trim();
        return /^\d/.test(val) || ZERO_LABEL_PATTERNS[field].test(val);
    };
    const missing = ['collects', 'comments'].filter((field) => !recognised(field));
    if (!recognised('likes') && (missing.length || d.likes || !d.likesPresent))
        missing.unshift('likes');
    return missing;
}
const countValue = (v) => /^\d/.test(v) ? v : '0';

export async function runNote(page, kwargs, siteConfig = XHS_NOTE_SITE) {
    const {
        site = 'xiaohongshu',
        displayName = 'Xiaohongshu',
        webHost = 'www.xiaohongshu.com',
        cookieRoot = 'xiaohongshu.com',
        allowedHosts = [cookieRoot, webHost],
        signedUrlHint,
    } = siteConfig;
    const commandId = `${site}/note`;
    const commandLabel = `${site} note`;
    const raw = String(kwargs['note-id']);
    const noteId = parseNoteId(raw);
    const url = buildNoteUrl(raw, {
        commandName: commandLabel,
        cookieRoot,
        ...(signedUrlHint ? { signedUrlHint } : {}),
    });
    // readXhsDetailPage paces the navigation and retries once through a
    // cooldown if risk control soft-blocks the page (throws SECURITY_BLOCK
    // when still blocked after the retry).
    const data = await readXhsDetailPage(page, {
        url,
        extractJs: NOTE_EXTRACT_JS,
        siteName: displayName,
        securityHelp: /^https?:\/\//.test(raw)
            ? 'The page may be temporarily restricted. Try again later or from a different session.'
            : 'Try using a full URL from search results (with xsec_token) instead of a bare note ID.',
    });
    if (!data || typeof data !== 'object') {
        throw new EmptyResultError(commandId, 'Unexpected evaluate response');
    }
    if (data.loginWall) {
        throw new AuthRequiredError(webHost, 'Note content requires login');
    }
    if (data.notFound) {
        throw new EmptyResultError(commandId, `Note ${noteId} not found or unavailable — it may have been deleted or restricted`);
    }
    const d = data;
    // A note may legitimately have no title, but a real note page always
    // renders an author. If both are missing, the page failed to load.
    if (!d.title && !d.author) {
        throw new EmptyResultError(commandId, 'The note page loaded without visible content. The note may be deleted or restricted.');
    }
    for (let i = 0; i < COUNT_POLL_ATTEMPTS && unloadedCounts(d).length; i++) {
        await page.wait({ time: COUNT_POLL_INTERVAL_S });
        const fresh = await page.evaluate(NOTE_EXTRACT_JS);
        if (!fresh || typeof fresh !== 'object' || Array.isArray(fresh)) {
            throw new CommandExecutionError('Unexpected note response while waiting for interaction counts');
        }
        if (fresh.securityBlock) {
            throw new CliError('SECURITY_BLOCK', `${displayName} blocked the note while interaction counts were loading.`);
        }
        if (fresh.loginWall) {
            throw new AuthRequiredError(webHost, 'Note content requires login');
        }
        if (fresh.notFound) {
            throw new EmptyResultError(commandId, `Note ${noteId} is no longer available`);
        }
        let currentUrl;
        try { currentUrl = new URL(fresh.pageUrl); } catch { /* rejected below */ }
        if (!currentUrl || !allowedHosts.includes(currentUrl.hostname)
            || parseNoteId(currentUrl.href) !== noteId) {
            throw new CommandExecutionError('The note page changed while interaction counts were loading');
        }
        for (const field of [...COUNT_FIELDS, 'likesPresent'])
            d[field] = fresh[field];
    }
    const missing = unloadedCounts(d);
    if (missing.length) {
        throw new CliError(
            'COUNTS_NOT_LOADED',
            `${commandLabel}: the interaction bar did not load ${missing.join(', ')}`,
            'Keep the browser automation window visible (not minimized or covered) and retry later.',
        );
    }
    const rows = [
        { field: 'title', value: d.title || '' },
        { field: 'author', value: d.author || '' },
        { field: 'content', value: d.desc || '' },
        { field: 'likes', value: countValue(d.likes || '') },
        { field: 'collects', value: countValue(d.collects || '') },
        { field: 'comments', value: countValue(d.comments || '') },
    ];
    if (d.tags?.length) {
        rows.push({ field: 'tags', value: d.tags.join(', ') });
    }
    // Media/meta rows (issue #2953), appended after the existing rows so
    // consumers reading the first six rows are unaffected.
    if (d.images?.length) {
        rows.push({ field: 'images', value: d.images.join(', ') });
    }
    if (d.hasVideo) {
        rows.push({ field: 'video', value: d.videoUrl || d.videoPoster || 'true' });
    }
    if (d.date) {
        rows.push({ field: 'date', value: d.date });
    }
    if (d.location) {
        rows.push({ field: 'location', value: d.location });
    }
    return rows;
}

export const command = cli({
    site: 'xiaohongshu',
    name: 'note',
    access: 'read',
    description: '获取小红书笔记正文和互动数据',
    domain: 'www.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'note-id', required: true, positional: true, help: 'Full Xiaohongshu note URL with xsec_token' },
    ],
    columns: ['field', 'value'],
    func: async (page, kwargs) => runNote(page, kwargs, XHS_NOTE_SITE),
});
