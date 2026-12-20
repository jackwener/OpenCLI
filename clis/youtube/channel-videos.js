/**
 * YouTube channel-videos — a channel's uploads as a proper video table
 * (video_id / title / duration / views / published / url).
 *
 * `youtube channel` returns the same list folded into field/value rows, which
 * downstream tooling cannot parse. This command reads the Videos tab through
 * InnerTube browse and follows `continuationItemRenderer` tokens until
 * `--limit` is reached.
 */
import { pageReadError } from '../_shared/browser-errors.js';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { extractSelectedRichGridContents, parseVideoItem } from './channel-helpers.js';
import { FETCH_BROWSE_FN, parseYoutubeCount, RESOLVE_CHANNEL_HANDLE_FN } from './utils.js';

const MAX_LIMIT = 200;
const MAX_PAGES = 10;
const REQUEST_TIMEOUT_SECONDS = 15;
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;

function isYoutubeHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    return host === 'youtube.com' || host.endsWith('.youtube.com');
}

export function normalizeChannelInput(raw) {
    const text = String(raw ?? '').trim();
    if (!text) {
        throw new ArgumentError('youtube channel-videos requires a channel id (UCxxxx) or @handle', 'Example: opencli youtube channel-videos @veritasium --limit 10');
    }
    if (/^https?:\/\//i.test(text)) {
        let parsed;
        try {
            parsed = new URL(text);
        }
        catch {
            throw new ArgumentError(`Invalid YouTube channel URL: ${JSON.stringify(raw)}`, 'Pass a UC… channel id, an @handle, or a youtube.com channel URL.');
        }
        if (!isYoutubeHost(parsed.hostname)) {
            throw new ArgumentError(`Expected a youtube.com channel URL, got ${JSON.stringify(parsed.hostname)}`, 'Pass a UC… channel id, an @handle, or a youtube.com channel URL.');
        }
        const match = parsed.pathname.match(/^\/(?:channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)|(@[^/]+))/);
        if (match) {
            if (match[1]) return match[1];
            let decoded;
            try {
                decoded = decodeURIComponent(match[2]);
            } catch {
                throw new ArgumentError(`Invalid encoded handle in YouTube URL: ${JSON.stringify(raw)}`, 'Pass a UC… channel id, an @handle, or a youtube.com channel URL.');
            }
            if (/^@[^\s/@?#:\\]+$/.test(decoded)) return decoded;
        }
        throw new ArgumentError(`Unrecognised YouTube channel URL path: ${JSON.stringify(parsed.pathname)}`, 'Pass a UC… channel id, an @handle, or a youtube.com channel URL.');
    }
    if (CHANNEL_ID_RE.test(text)) return text;
    if (text.startsWith('@')) {
        if (/^@[^\s/@?#:\\]+$/.test(text)) return text;
        throw new ArgumentError(`Unrecognised channel reference: ${JSON.stringify(raw)}`, 'Pass a UC… channel id, an @handle, or a youtube.com channel URL.');
    }
    // Bare handle without @
    if (/^[\w.-]{3,30}$/.test(text)) return `@${text}`;
    throw new ArgumentError(`Unrecognised channel reference: ${JSON.stringify(raw)}`, 'Pass a UC… channel id, an @handle, or a youtube.com channel URL.');
}

/**
 * Pull video rows plus the next continuation token out of a browse payload.
 * Pure — injected into page.evaluate via toString().
 */
export function collectVideosFromBrowse(payload, parseItem, extractGrid) {
    const contents = extractGrid(payload);
    const fromContinuation = payload?.onResponseReceivedActions?.flatMap((a) => a?.appendContinuationItemsAction?.continuationItems || []) || [];
    const items = contents.length > 0 ? contents : fromContinuation;
    const videos = [];
    let continuation = null;
    for (const item of items) {
        const token = item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
        if (token) {
            continuation = token;
            continue;
        }
        const parsed = parseItem(item);
        if (parsed) videos.push(parsed);
    }
    return { videos, continuation };
}

cli({
    site: 'youtube',
    name: 'channel-videos',
    access: 'read',
    description: 'List a YouTube channel\'s uploads (video_id / title / duration / views / published / url)',
    domain: 'www.youtube.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'id', required: true, positional: true, help: 'Channel ID (UCxxxx), @handle, or channel URL' },
        { name: 'limit', type: 'int', default: 10, help: `Max videos (1-${MAX_LIMIT})` },
    ],
    columns: ['rank', 'video_id', 'title', 'duration', 'views', 'views_count', 'published', 'url', 'channel_id'],
    func: async (page, kwargs) => {
        const channelRef = normalizeChannelInput(kwargs.id);
        const limit = Number(kwargs.limit ?? 10);
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
            throw new ArgumentError(`--limit must be an integer between 1 and ${MAX_LIMIT}`);
        }
        await page.goto('https://www.youtube.com');
        await page.wait(2);
        const data = await page.evaluate(`
      (async () => {
        ${FETCH_BROWSE_FN}
        ${RESOLVE_CHANNEL_HANDLE_FN}
        const extractSelectedRichGridContents = ${extractSelectedRichGridContents.toString()};
        const parseVideoItem = ${parseVideoItem.toString()};
        const collectVideosFromBrowse = ${collectVideosFromBrowse.toString()};
        const channelRef = ${JSON.stringify(channelRef)};
        const limit = ${limit};
        const maxPages = ${MAX_PAGES};
        const requestTimeoutMs = ${REQUEST_TIMEOUT_SECONDS * 1000};
        const cfg = window.ytcfg?.data_ || {};
        const apiKey = cfg.INNERTUBE_API_KEY;
        const context = cfg.INNERTUBE_CONTEXT;
        if (!apiKey || !context) return { error: 'YouTube config not found' };

        let browseId;
        try {
          browseId = await resolveChannelHandle(channelRef, apiKey, context, requestTimeoutMs);
        } catch (error) {
          if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
            return { error: 'InnerTube handle resolution timed out', errorType: 'timeout' };
          }
          return { error: 'YouTube channel handle resolution request failed' };
        }
        if (typeof browseId !== 'string' || !/^UC[A-Za-z0-9_-]{22}$/.test(browseId)) {
          return { error: 'Could not resolve channel ' + channelRef + ' to a channel id' };
        }

        const home = await fetchBrowse(apiKey, { context, browseId }, requestTimeoutMs);
        if (home.error) return home;
        const tabs = home.contents?.twoColumnBrowseResultsRenderer?.tabs || [];
        const videosTab = tabs.find(t => {
          const tab = t.tabRenderer;
          const url = tab?.endpoint?.commandMetadata?.webCommandMetadata?.url || '';
          return tab?.tabIdentifier === 'VIDEOS' || url.endsWith('/videos') || tab?.title === 'Videos';
        });
        const params = videosTab?.tabRenderer?.endpoint?.browseEndpoint?.params;
        if (!params) return { error: 'Channel has no Videos tab (empty channel or layout changed)', channelId: browseId };

        let payload = await fetchBrowse(apiKey, { context, browseId, params }, requestTimeoutMs);
        if (payload.error) return payload;
        const videos = [];
        const seenVideoIds = new Set();
        const seenCursors = new Set();
        let pages = 0;
        while (payload && pages < maxPages) {
          pages++;
          const step = collectVideosFromBrowse(payload, parseVideoItem, extractSelectedRichGridContents);
          let added = 0;
          for (const v of step.videos) {
            if (videos.length >= limit) break;
            if (!seenVideoIds.has(v.video_id)) {
              seenVideoIds.add(v.video_id);
              videos.push(v);
              added += 1;
            }
          }
          if (videos.length >= limit || !step.continuation) break;
          if (seenCursors.has(step.continuation)) {
            return { error: 'YouTube channel-videos pagination repeated a continuation cursor' };
          }
          if (pages > 1 && added === 0) {
            return { error: 'YouTube channel-videos pagination stalled with an empty continuation page' };
          }
          if (pages >= maxPages) {
            return { error: 'YouTube channel-videos pagination reached the max page limit before satisfying --limit' };
          }
          seenCursors.add(step.continuation);
          payload = await fetchBrowse(apiKey, { context, continuation: step.continuation }, requestTimeoutMs);
          if (payload.error) return payload;
        }
        return { channelId: browseId, videos };
      })()
    `).catch((error) => {
            throw pageReadError(error, 'Could not read YouTube channel videos.', 'Check that the YouTube page is still open.');
        });
        if (!data || typeof data !== 'object') throw new CommandExecutionError('Failed to fetch channel videos');
        if (data.errorType === 'timeout' || data.error === 'timeout') {
            throw new TimeoutError('YouTube channel-videos request', REQUEST_TIMEOUT_SECONDS);
        }
        if (data.error) {
            const message = typeof data.error === 'string'
                ? data.error
                : data.error?.message || 'Failed to fetch channel videos';
            throw new CommandExecutionError(message);
        }
        const videos = Array.isArray(data.videos) ? data.videos : [];
        if (videos.length === 0) {
            throw new EmptyResultError('youtube channel-videos', `No videos found for ${channelRef}.`);
        }
        return videos.slice(0, limit).map((v, i) => ({
            rank: i + 1,
            video_id: v.video_id,
            title: v.title,
            duration: v.duration,
            views: v.views,
            views_count: parseYoutubeCount(String(v.views || '').split('|')[0]),
            published: v.published,
            url: v.url,
            channel_id: data.channelId || null,
        }));
    },
});

export const __test__ = { normalizeChannelInput, collectVideosFromBrowse, MAX_LIMIT, MAX_PAGES };
