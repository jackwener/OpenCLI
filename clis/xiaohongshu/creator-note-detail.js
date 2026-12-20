/**
 * Xiaohongshu Creator Note Detail — per-note analytics from the creator detail page.
 *
 * The current creator center no longer serves stable single-note metrics from the legacy
 * `/api/galaxy/creator/data/note_detail` endpoint. The real note detail page loads data
 * through the newer `datacenter/note/*` API family, so this command navigates to the
 * detail page and parses the rendered metrics that are backed by those APIs.
 *
 * Requires: logged into creator.xiaohongshu.com in Chrome.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { withCreatorCapture } from './creator-capture.js';
import { creatorNoteId } from './note-helpers.js';
const NOTE_DETAIL_DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const NOTE_DETAIL_METRICS = new Map([
    ...['曝光数', '观看数', '封面点击率', '平均观看时长', '完播率', '2秒退出率', '涨粉数'].map(metric => [metric, '基础数据']),
    ...['点赞数', '评论数', '收藏数', '分享数'].map(metric => [metric, '互动数据']),
]);
const NOTE_DETAIL_NOISE_LINES = new Set([
    '切换笔记',
    '笔记诊断',
    '核心数据',
    '观看来源',
    '观众画像',
    '提升建议',
    '基础数据',
    '互动数据',
    '导出数据',
    '实时',
    '按小时',
    '按天',
]);
function findNoteTitle(lines) {
    const detailIndex = lines.indexOf('笔记数据详情');
    if (detailIndex < 0)
        return '';
    for (let i = detailIndex + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line.startsWith('#') || NOTE_DETAIL_DATETIME_RE.test(line))
            continue;
        if (NOTE_DETAIL_NOISE_LINES.has(line))
            continue;
        return line;
    }
    return '';
}
function findMetricValue(lines, startIndex) {
    let value = '';
    let extra = '';
    for (let i = startIndex + 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line)
            continue;
        if (NOTE_DETAIL_METRICS.has(line))
            break;
        if (NOTE_DETAIL_NOISE_LINES.has(line) || line.startsWith('数据更新至') || line.startsWith('部分数据统计中'))
            continue;
        if (!value) {
            value = line;
            continue;
        }
        if (!extra && line.startsWith('粉丝')) {
            extra = line;
            break;
        }
        if (line === '0' || /^\d/.test(line) || line.endsWith('%') || line.endsWith('秒')) {
            break;
        }
    }
    return { value, extra };
}
function findPublishedAt(text) {
    const match = text.match(/\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}\b/);
    return match?.[0] ?? '';
}
export function parseCreatorNoteDetailText(bodyText, noteId) {
    const lines = bodyText
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    const title = findNoteTitle(lines);
    const publishedAt = lines.find((line) => NOTE_DETAIL_DATETIME_RE.test(line)) ?? '';
    const rows = [
        { section: '笔记信息', metric: 'note_id', value: noteId, extra: '' },
        { section: '笔记信息', metric: 'title', value: title, extra: '' },
        { section: '笔记信息', metric: 'published_at', value: publishedAt, extra: '' },
    ];
    for (const [metric, section] of NOTE_DETAIL_METRICS) {
        const index = lines.indexOf(metric);
        if (index >= 0) rows.push({ section, metric, ...findMetricValue(lines, index) });
    }
    return rows;
}
export function parseCreatorNoteDetailDomData(dom, noteId) {
    if (!dom)
        return [];
    const title = typeof dom.title === 'string' ? dom.title.trim() : '';
    const infoText = typeof dom.infoText === 'string' ? dom.infoText : '';
    const sections = Array.isArray(dom.sections) ? dom.sections : [];
    const rows = [
        { section: '笔记信息', metric: 'note_id', value: noteId, extra: '' },
        { section: '笔记信息', metric: 'title', value: title, extra: '' },
        { section: '笔记信息', metric: 'published_at', value: findPublishedAt(infoText), extra: '' },
    ];
    for (const section of sections) {
        for (const { metric, value, extra } of section.metrics ?? []) {
            if (section.title && NOTE_DETAIL_METRICS.get(metric) === section.title) {
                rows.push({ section: section.title, metric, value, extra });
            }
        }
    }
    const hasMetric = rows.some((row) => row.section !== '笔记信息' && row.value);
    return hasMetric ? rows : [];
}
function toPercentString(value) {
    return value == null ? '' : `${value}%`;
}
function appendAudienceSourceRows(rows, payload) {
    const sourceItems = payload?.audienceSource?.source ?? [];
    for (const item of sourceItems) {
        if (!item.title)
            continue;
        const extras = [];
        if (item.info?.imp_count != null)
            extras.push(`曝光 ${item.info.imp_count}`);
        if (item.info?.view_count != null)
            extras.push(`观看 ${item.info.view_count}`);
        if (item.info?.interaction_count != null)
            extras.push(`互动 ${item.info.interaction_count}`);
        rows.push({
            section: '观看来源',
            metric: item.title,
            value: toPercentString(item.value_with_double),
            extra: extras.join(' · '),
        });
    }
    return rows;
}
function appendAudiencePortraitGroup(rows, groupLabel, items) {
    for (const item of items ?? []) {
        if (!item.title)
            continue;
        rows.push({
            section: '观众画像',
            metric: `${groupLabel}/${item.title}`,
            value: toPercentString(item.value),
            extra: '',
        });
    }
    return rows;
}
export function appendAudienceRows(rows, payload) {
    appendAudienceSourceRows(rows, payload);
    appendAudiencePortraitGroup(rows, '性别', payload?.audienceSourceDetail?.gender);
    appendAudiencePortraitGroup(rows, '年龄', payload?.audienceSourceDetail?.age);
    appendAudiencePortraitGroup(rows, '城市', payload?.audienceSourceDetail?.city);
    appendAudiencePortraitGroup(rows, '兴趣', payload?.audienceSourceDetail?.interest);
    return rows;
}
export function readNoteInfoId(payload) {
    const id = payload?.noteBase?.note_info?.id;
    if (typeof id === 'number' && Number.isFinite(id))
        return String(id);
    if (typeof id === 'string' && id.trim())
        return id.trim();
    return null;
}
export function appendBaseRows(rows, payload) {
    const base = payload?.noteBase;
    if (!base || typeof base !== 'object')
        return rows;
    const hasBaseMetric = (metric) => rows.some((row) => row.section === '基础数据' && row.metric === metric);
    const addPercent = (metric, value, withFans) => {
        if (value == null || hasBaseMetric(metric))
            return;
        const extra = withFans == null ? '' : `粉丝 ${withFans}%`;
        rows.push({ section: '基础数据', metric, value: `${value}%`, extra });
    };
    addPercent('完播率', base.full_view_rate, base.full_view_rate_with_fans);
    addPercent('2秒退出率', base.exit_view2s_rate, base.exit_view2s_rate_with_fans);
    addPercent('5秒留存率', base.finish5s_rate, base.finish5s_rate_with_fans);
    if (base.play60s_count != null && !hasBaseMetric('播放60秒人数')) {
        rows.push({
            section: '基础数据',
            metric: '播放60秒人数',
            value: String(base.play60s_count),
            extra: '',
        });
    }
    if (base.interaction_rate != null && !hasBaseMetric('互动率')) {
        const extra = base.interaction_rate_with_fans == null ? '' : `粉丝 ${base.interaction_rate_with_fans}%`;
        rows.push({
            section: '基础数据',
            metric: '互动率',
            value: `${base.interaction_rate}%`,
            extra,
        });
    }
    const info = base.note_info;
    if (info && typeof info === 'object') {
        const hasInfo = (metric) => rows.some((row) => row.section === '笔记信息' && row.metric === metric);
        const responseId = readNoteInfoId(payload);
        if (responseId) {
            const noteIdRow = rows.find((row) => row.section === '笔记信息' && row.metric === 'note_id');
            if (noteIdRow)
                noteIdRow.value = responseId;
            else
                rows.unshift({ section: '笔记信息', metric: 'note_id', value: responseId, extra: '' });
        }
        if (typeof info.cover_url === 'string' && info.cover_url && !hasInfo('cover_url')) {
            rows.push({ section: '笔记信息', metric: 'cover_url', value: info.cover_url, extra: '' });
        }
        if (info.type != null && String(info.type) && !hasInfo('note_type')) {
            rows.push({ section: '笔记信息', metric: 'note_type', value: String(info.type), extra: '' });
        }
    }
    return rows;
}
function formatTrendTimestamp(ts, granularity) {
    if (!ts)
        return '';
    // Use fixed UTC+8 offset to ensure consistent output regardless of CI server timezone.
    const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
    const cstDate = new Date(ts + CST_OFFSET_MS);
    const pad = (value) => String(value).padStart(2, '0');
    if (granularity === 'hour') {
        return `${pad(cstDate.getUTCMonth() + 1)}-${pad(cstDate.getUTCDate())} ${pad(cstDate.getUTCHours())}:00`;
    }
    return `${cstDate.getUTCFullYear()}-${pad(cstDate.getUTCMonth() + 1)}-${pad(cstDate.getUTCDate())}`;
}
function formatTrendSeries(points, granularity) {
    if (!points?.length)
        return '';
    return points
        .map((point) => {
        const label = formatTrendTimestamp(point.date, granularity);
        const value = point.count_with_double ?? point.count;
        return label && value != null ? `${label}=${value}` : '';
    })
        .filter(Boolean)
        .join(' | ');
}
const TREND_SERIES_CONFIG = [
    { key: 'imp_list', label: '曝光数' },
    { key: 'view_list', label: '观看数' },
    { key: 'view_time_list', label: '平均观看时长' },
    { key: 'like_list', label: '点赞数' },
    { key: 'comment_list', label: '评论数' },
    { key: 'collect_list', label: '收藏数' },
    { key: 'share_list', label: '分享数' },
    { key: 'rise_fans_list', label: '涨粉数' },
];
export function appendTrendRows(rows, payload) {
    if (payload?.audienceTrend?.no_data_tip_msg) {
        rows.push({
            section: '趋势说明',
            metric: '观众趋势',
            value: payload.audienceTrend.no_data ? '暂不可用' : '可用',
            extra: payload.audienceTrend.no_data_tip_msg,
        });
    }
    const buckets = [
        { label: '按小时', granularity: 'hour', data: payload?.noteBase?.hour },
        { label: '按天', granularity: 'day', data: payload?.noteBase?.day },
    ];
    for (const bucket of buckets) {
        for (const series of TREND_SERIES_CONFIG) {
            const points = bucket.data?.[series.key];
            const formatted = formatTrendSeries(points, bucket.granularity);
            if (!formatted)
                continue;
            rows.push({
                section: '趋势数据',
                metric: `${bucket.label}/${series.label}`,
                value: `${points.length} points`,
                extra: formatted,
            });
        }
    }
    return rows;
}
const DETAIL_API_ENDPOINTS = [
    { suffix: '/api/galaxy/creator/datacenter/note/base', key: 'noteBase' },
    { suffix: '/api/galaxy/creator/datacenter/note/analyze/audience/trend', key: 'audienceTrend' },
    { suffix: '/api/galaxy/creator/datacenter/note/audience/source/detail', key: 'audienceSourceDetail' },
    { suffix: '/api/galaxy/creator/datacenter/note/audience/source', key: 'audienceSource' },
];
const CAPTURE_POLL_ATTEMPTS = 20;
const CAPTURE_POLL_INTERVAL_S = 0.5;
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function assertOptionalArray(payload, key, suffix) {
    if (key in payload && !Array.isArray(payload[key])) {
        throw new CommandExecutionError(`xiaohongshu creator-note-detail: signed API ${suffix} returned malformed ${key}`);
    }
}
function assertOptionalPlainObject(payload, key, suffix) {
    if (key in payload && !isPlainObject(payload[key])) {
        throw new CommandExecutionError(`xiaohongshu creator-note-detail: signed API ${suffix} returned malformed ${key}`);
    }
}
function validateCapturedPayload(payload, endpoint) {
    const suffix = endpoint.suffix;
    if (!isPlainObject(payload)) {
        throw new CommandExecutionError(`xiaohongshu creator-note-detail: signed API ${suffix} returned a malformed payload`);
    }
    if (endpoint.key === 'noteBase') {
        assertOptionalPlainObject(payload, 'hour', suffix);
        assertOptionalPlainObject(payload, 'day', suffix);
    }
    if (endpoint.key === 'audienceSource') {
        assertOptionalArray(payload, 'source', suffix);
    }
    if (endpoint.key === 'audienceSourceDetail') {
        for (const key of ['gender', 'age', 'city', 'interest']) {
            assertOptionalArray(payload, key, suffix);
        }
    }
    return payload;
}
function parseCapturedJson(capture, endpoint) {
    const suffix = endpoint.suffix;
    if (!capture || typeof capture !== 'object') {
        throw new CommandExecutionError(`xiaohongshu creator-note-detail: malformed capture for ${suffix}`);
    }
    if (capture.status === 401) throw new AuthRequiredError('creator.xiaohongshu.com');
    if (capture.ok !== true) {
        throw new CommandExecutionError(`xiaohongshu creator-note-detail: signed API ${suffix} returned HTTP ${capture.status ?? 'non-2xx'}`);
    }
    if (typeof capture.body !== 'string') {
        throw new CommandExecutionError(`xiaohongshu creator-note-detail: signed API ${suffix} returned a non-text body`);
    }
    try {
        const envelope = JSON.parse(capture.body);
        const payload = isPlainObject(envelope) && Object.hasOwn(envelope, 'data') ? envelope.data : envelope;
        return validateCapturedPayload(payload, endpoint);
    }
    catch {
        throw new CommandExecutionError(`xiaohongshu creator-note-detail: signed API ${suffix} returned invalid JSON or payload shape`);
    }
}
async function captureNoteDetailPayload(page, noteId) {
    const paths = DETAIL_API_ENDPOINTS.map(endpoint => endpoint.suffix);
    return withCreatorCapture(page, paths, noteId, async read => {
        let map;
        for (let i = 0; i < CAPTURE_POLL_ATTEMPTS; i++) {
            await page.wait(CAPTURE_POLL_INTERVAL_S);
            map = await read();
            if (paths.every(path => Object.hasOwn(map, path))) break;
        }
        const payload = {};
        for (const endpoint of DETAIL_API_ENDPOINTS) {
            if (Object.hasOwn(map, endpoint.suffix)) {
                payload[endpoint.key] = parseCapturedJson(map[endpoint.suffix], endpoint);
            }
        }
        return payload;
    });
}
async function captureNoteDetailDomData(page, noteId) {
    const result = await page.evaluate(`() => {
    if (location.origin !== 'https://creator.xiaohongshu.com' || location.pathname !== '/statistics/note-detail'
        || new URLSearchParams(location.search).getAll('noteId').join() !== ${JSON.stringify(noteId)}) return null;
    const norm = (value) => (value || '').trim();
    const sections = Array.from(document.querySelectorAll('.shell-container')).map((container) => {
      const containerText = norm(container.innerText);
      const title = containerText.startsWith('互动数据')
        ? '互动数据'
        : containerText.includes('基础数据')
          ? '基础数据'
          : '';
      const metrics = Array.from(container.querySelectorAll('.block-container.block')).map((block) => ({
        metric: norm(block.querySelector('.des')?.innerText),
        value: norm(block.querySelector('.content')?.innerText),
        extra: norm(block.querySelector('.text-with-fans')?.innerText),
      })).filter(row => row.metric && row.value);
      return { title, metrics };
    }).filter((section) => section.title && section.metrics.length > 0);

    return {
      title: norm(document.querySelector('.note-title')?.innerText),
      infoText: norm(document.querySelector('.note-info-content')?.innerText),
      sections,
      text: sections.length ? '' : document.body.innerText,
    };
  }`);
    if (!result || typeof result !== 'object')
        throw new CommandExecutionError('Creator Center changed pages while reading the note.');
    return result;
}
export async function fetchCreatorNoteDetailRows(page, input) {
    const noteId = creatorNoteId(input);
    const apiPayload = await captureNoteDetailPayload(page, noteId);
    const responseId = readNoteInfoId(apiPayload);
    if (apiPayload?.noteBase && !responseId) {
        throw new CommandExecutionError('xiaohongshu creator-note-detail: signed API noteBase.note_info.id is missing');
    }
    if (responseId && responseId !== noteId) {
        throw new CommandExecutionError(`xiaohongshu creator-note-detail: response note id ${responseId} does not match requested ${noteId}`);
    }
    const domData = await captureNoteDetailDomData(page, noteId);
    let rows = parseCreatorNoteDetailDomData(domData, noteId);
    if (rows.length === 0) {
        rows = parseCreatorNoteDetailText(domData.text || '', noteId);
    }
    appendBaseRows(rows, apiPayload ?? undefined);
    appendTrendRows(rows, apiPayload ?? undefined);
    appendAudienceRows(rows, apiPayload ?? undefined);
    return rows;
}
export const creatorNoteDetailCommand = cli({
    site: 'xiaohongshu',
    name: 'creator-note-detail',
    access: 'read',
    description: '小红书单篇笔记详情页数据 (笔记信息 + 核心/互动数据 + 观看来源 + 观众画像 + 趋势数据)',
    domain: 'creator.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    browser: true,
    navigateBefore: false,
    args: [
        { name: 'note-id', positional: true, type: 'string', required: true, help: 'Note ID (from creator-notes or note-detail page URL)' },
    ],
    columns: ['section', 'metric', 'value', 'extra'],
    func: async (page, kwargs) => {
        const rows = await fetchCreatorNoteDetailRows(page, kwargs['note-id']);
        const hasCoreMetric = rows.some((row) => row.section !== '笔记信息' && row.value);
        if (!hasCoreMetric) {
            throw new EmptyResultError('xiaohongshu creator-note-detail', 'No note detail data found. Check note_id and login status for creator.xiaohongshu.com.');
        }
        return rows;
    },
});
