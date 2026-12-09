import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { decodeDmSegReply } from './danmaku-protobuf.js';
import { apiGet, parseBvidOrVideoUrl, parsePageArg, requireOkPayload, selectVideoPart } from './utils.js';

const SEGMENT_DURATION_SECONDS = 360;

function readSeconds(value, flag) {
    if (value == null) return null;
    const seconds = Number(value);
    if (!String(value).trim() || !Number.isFinite(seconds) || seconds < 0) {
        throw new ArgumentError(`--${flag} must be a non-negative number of seconds`);
    }
    return seconds;
}

async function readSegment(page, cid, index) {
    const url = new URL('/x/v2/dm/web/seg.so', 'https://api.bilibili.com');
    url.search = new URLSearchParams({ type: '1', oid: String(cid), segment_index: String(index) });
    const result = await page.evaluate(`(async () => {
      const response = await fetch(${JSON.stringify(url.href)}, { credentials: 'include' });
      if (!response.ok) return { status: response.status };
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return { base64: btoa(binary) };
    })()`);
    if (typeof result?.base64 !== 'string') {
        throw new CommandExecutionError(`Bilibili danmaku segment ${index} failed${result?.status ? ` (HTTP ${result.status})` : ''}`);
    }
    try {
        return decodeDmSegReply(Buffer.from(result.base64, 'base64'));
    } catch (error) {
        throw new CommandExecutionError(`Bilibili danmaku segment ${index} returned malformed protobuf`, String(error));
    }
}

export const command = cli({
    site: 'bilibili',
    name: 'danmaku',
    access: 'read',
    description: 'Read timestamped Bilibili video danmaku',
    domain: 'www.bilibili.com',
    strategy: Strategy.COOKIE,
    args: [
        { name: 'bvid', positional: true, required: true, help: 'Video BV ID or HTTPS bilibili.com video URL' },
        { name: 'page', type: 'int', default: 1, help: 'Part number (1-based)' },
        { name: 'from', type: 'string', help: 'Start time in seconds, inclusive' },
        { name: 'to', type: 'string', help: 'End time in seconds, inclusive' },
        { name: 'limit', type: 'int', default: 100, help: 'Maximum number of comments' },
    ],
    columns: ['time', 'content', 'mode', 'color', 'sent_at', 'id'],
    func: async (page, kwargs) => {
        const bvid = parseBvidOrVideoUrl(kwargs.bvid);
        const pageNumber = parsePageArg(kwargs.page) ?? 1;
        const from = readSeconds(kwargs.from, 'from') ?? 0;
        const to = readSeconds(kwargs.to, 'to');
        const limit = Number(kwargs.limit ?? 100);
        if (!Number.isSafeInteger(limit) || limit < 1) throw new ArgumentError('--limit must be a positive integer');
        if (to != null && to < from) throw new ArgumentError('--to must be greater than or equal to --from');

        const view = requireOkPayload(await apiGet(page, '/x/web-interface/view', { params: { bvid } }), 'view');
        const part = selectVideoPart(view, pageNumber);
        const duration = Number(part.duration);
        if (!Number.isFinite(duration) || duration <= 0) {
            throw new CommandExecutionError('Bilibili view API returned an invalid video duration');
        }
        const firstSegment = Math.floor(from / SEGMENT_DURATION_SECONDS) + 1;
        const lastSegment = Math.min(
            Math.ceil(duration / SEGMENT_DURATION_SECONDS),
            to == null ? Infinity : Math.floor(to / SEGMENT_DURATION_SECONDS) + 1,
        );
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
                    sent_at: entry.ctime ? new Date(entry.ctime * 1000).toISOString() : '',
                    id: entry.id,
                });
                if (rows.length === limit) break;
            }
        }
        if (rows.length === 0) throw new EmptyResultError('bilibili danmaku', 'No danmaku in the selected range');
        return rows;
    },
});
