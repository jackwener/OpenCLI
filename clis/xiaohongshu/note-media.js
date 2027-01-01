import { CommandExecutionError } from '@jackwener/opencli/errors';

// Runs both in the page during selection and in Node before a download.
// Do not trust page-provided schemes, credentials, ports or substring matches.
export function mediaUrl(raw) {
    if (typeof raw !== 'string' || !URL.canParse(raw)) return '';
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return '';
    return /(^|\.)(xhscdn|xiaohongshu|rednote)\.com$/i.test(url.hostname) ? url.href : '';
}

export function validatedNoteMedia(entries, displayName) {
    return entries.map(item => {
        const url = mediaUrl(item?.url);
        if (!url || !['image', 'video'].includes(item.type)) {
            throw new CommandExecutionError(`${displayName} returned an unsupported media source.`);
        }
        return { type: item.type, url };
    });
}

// Self-contained page function. The note and download commands use the same
// active note, carousel order and single video rendition in one evaluation.
function extractNoteMedia(noteId, root, trusted) {
    const state = window.__INITIAL_STATE__?.note;
    const detail = state?.noteDetailMap?.[noteId] || state?.note?.[noteId];
    const note = detail?.note || detail || (state?.note?.noteId === noteId ? state.note : null);
    const images = new Set();
    const list = Array.isArray(note?.imageList) ? note.imageList : [];
    for (const image of list) {
        const info = Array.isArray(image?.infoList) ? image.infoList : [];
        const url = [image?.urlDefault, image?.urlPre, image?.url,
            info.find(item => item?.imageScene === 'WB_DFT')?.url, info[0]?.url].map(trusted).find(Boolean);
        if (url) images.add(url.replace(/\/imageView\d+\/\d+\/w\/\d+\/([^?]+)(?:\?.*)?$/, '/$1'));
    }
    if (!images.size && root) {
        const slides = root.querySelectorAll('.swiper-slide img, .carousel-image img, .note-slider img, .note-image img, .image-wrapper img, .media-container img');
        for (const img of slides) {
            const url = trusted(img.currentSrc) || trusted(img.src) || trusted(img.dataset.src);
            if (url) images.add(url);
        }
    }

    const video = note?.video;
    const streams = video?.media?.stream;
    const candidates = [];
    const codecs = ['h264', 'h265', 'h266', 'av1'];
    const protectedMedia = value => !!(value?.drmType || value?.drm || value?.isEncrypted || value?.encrypt || value?.encryptionType);
    const protectedNote = protectedMedia(video) || protectedMedia(video?.media) || protectedMedia(video?.media?.video);
    let hasProtectedStream = protectedNote;
    let hasVideo = note?.type === 'video' || !!video?.url || protectedNote;
    for (const [codec, variants] of Object.entries(streams ?? {})) {
        const bucketRank = codecs.indexOf(codec);
        if (!Array.isArray(variants)) continue;
        for (const item of variants) {
            if (item?.masterUrl) hasVideo = true;
            if (protectedNote || protectedMedia(item)) {
                hasProtectedStream = true;
                continue;
            }
            const url = trusted(item?.masterUrl);
            if (!url) continue;
            // Preserve legacy codec buckets. New groups must advertise MP4;
            // an opaque codec label ranks last on equal quality.
            if (bucketRank < 0 && String(item.format).toLowerCase() !== 'mp4') continue;
            const codecRank = codecs.indexOf(String(item.videoCodec).toLowerCase());
            const rank = bucketRank >= 0 ? bucketRank : codecRank >= 0 ? codecRank : codecs.length;
            const [w, h, bitrate] = [item.width, item.height, item.videoBitrate]
                .map(value => Number.isFinite(+value) && +value > 0 ? +value : 0);
            const candidate = { url, rank, pixels: w * h, singleEdge: w && h ? 0 : w || h, bitrate };
            candidates.push(candidate);
        }
    }
    candidates.sort((a, b) => b.pixels - a.pixels || b.singleEdge - a.singleEdge
        || a.rank - b.rank || b.bitrate - a.bitrate);
    const player = root?.querySelector('video');
    let url = candidates[0]?.url;
    if (!url && !hasProtectedStream) {
        url = trusted(video?.url);
        const key = video?.originVideoKey || video?.consumer?.originVideoKey;
        if (!url && typeof key === 'string') {
            url = trusted(key) || (/^[\w./-]+$/.test(key) ? trusted('https://sns-video-bd.xhscdn.com/' + key) : '');
        }
        if (!url && player) {
            url = trusted(player.currentSrc) || trusted(player.src) || trusted(player.querySelector('source')?.src);
        }
    }
    const media = url ? [{ type: 'video', url }] : [];
    for (const url of images) media.push({ type: 'image', url });
    return { media, hasVideo: hasVideo || !!player || !!url };
}

export const NOTE_MEDIA_JS = `((id, root) => (${extractNoteMedia})(id, root, ${mediaUrl}))`;
