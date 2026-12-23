import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  browserFetch: vi.fn(),
  getUploadAuthV5Credentials: vi.fn(),
  applyVideoUploadInner: vi.fn(),
  commitVideoUploadInner: vi.fn(),
  tosUpload: vi.fn(),
  pollTranscode: vi.fn(),
  imagexUpload: vi.fn(),
  applyImageUpload: vi.fn(),
  commitImageUpload: vi.fn(),
}));

vi.mock('./_shared/browser-fetch.js', () => ({ browserFetch: mocks.browserFetch }));
vi.mock('./_shared/vod-upload.js', () => ({
  getUploadAuthV5Credentials: mocks.getUploadAuthV5Credentials,
  applyVideoUploadInner: mocks.applyVideoUploadInner,
  commitVideoUploadInner: mocks.commitVideoUploadInner,
}));
vi.mock('./_shared/tos-upload.js', () => ({ tosUpload: mocks.tosUpload }));
vi.mock('./_shared/transcode.js', () => ({ pollTranscode: mocks.pollTranscode }));
vi.mock('./_shared/imagex-upload.js', () => ({
  imagexUpload: mocks.imagexUpload,
  applyImageUpload: mocks.applyImageUpload,
  commitImageUpload: mocks.commitImageUpload,
}));

describe('douyin publish upload identifier handling', () => {
  let tmpDir;
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'douyin-publish-'));
    vi.resetModules();
    vi.clearAllMocks();
    mocks.getUploadAuthV5Credentials.mockResolvedValue({ access_key_id: 'ak', secret_access_key: 'sk', session_token: 'token' });
    mocks.applyVideoUploadInner.mockResolvedValue({ video_id: 'apply-video-id', tos_upload_url: 'https://tos.example.com/bucket/key', auth: 'auth', session_key: 'session-key' });
    mocks.commitVideoUploadInner.mockResolvedValue({ video_id: 'canonical-video-id', poster_uri: 'poster-uri' });
    mocks.tosUpload.mockResolvedValue('object-key-returned-by-complete');
    mocks.pollTranscode.mockResolvedValue({ width: 720, height: 1280, poster_uri: 'poster-uri' });
    mocks.browserFetch.mockImplementation(async (_page, method, url) => {
      if (method === 'POST' && String(url).includes('/aweme/create_v2/')) return { aweme_id: '1900000000000000001' };
      return { status_code: 0 };
    });
  });

  it('uses CommitUploadInner Vid for create_v2, not the completed TOS object key', async () => {
    const video = path.join(tmpDir, 'video.mp4');
    fs.writeFileSync(video, Buffer.from('fake-video'));

    const { getRegistry } = await import('@jackwener/opencli/registry');
    getRegistry().delete('douyin/publish');
    await import('./publish.js');
    const cmd = getRegistry().get('douyin/publish');
    if (!cmd) throw new Error('douyin publish command not registered');

    await cmd.func({}, {
      video,
      title: 'OpenCLI自测',
      schedule: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
      caption: '',
      visibility: 'private',
      no_safety_check: true,
    });

    expect(mocks.commitVideoUploadInner).toHaveBeenCalledWith(
      { video_id: 'apply-video-id', tos_upload_url: 'https://tos.example.com/bucket/key', auth: 'auth', session_key: 'session-key' },
      { access_key_id: 'ak', secret_access_key: 'sk', session_token: 'token' },
    );
    expect(mocks.pollTranscode).not.toHaveBeenCalled();
    const createCall = mocks.browserFetch.mock.calls.find((call) => String(call[2]).includes('/aweme/create_v2/'));
    expect(createCall?.[3]?.body.item.common.video_id).toBe('canonical-video-id');
    expect(createCall?.[3]?.body.item.common.video_id).not.toBe('object-key-returned-by-complete');
    expect(createCall?.[3]?.body.item.common.text).toBe('OpenCLI自测');
  });

  it('keeps title-prefixed publish text and hashtag offsets aligned for create_v2', async () => {
    const video = path.join(tmpDir, 'video.mp4');
    fs.writeFileSync(video, Buffer.from('fake-video'));

    const { getRegistry } = await import('@jackwener/opencli/registry');
    getRegistry().delete('douyin/publish');
    await import('./publish.js');
    const cmd = getRegistry().get('douyin/publish');
    if (!cmd) throw new Error('douyin publish command not registered');

    await cmd.func({}, {
      video,
      title: 'OpenCLI标题',
      schedule: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
      caption: '正文 #话题',
      visibility: 'private',
      no_safety_check: true,
    });

    const createCall = mocks.browserFetch.mock.calls.find((call) => String(call[2]).includes('/aweme/create_v2/'));
    const common = createCall?.[3]?.body.item.common;
    expect(common.text).toBe('OpenCLI标题 正文 #话题');
    expect(common.caption).toBe('正文 #话题');
    expect(common.item_title).toBe('OpenCLI标题');
    const textExtra = JSON.parse(common.text_extra);
    expect(textExtra).toEqual([
      expect.objectContaining({
        hashtag_name: '话题',
        start: 'OpenCLI标题 正文 '.length,
        end: 'OpenCLI标题 正文 #话题'.length,
      }),
    ]);
  });

  it('retries a typed empty pre-check before accepting a positive poll', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const video = path.join(tmpDir, 'video.mp4');
      fs.writeFileSync(video, Buffer.from('fake-video'));
      mocks.browserFetch.mockImplementation(async (_page, method, url) => {
        if (method === 'POST' && String(url).includes('/post_assistant/fast_detect/pre_check')) {
          throw Object.assign(new Error('wording changed'), { code: 'COMMAND_EXEC', details: { reason: 'empty', httpStatus: 200 } });
        }
        if (method === 'POST' && String(url).includes('/post_assistant/fast_detect/poll')) return { status: -1, has_done: true, detect_result: { reason_code: 0 }, detect_list: [] };
        if (method === 'POST' && String(url).includes('/aweme/create_v2/')) return { item_id: '1900000000000000002' };
        return { status_code: 0 };
      });

      const { getRegistry } = await import('@jackwener/opencli/registry');
      getRegistry().delete('douyin/publish');
      await import('./publish.js');
      const cmd = getRegistry().get('douyin/publish');
      if (!cmd) throw new Error('douyin publish command not registered');

      const done = cmd.func({}, {
        video,
        title: 'OpenCLI自测',
        schedule: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
        visibility: 'public',
        caption: 'caption',
        no_safety_check: false,
      });
      await Promise.all([done, vi.runAllTimersAsync()]);

      expect(mocks.browserFetch.mock.calls.filter((call) => String(call[2]).endsWith('/fast_detect/pre_check'))).toHaveLength(3);
      expect(mocks.browserFetch.mock.calls.some((call) => String(call[2]).includes('/aweme/create_v2/'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [{ httpStatus: 200, businessCode: 404 }, 'pre_check'],
    [{ reason: 'parse', httpStatus: 200 }, 'poll'],
    [{ reason: 'http', httpStatus: 403 }, 'pre_check'],
    [{ reason: 'network' }, 'both'],
  ])('stops before creation on failed checks %j in %s regardless of wording', async (details, phase) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const video = path.join(tmpDir, 'video.mp4');
      fs.writeFileSync(video, 'fixture');
      const suffix = `/post_assistant/fast_detect/${phase}`;
      mocks.browserFetch.mockImplementation(async (_page, _method, url) => {
        if (phase === 'both' || url.endsWith(suffix)) throw Object.assign(new Error(`Timeout 404 at ${suffix}`), { code: 'COMMAND_EXEC', details });
        return { status: 0 };
      });
      const { getRegistry } = await import('@jackwener/opencli/registry');
      getRegistry().delete('douyin/publish');
      await import('./publish.js');
      const settled = expect(getRegistry().get('douyin/publish').func({}, {
        video, title: 'fixture', schedule: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
        visibility: 'private', caption: 'fixture',
      })).rejects.toMatchObject({ code: 'COMMAND_EXEC', details: { ...details, phase: phase === 'both' ? 'poll' : phase } });
      await Promise.all([settled, vi.runAllTimersAsync()]);
      if (phase !== 'both') expect(mocks.browserFetch.mock.calls.filter(([, , url]) => url.endsWith(suffix))).toHaveLength(1);
      expect(mocks.browserFetch.mock.calls.some(([, , url]) => url.includes('/aweme/create_v2/'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [{ status: 1, has_done: true, detect_result: { reason_code: 0 } }, null, 'COMMAND_EXEC'],
    [{ status: 0, has_done: true, detect_result: { reason_code: 2 } }, null, 'COMMAND_EXEC'],
    [{ status: 0, has_done: false }, null, 'COMMAND_EXEC'],
    [{ status: 0 }, { failure: 'missing-status' }, 'command_result_unknown'],
    [{ status: 0 }, { failure: 'timeout' }, 'command_result_unknown'],
    [{ status: 0 }, { failure: 'parse' }, 'command_result_unknown'],
    [{ status: 0 }, { detail: 'diagnostic-only' }, 'command_result_unknown'],
    [{ status: 0 }, { aweme_id: '12', item_id: '13' }, 'command_result_unknown'],
    [{ status: 0 }, { item_id: Number.MAX_SAFE_INTEGER + 1 }, 'command_result_unknown'],
    [{ status: 0 }, { item_id: 'not/a/post' }, 'command_result_unknown'],
  ])('never creates on unresolved checks or reports an ambiguous receipt as success (%#)', async (poll, receipt, code) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const video = path.join(tmpDir, 'video.mp4');
      fs.writeFileSync(video, 'fixture');
      let created = 0;
      mocks.browserFetch.mockImplementation(async (_page, _method, url) => {
        if (url.includes('/aweme/create_v2/')) {
          created++;
          if (receipt?.failure) throw Object.assign(new Error('diagnostic-only'), {
            code: 'COMMAND_EXEC', details: receipt.failure === 'missing-status' ? undefined : { reason: receipt.failure },
          });
          return receipt ?? { aweme_id: '1000000000000000001' };
        }
        return url.endsWith('/poll') ? poll : { status_code: 0 };
      });
      const { getRegistry } = await import('@jackwener/opencli/registry');
      getRegistry().delete('douyin/publish');
      await import('./publish.js');
      const result = getRegistry().get('douyin/publish').func({}, {
        video, title: 'fixture', schedule: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
        visibility: 'private', caption: 'fixture',
      });
      await Promise.all([
        expect(result).rejects.toMatchObject({ code, message: expect.not.stringContaining('diagnostic-only') }),
        vi.runAllTimersAsync(),
      ]);
      expect(created).toBe(receipt ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uploads the cover through signed ImageX apply/commit with the upload credentials', async () => {
    const video = path.join(tmpDir, 'video.mp4');
    const cover = path.join(tmpDir, 'cover.jpg');
    fs.writeFileSync(video, Buffer.from('fake-video'));
    fs.writeFileSync(cover, Buffer.from('fake-cover'));
    const imageUpload = { upload_url: 'https://imagex.example.com/cover/key.jpg', store_uri: 'cover/key.jpg', auth: 'store-auth', session_key: 'cover-session' };
    mocks.applyImageUpload.mockResolvedValue(imageUpload);
    mocks.imagexUpload.mockResolvedValue('cover/key.jpg');
    mocks.commitImageUpload.mockResolvedValue({ uri: 'cover/key.jpg', width: 1080, height: 1920 });
    const page = { evaluate: vi.fn() };

    const { getRegistry } = await import('@jackwener/opencli/registry');
    getRegistry().delete('douyin/publish');
    await import('./publish.js');
    const cmd = getRegistry().get('douyin/publish');
    if (!cmd) throw new Error('douyin publish command not registered');

    await cmd.func(page, {
      video,
      cover,
      title: 'OpenCLI自测',
      schedule: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
      caption: '',
      visibility: 'private',
      no_safety_check: true,
    });

    const credentials = { access_key_id: 'ak', secret_access_key: 'sk', session_token: 'token' };
    expect(mocks.applyImageUpload).toHaveBeenCalledWith(credentials, { fileExtension: '.jpg' });
    expect(mocks.imagexUpload).toHaveBeenCalledWith(cover, imageUpload);
    expect(mocks.commitImageUpload).toHaveBeenCalledWith(credentials, 'cover-session');
    expect(page.evaluate).not.toHaveBeenCalled();
    const createCall = mocks.browserFetch.mock.calls.find((call) => String(call[2]).includes('/aweme/create_v2/'));
    expect(createCall?.[3]?.body.item.cover).toMatchObject({ poster: 'cover/key.jpg', custom_cover_image_width: 1080, custom_cover_image_height: 1920 });
  });

  it('stops before create_v2 when the cover ImageX apply fails', async () => {
    const video = path.join(tmpDir, 'video.mp4');
    const cover = path.join(tmpDir, 'cover.jpg');
    fs.writeFileSync(video, Buffer.from('fake-video'));
    fs.writeFileSync(cover, Buffer.from('fake-cover'));
    const { CommandExecutionError } = await import('@jackwener/opencli/errors');
    mocks.applyImageUpload.mockRejectedValue(new CommandExecutionError('ImageX ApplyImageUpload response is missing upload fields: StoreUri, UploadHost'));
    const page = { evaluate: vi.fn() };

    const { getRegistry } = await import('@jackwener/opencli/registry');
    getRegistry().delete('douyin/publish');
    await import('./publish.js');
    const cmd = getRegistry().get('douyin/publish');
    if (!cmd) throw new Error('douyin publish command not registered');

    await expect(cmd.func(page, {
      video,
      cover,
      title: 'OpenCLI自测',
      schedule: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
      caption: '',
      visibility: 'private',
      no_safety_check: true,
    })).rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('missing upload fields') });
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(mocks.imagexUpload).not.toHaveBeenCalled();
    expect(mocks.browserFetch.mock.calls.some((call) => String(call[2]).includes('/aweme/create_v2/'))).toBe(false);
  });
});
