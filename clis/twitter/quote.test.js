import { describe, expect, it, vi } from 'vitest';
import { ArgumentError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './quote.js';
import './reply.js';
import './post.js';

describe.each(['reply','quote'])('twitter %s validated navigation', mode => {
    const run = (page, args) => getRegistry().get('twitter/' + mode).func(page, { text: 'something', ...args });
    it.each(['https://x.com/alice/home', 'https://x.com.evil.com/alice/status/123', 'not a url'])(
        'validates %s before downloading images or navigating', async url => {
            const page = { goto: vi.fn() };
            const fetch = vi.fn();
            vi.stubGlobal('fetch', fetch);
            try {
                await expect(run(page, { url, 'image-url': 'https://example.com/banner.png' })).rejects.toThrow(ArgumentError);
                expect(page.goto).not.toHaveBeenCalled();
                expect(fetch).not.toHaveBeenCalled();
            } finally { vi.unstubAllGlobals(); }
        });

    it('rejects mutually exclusive file options', async () => {
        await expect(run({}, { url: 'https://x.com/i/status/123', image: 'a.png', 'image-url': 'https://example.com/a.png' }))
            .rejects.toThrow(ArgumentError);
    });

    it('preserves the exact target and propagates navigation interruptions', async () => {
        const error = new Error('interrupted');
        const page = { goto: vi.fn().mockRejectedValue(error) };
        const url = 'https://x.com/alice/status/123?s=20#test';
        await expect(run(page, { url })).rejects.toBe(error);
        expect(page.goto).toHaveBeenCalledTimes(1);
        const route = new URL(page.goto.mock.calls[0][0]);
        expect(route.origin + route.pathname).toBe('https://x.com/compose/post');
        expect(Object.fromEntries(route.searchParams)).toEqual(mode === 'quote' ? { url } : { in_reply_to: '123' });
    });
});

it.each(['post','reply','quote'])('requires a browser for twitter %s', async mode => {
    await expect(getRegistry().get('twitter/' + mode).func(null, {})).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});
