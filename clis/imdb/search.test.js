import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import './search.js';

describe('imdb search DOM fallback', () => {
    it('skips an image-only first anchor and reads the text-bearing title anchor', async () => {
        const { JSDOM } = await import('jsdom');
        const dom = new JSDOM(`
            <li class="ipc-metadata-list-summary-item">
                <a href="/title/tt0133093/?ref_=fn_al_tt_1"><img alt="Poster" /></a>
                <div>
                    <a href="/title/tt0133093/?ref_=fn_al_tt_1">The Matrix</a>
                    <span class="ipc-metadata-list-summary-item__li">1999</span>
                    <span class="ipc-metadata-list-summary-item__li">Movie</span>
                </div>
            </li>
        `, { url: 'https://www.imdb.com/find/?q=matrix', runScripts: 'outside-only' });

        const page = {
            goto: vi.fn().mockResolvedValue(undefined),
            wait: vi.fn().mockResolvedValue(undefined),
            evaluate: vi.fn().mockImplementation(async (script) => dom.window.eval(script)),
        };
        const rows = await getRegistry().get('imdb/search').func(page, { query: 'matrix', limit: 5 });
        dom.window.close();

        expect(rows).toEqual([
            {
                rank: 1,
                id: 'tt0133093',
                title: 'The Matrix',
                year: '1999',
                type: 'Movie',
                url: 'https://www.imdb.com/title/tt0133093/',
            },
        ]);
    });
});
