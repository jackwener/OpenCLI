import { describe, expect, it, vi } from 'vitest';
import './follow.js';
import './save.js';
import './unfollow.js';
import { getRegistry } from '@jackwener/opencli/registry';

/**
 * Run any instagram command evaluate script with a mock fetch, substituting
 * the given template args. Stubs document.cookie for the write commands.
 */
async function runCommandEvaluate(commandName, fetchFn, replacements) {
    const cmd = getRegistry().get('instagram/' + commandName);
    if (cmd.func) {
        const args = Object.fromEntries(Object.entries(replacements).map(([key, value]) => [key.match(/args\.(\w+)/)[1], JSON.parse(value)]));
        const page = { goto: vi.fn(), evaluate: async script => new Function('fetch', `return (${script})`)(async (...args) => {
            const response = await fetchFn(...args);
            return { ...response, text: response.text ?? (async () => JSON.stringify(await response.json())) };
        }) };
        return cmd.func(page, args);
    }

    let js = cmd.pipeline.find((s) => s.evaluate).evaluate;
    for (const [placeholder, value] of Object.entries(replacements)) {
        js = js.split(placeholder).join(value);
    }
    const originalFetch = globalThis.fetch;
    const hadDocument = 'document' in globalThis;
    const originalDocument = globalThis.document;
    globalThis.fetch = fetchFn;
    if (!hadDocument) {
        globalThis.document = { cookie: 'csrftoken=testtoken' };
    }
    vi.useFakeTimers();
    try {
        const pending = Promise.resolve().then(() => eval(js));
        pending.catch(() => {});
        await vi.runAllTimersAsync();
        return await pending;
    } finally {
        vi.useRealTimers();
        globalThis.fetch = originalFetch;
        if (hadDocument) {
            globalThis.document = originalDocument;
        } else {
            delete globalThis.document;
        }
    }
}

/**
 * Run the following evaluate script with a mock fetch in global scope.
 * Returns the resolved value.
 */
describe('instagram business-account endpoint fallback', () => {
    const gatedResponse = { ok: false, status: 400 };
    const feedResponse = {
        ok: true,
        json: () => Promise.resolve({
            user: { pk: '4213518589' },
            items: [{ pk: 'post_1', user: { pk: '41793412' }, caption: { text: 'pinned collab' } }],
        }),
    };

    it('follow resolves the owner id from the feed root, not the first item author', async () => {
        const fetchFn = vi.fn()
            .mockResolvedValueOnce(gatedResponse)
            .mockResolvedValueOnce(feedResponse)
            .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ status: 'ok', friendship_status: { following: true } }),
            });

        const result = await runCommandEvaluate('follow', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('bizaccount'),
        });

        expect(result).toEqual([{ status: 'Following', username: 'bizaccount' }]);
        expect(fetchFn.mock.calls[1][0]).toContain('/api/v1/feed/user/bizaccount/username/');
        expect(fetchFn.mock.calls[2][0]).toContain('/api/v1/friendships/create/4213518589/');
    });

    it('follow reports user not found on 404 without trying the fallback', async () => {
        const fetchFn = vi.fn().mockResolvedValueOnce({ ok: false, status: 404 });

        await expect(runCommandEvaluate('follow', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('ghostuser'),
        })).rejects.toThrow('User not found: ghostuser');
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('follow does not treat auth failures as business-account fallback', async () => {
        const fetchFn = vi.fn().mockResolvedValueOnce({ ok: false, status: 401 });

        await expect(runCommandEvaluate('follow', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('privateuser'),
        })).rejects.toThrow('HTTP 401 - make sure you are logged in to Instagram');
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('follow does not hide web_profile_info server failures behind the fallback', async () => {
        const fetchFn = vi.fn().mockResolvedValueOnce({ ok: false, status: 503 });

        await expect(runCommandEvaluate('follow', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('flakyuser'),
        })).rejects.toThrow('Instagram web_profile_info failed: HTTP 503');
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('follow reports feed drift instead of a missing user when the owner id is absent', async () => {
        const fetchFn = vi.fn()
            .mockResolvedValueOnce(gatedResponse)
            .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ items: [] }) });

        await expect(runCommandEvaluate('follow', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('bizaccount'),
        })).rejects.toThrow('Instagram feed returned no valid profile owner for: bizaccount');
    });

    it('follow rejects non-numeric feed owner ids instead of constructing a friendship URL', async () => {
        const fetchFn = vi.fn()
            .mockResolvedValueOnce(gatedResponse)
            .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ user: { pk: { bad: true } } }) });

        await expect(runCommandEvaluate('follow', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('bizaccount'),
        })).rejects.toThrow('Instagram feed returned no valid profile owner for: bizaccount');
        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('follow requires explicit friendship success evidence from the POST response', async () => {
        const fetchFn = vi.fn()
            .mockResolvedValueOnce(gatedResponse)
            .mockResolvedValueOnce(feedResponse)
            .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ status: 'ok', friendship_status: { following: false, outgoing_request: false } }),
            });

        await expect(runCommandEvaluate('follow', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('bizaccount'),
        })).rejects.toThrow('Instagram follow returned no success evidence');
    });

    it('unfollow requires a parseable ok response from the POST', async () => {
        const fetchFn = vi.fn()
            .mockResolvedValueOnce(gatedResponse)
            .mockResolvedValueOnce(feedResponse)
            .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ status: 'fail' }),
            });

        await expect(runCommandEvaluate('unfollow', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('bizaccount'),
        })).rejects.toThrow('Instagram unfollow returned no success evidence');
    });

    it('save typed-fails malformed feed item payloads before POSTing', async () => {
        const fetchFn = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ user: { pk: '4213518589' }, items: [{ caption: { text: 'missing pk' } }] }),
            });

        await expect(runCommandEvaluate('save', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('bizaccount'),
            '${{ args.index }}': '1',
        })).rejects.toThrow('Instagram feed-by-username returned malformed post row');
        expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('save requires ok status from the POST response', async () => {
        const fetchFn = vi.fn()
            .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ user: { pk: '4213518589' }, items: [{ pk: '98765', caption: { text: 'post' } }] }),
            })
            .mockResolvedValueOnce({
                ok: true,
                json: () => Promise.resolve({ status: 'fail' }),
            });

        await expect(runCommandEvaluate('save', fetchFn, {
            '${{ args.username | json }}': JSON.stringify('bizaccount'),
            '${{ args.index }}': '1',
        })).rejects.toThrow('Instagram save returned no success evidence');
    });
});
