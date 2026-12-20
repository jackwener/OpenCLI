import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import { apiPost, getWatchLaterVideos, parseBvidOrVideoUrl, requireOkPayload } from './utils.js';

cli({
    site: 'bilibili',
    name: 'watch-later-add',
    access: 'write',
    description: 'Save a video to your Bilibili Watch Later queue (稍后再看)',
    domain: 'www.bilibili.com',
    strategy: Strategy.COOKIE,
    args: [{ name: 'video', required: true, positional: true, help: 'BVID or Bilibili video URL' }],
    columns: ['bvid', 'status'],
    func: async (page, kwargs = {}) => {
        const bvid = parseBvidOrVideoUrl(kwargs?.video);
        if (!page) {
            throw new CommandExecutionError(
                'Browser session required for bilibili watch-later-add',
                'Connect the Browser Bridge extension and retry.',
            );
        }
        const containsVideo = (videos) => videos.some(item => item && typeof item === 'object' && item.bvid === bvid);
        if (containsVideo(await getWatchLaterVideos(page))) {
            return [{ bvid, status: 'already-saved' }];
        }
        const payload = await apiPost(page, '/x/v2/history/toview/add', { params: { bvid } });
        requireOkPayload(payload, 'watch later add');
        if (!containsVideo(await getWatchLaterVideos(page))) {
            throw new CommandExecutionError(
                `Bilibili accepted the request but the queue did not contain ${bvid} on readback`,
                'Check your Bilibili Watch Later queue and retry if needed.',
            );
        }
        return [{ bvid, status: 'added' }];
    },
});
