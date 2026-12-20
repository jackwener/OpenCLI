import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { decodeDmSegReply } from './danmaku-protobuf.js';
import { apiGet, isAuthLikeBilibiliError, parseBvidOrVideoUrl, parsePageArg, requireOkPayload, selectVideoPart } from './utils.js';

const SEGMENT_DURATION_SECONDS = 360;
const SEGMENT_FETCH_TIMEOUT_MS = 15_000;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 2000;
const LOGIN_HINT = 'Run: opencli bilibili login';

function readSeconds(value, flag) {
    if (value == null) return null;
    if (typeof value === 'boolean' || (typeof value !== 'number' && typeof value !== 'string')) {
        throw new ArgumentError(
            `--${flag} must be a non-negative number of seconds`,
            `Pass a non-negative number of seconds, for example --${flag} 30`,
        );
    }
    const trimmed = typeof value === 'string' ? value.trim() : null;
    if (trimmed !== null && !trimmed) {
        throw new ArgumentError(
            `--${flag} must be a non-negative number of seconds`,
            `Pass a non-negative number of seconds, for example --${flag} 30`,
        );
    }
    const seconds = typeof value === 'number' ? value : Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) {
        throw new ArgumentError(
            `--${flag} must be a non-negative number of seconds`,
            `Pass a non-negative number of seconds, for example --${flag} 30`,
        );
    }
    return seconds;
}

function parseLimit(value) {
    if (value == null) return DEFAULT_LIMIT;
    if (typeof value === 'boolean') {
        throw new ArgumentError(
            `--limit must be an integer between 1 and ${MAX_LIMIT}, got: ${String(value)}`,
            `Pass an integer between 1 and ${MAX_LIMIT}, for example --limit ${DEFAULT_LIMIT}`,
        );
    }
    let parsed;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^[1-9]\d*$/.test(trimmed)) {
            throw new ArgumentError(
                `--limit must be an integer between 1 and ${MAX_LIMIT}, got: ${value}`,
                `Pass an integer between 1 and ${MAX_LIMIT}, for example --limit ${DEFAULT_LIMIT}`,
            );
        }
        parsed = Number(trimmed);
    } else if (typeof value === 'number') {
        parsed = value;
    } else {
        throw new ArgumentError(
            `--limit must be an integer between 1 and ${MAX_LIMIT}, got: ${String(value)}`,
            `Pass an integer between 1 and ${MAX_LIMIT}, for example --limit ${DEFAULT_LIMIT}`,
        );
    }
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        throw new ArgumentError(
            `--limit must be an integer between 1 and ${MAX_LIMIT}, got: ${String(value)}`,
            `Pass an integer between 1 and ${MAX_LIMIT}, for example --limit ${DEFAULT_LIMIT}`,
        );
    }
    return parsed;
}

function formatSentAt(ctime) {
    if (typeof ctime !== 'number' || !Number.isFinite(ctime) || ctime <= 0) {
        return null;
    }
    const date = new Date(ctime * 1000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function ensureBilibiliOrigin(page) {
    let currentUrl = '';
    if (typeof page.getCurrentUrl === 'function') {
        try {
            currentUrl = String(await page.getCurrentUrl() ?? '');
        } catch {
            currentUrl = '';
        }
    }
    if (currentUrl) {
        try {
            const parsed = new URL(currentUrl);
            if (parsed.protocol === 'https:' && (parsed.hostname === 'www.bilibili.com' || parsed.hostname.endsWith('.bilibili.com'))) {
                return;
            }
        } catch {
            // Fall through to navigation.
        }
    }
    if (typeof page.goto === 'function') {
        await page.goto('https://www.bilibili.com');
    }
}

function parseBiliStatusCode(raw) {
    if (raw == null) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    const code = Number(trimmed);
    return Number.isFinite(code) ? code : null;
}

function extractBodyText(result) {
    if (typeof result.text === 'string' && result.text.trim()) {
        return result.text.trim();
    }
    if (typeof result.base64 === 'string' && result.base64) {
        try {
            return Buffer.from(result.base64, 'base64').toString('utf8').trim();
        } catch {
            return '';
        }
    }
    return '';
}

async function readSegment(page, cid, index) {
    const url = new URL('/x/v2/dm/web/seg.so', 'https://api.bilibili.com');
    url.search = new URLSearchParams({ type: '1', oid: String(cid), segment_index: String(index) });
    const result = await page.evaluate(`(async () => {
      let timer;
      try {
        let signal;
        if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          signal = AbortSignal.timeout(${SEGMENT_FETCH_TIMEOUT_MS});
        } else if (typeof AbortController !== 'undefined') {
          const controller = new AbortController();
          timer = setTimeout(() => controller.abort(), ${SEGMENT_FETCH_TIMEOUT_MS});
          signal = controller.signal;
        }
        const response = await fetch(${JSON.stringify(url.href)}, { credentials: 'include', signal });
        const status = response.status;
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const biliStatusCode = response.headers.get('bili-status-code');
        const isTextual = contentType.includes('json') || contentType.includes('html') || contentType.includes('text/');
        if (!response.ok || isTextual || (biliStatusCode && biliStatusCode !== '0')) {
          const text = (await response.text()).slice(0, 500);
          return { status, contentType, biliStatusCode, text };
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        }
        return { status, contentType, biliStatusCode, base64: btoa(binary) };
      } catch (err) {
        if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          return { timedOut: true };
        }
        return { fetchError: err && err.message ? String(err.message) : String(err) };
      } finally {
        if (timer) clearTimeout(timer);
      }
    })()`);

    if (!result || typeof result !== 'object') {
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} returned an empty response`,
            'Verify your browser session on bilibili.com and retry.',
        );
    }
    if (result.timedOut) {
        throw new TimeoutError(
            `Bilibili danmaku segment ${index}`,
            SEGMENT_FETCH_TIMEOUT_MS / 1000,
            'Bilibili did not respond in time. Retry or narrow the time range with --from/--to.',
        );
    }
    if (result.fetchError) {
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} request failed: ${result.fetchError}`,
            'Check network connectivity and confirm bilibili.com is reachable in Chrome.',
        );
    }

    const status = typeof result.status === 'number' ? result.status : null;
    const contentType = typeof result.contentType === 'string' ? result.contentType.toLowerCase() : '';
    const biliCode = parseBiliStatusCode(result.biliStatusCode ?? result.headers?.['bili-status-code']);

    if (status === 401 || status === 403 || biliCode === -101 || biliCode === -111 || biliCode === -403) {
        const detail = [
            status != null ? `HTTP ${status}` : null,
            biliCode != null ? `bili-status-code ${biliCode}` : null,
        ].filter(Boolean).join(', ');
        throw new AuthRequiredError(
            'bilibili.com',
            `Bilibili danmaku segment ${index} requires authentication (${detail})`,
            LOGIN_HINT,
        );
    }

    if (status === 412 || biliCode === -352 || biliCode === -412) {
        const detail = [
            status != null ? `HTTP ${status}` : null,
            biliCode != null ? `bili-status-code ${biliCode}` : null,
        ].filter(Boolean).join(', ');
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} was blocked by risk control (${detail})`,
            `Open bilibili.com in Chrome, complete any verification challenge, or refresh your session (${LOGIN_HINT}).`,
        );
    }

    if (biliCode != null && biliCode !== 0) {
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} failed (bili-status-code ${biliCode})`,
            'Check whether the video has danmaku enabled or retry later.',
        );
    }

    if (contentType.includes('json')) {
        const bodyText = extractBodyText(result);
        let parsed = null;
        try {
            parsed = JSON.parse(bodyText);
        } catch {
            // Fall through to generic JSON error below.
        }
        if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'code') && parsed.code !== 0) {
            const msg = parsed.message ?? 'unknown error';
            if (isAuthLikeBilibiliError(parsed.code, msg)) {
                throw new AuthRequiredError(
                    'bilibili.com',
                    `Bilibili danmaku segment ${index} requires authentication: ${msg} (${parsed.code})`,
                    LOGIN_HINT,
                );
            }
            if (parsed.code === -352 || parsed.code === -412) {
                throw new CommandExecutionError(
                    `Bilibili danmaku segment ${index} was blocked by risk control: ${msg} (${parsed.code})`,
                    `Open bilibili.com in Chrome, complete any verification challenge, or refresh your session (${LOGIN_HINT}).`,
                );
            }
            throw new CommandExecutionError(
                `Bilibili danmaku segment ${index} API failed: ${msg} (${parsed.code})`,
                'Verify the video ID and part number, or try again later.',
            );
        }
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} returned unexpected JSON instead of protobuf`,
            `Confirm your bilibili.com session is signed in (${LOGIN_HINT}) and retry.`,
        );
    }

    if (contentType.includes('html') || contentType.includes('text/')) {
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} returned ${contentType.includes('html') ? 'HTML' : 'text'} instead of protobuf${status != null ? ` (HTTP ${status})` : ''}`,
            `Bilibili may have returned a login or risk-control page. Open bilibili.com in Chrome or ${LOGIN_HINT}.`,
        );
    }

    if (status != null && (status < 200 || status >= 300)) {
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} failed (HTTP ${status})`,
            'Retry the command or verify that the video and part exist on bilibili.com.',
        );
    }

    if (typeof result.base64 !== 'string') {
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} returned no binary payload`,
            'Verify your Chrome session on bilibili.com and retry.',
        );
    }

    try {
        return decodeDmSegReply(Buffer.from(result.base64, 'base64'));
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CommandExecutionError(
            `Bilibili danmaku segment ${index} returned malformed protobuf: ${detail}`,
            'The segment response was corrupted or blocked. Refresh your bilibili.com session in Chrome and retry.',
        );
    }
}

export const command = cli({
    site: 'bilibili',
    name: 'danmaku',
    access: 'read',
    description: 'Read timestamped Bilibili video danmaku',
    domain: 'www.bilibili.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        { name: 'bvid', positional: true, required: true, help: 'Video BV ID or HTTPS bilibili.com video URL' },
        { name: 'page', type: 'int', default: 1, help: 'Part number (1-based)' },
        { name: 'from', type: 'string', help: 'Start time in seconds, inclusive' },
        { name: 'to', type: 'string', help: 'End time in seconds, inclusive' },
        { name: 'limit', type: 'int', default: DEFAULT_LIMIT, help: `Maximum number of comments (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT})` },
    ],
    columns: ['time', 'content', 'mode', 'color', 'sent_at', 'id'],
    func: async (page, kwargs = {}) => {
        const bvid = parseBvidOrVideoUrl(kwargs?.bvid);
        const pageNumber = parsePageArg(kwargs?.page) ?? 1;
        const from = readSeconds(kwargs?.from, 'from') ?? 0;
        const to = readSeconds(kwargs?.to, 'to');
        const limit = parseLimit(kwargs?.limit);
        if (to != null && to < from) {
            throw new ArgumentError(
                '--to must be greater than or equal to --from',
                'Pass a --to timestamp greater than or equal to --from, for example --from 30 --to 90',
            );
        }
        if (!page) {
            throw new CommandExecutionError(
                'Browser session required for bilibili danmaku',
                'Connect the Browser Bridge extension and retry.',
            );
        }

        await ensureBilibiliOrigin(page);

        const view = requireOkPayload(await apiGet(page, '/x/web-interface/view', { params: { bvid } }), 'view');
        const part = selectVideoPart(view, pageNumber);
        const duration = Number(part.duration);
        if (!Number.isFinite(duration) || duration <= 0) {
            throw new CommandExecutionError(
                'Bilibili view API returned an invalid video duration',
                'Verify the video ID and part number on bilibili.com and retry.',
            );
        }

        const firstSegment = Math.floor(from / SEGMENT_DURATION_SECONDS) + 1;
        const maxSegment = Math.ceil(duration / SEGMENT_DURATION_SECONDS);
        const toSegment = to == null ? maxSegment : Math.floor(to / SEGMENT_DURATION_SECONDS) + 1;
        const lastSegment = toSegment < maxSegment ? toSegment : maxSegment;

        const rows = [];
        for (let index = firstSegment; index <= lastSegment && rows.length < limit; index += 1) {
            const entries = await readSegment(page, part.cid, index);
            entries.sort((a, b) => a.progress - b.progress);
            for (const entry of entries) {
                const time = entry.progress / 1000;
                if (time < from || (to != null && time > to)) continue;
                rows.push({
                    time,
                    content: entry.content,
                    mode: entry.mode,
                    color: `#${entry.color.toString(16).padStart(6, '0')}`,
                    sent_at: formatSentAt(entry.ctime),
                    id: entry.id,
                });
                if (rows.length === limit) break;
            }
        }
        if (rows.length === 0) {
            throw new EmptyResultError('bilibili danmaku', 'No danmaku in the selected range');
        }
        return rows;
    },
});
