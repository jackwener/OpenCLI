import { afterEach, expect, it, vi } from 'vitest';
import { getRegistry, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import './limits.js';
import './estimate.js';

const estimate = getRegistry().get('primitive-systems/estimate');
const limits = getRegistry().get('primitive-systems/limits');
const batch = { seconds: '600,20', 'job-timeout': 600, 'max-attempts': 2, runs: 30 };
const quote = {
    currency: 'USD', runs: 30, billedSecondsPerRun: 660, chargeUsdPerRun: 0.066,
    holdUsdPerRun: 0.132, totalUsdBeforeCreditsAndTax: 1.98,
};

function endpoint(reply) {
    const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25' } }))
        .mockResolvedValueOnce(new Response(null, { status: 202 }))
        .mockResolvedValueOnce(reply);
    vi.stubGlobal('fetch', fetch);
    return fetch;
}

function result(structuredContent) {
    return Response.json({ jsonrpc: '2.0', id: 2, result: { structuredContent } });
}

afterEach(() => vi.unstubAllGlobals());

it('sends only numeric estimates to the public tool and separates holds from charges', async () => {
    const fetch = endpoint(result({ ...quote, guidance: 'untrusted text' }));
    expect(estimate).toMatchObject({ strategy: Strategy.PUBLIC, browser: false, access: 'read' });
    expect(await estimate.func(batch)).toEqual([{
        runs: 30, billed_seconds_per_run: 660, charge_usd_per_run: 0.066,
        hold_usd_per_run: 0.132, total_usd_before_credits_and_tax: 1.98,
    }]);
    for (const [url, options] of fetch.mock.calls) {
        expect(url).toBe('https://primitivesystems.dev/mcp');
        expect(options).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error' });
        expect(new Headers(options.headers).has('authorization')).toBe(false);
    }
    const calls = fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(calls.map(c => c.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    expect(calls[1]).not.toHaveProperty('id');
    expect(calls[2].params).toEqual({
        name: 'estimate_job',
        arguments: { timeoutSeconds: 600, maxAttempts: 2, attemptSeconds: [600, 20], runs: 30 },
    });
});

it('preserves false capability flags and separates input, return and file sizes', async () => {
    const fetch = endpoint(result({
        runtime: 'Node.js 24', nativeDependencies: false, internet: false,
        limits: {
            inputBytes: 262144, outputBytes: 65536, artifactBytes: 52428800, timeoutSeconds: 3600,
            maxAttempts: 3, projectConcurrency: 1, projectBacklog: 10,
        },
    }));
    expect(limits).toMatchObject({ strategy: Strategy.PUBLIC, browser: false, access: 'read' });
    const [row] = await limits.func({});
    expect(row).toEqual({
        runtime: 'Node.js 24', native_dependencies: false, internet: false,
        input_bytes: 262144, output_bytes: 65536, artifact_bytes: 52428800,
        timeout_seconds: 3600, max_attempts: 3, project_concurrency: 1, project_backlog: 10,
    });
    expect(JSON.parse(fetch.mock.calls[2][1].body).params).toEqual({ name: 'job_limits', arguments: {} });
});

it.each([
    { seconds: '1,,3' }, { seconds: '3.5' }, { seconds: '0' }, { seconds: '661' },
    { 'max-attempts': 1 }, { 'job-timeout': 3601 }, { runs: 1000001 },
])('rejects an impossible workload before making any request (%j)', async override => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(estimate.func({ ...batch, ...override })).rejects.toBeInstanceOf(ArgumentError);
    expect(fetch).not.toHaveBeenCalled();
});

it.each([
    new Response(null, { status: 429 }),
    Response.json({ jsonrpc: '2.0', id: 2, result: { isError: true, structuredContent: quote } }),
    Response.json({ jsonrpc: '2.0', id: 3, result: { structuredContent: quote } }),
    result({ ...quote, runs: 1 }),
    result({ ...quote, holdUsdPerRun: null }),
])('never reports a partial or mismatched quote as a price', async reply => {
    endpoint(reply);
    await expect(estimate.func(batch)).rejects.toBeInstanceOf(CommandExecutionError);
});

it('does not infer capacity if the server omits a limit', async () => {
    endpoint(result({ runtime: 'Node.js 24', internet: false, nativeDependencies: false, limits: {} }));
    await expect(limits.func({})).rejects.toBeInstanceOf(CommandExecutionError);
});
