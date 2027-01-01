// Inspect only bounded MP4 box metadata for stream groups whose codec label
// is not recognized. Do not read mdat samples or codec configuration payloads.
async function inspectVideoEntry(size, read) {
    let requests = 0;
    async function field(at, length, end) {
        if (at < 0 || at + length > end || end > size || ++requests > 96) {
            throw new Error('invalid MP4 bounds or metadata request budget exceeded');
        }
        const data = await read(at, length);
        if (!Buffer.isBuffer(data) || data.length !== length) throw new Error('inexact MP4 metadata range');
        return data;
    }
    async function boxes(at, end, allowed) {
        const result = [];
        while (at < end) {
            const raw = await field(at, 8, end);
            const type = raw.toString('latin1', 4);
            let length = raw.readUInt32BE();
            let start = at + 8;
            if (length === 1) {
                length = Number((await field(start, 8, end)).readBigUInt64BE());
                start += 8;
            }
            if (length === 0 && type === 'mdat') length = end - at;
            if (!Number.isSafeInteger(length) || length < start - at || length > end - at) {
                throw new Error('invalid MP4 box size');
            }
            if (['encv', 'sinf', 'schm', 'schi', 'pssh', 'tenc', 'senc', 'saiz', 'saio', 'resv'].includes(type)) {
                throw new Error('MP4 protection indicator');
            }
            // An unfamiliar container layout is not enough to identify a codec.
            if (!allowed.split(' ').includes(type)) throw new Error('unsupported MP4 box or codec');
            result.push({ type, start, end: at + length });
            at += length;
        }
        return result;
    }
    function one(list, type) {
        const found = list.filter(b => b.type === type);
        if (found.length !== 1) throw new Error('missing or duplicate MP4 ' + type);
        return found[0];
    }
    const children = (b, allowed) => boxes(b.start, b.end, allowed);
    if (!Number.isSafeInteger(size) || size < 8) throw new Error('invalid MP4 size');
    const top = await boxes(0, size, 'ftyp moov mdat free skip wide');
    one(top, 'ftyp');
    const movie = await children(one(top, 'moov'), 'mvhd trak udta meta free');
    const entries = [];
    for (const track of movie.filter(b => b.type === 'trak')) {
        const parts = await children(track, 'tkhd edts mdia tref udta meta free');
        const mdia = await children(one(parts, 'mdia'), 'mdhd hdlr minf elng free');
        const h = one(mdia, 'hdlr');
        if ((await field(h.start + 8, 4, h.end)).toString('latin1') !== 'vide') continue;
        const minf = await children(one(mdia, 'minf'), 'vmhd dinf stbl hdlr free');
        const stbl = await children(one(minf, 'stbl'), 'stsd stts ctts stss stsc stsz stz2 stco co64 sdtp free');
        const desc = one(stbl, 'stsd');
        const info = await field(desc.start, 8, desc.end);
        if (info.readUInt32BE() || info.readUInt32BE(4) !== 1) throw new Error('unsupported MP4 sample description');
        const descriptions = await boxes(desc.start + 8, desc.end, 'avc1 avc3 hvc1 hev1 av01');
        if (descriptions.length !== 1) throw new Error('MP4 sample entry count mismatch');
        const entry = descriptions[0];
        const config = { avc1: 'avcC', avc3: 'avcC', hvc1: 'hvcC', hev1: 'hvcC', av01: 'av1C' }[entry.type];
        const nested = await boxes(entry.start + 78, entry.end, config + ' colr pasp clap btrt fiel gama free mdcv clli');
        const box = one(nested, config);
        if (box.start === box.end) throw new Error('empty MP4 codec configuration');
        entries.push(entry.type);
    }
    if (entries.length !== 1) throw new Error('ambiguous MP4 video tracks');
    return entries[0];
}

export async function probeVideoEntry(url, size) {
    const signal = AbortSignal.timeout(15000);
    let etag;
    try {
        const entry = await inspectVideoEntry(size, async (at, n) => {
            const range = 'bytes ' + at + '-' + (at + n - 1) + '/' + size;
            const response = await fetch(url, {
                signal, redirect: 'error', credentials: 'omit',
                headers: { Range: 'bytes=' + at + '-' + (at + n - 1), 'Accept-Encoding': 'identity' },
            });
            const headers = response.headers;
            if (response.status !== 206 || headers.get('content-range') !== range
                || Number(headers.get('content-length')) !== n || headers.has('transfer-encoding')
                || (headers.has('content-encoding') && headers.get('content-encoding') !== 'identity')
                || (etag && headers.get('etag') !== etag)) {
                await response.body?.cancel();
                throw new Error('inexact MP4 metadata range (HTTP ' + response.status + ')');
            }
            etag = headers.get('etag');
            return Buffer.from(await response.arrayBuffer());
        });
        return { status: 'identified', entry };
    } catch (error) {
        // Report the original failing step, including transport status where known.
        const detail = error instanceof Error ? error.message : String(error);
        const cause = error?.cause?.code;
        return { status: 'stopped', reason: detail + (cause ? ' (' + cause + ')' : '') };
    }
}
