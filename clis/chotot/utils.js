/**
 * Shared helpers for the Chợ Tốt (chotot.com) adapter.
 *
 * Chợ Tốt is a Vietnamese classifieds marketplace. Its website reads a public
 * JSON gateway that needs no login, cookie or signature.
 */
import { ArgumentError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

export const CHOTOT_DOMAIN = 'www.chotot.com';
const GATEWAY = 'https://gateway.chotot.com';
const LISTING_HOSTS = new Set(['chotot.com', 'www.chotot.com', 'xe.chotot.com', 'www.nhatot.com', 'www.vieclamtot.com']);

// `st` codes of the listing API: s = for sale, u = for rent, k = wanted to buy, h = wanted to rent.
export const AD_TYPE_CODES = { sale: 's', rent: 'u', wanted: 'k,h', all: 's,u,k,h' };
const AD_TYPE_NAMES = { s: 'sale', u: 'rent', k: 'wanted_buy', h: 'wanted_rent' };

/**
 * GET a gateway path as JSON. HTTP 404 means "no such listing / no filters for
 * this category", so it becomes EmptyResultError; every other failure is a
 * CommandExecutionError that carries the API's own message.
 */
export async function chototFetch(path, command, emptyHint) {
    let resp;
    let text;
    try {
        resp = await fetch(`${GATEWAY}${path}`, { headers: { Accept: 'application/json' } });
        text = await resp.text();
    }
    catch (err) {
        throw new CommandExecutionError(`${command} network error: ${err?.message || err}`, 'Check your network connection and try again.');
    }
    if (resp.status === 404 && emptyHint) throw new EmptyResultError(command, emptyHint);
    let body = null;
    try {
        body = JSON.parse(text);
    }
    catch {
        // Reported below: with the HTTP status, or as a non-JSON body.
    }
    if (!resp.ok) {
        const detail = body?.message ? `: ${body.message}` : '';
        throw new CommandExecutionError(
            `${command} HTTP ${resp.status}${detail}`,
            resp.status === 429 ? 'Chợ Tốt is rate limiting requests; wait and retry.' : undefined,
        );
    }
    if (!body || typeof body !== 'object') throw new CommandExecutionError(`${command} returned a non-JSON body`);
    return body;
}

function requireObject(value, label) {
    if (!value || typeof value !== 'object') {
        throw new CommandExecutionError(`chotot ${label} payload has an unexpected shape`, 'The Chợ Tốt API may have changed.');
    }
    return value;
}

/** Lowercase, strip Vietnamese diacritics and the leading "Tp" / "Thành phố" / "Tỉnh". */
function fold(value) {
    return String(value ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/gi, 'd')
        .toLowerCase()
        .trim()
        .replace(/^(tp\.?|thanh pho|tinh)\s+/, '');
}

/** Resolve an ID or a name (with or without diacritics); unknown and ambiguous names are errors. */
export function resolveEntry(entries, input, label, listCommand) {
    const raw = String(input).trim();
    const byId = entries.find((e) => e.id === raw);
    if (byId) return byId;
    const needle = fold(raw);
    if (!needle) throw new ArgumentError(`chotot ${label} cannot be empty`);
    const exact = entries.filter((e) => fold(e.name) === needle);
    const matches = exact.length ? exact : entries.filter((e) => fold(e.name).includes(needle));
    if (matches.length === 1) return matches[0];
    if (matches.length === 0) {
        throw new ArgumentError(`chotot: unknown ${label} "${raw}"`, `Run "${listCommand}" to list valid values.`);
    }
    throw new ArgumentError(
        `chotot: ambiguous ${label} "${raw}"`,
        `Use an ID. Matches: ${matches.map((e) => `${e.id}=${e.name}`).join(', ')}`,
    );
}

export async function loadRegions() {
    const data = await chototFetch('/v1/public/web-proxy-api/loadRegionsV2', 'chotot regions');
    const regions = requireObject(data.regionFollowId?.entities?.regions, 'regions');
    return Object.values(regions).map((r) => ({
        id: String(r.id),
        name: r.name,
        areas: Object.values(r.area ?? {}).map((a) => ({ id: String(a.id), name: a.name })),
    }));
}

export async function loadCategories() {
    const data = await chototFetch('/v1/public/web-proxy-api/loadC2CCategories', 'chotot categories');
    const parents = requireObject(data.allCategoryFollowUrl?.entities, 'categories');
    const seen = new Map();
    for (const parent of Object.values(parents)) {
        const parentId = String(parent.id);
        if (!seen.has(parentId)) seen.set(parentId, { id: parentId, name: parent.name, parent_id: null });
        for (const sub of Object.values(parent.subCategories?.entities ?? {})) {
            const id = String(sub.id);
            if (!seen.has(id)) seen.set(id, { id, name: sub.name, parent_id: parentId });
        }
    }
    return [...seen.values()];
}

/** Whole VND amount; accepts plain digits or grouped thousands ("5.000.000"), rejects "5.5". */
export function parsePrice(value, flag) {
    if (value === undefined || value === null) return null;
    const raw = String(value).trim();
    if (!/^(\d+|\d{1,3}([.,_ ]\d{3})+)$/.test(raw)) {
        throw new ArgumentError(`chotot search --${flag} must be a whole number of VND, got "${value}"`, `For example: --${flag} 5000000`);
    }
    return Number(raw.replace(/\D/g, ''));
}

/** Accept a bare listing ID or a listing URL on a Chợ Tốt site. */
export function parseListingId(input) {
    const raw = String(input ?? '').trim();
    if (/^\d+$/.test(raw)) return raw;
    let url = null;
    try {
        url = new URL(raw);
    }
    catch {
        // Not a URL: rejected below.
    }
    const id = url && LISTING_HOSTS.has(url.hostname) ? url.pathname.match(/\/(\d+)\.htm$/)?.[1] : null;
    if (!id) {
        throw new ArgumentError(`chotot item: "${input}" is not a listing ID or a Chợ Tốt listing URL`, 'For example: 135388561 or https://www.chotot.com/135388561.htm');
    }
    return id;
}

function labelledValues(params) {
    return Object.fromEntries((params ?? []).map((p) => [p.label, p.value]));
}

/** Fields shared by a search row and a detail row. Values the API leaves out stay null. */
export function adToRow(ad, params) {
    if (!ad?.list_id) throw new CommandExecutionError('chotot listing has no list_id', 'The Chợ Tốt API may have changed.');
    return {
        id: String(ad.list_id),
        ad_type: AD_TYPE_NAMES[ad.type] ?? ad.type ?? null,
        title: ad.subject ?? null,
        price: ad.price ?? null,
        price_text: ad.price_string || null,
        area: ad.area_name || null,
        region: ad.region_name || null,
        seller: ad.account_name || null,
        // The API sends company_ad only for shops and leaves it out for private sellers.
        seller_type: ad.company_ad ? 'shop' : 'personal',
        posted_at: ad.list_time ? new Date(ad.list_time).toISOString() : null,
        details: labelledValues(params),
        url: `https://www.chotot.com/${ad.list_id}.htm`,
    };
}
