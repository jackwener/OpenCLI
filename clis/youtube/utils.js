/**
 * Extract a YouTube video ID from a URL or bare video ID string.
 * Supports: watch?v=, youtu.be/, /shorts/, /embed/, /live/, /v/
 */
export function parseVideoId(input) {
    if (!input.startsWith('http'))
        return input;
    try {
        const parsed = new URL(input);
        if (parsed.searchParams.has('v')) {
            return parsed.searchParams.get('v');
        }
        if (parsed.hostname === 'youtu.be') {
            return parsed.pathname.slice(1).split('/')[0];
        }
        // Handle /shorts/xxx, /embed/xxx, /live/xxx, /v/xxx
        const pathMatch = parsed.pathname.match(/^\/(shorts|embed|live|v)\/([^/?]+)/);
        if (pathMatch)
            return pathMatch[2];
    }
    catch {
        // Not a valid URL — treat entire input as video ID
    }
    return input;
}
/**
 * Extract a JSON object assigned to a known bootstrap variable inside YouTube HTML.
 */
export function extractJsonAssignmentFromHtml(html, keys) {
    const candidates = Array.isArray(keys) ? keys : [keys];
    for (const key of candidates) {
        const markers = [
            `var ${key} = `,
            `window["${key}"] = `,
            `window.${key} = `,
            `${key} = `,
        ];
        for (const marker of markers) {
            const markerIndex = html.indexOf(marker);
            if (markerIndex === -1)
                continue;
            const jsonStart = html.indexOf('{', markerIndex + marker.length);
            if (jsonStart === -1)
                continue;
            let depth = 0;
            let inString = false;
            let escaping = false;
            for (let i = jsonStart; i < html.length; i += 1) {
                const ch = html[i];
                if (inString) {
                    if (escaping) {
                        escaping = false;
                    }
                    else if (ch === '\\') {
                        escaping = true;
                    }
                    else if (ch === '"') {
                        inString = false;
                    }
                    continue;
                }
                if (ch === '"') {
                    inString = true;
                    continue;
                }
                if (ch === '{') {
                    depth += 1;
                    continue;
                }
                if (ch === '}') {
                    depth -= 1;
                    if (depth === 0) {
                        try {
                            return JSON.parse(html.slice(jsonStart, i + 1));
                        }
                        catch {
                            break;
                        }
                    }
                }
            }
        }
    }
    return null;
}
/**
 * Prepare a quiet YouTube API-capable page without opening the watch UI.
 */
export async function prepareYoutubeApiPage(page) {
    await page.goto('https://www.youtube.com', { waitUntil: 'none' });
    await page.wait(2);
}
/**
 * Inline InnerTube browse API helper for use inside page.evaluate() strings.
 * Inject via FETCH_BROWSE_FN, then call: fetchBrowse(apiKey, body)
 */
export const FETCH_BROWSE_FN = `
async function fetchBrowse(apiKey, body, timeoutMs = 15000) {
  let resp;
  try {
    const options = {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0) {
      options.signal = AbortSignal.timeout(timeoutMs);
    }
    resp = await fetch('/youtubei/v1/browse?key=' + encodeURIComponent(apiKey) + '&prettyPrint=false', options);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      return { error: 'InnerTube browse API timed out', errorType: 'timeout' };
    }
    return { error: 'InnerTube browse API request failed' };
  }
  if (!resp.ok) return { error: 'InnerTube browse API returned HTTP ' + resp.status };
  try {
    return await resp.json();
  } catch {
    return { error: 'InnerTube browse API returned invalid JSON' };
  }
}
`;
/**
 * Extract video objects from playlistVideoRenderer items (playlists, watch-later).
 * Pure function — inject into page.evaluate() via: extractPlaylistVideos.toString()
 */
export function extractPlaylistVideos(items, offset = 0) {
    return items
        .filter(i => i.playlistVideoRenderer || (i.lockupViewModel?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' && i.lockupViewModel.contentId))
        .map((item, index) => {
        const v = item.playlistVideoRenderer;
        if (v) {
            const infoRuns = v.videoInfo?.runs || [];
            return {
                rank: parseInt(v.index?.simpleText || String(offset + index + 1), 10),
                title: v.title?.runs?.[0]?.text || '',
                channel: v.shortBylineText?.runs?.[0]?.text || '',
                duration: v.lengthText?.simpleText || '',
                views: infoRuns[0]?.text || '',
                published: infoRuns[2]?.text || '',
                url: 'https://www.youtube.com/watch?v=' + v.videoId,
            };
        }
        const lockup = item.lockupViewModel;
        const metadata = lockup.metadata?.lockupMetadataViewModel;
        const rows = metadata?.metadata?.contentMetadataViewModel?.metadataRows || [];
        const badges = (lockup.contentImage?.thumbnailViewModel?.overlays || [])
            .flatMap(overlay => overlay.thumbnailBottomOverlayViewModel?.badges || []);
        return {
            rank: offset + index + 1,
            title: metadata?.title?.content || '',
            channel: rows[0]?.metadataParts?.[0]?.text?.content || '',
            duration: badges.find(badge => badge.thumbnailBadgeViewModel?.text)?.thumbnailBadgeViewModel.text || '',
            views: rows[1]?.metadataParts?.[0]?.text?.content || '',
            published: rows[1]?.metadataParts?.[1]?.text?.content || '',
            url: 'https://www.youtube.com/watch?v=' + lockup.contentId,
        };
    });
}
/**
 * Normalize a subscribed channel entry from YouTube's channelRenderer payload.
 * Different surfaces/locales may expose the handle in channelHandleText, canonicalBaseUrl,
 * or, in some variants, overload one of the count fields with an @handle string.
 */
export function extractSubscriptionChannel(channelRenderer) {
    const readText = (value) => {
        if (!value)
            return '';
        if (typeof value.simpleText === 'string')
            return value.simpleText.trim();
        if (Array.isArray(value.runs)) {
            return value.runs
                .map((run) => run?.text || '')
                .join('')
                .trim();
        }
        return '';
    };
    const ch = channelRenderer || {};
    const name = readText(ch.title);
    const baseUrl = ch.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl || '';
    const channelId = ch.channelId || ch.navigationEndpoint?.browseEndpoint?.browseId || '';
    const subscriberCountText = readText(ch.subscriberCountText);
    const videoCountText = readText(ch.videoCountText);
    const handle = [
        readText(ch.channelHandleText),
        baseUrl.startsWith('/@') ? baseUrl.slice(1) : '',
        subscriberCountText.startsWith('@') ? subscriberCountText : '',
        videoCountText.startsWith('@') ? videoCountText : '',
    ].find(Boolean) || '';
    const subscribers = [
        !subscriberCountText.startsWith('@') ? subscriberCountText : '',
        !videoCountText.startsWith('@') ? videoCountText : '',
    ].find(Boolean) || '';
    const url = baseUrl
        ? 'https://www.youtube.com' + baseUrl
        : channelId ? 'https://www.youtube.com/channel/' + channelId : '';
    return { name, handle, subscribers, url };
}
/**
 * Inline @handle → channelId resolver for use inside page.evaluate() strings.
 * Inject via RESOLVE_CHANNEL_HANDLE_FN, then call: resolveChannelHandle(input, apiKey, context)
 */
export const RESOLVE_CHANNEL_HANDLE_FN = `
async function resolveChannelHandle(input, apiKey, context, timeoutMs = 15000) {
  if (!input.startsWith('@')) return input;
  const options = {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ context, url: 'https://www.youtube.com/@' + encodeURIComponent(input.slice(1)) }),
  };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0) {
    options.signal = AbortSignal.timeout(timeoutMs);
  }
  const resp = await fetch('/youtubei/v1/navigation/resolve_url?key=' + encodeURIComponent(apiKey) + '&prettyPrint=false', options);
  if (!resp.ok) return input;
  const data = await resp.json().catch(() => ({}));
  return data.endpoint?.browseEndpoint?.browseId || input;
}
`;
/**
 * Inline SAPISIDHASH helper for use inside page.evaluate() strings.
 * YouTube write APIs (like, subscribe) require:
 *   Authorization: SAPISIDHASH {time}_{SHA1(time + " " + SAPISID + " " + origin)}
 *
 * The SAPISID cookie value must be hoisted from the cookie store on the Node side
 * (via `readYoutubeSapisid(page)`) and passed in here — keeps `crypto.subtle.digest`
 * (browser Web Crypto) call site, but no `document.cookie` round-trip.
 */
export const SAPISID_HASH_FN = `
async function getSapisidHash(sapisid, origin) {
  if (!sapisid) return null;
  const time = Math.floor(Date.now() / 1000);
  const msgBuffer = new TextEncoder().encode(time + ' ' + sapisid + ' ' + origin);
  const hashBuffer = await crypto.subtle.digest('SHA-1', msgBuffer);
  const hashHex = Array.from(new Uint8Array(hashBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
  return 'SAPISIDHASH ' + time + '_' + hashHex;
}
`;

/**
 * Read the YouTube SAPISID cookie via CDP, preferring `__Secure-3PAPISID`
 * (current first-party cookie) and falling back to the legacy `SAPISID` name.
 * Returns the cookie value, or null if neither is present.
 */
export async function readYoutubeSapisid(page) {
  const cookies = await page.getCookies({ url: 'https://www.youtube.com' });
  return (
    cookies.find((c) => c.name === '__Secure-3PAPISID')?.value
    || cookies.find((c) => c.name === 'SAPISID')?.value
    || null
  );
}

/**
 * Parse YouTube display counts ("1.2M subscribers", "345 videos", "12.5K",
 * "1,234", "1.2万位订阅者") into an integer. Returns null when no number can
 * be read so callers emit `null` instead of a fake 0.
 *
 * Pure — safe to inject into page.evaluate() via `parseYoutubeCount.toString()`.
 */
export function parseYoutubeCount(text) {
    if (typeof text === 'number') return Number.isFinite(text) ? Math.round(text) : null;
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!trimmed || /\b(?:ago|seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b|前$/i.test(trimmed)) {
        return null;
    }
    const cleaned = trimmed
        .replace(/(?<=\d),(?=\d{3}(?!\d))/g, '')
        .replace(/(?<![\d.,])(\d+),(\d{1,2})(?=\s*(?:(?:[Mm][Ii][Ll]|[KkMmBb])(?![A-Za-z\u00C0-\u024F])|[万亿千]))/g, '$1.$2');
    const match = cleaned.match(/(\d+(?:\.\d+)?)\s*(?:([Mm][Ii][Ll]|[KkMmBb])(?![A-Za-z\u00C0-\u024F])|(万|亿|千))?/);
    if (!match) return null;
    const base = Number(match[1]);
    if (!Number.isFinite(base)) return null;
    const unit = (match[2] || match[3] || '').toLowerCase();
    const multiplier = unit === 'k' || unit === 'mil' || unit === '千' ? 1e3
        : unit === 'm' ? 1e6
            : unit === 'b' ? 1e9
                : unit === '万' ? 1e4
                    : unit === '亿' ? 1e8
                        : 1;
    return Math.round(base * multiplier);
}

/**
 * Depth-first search for the first value stored under `key` anywhere inside a
 * nested InnerTube payload (objects and arrays). Returns `undefined` when the
 * key is absent. YouTube renames renderer wrappers often, so callers look for
 * the leaf key instead of hard-coding the full path.
 *
 * Pure — safe to inject into page.evaluate() via `findKeyDeep.toString()`.
 */
export function findKeyDeep(value, key) {
    const stack = [value];
    while (stack.length) {
        const current = stack.pop();
        if (!current || typeof current !== 'object') continue;
        if (!Array.isArray(current) && Object.prototype.hasOwnProperty.call(current, key)) {
            return current[key];
        }
        const children = Array.isArray(current) ? current : Object.values(current);
        for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }
    return undefined;
}

/** True when `id` has the shape of a YouTube video id (11 URL-safe chars). */
export function isYoutubeVideoId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
}
