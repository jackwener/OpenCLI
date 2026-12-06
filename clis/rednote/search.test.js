import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { AuthRequiredError, CommandExecutionError } from '@jackwener/opencli/errors';
import { buildSearchExtractJs } from '../xiaohongshu/search.js';
import { command } from './search.js';

function createPageMock(evaluateResults) {
    const queue = [...evaluateResults];
    let activePage = 'tab-1';
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn(async () => queue.shift()),
        getActivePage: vi.fn(() => activePage),
        newTab: vi.fn().mockResolvedValue('tab-2'),
        setActivePage: vi.fn((id) => { activePage = id; }),
        selectTab: vi.fn(async (id) => { activePage = id; }),
        closeTab: vi.fn().mockResolvedValue(undefined),
    };
}

function makeRows(count, host = 'www.rednote.com') {
    return Array.from({ length: count }, (_, idx) => ({
        title: `Note ${idx + 1}`,
        author: `Author ${idx + 1}`,
        likes: String(idx + 5),
        url: `https://${host}/search_result/697f6c74000000002103de${String(idx + 10).padStart(2, '0')}?xsec_token=tok${idx}`,
        author_url: `https://${host}/user/profile/user${idx}`,
    }));
}

function makeHarvest(rows, diagOverrides = {}) {
    return {
        rows,
        diag: {
            securityBlock: false,
            stopReason: 'target',
            scrollHeight: 3000,
            clientHeight: 900,
            cardCount: rows.length,
            feedClientHeight: 2400,
            distinctCardTops: rows.length,
            rounds: 4,
            elapsedMs: 1200,
            ...diagOverrides,
        },
    };
}

describe('rednote search (#2901 scroll harvest)', () => {
    it('collects 30 rows via scroll harvesting without truncating to currently mounted DOM cards', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const rows = makeRows(31);
        const page = createPageMock(['content', makeHarvest(rows)]);

        try {
            const out = await command.func(page, { query: 'coffee', limit: 30 });
            expect(out).toHaveLength(30);
            expect(out[0]).toMatchObject({ rank: 1, title: 'Note 1', published_at: '2026-02-01' });
            expect(out[29]).toMatchObject({ rank: 30, title: 'Note 30' });
            expect(warnSpy).not.toHaveBeenCalled();
            expect(page.goto).toHaveBeenCalledTimes(1);
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('recovers once in a fresh tab when the initial render is collapsed', async () => {
        const collapsed = makeHarvest(makeRows(4), {
            feedClientHeight: 0,
            distinctCardTops: 1,
            stopReason: 'stagnated',
        });
        const recovered = makeHarvest(makeRows(25));
        const page = createPageMock(['content', collapsed, 'content', recovered]);

        const out = await command.func(page, { query: 'coffee', limit: 20 });
        expect(page.newTab).toHaveBeenCalledWith('https://www.rednote.com');
        expect(page.closeTab).toHaveBeenCalledWith('tab-1');
        expect(page.goto).toHaveBeenCalledTimes(2);
        expect(out).toHaveLength(20);
    });

    it('fails with a typed error if the masonry stays collapsed after fresh-tab recovery', async () => {
        const collapsed = makeHarvest(makeRows(4), {
            feedClientHeight: 0,
            distinctCardTops: 1,
            stopReason: 'stagnated',
        });
        const page = createPageMock(['content', collapsed, 'content', collapsed]);

        await expect(command.func(page, { query: 'coffee', limit: 20 })).rejects.toThrow(
            CommandExecutionError,
        );
    });

    it('warns on stderr when fewer rows than --limit are returned', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const partial = makeHarvest(makeRows(8), { stopReason: 'stagnated' });
        const page = createPageMock(['content', partial]);

        try {
            const out = await command.func(page, { query: 'coffee', limit: 30 });
            expect(out).toHaveLength(8);
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(warnSpy.mock.calls[0][0]).toContain('Requested 30 result(s)');
            expect(warnSpy.mock.calls[0][0]).toContain('collected 8');
        } finally {
            warnSpy.mockRestore();
        }
    });

    it('throws AuthRequiredError on login wall', async () => {
        const page = createPageMock(['login_wall']);
        await expect(command.func(page, { query: 'coffee', limit: 10 })).rejects.toThrow(AuthRequiredError);
    });

    it('normalizes the English "Like" zero-count label to "0" during card extraction', () => {
        const dom = new JSDOM(
            `<section class="note-item">
               <a class="cover mask" href="/search_result/697f6c74000000002103de10?xsec_token=t1"><span>Zero Like Note</span></a>
               <a class="author" href="/user/profile/a1"><span class="name">Tester</span></a>
               <span class="count">Like</span>
             </section>`,
            { runScripts: 'outside-only', url: 'https://www.rednote.com/search_result?keyword=coffee' },
        );
        try {
            const el = dom.window.document.querySelector('section.note-item');
            el.getBoundingClientRect = () => ({ width: 100, height: 100, top: 0 });
            const extracted = dom.window.eval(buildSearchExtractJs('www.rednote.com'));
            expect(extracted).toHaveLength(1);
            expect(extracted[0].likes).toBe('0');
        } finally {
            dom.window.close();
        }
    });
});
