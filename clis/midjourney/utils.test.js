import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  cancelMidjourneyJob,
  clearImagePrompts,
  clickVisibleControl,
  closeImagePanel,
  creditsToFastMinutes,
  downloadOriginals,
  downloadRawVideo,
  downloadRenderedVideo,
  normalizePositiveInt,
  originalImageUrl,
  parseImageIndices,
  parseJobId,
  parseReferenceArgument,
  promptCore,
  promptFromFullCommand,
  promptKeySignature,
  jobStatusRow,
  selectSiteSetting,
  SLOT_HEADINGS,
  waitForCompletedJob,
  waitForDerivedJob,
  waitForSubmittedJobsAfter,
  submittedJobIdsFromCaptures,
  uploadedStorageUrlsFromCaptures,
  verifyPromptAttachments,
  verifyDropSettled,
  verifyReferenceTarget,
  verifySubmittedReferences,
} from './utils.js';

const JOB = 'd5664250-5f1f-4cd0-9637-2ce0153dd30a';
const tempDirs = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.getComputedStyle;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

it('parseJobId accepts UUIDs and canonical URLs', () => {
  expect(parseJobId(JOB.toUpperCase())).toBe(JOB);
  expect(parseJobId(`https://www.midjourney.com/jobs/${JOB}`)).toBe(JOB);
  expect(() => parseJobId('not-a-job')).toThrow();
});

it('parseImageIndices handles all and validates bounds', () => {
  expect(parseImageIndices('all', 4)).toEqual([0, 1, 2, 3]);
  expect(parseImageIndices('2', 4)).toEqual([1]);
  expect(parseImageIndices('4', 4)).toEqual([3]);
  expect(() => parseImageIndices('0', 4)).toThrow();
  expect(() => parseImageIndices('5', 4)).toThrow();
});

it('normalizers preserve command contracts', () => {
  expect(normalizePositiveInt(undefined, 10, 100, '--limit')).toBe(10);
  expect(() => normalizePositiveInt(101, 10, 100, '--limit')).toThrow();
  expect(promptFromFullCommand('/imagine prompt:  blue circle   --ar 1:1')).toBe('blue circle --ar 1:1');
  expect(promptCore('blue circle --no text --ar 1:1 --v 8.2')).toBe('blue circle');
  expect(promptKeySignature('blue circle --v 8.2 --sd --fast --raw'))
    .toBe(promptKeySignature('blue circle --raw --fast --sd --v 8.2'));
  expect(promptCore('https://s.mj.run/ref blue circle --v 7.0')).toBe('blue circle');
  expect(promptKeySignature('blue circle --v 7')).toBe(promptKeySignature('blue circle --v 7.0 --oref https://s.mj.run/ref'));
});

it('credit and CDN helpers match observed Midjourney contracts', () => {
  expect(creditsToFastMinutes(12_000_000)).toBe(200);
  expect(originalImageUrl(JOB, 3)).toBe(`https://cdn.midjourney.com/${JOB}/0_3.png`);
});

it('reference parsing converts job URLs and preserves style codes', () => {
  expect(parseReferenceArgument(`https://www.midjourney.com/jobs/${JOB}?index=2`, '--image-ref'))
    .toEqual([{ kind: 'url', value: `https://cdn.midjourney.com/${JOB}/0_2.png`, source: `https://www.midjourney.com/jobs/${JOB}?index=2` }]);
  expect(parseReferenceArgument('["12345","https://example.com/a.png"]', '--style-ref', { allowStyleCode: true })).toEqual([
    { kind: 'styleCode', value: '12345' },
    { kind: 'url', value: 'https://example.com/a.png' },
  ]);
  expect(() => parseReferenceArgument('["a","b"]', '--omni-ref', { multiple: false })).toThrow();
});

it('job normalization preserves missing fields as null', () => {
  const row = jobStatusRow({
    id: JOB,
    current_status: 'completed',
    full_command: 'blue circle --v 8.2 --sd',
    enqueue_time: '2026-07-29 14:32:34.372731+00:00',
  });
  expect(row.status).toBe('completed');
  expect(row.model).toBe('v8.2');
  expect(row.resolution).toBe('sd');
  expect(row.width).toBeNull();
  expect(row.progressPct).toBeNull();
  expect(row.completedAt).toBeNull();
  expect(jobStatusRow({ id: JOB, current_status: 'error' }).status).toBe('failed');
  expect(jobStatusRow({ id: JOB, full_command: 'blue --v 7.0' }).model).toBe('v7');
  expect(jobStatusRow({ id: JOB, full_command: 'blue --niji 6.0' }).model).toBe('niji6');
});

function fakePage({ history = [], statuses = [] } = {}) {
  return {
    async fetchJson(endpoint) {
      if (endpoint.startsWith('/api/imagine?')) return { data: history };
      if (endpoint === '/api/job-status') return statuses;
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    },
    async wait() {},
  };
}

it('submission correlation returns exactly the new prompt matches in enqueue order', async () => {
  const first = '11111111-1111-1111-1111-111111111111';
  const second = '22222222-2222-2222-2222-222222222222';
  const submittedAt = Date.parse('2026-07-30T00:00:00Z');
  const page = fakePage({ history: [
    { id: second, full_command: '/imagine prompt: unique test --fast --v 8.2 --sd', enqueue_time: '2026-07-30T00:00:02Z' },
    { id: first, full_command: 'unique test --v 8.2 --sd --fast', enqueue_time: '2026-07-30T00:00:01Z' },
  ] });
  expect(await waitForSubmittedJobsAfter(
    page, 'user', 'unique test --v 8.2 --sd --fast', new Set(), 1, submittedAt, 2,
  )).toEqual([first, second]);
});

it('submission correlation requests enough history rows for the largest repeat batch', async () => {
  const submittedAt = Date.parse('2026-07-30T00:00:00Z');
  const history = Array.from({ length: 40 }, (_, index) => ({
    id: `${String(index).padStart(8, '0')}-1111-1111-1111-${String(index).padStart(12, '0')}`,
    full_command: 'repeat test --v 8.2 --sd --fast --repeat 40',
    enqueue_time: new Date(submittedAt + index * 1000).toISOString(),
  }));
  const requestedSizes = [];
  const page = {
    async fetchJson(endpoint) {
      const size = Number(new URL(endpoint, 'https://www.midjourney.com').searchParams.get('page_size'));
      requestedSizes.push(size);
      return { data: history.slice(0, size) };
    },
    async wait() {},
  };
  const ids = await waitForSubmittedJobsAfter(
    page,
    'user',
    'repeat test --v 8.2 --sd --fast --repeat 40',
    new Set(),
    1,
    submittedAt,
    40,
  );
  expect(ids).toHaveLength(40);
  expect(requestedSizes).toEqual([40]);
});

it('submission correlation tolerates UI-only local reference weights omitted from history', async () => {
  const jobId = '77777777-7777-7777-7777-777777777777';
  const submittedAt = Date.parse('2026-07-30T00:00:00Z');
  const page = fakePage({ history: [{
    id: jobId,
    full_command: 'local reference test --fast --sd --v 8.2',
    enqueue_time: '2026-07-30T00:00:01Z',
  }] });
  expect(await waitForSubmittedJobsAfter(
    page,
    'user',
    'local reference test --fast --sd --v 8.2 --iw 1.2',
    new Set(),
    1,
    submittedAt,
    1,
  )).toEqual([jobId]);
});

it('submission correlation polls once and preserves ambiguity when its deadline is already reached', async () => {
  const submittedAt = Date.parse('2026-07-30T00:00:00Z');
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now++);
  const basePage = fakePage({ history: [
    { id: '33333333-3333-3333-3333-333333333333', full_command: 'duplicate prompt --v 8.2', enqueue_time: '2026-07-30T00:00:01Z' },
    { id: '44444444-4444-4444-4444-444444444444', full_command: 'duplicate prompt --v 8.2', enqueue_time: '2026-07-30T00:00:02Z' },
  ] });
  const page = {
    fetchJson: vi.fn(basePage.fetchJson),
    wait: vi.fn(),
  };
  await expect(waitForSubmittedJobsAfter(
    page, 'user', 'duplicate prompt --v 8.2', new Set(), 0.001, submittedAt, 1,
  )).rejects.toThrow(/ambiguous/);
  expect(page.fetchJson).toHaveBeenCalledTimes(1);
  expect(page.wait).not.toHaveBeenCalled();
});

it('submit response correlation uses exact returned job ids and rejects ambiguity', () => {
  const first = '88888888-8888-8888-8888-888888888888';
  const second = '99999999-9999-9999-9999-999999999999';
  expect(submittedJobIdsFromCaptures([{ success: [{ job_id: first }], failure: [] }], 1)).toEqual([first]);
  expect(
    () => submittedJobIdsFromCaptures([{ success: [{ job_id: first }, { job_id: second }] }], 1),
  ).toThrow(/ambiguous/);
  expect(
    () => submittedJobIdsFromCaptures([{ success: [], failure: [{ message: 'blocked' }] }], 1),
  ).toThrow(/blocked/);
});

it('storage upload correlation converts exact response paths to visible thumbnail URLs', () => {
  expect(uploadedStorageUrlsFromCaptures([
    {
      shortUrl: 'https://s.mj.run/example',
      bucketPathname: `${JOB}/38cbdeb79dbb812e60a8b65a5a03dc18434dc68905cef8f5179ea2430e63ae2c.png`,
    },
    { bucketPathname: '../unsafe.png' },
  ])).toEqual([
    `https://cdn.midjourney.com/u/${JOB}/38cbdeb79dbb812e60a8b65a5a03dc18434dc68905cef8f5179ea2430e63ae2c_384_N.png`,
  ]);
});

it('derived-job and completion correlation use parent and lifecycle fields', async () => {
  const parent = '55555555-5555-5555-5555-555555555555';
  const child = '66666666-6666-6666-6666-666666666666';
  const submittedAt = Date.parse('2026-07-30T00:00:00Z');
  const page = fakePage({
    history: [{ id: child, parent_id: parent, enqueue_time: '2026-07-30T00:00:01Z' }],
    statuses: [{ id: child, current_status: 'completed' }],
  });
  expect(await waitForDerivedJob(page, 'user', parent, new Set(), 1, submittedAt)).toBe(child);
  expect((await waitForCompletedJob(page, child, 1)).current_status).toBe('completed');
});

it('all job pollers cap the final wait and do not poll again at the deadline', async () => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const timeoutPage = () => {
    const basePage = fakePage();
    return {
      fetchJson: vi.fn(basePage.fetchJson),
      wait: vi.fn(async (seconds) => { now += seconds * 1000; }),
    };
  };
  const cases = [
    (page) => waitForSubmittedJobsAfter(page, 'user', 'missing prompt', new Set(), 0.25, now, 1),
    (page) => waitForDerivedJob(page, 'user', JOB, new Set(), 0.25, now),
    (page) => waitForCompletedJob(page, JOB, 0.25),
  ];
  for (const poll of cases) {
    const page = timeoutPage();
    await expect(poll(page)).rejects.toThrow(/timed out/);
    expect(page.fetchJson).toHaveBeenCalledTimes(1);
    expect(page.wait).toHaveBeenCalledTimes(1);
    expect(page.wait).toHaveBeenCalledWith(0.25);
  }
});

it('polling propagates an aborted wait without making a second request', async () => {
  const abort = Object.assign(new Error('polling aborted'), { name: 'AbortError' });
  const basePage = fakePage();
  const page = {
    fetchJson: vi.fn(basePage.fetchJson),
    wait: vi.fn().mockRejectedValue(abort),
  };

  await expect(waitForSubmittedJobsAfter(
    page, 'user', 'missing prompt', new Set(), 5, Date.now(), 1,
  )).rejects.toBe(abort);
  expect(page.fetchJson).toHaveBeenCalledTimes(1);
  expect(page.wait).toHaveBeenCalledTimes(1);
});

it('submission polling propagates authentication failures immediately', async () => {
  let polls = 0;
  const page = {
    async fetchJson() {
      polls += 1;
      throw new Error('HTTP 401 unauthorized');
    },
    async wait() {},
  };
  await expect(waitForSubmittedJobsAfter(
    page, 'user', 'auth failure', new Set(), 5, Date.now(), 1,
  )).rejects.toThrow(/Log into Midjourney/);
  expect(polls).toBe(1);
});

it('job cancellation uses the current web API contract and rejects HTTP failures', async () => {
  globalThis.window = {};
  vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
    expect(options).toMatchObject({ method: 'POST' });
    expect(JSON.parse(options.body)).toEqual({ job_id: JOB });
    return new Response('', { status: 200 });
  }));
  const page = { async evaluate(fn, ...args) { return fn(...args); } };
  await expect(cancelMidjourneyJob(page, JOB)).resolves.toMatchObject({ ok: true, status: 200 });

  globalThis.fetch.mockResolvedValueOnce(new Response('blocked', { status: 409 }));
  await expect(cancelMidjourneyJob(page, JOB)).rejects.toThrow(/HTTP 409 blocked/);
});

it('setting mutation verifies the selected account-wide value after clicking', async () => {
  const settings = {
    model: 'v8.2',
    imageResolution: 'sd',
    personalization: false,
    raw: false,
    speed: 'fast',
    videoResolution: 'hd',
    videoBatchSize: 4,
  };
  // Evaluate order: popover-visible probe, option scan, then after the click
  // the verifying read (visible probe + read).
  const page = {
    evaluate: vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ ok: true, changed: true })
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ ...settings, videoResolution: 'sd' }),
    click: vi.fn(),
    wait: vi.fn(),
  };
  await expect(selectSiteSetting(page, 'Video Resolution', ['SD', 'HD'], 'SD')).resolves.toBe(true);
  expect(page.click).toHaveBeenCalledWith('[data-opencli-setting-target="1"]');
});

it('setting mutation verifies the selected video batch size after clicking', async () => {
  const settings = {
    model: 'v8.2',
    imageResolution: 'sd',
    personalization: false,
    raw: false,
    speed: 'fast',
    videoResolution: 'sd',
    videoBatchSize: 4,
  };
  const page = {
    evaluate: vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ ok: true, changed: true })
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ ...settings, videoBatchSize: 1 }),
    click: vi.fn(),
    wait: vi.fn(),
  };
  await expect(selectSiteSetting(page, 'Video Batch Size', ['1', '2', '4'], '1')).resolves.toBe(true);
});

it('setting mutation fails closed when the click does not change the account-wide value', async () => {
  const settings = {
    model: 'v8.2',
    imageResolution: 'sd',
    personalization: false,
    raw: false,
    speed: 'fast',
    videoResolution: 'hd',
    videoBatchSize: 4,
  };
  const page = {
    evaluate: vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ ok: true, changed: true })
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(settings),
    click: vi.fn(),
    wait: vi.fn(),
  };
  await expect(selectSiteSetting(page, 'Video Resolution', ['SD', 'HD'], 'SD'))
    .rejects.toThrow(/expected SD, found HD/);
});

it('submission and derived-job polling stop after three consecutive API failures', async () => {
  const failingPage = () => {
    let polls = 0;
    return {
      get polls() { return polls; },
      async fetchJson() {
        polls += 1;
        throw new Error('HTTP 503 unavailable');
      },
      async wait() {},
    };
  };
  const submissionPage = failingPage();
  await expect(waitForSubmittedJobsAfter(
    submissionPage, 'user', 'poll failure', new Set(), 5, Date.now(), 1,
  )).rejects.toThrow(/HTTP 503/);
  expect(submissionPage.polls).toBe(3);

  const derivedPage = failingPage();
  await expect(waitForDerivedJob(
    derivedPage, 'user', JOB, new Set(), 5, Date.now(),
  )).rejects.toThrow(/HTTP 503/);
  expect(derivedPage.polls).toBe(3);
});

function browserPageFor(bytes, mime = 'video/mp4') {
  let evaluateCalls = 0;
  globalThis.window = { location: { origin: 'https://cdn.midjourney.com' } };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes, {
    status: 200,
    headers: { 'content-type': mime },
  })));
  return {
    get evaluateCalls() { return evaluateCalls; },
    async evaluate(fn, ...args) {
      evaluateCalls += 1;
      return fn(...args);
    },
  };
}

function mp4Bytes(size = 260_000) {
  const bytes = new Uint8Array(size);
  bytes.set(Buffer.from('....ftypisom', 'ascii'));
  for (let index = 12; index < bytes.length; index += 1) bytes[index] = index % 251;
  return bytes;
}

it('raw-video downloads cross the browser bridge in bounded chunks', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencli-midjourney-media-'));
  tempDirs.push(outputDir);
  const bytes = mp4Bytes();
  const page = browserPageFor(bytes);
  const result = await downloadRawVideo(page, JOB, 0, outputDir, true);
  expect(result.cached).toBe(false);
  expect(result.bytes).toBe(bytes.length);
  expect(page.evaluateCalls).toBeGreaterThanOrEqual(5);
  expect(await fs.readFile(result.filePath)).toEqual(Buffer.from(bytes));
  expect(Object.keys(globalThis.window)).toEqual(['location']);
});

it('a corrupt non-empty cache entry is replaced instead of reported as cached', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencli-midjourney-cache-'));
  tempDirs.push(outputDir);
  const filePath = path.join(outputDir, `${JOB}_1_raw.mp4`);
  await fs.writeFile(filePath, 'not an mp4');
  const bytes = mp4Bytes(16_000);
  const page = browserPageFor(bytes);
  const result = await downloadRawVideo(page, JOB, 0, outputDir, false);
  expect(result.cached).toBe(false);
  expect(await fs.readFile(filePath)).toEqual(Buffer.from(bytes));
});

it('rendered downloads trust file magic over stale Browser Bridge MIME metadata', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencli-midjourney-rendered-'));
  tempDirs.push(outputDir);
  const sourcePath = path.join(outputDir, 'browser-download.gif');
  const gif = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(128, 1)]);
  await fs.writeFile(sourcePath, gif);
  const page = {
    async goto() {},
    async wait() {},
    async click() {},
    async evaluate() { return true; },
    async waitForDownload() {
      return {
        downloaded: true,
        state: 'complete',
        filename: sourcePath,
        mime: 'video/mp4',
        finalUrl: 'https://cdn.midjourney.com/video/example.gif',
      };
    },
  };
  const result = await downloadRenderedVideo(page, JOB, 0, 'gif', outputDir, true);
  expect(result.mime).toBe('image/gif');
  expect(result.bytes).toBe(gif.length);
  expect(await fs.readFile(result.filePath)).toEqual(gif);
  await expect(fs.stat(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' });
});

const CDN = 'https://cdn.midjourney.com';
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300_000, 7)]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1000, 9)]);

// Stands in for a Browser Bridge tab. `routes` maps a CDN URL to per-request
// replies (the last one repeats). Unlisted URLs answer 403, as Cloudflare does
// for a challenged cross-origin fetch.
// `landOn` is where goto() ends up; `wrap` returns evaluate() results in the
// {session, data} envelope the Browser Bridge can use.
function cdnPage(routes, { landOn = CDN, wrap = false } = {}) {
  const state = { origin: 'https://www.midjourney.com', gotos: [], waits: [], requests: [], buffers: new Map() };
  const reply = (value) => (wrap ? { session: 'site:midjourney', data: value } : value);
  return {
    state,
    async goto(url) { state.gotos.push(url); state.origin = landOn; },
    async wait(options) { state.waits.push(options); },
    async evaluate(_fn, ...args) {
      if (args.length === 0) return reply(state.origin);
      if (args.length === 1) { state.buffers.delete(args[0]); return reply(true); }
      if (args.length === 2) {
        const [url, key] = args;
        state.requests.push(url);
        const seen = state.requests.filter((item) => item === url).length;
        const list = routes[url] || [{ status: 403 }];
        const next = list[Math.min(seen, list.length) - 1];
        if (next.status !== 200) return reply({ ok: false, status: next.status, type: 'text/html' });
        state.buffers.set(key, next.bytes);
        return reply({ ok: true, status: 200, type: next.type, size: next.bytes.length });
      }
      const [key, start, length] = args;
      return reply(state.buffers.get(key).subarray(start, start + length).toString('base64'));
    },
  };
}

async function tempOutputDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencli-midjourney-original-'));
  tempDirs.push(dir);
  return dir;
}

const pngReply = { status: 200, type: 'image/png', bytes: PNG_BYTES };
const jpegReply = { status: 200, type: 'image/jpeg', bytes: JPEG_BYTES };

it('image originals enter the CDN origin once and save PNGs', async () => {
  const page = cdnPage({ [`${CDN}/${JOB}/0_0.png`]: [pngReply], [`${CDN}/${JOB}/0_1.png`]: [pngReply] });
  const files = await downloadOriginals(page, JOB, [0, 1], await tempOutputDir());
  expect(files.map((item) => path.basename(item.filePath))).toEqual([`${JOB}_0.png`, `${JOB}_1.png`]);
  expect(page.state.gotos).toHaveLength(1);
  expect((await fs.stat(files[1].filePath)).size).toBe(PNG_BYTES.length);
});

it('a challenged CDN request is retried instead of falling back to JPEG', async () => {
  const page = cdnPage({
    [`${CDN}/${JOB}/0_0.png`]: [{ status: 403 }, { status: 403 }, pngReply],
    [`${CDN}/${JOB}/0_0.jpeg`]: [jpegReply],
  });
  const [file] = await downloadOriginals(page, JOB, [0], await tempOutputDir());
  expect(path.extname(file.filePath)).toBe('.png');
  expect(page.state.waits).toEqual([{ time: 2 }, { time: 5 }]);
  expect(page.state.gotos).toHaveLength(1);
  expect(page.state.requests.some((url) => url.endsWith('.jpeg'))).toBe(false);
  expect(page.state.buffers.size).toBe(0);
});

it('a CDN that keeps challenging fails as a block, never as a lower-quality save', async () => {
  // The JPEG is available, so an implementation that falls through on any error would save it.
  const page = cdnPage({ [`${CDN}/${JOB}/0_0.jpeg`]: [jpegReply] });
  const outputDir = await tempOutputDir();
  await expect(downloadOriginals(page, JOB, [0], outputDir)).rejects.toMatchObject({
    message: expect.stringContaining('HTTP 403'),
    hint: expect.stringContaining(`opencli midjourney download ${JOB}`),
  });
  expect(page.state.waits).toEqual([{ time: 2 }, { time: 5 }, { time: 10 }]);
  expect(page.state.requests.every((url) => url.endsWith('.png'))).toBe(true);
  expect(await fs.readdir(outputDir)).toEqual([]);
});

it('image originals fall back to a derivative only after the PNG is confirmed missing', async () => {
  const page = cdnPage({
    [`${CDN}/${JOB}/0_0.png`]: [{ status: 422 }],
    [`${CDN}/${JOB}/0_0.jpeg`]: [jpegReply],
  });
  const [file] = await downloadOriginals(page, JOB, [0], await tempOutputDir());
  expect(path.extname(file.filePath)).toBe('.jpg');
  expect(page.state.requests).toEqual([`${CDN}/${JOB}/0_0.png`, `${CDN}/${JOB}/0_0.jpeg`]);

  const missing = Object.fromEntries(['png', 'jpeg', 'jpg', 'webp'].map((ext) => [`${CDN}/${JOB}/0_0.${ext}`, [{ status: 404 }]]));
  await expect(downloadOriginals(cdnPage(missing), JOB, [0], await tempOutputDir()))
    .rejects.toThrow(/No Midjourney original image/);
});

it('only a PNG counts as a cached original', async () => {
  const outputDir = await tempOutputDir();
  await fs.writeFile(path.join(outputDir, `${JOB}_0.jpg`), JPEG_BYTES);
  const page = cdnPage({ [`${CDN}/${JOB}/0_0.png`]: [pngReply] });
  const [fresh] = await downloadOriginals(page, JOB, [0], outputDir);
  expect(fresh.cached).toBe(false);
  expect(path.extname(fresh.filePath)).toBe('.png');

  const again = cdnPage({});
  const [cached] = await downloadOriginals(again, JOB, [0], outputDir);
  expect(cached.cached).toBe(true);
  expect(again.state.requests).toHaveLength(0);
});

it('a block after the PNG miss does not save a lower-quality file', async () => {
  const page = cdnPage({ [`${CDN}/${JOB}/0_0.png`]: [{ status: 422 }] });
  const outputDir = await tempOutputDir();
  await expect(downloadOriginals(page, JOB, [0], outputDir)).rejects.toThrow(/HTTP 403/);
  expect(await fs.readdir(outputDir)).toEqual([]);
});

it('a non-block CDN status fails immediately without retrying', async () => {
  const page = cdnPage({ [`${CDN}/${JOB}/0_0.png`]: [{ status: 401 }] });
  await expect(downloadOriginals(page, JOB, [0], await tempOutputDir())).rejects.toThrow(/HTTP 401/);
  expect(page.state.requests).toHaveLength(1);
  expect(page.state.waits).toEqual([]);
});

it('image originals fail as typed errors when the tab cannot reach the CDN origin', async () => {
  const page = cdnPage({}, { landOn: 'https://www.midjourney.com' });
  await expect(downloadOriginals(page, JOB, [0], await tempOutputDir()))
    .rejects.toThrow(/Could not open the Midjourney CDN origin: the tab is on https:\/\/www\.midjourney\.com/);
  expect(page.state.requests).toHaveLength(0);
});

it('image originals unwrap Browser Bridge result envelopes', async () => {
  const page = cdnPage({ [`${CDN}/${JOB}/0_0.png`]: [pngReply] }, { wrap: true });
  const [file] = await downloadOriginals(page, JOB, [0], await tempOutputDir());
  expect((await fs.stat(file.filePath)).size).toBe(PNG_BYTES.length);
  expect(page.state.gotos).toHaveLength(1);
  expect(page.state.buffers.size).toBe(0);
});

// A minimal DOM for the in-page reference-panel logic. It models the current
// panel: three slot cells side by side, each with a heading, a hint and a
// button that is present whether or not the slot is filled (that button is why
// the old "has a button or img" assertion passed on empty slots).
function node(tag, { text = '', bg = 'none', attrs = {}, kids = [] } = {}) {
  const self = {
    tagName: tag.toUpperCase(), ownText: text, bg, attrs, children: [], parentElement: null, disabled: false,
    title: attrs.title || '', src: attrs.src || '',
    get textContent() { return self.ownText + self.children.map((child) => child.textContent).join(''); },
    getAttribute: (name) => self.attrs[name] ?? null,
    getBoundingClientRect: () => ({ width: 100, height: 40, left: 10, top: 20 }),
    descendants() { return self.children.flatMap((child) => [child, ...child.descendants()]); },
    querySelectorAll(selector) {
      const tags = selector === '*' ? null : selector.split(',').map((item) => item.trim().toUpperCase());
      return self.descendants().filter((item) => !tags || tags.includes(item.tagName));
    },
    querySelector(selector) { return self.querySelectorAll(selector)[0] || null; },
  };
  for (const kid of kids) { kid.parentElement = self; self.children.push(kid); }
  return self;
}

const THUMB_A = 'https://cdn.midjourney.com/u/11111111-2222-3333-4444-555555555555/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png';
const THUMB_B = 'https://cdn.midjourney.com/u/11111111-2222-3333-4444-555555555555/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png';

function slotCell(heading, hint, { thumb, urls = [THUMB_A] } = {}) {
  return node('div', { kids: [
    node('button'),
    node('div', { text: heading }),
    node('div', { text: hint }),
    ...(thumb === 'bg' ? urls.map((url) => node('div', { bg: `url("${url}")` })) : []),
    ...(thumb === 'img' ? urls.map((url) => node('img', { attrs: { src: url } })) : []),
  ] });
}

function panelPage(cells, buttons = []) {
  const root = node('div', { kids: [node('div', { kids: cells }), ...buttons] });
  globalThis.document = { querySelectorAll: (selector) => root.querySelectorAll(selector) };
  globalThis.getComputedStyle = (item) => ({ display: 'block', backgroundImage: item.bg });
  const clicks = [];
  return { clicks, evaluate: async (fn, ...args) => fn(...args), nativeClick: async (x, y) => { clicks.push([x, y]); } };
}

const attachCell = (opts) => slotCell('Attach to prompt', 'Edit or combine images, like "make this car red"', opts);
const styleCell = (opts) => slotCell('Style reference', 'Use the style of an image', opts);
const imageCell = (opts) => slotCell('Image Prompts', 'Use the elements of an image', opts);

it('clickVisibleControl matches a control whatever its label case', async () => {
  const page = panelPage([], [node('button', { text: 'Add images', attrs: { 'aria-label': 'Add images' } })]);
  await clickVisibleControl(page, 'Add Images');
  expect(page.clicks).toEqual([[60, 40]]);
  await expect(clickVisibleControl(panelPage([], []), 'Add Images')).rejects.toThrow(/"Add Images" was not found/);
});

it('reference assertion rejects empty slots, which the old button-or-img test let through', async () => {
  const page = panelPage([attachCell(), styleCell(), imageCell()]);
  await expect(verifyReferenceTarget(page, SLOT_HEADINGS.image)).rejects.toThrow(/not verified/);
  await expect(verifyReferenceTarget(page, SLOT_HEADINGS.style)).rejects.toThrow(/not verified/);
});

it('reference assertion accepts a background-image thumbnail in the matching slot only', async () => {
  const page = panelPage([attachCell({ thumb: 'bg' }), styleCell(), imageCell({ thumb: 'bg' })]);
  await verifyReferenceTarget(page, SLOT_HEADINGS.image);
  await expect(verifyReferenceTarget(page, SLOT_HEADINGS.style)).rejects.toThrow(/not verified/);
});

it('reference assertion knows the singular Style reference heading and the older img thumbnails', async () => {
  await verifyReferenceTarget(panelPage([attachCell(), styleCell({ thumb: 'bg' }), imageCell()]), SLOT_HEADINGS.style);
  await verifyReferenceTarget(panelPage([slotCell('Style References', 'x', { thumb: 'img' }), imageCell()]), SLOT_HEADINGS.style);
});

it('a thumbnail in a neighbouring slot does not satisfy this slot', async () => {
  const page = panelPage([attachCell({ thumb: 'bg' }), styleCell(), imageCell()]);
  await expect(verifyReferenceTarget(page, SLOT_HEADINGS.image)).rejects.toThrow(/not verified/);
});

it('a failed second drop fails verification: one leftover thumbnail is not two', async () => {
  // The first reference landed; the second drag silently missed. The slot
  // still shows the first thumbnail, which used to satisfy "has a thumbnail".
  const page = panelPage([attachCell({ thumb: 'bg', urls: [THUMB_A] }), styleCell({ thumb: 'bg', urls: [THUMB_A] }), imageCell()]);
  await expect(verifyReferenceTarget(page, SLOT_HEADINGS.style, {
    expectedCount: 2,
    sourceUrl: THUMB_B,
  })).rejects.toThrow(/expected 2 thumbnail\(s\), the slot shows 1/);
});

it('a late-rendering drop verifies after bounded retries, extra thumbnails do not', async () => {
  panelPage([attachCell(), styleCell(), imageCell()]); // installs getComputedStyle
  const emptyDoc = globalThis.document;
  panelPage([attachCell(), styleCell(), slotCell('Image Prompts', 'Select\nimages\nbelow')]);
  const emptyWithHint = globalThis.document;
  panelPage([attachCell(), styleCell(), imageCell({ thumb: 'bg' })]);
  const filledDoc = globalThis.document;
  const docs = [emptyDoc, emptyWithHint, filledDoc];
  let phase = 0;
  const wait = vi.fn(async () => {});
  const latePage = {
    wait,
    evaluate: async (fn, ...args) => {
      globalThis.document = docs[Math.min(phase, docs.length - 1)];
      phase += 1;
      return fn(...args);
    },
  };
  await verifyDropSettled(latePage, SLOT_HEADINGS.image, { requireThumbnail: true, expectedCount: 1, sourceUrl: THUMB_A });
  expect(phase).toBe(3);
  expect(wait).toHaveBeenCalledTimes(2);
  // More thumbnails than expected is bad state, not rendering lag: no retry.
  const extra = panelPage([attachCell(), styleCell({ thumb: 'bg', urls: [THUMB_A, THUMB_B] }), imageCell()]);
  const noRetryWait = vi.fn(async () => {});
  await expect(verifyDropSettled({ wait: noRetryWait, evaluate: extra.evaluate }, SLOT_HEADINGS.style, {
    requireThumbnail: true, expectedCount: 1, sourceUrl: THUMB_A,
  })).rejects.toThrow(/the slot shows 2/);
  expect(noRetryWait).not.toHaveBeenCalled();
});

it('empty-state "Select images below" hint reports 0 thumbnails instead of slot not found', async () => {
  const emptyHintPage = panelPage([
    slotCell('Attach to prompt', 'Select images below'),
    slotCell('Style reference', 'Select\nimages\nbelow'),
    slotCell('Image Prompts', 'Select\nimage\nbelow'),
  ]);
  // verifyPromptAttachments treats an empty-hint Attach to prompt section as empty (0 pins), not unreadable.
  await verifyPromptAttachments(emptyHintPage, [THUMB_A]);
  // verifyReferenceTarget reports "the slot shows 0" rather than "the slot was not found".
  await expect(verifyReferenceTarget(emptyHintPage, SLOT_HEADINGS.style, {
    expectedCount: 1,
    sourceUrl: THUMB_A,
  })).rejects.toThrow(/expected 1 thumbnail\(s\), the slot shows 0/);
  // End Frame still fails closed when showing its empty-state hint, and passes once filled.
  const emptyEndFrame = panelPage([slotCell('End Frame', 'Select image below')]);
  await expect(verifyReferenceTarget(emptyEndFrame, SLOT_HEADINGS.end, { requireThumbnail: false }))
    .rejects.toThrow(/not verified/);
  const filledEndFrame = panelPage([slotCell('End Frame', 'Loaded')]);
  await verifyReferenceTarget(filledEndFrame, SLOT_HEADINGS.end, { requireThumbnail: false });
});

it('clearImagePrompts and closeImagePanel match controls and headings case-insensitively', async () => {
  const input = node('input', { attrs: { type: 'file', accept: 'image/*' } });
  const clearBtn = node('button', { attrs: { title: 'clear image prompts' } });
  const addBtn = node('button', { attrs: { 'aria-label': 'add images' } });
  const heading = node('div', { text: 'image prompts' });
  const root = node('div', { kids: [node('div', { kids: [input, heading] }), clearBtn, addBtn] });
  globalThis.document = {
    querySelectorAll: (selector) => {
      if (selector === '[data-opencli-image-input]') return [];
      if (selector === 'input[type="file"][accept*="image"]') return [input];
      return root.querySelectorAll(selector);
    },
    querySelector: () => null,
  };
  globalThis.getComputedStyle = () => ({ display: 'block', backgroundImage: 'none' });
  input.setAttribute = (name, val) => { input.attrs[name] = val; };
  input.removeAttribute = (name) => { delete input.attrs[name]; };
  const clicks = [];
  const page = {
    evaluate: async (fn, ...args) => fn(...args),
    nativeClick: async (x, y) => { clicks.push([x, y]); },
    wait: async () => {},
  };
  await clearImagePrompts(page);
  expect(clicks).toHaveLength(1);
  await closeImagePanel(page);
  expect(clicks).toHaveLength(2);
});

it('a slot holding more than the dropped references fails closed', async () => {
  const page = panelPage([attachCell(), styleCell({ thumb: 'bg', urls: [THUMB_A, THUMB_B] }), imageCell()]);
  await expect(verifyReferenceTarget(page, SLOT_HEADINGS.style, {
    expectedCount: 1,
    sourceUrl: THUMB_A,
  })).rejects.toThrow(/expected 1 thumbnail\(s\), the slot shows 2/);
});

it('the dropped image must be among the slot thumbnails, size variants match', async () => {
  const variant = THUMB_B.replace('.png', '_384_N.png');
  const page = panelPage([attachCell(), styleCell({ thumb: 'bg', urls: [THUMB_A, variant] }), imageCell()]);
  await verifyReferenceTarget(page, SLOT_HEADINGS.style, { expectedCount: 2, sourceUrl: THUMB_B });
  const wrongImage = panelPage([attachCell(), styleCell({ thumb: 'bg', urls: [THUMB_A] }), imageCell()]);
  await expect(verifyReferenceTarget(wrongImage, SLOT_HEADINGS.style, {
    expectedCount: 1,
    sourceUrl: THUMB_B,
  })).rejects.toThrow(/dropped image is not shown/);
});

it('prompt attachments accounted for before the paid submit', async () => {
  const uploaded = [THUMB_A, THUMB_B];
  const pinned = panelPage([attachCell({ thumb: 'bg', urls: uploaded }), styleCell(), imageCell()]);
  await verifyPromptAttachments(pinned, uploaded);
  const stale = panelPage([attachCell({ thumb: 'bg', urls: [THUMB_A, 'https://cdn.midjourney.com/u/other.png'] }), styleCell(), imageCell()]);
  await expect(verifyPromptAttachments(stale, uploaded)).rejects.toThrow(/images this command did not upload/);
  // An empty section carries nothing; fine.
  await verifyPromptAttachments(panelPage([attachCell(), styleCell(), imageCell()]), uploaded);
  // But with local uploads an unreadable section must stop the submission.
  await expect(verifyPromptAttachments(panelPage([styleCell(), imageCell()]), uploaded))
    .rejects.toThrow(/attachments could not be read/);
});

it('submitted jobs must carry a reference short link per uploaded image', async () => {
  const history = [
    { id: JOB, full_command: 'https://s.mj.run/ZHJlk7NyOEg https://s.mj.run/FpKVv6BBWRk a card --ar 1:1' },
  ];
  const page = { fetchJson: vi.fn(async () => ({ data: history })) };
  await verifySubmittedReferences(page, 'user-1', [THUMB_A, THUMB_B], [JOB]);
  // Remote s.mj.run references embedded in the prompt are not local-upload evidence.
  await verifySubmittedReferences(page, 'user-1', [THUMB_A], [JOB], 1);
  // Fewer short links than expected is a real shortfall.
  const short = [{ id: JOB, full_command: 'https://s.mj.run/ZHJlk7NyOEg a card' }];
  await expect(verifySubmittedReferences({ fetchJson: vi.fn(async () => ({ data: short })) }, 'user-1', [THUMB_A, THUMB_B], [JOB]))
    .rejects.toThrow(/without the requested local reference/);
  // A repeated job carrying fewer links than the full reference set is a shortfall.
  const second = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const split = [
    { id: JOB, full_command: 'https://s.mj.run/ZHJlk7NyOEg https://s.mj.run/FpKVv6BBWRk a card' },
    { id: second, full_command: 'https://s.mj.run/ZHJlk7NyOEg a card' },
  ];
  await expect(verifySubmittedReferences({ fetchJson: vi.fn(async () => ({ data: split })) }, 'user-1', [THUMB_A, THUMB_B], [JOB, second]))
    .rejects.toThrow(/without the requested local reference/);
  // Jobs absent from history (or history failing) cannot verify; warns, must not fail.
  await verifySubmittedReferences({ fetchJson: vi.fn(async () => ({ data: [] })) }, 'user-1', [THUMB_A], [JOB]);
  await verifySubmittedReferences({ fetchJson: vi.fn(async () => { throw new Error('HTTP 503'); }) }, 'user-1', [THUMB_A], [JOB]);
});
