import { describe, expect, it, vi } from 'vitest';
// Run the built CLI formatter in this repo-only test without adding a public export.
import { emitFailure, emitResult } from '../../../dist/src/command-output.js';
import { browserFetch } from './browser-fetch.js';

const endpoint = 'https://www.douyin.com/api/test';
const loginHint = 'Please open Chrome or Chromium and log in to https://www.douyin.com';

function makeScriptPage(body, { status = 200, headers, envelope = false } = {}) {
    return {
        evaluate: vi.fn(async (script) => {
            const stubFetch = async () => new Response(body, { status, headers });
            const value = await new Function('fetch', `return (${script});`)(stubFetch);
            return envelope ? { session: 'site:douyin:test', data: value } : value;
        }),
    };
}

async function readOutput(page, url = endpoint, options) {
    const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    const originalExitCode = process.exitCode;
    try {
        await browserFetch(page, 'GET', url, options).then(emitResult, emitFailure);
        expect(stdout).toHaveBeenCalledTimes(1);
        return JSON.parse(stdout.mock.calls[0][0]);
    } finally {
        process.exitCode = originalExitCode;
        stdout.mockRestore();
    }
}

async function readFailure(page, url, options) {
    const output = await readOutput(page, url, options);
    expect(output.ok).toBe(false);
    return output.error;
}

describe('browserFetch', () => {
    it.each([false, true])('keeps success output unchanged (bridge envelope: %s)', async envelope => {
        const data = { status_code: 0, challenge_list: [], httpStatus: 403 };
        expect(await readOutput(makeScriptPage(JSON.stringify(data), { envelope }))).toEqual({ ok: true, data });
    });

    it('returns result even when no status_code field', async () => {
        const data = { some_field: 'value' };
        expect(await readOutput(makeScriptPage(JSON.stringify(data)))).toEqual({ ok: true, data });
    });

    it.each([
        ['plain text', 403, 'Blocked by ArgusSecurityPlugin Sign Invalid', undefined],
        ['JSON with distinct HTTP and business statuses', 403, '{"status_code":8,"status_msg":"Invalid request signature"}', 8],
        ['JSON business failure on HTTP 200', 200, '{"status_code":403,"message":"Signature verification failed"}', 403],
    ])('reports signature rejection in %s without a login hint', async (_label, httpStatus, body, businessCode) => {
        const error = await readFailure(makeScriptPage(body, { status: httpStatus, envelope: true }));
        expect(error).toMatchObject({
            code: 'SECURITY_BLOCK',
            message: expect.stringContaining('request signature'),
            hint: expect.stringContaining('Signing in again will not fix'),
            details: { reason: 'signature_rejected', httpStatus, ...(businessCode === undefined ? {} : { businessCode }) },
        });
        expect(error.hint).not.toBe(loginHint);
        if (businessCode === undefined) expect(error.details).not.toHaveProperty('businessCode');
        if (httpStatus === 200) expect(error.message).not.toContain('HTTP 403');
    });

    it.each([401, 403])('reports a bodyless HTTP %s as refused access, not a login requirement', async status => {
        expect(await readFailure(makeScriptPage('', { status }))).toMatchObject({
            code: 'COMMAND_EXEC',
            message: `Douyin API refused access to GET ${endpoint} (HTTP ${status})`,
            hint: 'Check whether this endpoint is accessible in the current browser session.',
            details: { httpStatus: status },
        });
    });

    it.each([
        [401, '{"message":"login required"}'],
        [200, '{"status_code":8,"status_msg":"请先登录"}'],
        [403, '<html><title>Sign in</title></html>'],
    ])('preserves AUTH_REQUIRED for an explicit login signal (HTTP %s)', async (status, body) => {
        expect(await readFailure(makeScriptPage(body, { status }))).toMatchObject({
            code: 'AUTH_REQUIRED', exitCode: 77, hint: loginHint,
        });
    });

    it.each([
        [403, '<html><title>CAPTCHA</title><p>Please log in after verification</p></html>'],
        [200, '<html><title>Verification</title></html>'],
        [403, '{"status_code":8,"status_msg":"请完成安全验证"}'],
    ])('reports CAPTCHA or verification separately (HTTP %s)', async (status, body) => {
        expect(await readFailure(makeScriptPage(body, { status }))).toMatchObject({
            code: 'SECURITY_BLOCK',
            hint: 'Complete the verification in your browser before retrying.',
            details: { reason: 'verification_required', httpStatus: status },
        });
    });

    it.each([403, 200])('does not infer a login problem from permission alone (HTTP %s)', async status => {
        const error = await readFailure(makeScriptPage('{"status_code":403,"status_msg":"permission denied"}', { status }));
        expect(error).toMatchObject({ code: 'COMMAND_EXEC', details: { httpStatus: status, businessCode: 403 } });
        expect(error.hint).not.toBe(loginHint);
        expect(error.message).toContain(status === 200 ? 'Douyin API error 403' : 'HTTP 403');
        if (status === 200) expect(error.message).not.toContain('HTTP 403');
    });

    it('does not treat script content or links as an explicit login requirement', async () => {
        const body = '<html><title>Forbidden</title><script>const reason = "login_required";</script><a href="/login?code=login_required">Help</a></html>';
        expect(await readFailure(makeScriptPage(body, { status: 403 }))).toMatchObject({
            code: 'COMMAND_EXEC', message: `Douyin API refused access to GET ${endpoint} (HTTP 403)`,
        });
    });

    it.each([undefined, '60', 'Mon, 21 Oct 2030 07:28:00 GMT'])('reports HTTP 429 as RATE_LIMITED (Retry-After: %s)', async retryAfter => {
        const headers = retryAfter === undefined ? {} : { 'Retry-After': retryAfter };
        const error = await readFailure(makeScriptPage('{"message":"login required"}', { status: 429, headers }));
        expect(error).toMatchObject({ code: 'RATE_LIMITED', exitCode: 75, details: { httpStatus: 429 } });
        expect(error.hint).toBe(retryAfter === undefined ? 'Wait before retrying.' : `Wait before retrying (Retry-After: ${retryAfter}).`);
        if (retryAfter === undefined) expect(error.details).not.toHaveProperty('retryAfter');
        else expect(error.details.retryAfter).toBe(retryAfter);
    });

    it('does not print the request query, response body or headers for an HTTP rejection', async () => {
        const url = `${endpoint}?a_bogus=secret-query#secret-fragment`;
        const body = JSON.stringify({ status_msg: `permission denied: ${url} Authorization: secret-header` });
        const page = makeScriptPage(body, { status: 403, headers: { 'Set-Cookie': 'session=secret-cookie' } });
        const error = await readFailure(page, url, { headers: { Authorization: 'secret-header' } });
        expect(error.message).toContain(endpoint);
        expect(JSON.stringify(error)).not.toContain('secret-');
    });

    it.each([
        ['', false],
        ['  \n  ', false],
        ['', true],
        ['null', false],
    ])('keeps the HTTP 200 empty response diagnostic for %j (bridge envelope: %s)', async (body, envelope) => {
        expect(await readFailure(makeScriptPage(body, { envelope }))).toMatchObject({
            code: 'COMMAND_EXEC', message: expect.stringContaining('Empty response from Douyin API'),
            hint: 'Check whether this endpoint still returns data on the Douyin page.',
        });
    });

    it('keeps a non-JSON HTTP 200 body as a parse failure', async () => {
        expect(await readFailure(makeScriptPage('<html>gateway</html>'))).toMatchObject({
            code: 'COMMAND_EXEC', message: expect.stringContaining('JSON parse failed'), details: { reason: 'parse', httpStatus: 200 },
        });
    });

    it('keeps the HTTP status when an empty body comes with 404', async () => {
        expect(await readFailure(makeScriptPage('', { status: 404 }))).toMatchObject({
            code: 'COMMAND_EXEC', message: expect.stringContaining('HTTP 404'), details: { httpStatus: 404 },
        });
    });

    it('throws a typed error on a malformed primitive response body', async () => {
        expect(await readFailure(makeScriptPage('"not-json-object"'))).toMatchObject({
            code: 'COMMAND_EXEC', message: expect.stringContaining('Malformed response from Douyin API'),
        });
    });

    it('runs a write once and preserves large JSON identifiers without rounding', async () => {
        const original = makeScriptPage('{"aweme_id":1900000000000000001,"status_code":0}');
        const page = { evaluateOnce: original.evaluate, evaluate: vi.fn() };
        await expect(browserFetch(page, 'POST', endpoint)).resolves.toMatchObject({ aweme_id: '1900000000000000001' });
        expect(page.evaluateOnce).toHaveBeenCalledTimes(1);
        expect(page.evaluate).not.toHaveBeenCalled();
    });

    it('preserves a nested page interruption without returning the browser diagnostic', async () => {
        const cause = Object.assign(new Error('diagnostic-only'), { code: 'detached_mid_command' });
        const page = { evaluate: vi.fn().mockRejectedValue(new Error('diagnostic-only', { cause })) };
        await expect(browserFetch(page, 'GET', endpoint)).rejects.toMatchObject({
            code: 'detached_mid_command', message: expect.not.stringContaining('diagnostic-only'),
        });
    });

    it('wraps a rejected browser evaluation', async () => {
        const page = { evaluate: vi.fn().mockRejectedValue(new SyntaxError('Unexpected token < in JSON')) };
        expect(await readFailure(page)).toMatchObject({
            code: 'COMMAND_EXEC', message: `Douyin API request failed (GET ${endpoint})`,
        });
    });
});

it.each([
    ['<html>private-example</html>', {}],
    ['{"status_code":404,"status_msg":"private-example"}', {}],
    ['{"status_code":"private-example"}', {}],
    ['error', { status: 429, headers: { 'Retry-After': 'private-example' } }],
])('keeps untrusted response text out of the failure envelope', async (body, options) => {
    const error = await readFailure(makeScriptPage(body, options));
    expect(JSON.stringify(error)).not.toContain('private-example');
});

it('points login guidance to the site used by the request', async () => {
    const body = '{"status_code":8,"status_msg":"请先登录"}';
    expect((await readFailure(makeScriptPage(body))).hint).toContain('https://www.douyin.com');
    expect((await readFailure(makeScriptPage(body), 'https://creator.douyin.com/api/test')).hint)
        .toContain('https://creator.douyin.com');
});

it.each(['network', 'timeout'])('distinguishes %s failures without depending on exception wording', async reason => {
    const page = {
        evaluate: script => new Function('fetch', `return (${script});`)((_url, { signal }) => {
            if (reason === 'network') throw new Error('unavailable');
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('unavailable'))));
        }),
    };
    expect(await readFailure(page, endpoint, { timeoutMs: 5 })).toMatchObject({ code: 'COMMAND_EXEC', details: { reason } });
});

it('fails as SECURITY_BLOCK instead of hanging when a stalled request ignores AbortController', async () => {
    const page = {
        evaluate: vi.fn(script => new Function('fetch', `return (${script});`)(() => new Promise(() => {}))),
    };
    const error = await readFailure(page, `${endpoint}?a_bogus=secret-token`, { timeoutMs: 20 });
    expect(error).toMatchObject({
        code: 'SECURITY_BLOCK',
        message: expect.stringMatching(/did not settle/),
        hint: expect.stringMatching(/verification/i),
        details: { reason: 'stalled' },
    });
    expect(JSON.stringify(error)).not.toContain('secret-token');
});

it('retries a detached GET once only when retryRead is explicitly opted in', async () => {
    const optedIn = {
        wait: vi.fn(),
        evaluateOnce: vi.fn()
            .mockRejectedValueOnce(new Error('Detached while handling command.'))
            .mockResolvedValueOnce({ httpStatus: 200, data: { status_code: 0, ok: true } }),
    };
    await expect(browserFetch(optedIn, 'GET', endpoint, { retryRead: true })).resolves.toEqual({ status_code: 0, ok: true });
    expect(optedIn.evaluateOnce).toHaveBeenCalledTimes(2);
    expect(optedIn.wait).toHaveBeenCalledTimes(1);

    const structuredDetach = {
        wait: vi.fn(),
        evaluateOnce: vi.fn()
            .mockRejectedValueOnce(Object.assign(new Error('diagnostic-only'), { code: 'detached_mid_command' }))
            .mockResolvedValueOnce({ httpStatus: 200, data: { status_code: 0, ok: true } }),
    };
    await expect(browserFetch(structuredDetach, 'GET', endpoint, { retryRead: true })).resolves.toEqual({ status_code: 0, ok: true });
    expect(structuredDetach.evaluateOnce).toHaveBeenCalledTimes(2);

    const secondDetach = {
        wait: vi.fn(),
        evaluateOnce: vi.fn().mockRejectedValue(Object.assign(new Error('Detached while handling command.'), { code: 'detached_mid_command' })),
    };
    await expect(browserFetch(secondDetach, 'GET', endpoint, { retryRead: true })).rejects.toMatchObject({
        code: 'detached_mid_command',
    });
    expect(secondDetach.evaluateOnce).toHaveBeenCalledTimes(2);

    const nonDetach = {
        wait: vi.fn(),
        evaluateOnce: vi.fn().mockRejectedValue(new Error('Execution context was destroyed')),
    };
    await expect(browserFetch(nonDetach, 'GET', endpoint, { retryRead: true })).rejects.toMatchObject({
        code: 'COMMAND_EXEC',
    });
    expect(nonDetach.evaluateOnce).toHaveBeenCalledTimes(1);

    const unknownOutcome = {
        wait: vi.fn(),
        evaluateOnce: vi.fn().mockRejectedValue(Object.assign(new Error('Detached while handling command.'), { code: 'command_result_unknown' })),
    };
    await expect(browserFetch(unknownOutcome, 'GET', endpoint, { retryRead: true })).rejects.toMatchObject({
        code: 'command_result_unknown',
    });
    expect(unknownOutcome.evaluateOnce).toHaveBeenCalledTimes(1);
});

it('never retries detach for default GET or for POST writes even if retryRead is passed', async () => {
    const defaultGet = {
        wait: vi.fn(),
        evaluateOnce: vi.fn().mockRejectedValue(new Error('Detached while handling command.')),
    };
    await expect(browserFetch(defaultGet, 'GET', endpoint)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(defaultGet.evaluateOnce).toHaveBeenCalledTimes(1);
    expect(defaultGet.wait).not.toHaveBeenCalled();

    const postWrite = {
        wait: vi.fn(),
        evaluateOnce: vi.fn().mockRejectedValue(new Error('Detached while handling command.')),
    };
    await expect(browserFetch(postWrite, 'POST', endpoint, { retryRead: true })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(postWrite.evaluateOnce).toHaveBeenCalledTimes(1);
    expect(postWrite.wait).not.toHaveBeenCalled();
});
