import { ArgumentError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';

const OHPM_BASE = 'https://ohpm.openharmony.cn';
const OHPM_API = `${OHPM_BASE}/ohpmweb/registry/oh-package/openapi`;
const UA = 'opencli-ohpm-adapter (+https://github.com/jackwener/opencli)';
const PACKAGE_NAME = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;

const VERSION = /^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/;
const isPackageName = name => typeof name === 'string' && name.length <= 214 && PACKAGE_NAME.test(name);
const isVersion = version => typeof version === 'string' && VERSION.test(version);

export function requireResultName(name) {
    if (isPackageName(name)) return name;
    throw new CommandExecutionError('Invalid OHPM result package name.', 'Check the registry response format.');
}

export function count(value) {
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function packageStats(item) {
    return {
        likes: count(item.likes), points: count(item.points), popularity: count(item.popularity),
    };
}

export function normalizeText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function dateFromMs(value) {
    const ms = count(value);
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

export function requireString(value, label) {
    const text = normalizeText(value);
    if (!text) throw new ArgumentError(`ohpm ${label} cannot be empty`);
    return text;
}

export function requirePackageName(value) {
    const name = normalizeText(value);
    if (!name) throw new ArgumentError('ohpm package name is required (e.g. "@ohos/axios")');
    if (name.length > 214) {
        throw new ArgumentError(`ohpm package name "${value}" is too long (max 214 chars)`);
    }
    if (!isPackageName(name)) {
        throw new ArgumentError(
            `ohpm package name "${value}" is not a valid package name`,
            'Names are 1-214 chars of letters / digits / "-._" (scoped form: "@scope/name").',
        );
    }
    return name;
}

export function requireBoundedInt(value, defaultValue, maxValue, label = 'limit') {
    const raw = value ?? defaultValue;
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
        throw new ArgumentError(`ohpm ${label} must be a positive integer`);
    }
    if (n > maxValue) {
        throw new ArgumentError(`ohpm ${label} must be <= ${maxValue}`);
    }
    return n;
}

export function requireSort(value) {
    const sort = normalizeText(value || 'relevancy');
    const aliases = {
        relevance: 'relevancy',
        relevant: 'relevancy',
        popular: 'likes',
        popularity: 'likes',
        like: 'likes',
        newest: 'latest',
        recent: 'latest',
    };
    const normalized = Object.hasOwn(aliases, sort) ? aliases[sort] : sort;
    if (!['relevancy', 'likes', 'latest'].includes(normalized)) {
        throw new ArgumentError(
            `ohpm sort must be one of relevancy, likes, latest; got "${value}"`,
            'The OHPM public API currently rejects other sort keys.',
        );
    }
    return normalized;
}

export function packageUrl(name) {
    return `${OHPM_BASE}/#/cn/detail/${encodeURIComponent(name)}`;
}

async function fetchRegistry(path, label) {
    const signal = AbortSignal.timeout(15_000);
    try {
        const response = await fetch(`${OHPM_API}/v1/${path}`, {
            headers: { 'user-agent': UA, accept: 'application/json' }, signal, redirect: 'error',
        });
        if (response.status === 404) throw new EmptyResultError(label, 'Package or version not found.');
        if (!response.ok) {
            throw new CommandExecutionError(`${label} returned HTTP ${response.status}`,
                response.status === 429 ? 'Wait before retrying.' : 'Check the registry status and request parameters.');
        }
        const payload = await response.json();
        if (payload?.code !== 200 || payload.body == null) {
            throw new CommandExecutionError(`Invalid response from ${label}`, 'Check package and version, then retry.');
        }
        return payload.body;
    } catch (err) {
        if (err instanceof EmptyResultError || err instanceof CommandExecutionError) throw err;
        if (signal.aborted) throw new TimeoutError(label, 15, 'Check that ohpm.openharmony.cn is reachable.');
        throw new CommandExecutionError(`${label} request failed or returned invalid JSON`, 'Check registry availability and retry.');
    }
}

export function packagePage(page, label) {
    const total = count(page?.total);
    const rows = page?.rows;
    if (!Array.isArray(rows) || (page.total != null && (total == null || total < rows.length || (total > 0 && !rows.length)))) {
        throw new CommandExecutionError(`Inconsistent ${label} rows or total`, 'Check the OHPM registry response format.');
    }
    if (!rows.length) throw new EmptyResultError(label, 'No matching packages in the registry.');
    return { total, rows };
}

export async function searchPackages(query, limit, sort) {
    const params = new URLSearchParams({
        condition: query, pageNum: '1', pageSize: String(limit), sortedType: sort, isHomePage: 'false',
    });
    const { rows } = packagePage(await fetchRegistry(`search?${params}`, 'ohpm search'), 'ohpm search');
    if (rows.some(row => !isPackageName(row?.name) || (row.latestVersion != null && !isVersion(row.latestVersion)))) {
        throw new CommandExecutionError('Invalid OHPM search rows', 'Check the OHPM search response format.');
    }
    return rows;
}

export async function packageDetail(args, label) {
    const name = requirePackageName(args.name);
    const version = normalizeText(args.version);
    if (args.version != null && !isVersion(version)) {
        throw new ArgumentError('Invalid OHPM package version', 'Use a published version, for example 2.2.10.');
    }
    const path = [name, version].filter(Boolean).map(encodeURIComponent).join('/');
    const item = await fetchRegistry(`detail/${path}`, label);
    if (item.name !== name || !isVersion(item.version) || (version && item.version !== version)) {
        throw new CommandExecutionError('OHPM returned a different package or version', 'Check the package name and version.');
    }
    return item;
}

export async function hotKeywords() {
    const rows = await fetchRegistry('frequency', 'ohpm keywords');
    if (!Array.isArray(rows) || rows.some(word => typeof word !== 'string' || !word.trim())) {
        throw new CommandExecutionError('Invalid OHPM keyword.', 'Check the registry response format.');
    }
    if (!rows.length) throw new EmptyResultError('ohpm keywords', 'No current search keywords.');
    return rows;
}
