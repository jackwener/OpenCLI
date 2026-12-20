import { describe, expect, it, vi } from 'vitest';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';
import { command } from './danmaku.js';

const bvid = 'BV1xx411c7mD';
const view = { code: 0, data: { pages: [{ page: 1, cid: 41, duration: 900 }, { page: 2, cid: 42, duration: 900 }] } };
// Segment with an item at 361 s followed by an item at 360 s.
const segment = Buffer.from('0a0b10a884163a056c617465720a0d10c0fc153a076561726c696572', 'hex').toString('base64');

const encodeVarint = (n) => {
    let v = BigInt.asUintN(64, BigInt(n));
    const out = [];
    while (v > 0x7fn) {
        out.push(Number(v & 0x7fn) | 0x80);
        v >>= 7n;
    }
    out.push(Number(v));
    return out;
};
const encodeTag = (field, wire) => encodeVarint((field << 3) | wire);
const encodeVint = (field, value) => [...encodeTag(field, 0), ...encodeVarint(value)];
const encodeStr = (field, text) => {
    const bytes = [...Buffer.from(text, 'utf8')];
    return [...encodeTag(field, 2), ...encodeVarint(bytes.length), ...bytes];
};
function encodeSegment(entries) {
    const bytes = [];
    for (const entry of entries) {
        const body = [];
        if (entry.id != null) body.push(...encodeVint(1, entry.id));
        if (entry.progress != null) body.push(...encodeVint(2, entry.progress));
        if (entry.mode != null) body.push(...encodeVint(3, entry.mode));
        if (entry.color != null) body.push(...encodeVint(5, entry.color));
        if (entry.content != null) body.push(...encodeStr(7, entry.content));
        if (entry.ctime != null) body.push(...encodeVint(8, entry.ctime));
        bytes.push(...encodeTag(1, 2), ...encodeVarint(body.length), ...body);
    }
    return Buffer.from(bytes).toString('base64');
}

function mockPage(...responses) {
    const evaluate = vi.fn();
    for (const response of responses) evaluate.mockResolvedValueOnce(response);
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        getCurrentUrl: vi.fn().mockResolvedValue('about:blank'),
        evaluate,
    };
}

describe('bilibili danmaku', () => {
    it('disables automatic pre-navigation so invalid args fail before touching the browser', () => {
        expect(command.navigateBefore).toBe(false);
    });

    it('selects the requested part and segment and returns the earliest matching comment', async () => {
        const page = mockPage(view, { base64: segment });
        const result = await command.func(page, { bvid, page: 2, from: '360', limit: 1 });
        expect(result).toMatchObject([{ time: 360, content: 'earlier', sent_at: null }]);
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.goto).toHaveBeenCalledWith('https://www.bilibili.com');
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(page.evaluate.mock.calls[1][0]).toContain('oid=42&segment_index=2');
    });

    it('reuses an already-open bilibili.com tab without redundant navigation', async () => {
        const page = mockPage(view, { base64: segment });
        page.getCurrentUrl.mockResolvedValue(`https://www.bilibili.com/video/${bvid}`);
        await command.func(page, { bvid, page: 2, from: '360', limit: 1 });
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('rejects invalid args (from > to, invalid limit, bad bvid/page/seconds) before navigating or evaluating', async () => {
        const invalidCases = [
            { bvid, from: '30', to: '20' },
            { bvid, from: '-1' },
            { bvid, to: '' },
            { bvid, from: true },
            { bvid, limit: 0 },
            { bvid, limit: -5 },
            { bvid, limit: 2001 },
            { bvid, limit: 1.5 },
            { bvid, limit: 'abc' },
            { bvid, limit: true },
            { bvid: 'not-a-bvid' },
            { bvid, page: 0 },
        ];
        for (const args of invalidCases) {
            const page = mockPage();
            const err = await command.func(page, args).catch((e) => e);
            expect(err).toBeInstanceOf(ArgumentError);
            expect(err.code).toBe('ARGUMENT');
            if (args.limit !== undefined) {
                expect(err.hint).toBeTruthy();
            }
            expect(page.goto).not.toHaveBeenCalled();
            expect(page.evaluate).not.toHaveBeenCalled();
        }
    });

    it('maps 401, 403, bili-status-code -101/-403, and JSON auth errors to AuthRequiredError with login hint', async () => {
        const authPayloads = [
            { status: 401, contentType: 'text/plain', text: 'Unauthorized' },
            { status: 403, contentType: 'text/plain', text: 'Forbidden' },
            { status: 200, contentType: 'application/octet-stream', biliStatusCode: '-101', text: '' },
            { status: 200, contentType: 'application/octet-stream', biliStatusCode: '-403', text: '' },
            { status: 200, contentType: 'application/json; charset=utf-8', text: JSON.stringify({ code: -101, message: '账号未登录' }) },
        ];
        for (const payload of authPayloads) {
            const page = mockPage(view, payload);
            const err = await command.func(page, { bvid, from: '0', to: '10' }).catch((e) => e);
            expect(err).toBeInstanceOf(AuthRequiredError);
            expect(err.hint).toBe('Run: opencli bilibili login');
        }
    });

    it('maps HTTP 412, bili-status-code -352, JSON risk-control, and HTML bodies to CommandExecutionError with user-facing hint', async () => {
        const blockedPayloads = [
            { status: 412, contentType: 'text/html', text: '<html><body>412 Precondition Failed</body></html>' },
            { status: 200, contentType: 'application/octet-stream', biliStatusCode: '-352', text: '' },
            { status: 200, contentType: 'application/json', text: JSON.stringify({ code: -352, message: '风控校验失败' }) },
            { status: 200, contentType: 'text/html; charset=utf-8', text: '<!doctype html><html><body>Access denied</body></html>' },
        ];
        for (const payload of blockedPayloads) {
            const page = mockPage(view, payload);
            const err = await command.func(page, { bvid, from: '0', to: '10' }).catch((e) => e);
            expect(err).toBeInstanceOf(CommandExecutionError);
            expect(err.hint).toBeTruthy();
            expect(err.hint).not.toMatch(/^Error:/);
        }
    });

    it('surfaces segment fetch timeouts as TimeoutError and uses bounded fetch timeout in page script', async () => {
        const page = mockPage(view, { timedOut: true });
        await expect(command.func(page, { bvid, from: '0', to: '10' })).rejects.toBeInstanceOf(TimeoutError);
        expect(page.evaluate.mock.calls[1][0]).toContain('AbortSignal.timeout');
    });

    it('throws EmptyResultError when no danmaku match the requested range', async () => {
        const page = mockPage(view, { base64: '' });
        await expect(command.func(page, { bvid, from: '0', to: '10' })).rejects.toBeInstanceOf(EmptyResultError);
    });

    it('loops across multiple segments in order and stops as soon as --limit is reached', async () => {
        const seg1 = encodeSegment([
            { id: 1, progress: 250_000, mode: 1, color: 0xffffff, content: 'before-range', ctime: 1700000000 },
            { id: 2, progress: 350_000, mode: 1, color: 0xff0000, content: 'seg1-second', ctime: 1700000002 },
            { id: 3, progress: 310_000, mode: 1, color: 0x00ff00, content: 'seg1-first', ctime: 1700000001 },
        ]);
        const seg2 = encodeSegment([
            { id: 4, progress: 400_000, mode: 4, color: 0x0000ff, content: 'seg2-first', ctime: 1700000003 },
            { id: 5, progress: 450_000, mode: 5, color: 0x123456, content: 'seg2-second', ctime: 1700000004 },
        ]);
        const page = mockPage(view, { base64: seg1 }, { base64: seg2 });
        const rows = await command.func(page, { bvid, from: '300', to: '800', limit: 3 });
        expect(rows).toEqual([
            { time: 310, content: 'seg1-first', mode: 1, color: '#00ff00', sent_at: '2023-11-14T22:13:21.000Z', id: '3' },
            { time: 350, content: 'seg1-second', mode: 1, color: '#ff0000', sent_at: '2023-11-14T22:13:22.000Z', id: '2' },
            { time: 400, content: 'seg2-first', mode: 4, color: '#0000ff', sent_at: '2023-11-14T22:13:23.000Z', id: '4' },
        ]);
        // Only view + segment 1 + segment 2 (segment 3 must not be fetched once limit is satisfied)
        expect(page.evaluate).toHaveBeenCalledTimes(3);
        expect(page.evaluate.mock.calls[1][0]).toContain('segment_index=1');
        expect(page.evaluate.mock.calls[2][0]).toContain('segment_index=2');
    });

    it('emits null for invalid or out-of-range ctime instead of throwing RangeError', async () => {
        const seg = encodeSegment([
            { id: 10, progress: 5_000, mode: 1, color: 0xffffff, content: 'overflow-ctime', ctime: 9000000000000000n },
            { id: 11, progress: 6_000, mode: 1, color: 0xffffff, content: 'zero-ctime', ctime: 0 },
            { id: 12, progress: 7_000, mode: 1, color: 0xffffff, content: 'valid-ctime', ctime: 1700000000 },
        ]);
        const page = mockPage(view, { base64: seg });
        const rows = await command.func(page, { bvid, from: '0', to: '10' });
        expect(rows.map((r) => ({ content: r.content, sent_at: r.sent_at }))).toEqual([
            { content: 'overflow-ctime', sent_at: null },
            { content: 'zero-ctime', sent_at: null },
            { content: 'valid-ctime', sent_at: '2023-11-14T22:13:20.000Z' },
        ]);
    });

    it('wraps malformed protobuf varint errors in CommandExecutionError with a real user-facing hint', async () => {
        // 11-byte varint that trips the shift >= 70n check
        const badVarint = Buffer.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]).toString('base64');
        const page = mockPage(view, { base64: badVarint });
        const err = await command.func(page, { bvid, from: '0', to: '10' }).catch((e) => e);
        expect(err).toBeInstanceOf(CommandExecutionError);
        expect(err.message).toContain('varint too long');
        expect(err.hint).toBeTruthy();
        expect(err.hint).not.toContain('Error:');
    });
});
