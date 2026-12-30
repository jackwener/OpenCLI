import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import type { IPage } from '../../types.js';

const { mockHttpDownload, mockYtdlpDownload } = vi.hoisted(() => ({
  mockHttpDownload: vi.fn(),
  mockYtdlpDownload: vi.fn(),
}));

vi.mock('../../download/index.js', async () => {
  const actual = await vi.importActual<typeof import('../../download/index.js')>('../../download/index.js');
  return {
    ...actual,
    httpDownload: mockHttpDownload,
    ytdlpDownload: mockYtdlpDownload,
  };
});

import { stepDownload } from './download.js';

function createMockPage(getCookies: IPage['getCookies']): IPage {
  return {
    goto: vi.fn(),
    evaluate: vi.fn().mockResolvedValue(null),
    fetchJson: vi.fn().mockResolvedValue(null),
    getCookies,
    snapshot: vi.fn().mockResolvedValue(''),
    click: vi.fn(),
    typeText: vi.fn(),
    fillText: vi.fn(),
    pressKey: vi.fn(),
    scrollTo: vi.fn(),
    getFormState: vi.fn().mockResolvedValue({}),
    wait: vi.fn(),
    sleep: vi.fn().mockResolvedValue(undefined),
    tabs: vi.fn().mockResolvedValue([]),
    selectTab: vi.fn(),
    networkRequests: vi.fn().mockResolvedValue([]),
    consoleMessages: vi.fn().mockResolvedValue([]),
    scroll: vi.fn(),
    autoScroll: vi.fn(),
    installInterceptor: vi.fn(),
    getInterceptedRequests: vi.fn().mockResolvedValue([]),
    screenshot: vi.fn().mockResolvedValue(''),
    waitForCapture: vi.fn().mockResolvedValue(undefined),
  };
}

describe('stepDownload', () => {
  beforeEach(() => {
    mockHttpDownload.mockReset();
    mockHttpDownload.mockResolvedValue({ success: true, size: 2 });
    mockYtdlpDownload.mockReset();
    mockYtdlpDownload.mockResolvedValue({ success: true, size: 2 });
  });

  it('saves a document using the URL pathname as its templated filename', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-url-filename-'));
    try {
      const result = await stepDownload(null, {
        url: '${{ item.url }}',
        dir,
        filename: '${{ item.url | basename }}',
        type: 'document',
        content: '${{ item.content }}',
        progress: false,
      }, [{ url: 'https://example.com/report.md?next=/wrong.json#preview', content: '# Report' }], {});

      expect(result).toEqual([
        expect.objectContaining({ _download: expect.objectContaining({ status: 'success', path: path.join(dir, 'report.md') }) }),
      ]);
      expect(fs.readdirSync(dir)).toEqual(['report.md']);
      expect(fs.readFileSync(path.join(dir, 'report.md'), 'utf8')).toBe('# Report');
      expect(mockHttpDownload).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('looks up structured cookies by URL for direct and yt-dlp downloads', async ({ onTestFinished }) => {
    const getCookies = vi.fn(async ({ url }: { url?: string } = {}) => {
      const { hostname, pathname } = new URL(url!);
      return [{ name: 'id', value: pathname, domain: hostname, path: pathname }];
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-cookie-scope-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const urls = [
      'https://a.example/one.jpg', 'https://a.example/two.jpg',
      'https://www.youtube.com/watch?v=one', 'https://www.bilibili.com/video/BV1xx411c7mD',
    ];
    await stepDownload(createMockPage(getCookies), {
      url: '${{ item.url }}', dir, filename: '${{ index }}.bin', progress: false, concurrency: 1,
    }, urls.map(url => ({ url })), {});
    expect(getCookies.mock.calls).toEqual(urls.map(url => [{ url }]));
    const calls = [...mockHttpDownload.mock.calls, ...mockYtdlpDownload.mock.calls];
    expect(calls.map(([url]) => url)).toEqual(urls);
    for (const [url, , options] of calls) {
      const { hostname, pathname } = new URL(url);
      expect(options.browserCookies).toEqual([{ name: 'id', value: pathname, domain: hostname, path: pathname }]);
      expect(options.cookies).toBeUndefined();
    }
  });

  it('does not let different URLs with the same name overwrite each other', async ({ onTestFinished }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-download-same-name-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    mockHttpDownload.mockImplementation(async (url: string, destPath: string) => {
      fs.writeFileSync(destPath, url);
      return { success: true, size: url.length };
    });
    const urls = ['a', 'b', 'c', 'd', 'a'].map(id => `https://cdn.example/${id}/original.jpg`);
    const run = () => stepDownload(null, { url: '${{ item.url }}', dir, progress: false }, urls.map(url => ({ url })), {});

    const first = await run() as { url: string; _download: { path: string } }[];
    for (const { url, _download } of first) expect(fs.readFileSync(_download.path, 'utf8')).toBe(url);
    expect(fs.readdirSync(dir).sort()).toEqual(['original.jpg', 'original_2.jpg', 'original_3.jpg', 'original_4.jpg']);

    // A repeated run finds the same files.
    mockHttpDownload.mockClear();
    const second = await run() as typeof first;
    expect(second.map(row => row._download.path)).toEqual(first.map(row => row._download.path));
    expect(mockHttpDownload).not.toHaveBeenCalled();
  });

  it('falls back to a URL-derived name when a filename template sanitizes to empty', async ({ onTestFinished }) => {
    const page = createMockPage(vi.fn().mockResolvedValue([]));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-download-empty-name-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));

    await stepDownload(
      page,
      {
        url: '${{ item.url }}',
        dir,
        filename: '${{ item.name }}',
        progress: false,
        concurrency: 1,
      },
      [{ url: 'https://a.example/file-1.txt', name: '???' }],
      {},
    );

    // `path.join(dir, '')` is `dir`, so the empty name must not reach the writer.
    expect(mockHttpDownload).toHaveBeenCalledWith(
      'https://a.example/file-1.txt',
      path.join(dir, 'file-1.txt'),
      expect.objectContaining({}),
    );
  });

  it('keeps downloading the rest of a batch when one item has an unparseable URL', async () => {
    mockHttpDownload.mockImplementation(async (url: string) => (
      url.startsWith('http')
        ? { success: true, size: 2 }
        : { success: false, size: 0, error: 'Failed to parse URL' }
    ));

    const results = await stepDownload(
      null,
      {
        url: '${{ item.url }}',
        dir: path.join(os.tmpdir(), 'opencli-download-test'),
        filename: '${{ index }}.jpg',
        progress: false,
        concurrency: 1,
        skip_existing: false,
      },
      [
        { url: '/media/photo.jpg' },
        { url: 'https://a.example/photo.jpg' },
      ],
      {},
    );

    expect(mockHttpDownload).toHaveBeenCalledTimes(2);
    expect(results).toMatchObject([
      { _download: { status: 'failed' } },
      { _download: { status: 'success' } },
    ]);
  });
});
