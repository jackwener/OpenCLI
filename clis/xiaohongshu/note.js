/**
 * Xiaohongshu note — read full note content from a public note page.
 *
 * Reads the current detail panel, engagement counts and ordered media together.
 *
 * Requires a full Xiaohongshu note URL with xsec_token.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, CliError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { NOTE_MEDIA_JS, mediaUrl } from './note-media.js';
import { parseNoteId, buildNoteUrl, metricCount } from './note-helpers.js';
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
        const panel = scope || document
        const likeNode = panel.querySelector('.interact-container .like-wrapper .count')
        const likes = clean(likeNode)
        const likesPresent = Boolean(likeNode)
        const collects = clean(panel.querySelector('.interact-container .collect-wrapper .count'))
        const comments = clean(panel.querySelector('.interact-container .chat-wrapper .count'))

        // Try to extract tags/topics
        const tags = []
        panel.querySelectorAll('#detail-desc a.tag, #detail-desc a[href*="search_result"]').forEach(el => {
          const t = (el.textContent || '').trim()
          if (t) tags.push(t)
        })

        const media = !scope || securityBlock || loginWall || notFound ? []
          : ${NOTE_MEDIA_JS}((${parseNoteId})(location.pathname), scope)
        const hasVideo = !!scope?.querySelector('video') || media.some(item => item.type === 'video')
        const dateEl = scope?.querySelector(':scope > .date, :scope > time[datetime], .bottom-container .date, .note-content time[datetime]')
        const date = dateEl?.getAttribute('datetime') || clean(dateEl)
        const ip = scope?.querySelector('.ip-container, .ip-detail, .bottom-container .location')
        const label = clean(ip) || [...(scope?.children || [])]
          .filter(el => el.matches('span, p')).map(clean).find(text => /^IP属地[:：]/.test(text))
        const locationText = label?.replace(/^IP属地[:：]\\s*/, '')
        return { pageUrl: location.origin + location.pathname, securityBlock, loginWall, notFound, title, desc, author, likes, likesPresent,
          collects, comments, tags, media, hasVideo, date, location: locationText }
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
        const val = d[field];
        return metricCount(val) !== '' || ZERO_LABEL_PATTERNS[field].test(String(val ?? '').trim());
    };
    const missing = ['collects', 'comments'].filter((field) => !recognised(field));
    if (!recognised('likes') && (missing.length || d.likes || !d.likesPresent))
        missing.unshift('likes');
    return missing;
}
const countValue = (v) => metricCount(v) || '0';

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
    const matchesNote = href => {
        if (!URL.canParse(href)) return false;
        const current = new URL(href);
        return current.protocol === 'https:' && !current.username && !current.password && !current.port
            && allowedHosts.includes(current.hostname) && parseNoteId(current.pathname) === noteId;
    };
    if (!matchesNote(data.pageUrl)) {
        throw new CommandExecutionError('The page did not resolve to the requested note.');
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
        if (!matchesNote(fresh.pageUrl)) {
            throw new CommandExecutionError('The note page changed while interaction counts were loading');
        }
        for (const field of [...COUNT_FIELDS, 'likesPresent'])
            d[field] = fresh[field];
        if (fresh.media?.length) d.media = fresh.media;
        if (fresh.hasVideo) d.hasVideo = true;
        if (fresh.date) d.date = fresh.date;
        if (fresh.location) d.location = fresh.location;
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
    const media = Array.isArray(d.media) ? d.media : [];
    const images = media.filter(item => item?.type === 'image').map(item => mediaUrl(item.url)).filter(Boolean);
    const video = mediaUrl(media.find(item => item?.type === 'video')?.url);
    if (images.length) rows.push({ field: 'images', value: images });
    if (d.hasVideo || video) rows.push({ field: 'has_video', value: true });
    if (video) rows.push({ field: 'video', value: video });
    if (d.date) rows.push({ field: 'date', value: d.date });
    if (d.location) rows.push({ field: 'location', value: d.location });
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
