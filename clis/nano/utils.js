// Shared helpers for the nano adapter: one public Nano (XNO) node RPC, address /
// hash validation, and exact raw -> XNO conversion.
//
// Nano amounts are integers in "raw" (1 XNO = 10^30 raw), larger than
// Number.MAX_SAFE_INTEGER, so they are converted with BigInt and returned as
// decimal strings: no float rounding.
import {
    ArgumentError,
    CommandExecutionError,
    EmptyResultError,
} from '@jackwener/opencli/errors';

export const NANO_RPC_URL = 'https://node.somenano.com/proxy';
export const NANO_RPC_HOST = 'node.somenano.com';
export const EXPLORER_BASE = 'https://nanexplorer.com/nano';

// nano_ / xrb_ prefix, then 60 base32 characters (52 for the public key, the first being 1 or 3, + 8 checksum).
// The checksum itself is checked by the node, which answers "Bad account number".
const ADDRESS_RE = /^(?:nano|xrb)_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/;
const HASH_RE = /^[0-9A-Fa-f]{64}$/;
const RAW_PER_XNO = 10n ** 30n;

export function requireAddress(value, command) {
    const address = String(value ?? '').trim();
    if (!ADDRESS_RE.test(address)) {
        throw new ArgumentError(
            `${command}: "${value ?? ''}" is not a Nano address`,
            'A Nano address looks like nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3',
        );
    }
    return address;
}

export function requireHash(value, command) {
    const hash = String(value ?? '').trim();
    if (!HASH_RE.test(hash)) {
        throw new ArgumentError(
            `${command}: "${value ?? ''}" is not a Nano block hash`,
            'A block hash is 64 hexadecimal characters, as listed by `opencli nano history`.',
        );
    }
    return hash.toUpperCase();
}

export function requireLimit(value, fallback, max) {
    const n = value === undefined || value === null || value === '' ? fallback : Number(value);
    if (!Number.isInteger(n) || n < 1 || n > max) {
        throw new ArgumentError(`limit must be an integer between 1 and ${max} (got "${value}")`);
    }
    return n;
}

/** Exact raw -> XNO decimal string ("1000000000000000000000000000000" -> "1"). */
export function rawToXno(raw) {
    const text = String(raw ?? '');
    if (!/^\d+$/.test(text)) {
        throw new CommandExecutionError(`nano node returned a malformed amount: "${text}"`);
    }
    const value = BigInt(text);
    const whole = value / RAW_PER_XNO;
    const frac = (value % RAW_PER_XNO).toString().padStart(30, '0').replace(/0+$/, '');
    return frac ? `${whole}.${frac}` : whole.toString();
}

/** Node local_timestamp (seconds; "0" when the node has no record) -> ISO 8601 or ''. */
export function isoFromSeconds(seconds) {
    const n = Number(seconds);
    return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : '';
}

export const accountUrl = (address) => `${EXPLORER_BASE}/accounts/${address}`;
export const blockUrl = (hash) => `${EXPLORER_BASE}/blocks/${hash}`;

const ARGUMENT_ERRORS = new Set(['Bad account number', 'Invalid block hash', 'Bad hash number']);

/**
 * POST one RPC action. Node errors come back as HTTP 200 with {"error": "..."}:
 * `notFound` lists the ones that mean "nothing there" (EmptyResultError).
 */
export async function nanoRpc(body, command, { notFound = [] } = {}) {
    let resp;
    try {
        resp = await fetch(NANO_RPC_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': 'opencli/1.0 (+https://github.com/jackwener/opencli)',
            },
            body: JSON.stringify(body),
        });
    } catch (error) {
        throw new CommandExecutionError(`${command} request failed: ${error?.message || error}`);
    }
    if (resp.status === 429) {
        throw new CommandExecutionError(
            `${command}: the public node returned HTTP 429 (rate limited)`,
            'The node allows a few thousand requests per day per client. Wait and retry.',
        );
    }
    if (!resp.ok) {
        // The proxy reports node-side failures (e.g. a timeout) as {"error": "..."} with HTTP 5xx.
        let detail = '';
        try {
            const body = await resp.json();
            if (body?.error) detail = `: ${body.error}`;
        } catch {
            // not JSON; the status alone is the message
        }
        throw new CommandExecutionError(`${command} failed: HTTP ${resp.status}${detail}`);
    }
    let data;
    try {
        data = await resp.json();
    } catch (error) {
        throw new CommandExecutionError(`${command}: node returned malformed JSON: ${error?.message || error}`);
    }
    if (!data || typeof data !== 'object') {
        throw new CommandExecutionError(`${command}: node returned an empty payload`);
    }
    if (data.error) {
        const message = String(data.error);
        if (notFound.includes(message)) {
            throw new EmptyResultError(command, message);
        }
        if (ARGUMENT_ERRORS.has(message)) {
            throw new ArgumentError(`${command}: ${message}`);
        }
        throw new CommandExecutionError(`${command}: node returned error: ${message}`);
    }
    return data;
}
