import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { CliError } from '@jackwener/opencli/errors';
import { JSDOM } from 'jsdom';
import { buildSuggestExtractJs } from './suggest.js';

function markVisible(el) {
    el.getBoundingClientRect = () => ({ width: 80, height: 28, top: 0, left: 0 });
}

// Shape captured from both the classic /search_result and the AI /search_result_ai layouts
// on 2026-10-18: a refinement tab row under the filter bar (first tab is the active base
// query) and one or more "大家都在搜" blocks interleaved with the note cards.
function resultPageMarkup({ tags = ['综合', '何同学', '原理', '图纸'], trending = [['中文机械打字机', '林语堂的明快打字机'], ['有中文打字机吗', '林语堂的明快打字机']] } = {}) {
    const tabRow = tags.map((tag, index) => `<button class="tab${index === 0 ? ' active' : ''}"><span>${tag}</span></button>`).join('');
    const blocks = trending.map((items) => `
      <div class="query-note-wrapper">
        <div class="query-note-header"><span class="query-note-header-text">大家都在搜</span></div>
        <div class="query-note-list">
          ${items.map((item) => `<div class="query-note-item"><div class="item-wrapper"><img class="item-cover" src="about:blank"><span class="item-text">${item}</span></div></div>`).join('')}
        </div>
      </div>`).join('');
    return `
      <div class="reds-sticky-box sticky tag-search-sticky-ai">
        <div class="scroll-container tab-scroll-container"><div class="content-container">${tabRow}</div></div>
      </div>
      <div class="feeds-container">
        <section class="note-item"><a href="/search_result/68e90be80000000004022e66">note</a></section>
        ${blocks}
      </div>`;
}

function runExtract(markup, { query = 'test', url = `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(query)}`, prepare } = {}) {
    const dom = new JSDOM(`<body>${markup}</body>`, { url });
    try {
        const { document } = dom.window;
        if (prepare) {
            prepare(document);
        }
        else {
            for (const el of document.querySelectorAll('.tab, .query-note-item, .query-note-item .item-text')) {
                markVisible(el);
            }
        }
        return Function('document', 'window', `return (${buildSuggestExtractJs(query)})`)(document, dom.window);
    }
    finally {
        dom.window.close();
    }
}

describe('xiaohongshu suggest extraction', () => {
    it('lists refinement tags first, then trending queries, skipping the active base tab', () => {
        expect(runExtract(resultPageMarkup())).toEqual([
            { suggestion: '何同学', type: 'refinement' },
            { suggestion: '原理', type: 'refinement' },
            { suggestion: '图纸', type: 'refinement' },
            { suggestion: '中文机械打字机', type: 'trending' },
            { suggestion: '林语堂的明快打字机', type: 'trending' },
            { suggestion: '有中文打字机吗', type: 'trending' },
        ]);
    });

    it('accepts double-encoded keywords on the /search_result_ai route', () => {
        const rows = runExtract(resultPageMarkup({ tags: ['综合', '原理'], trending: [['测评']] }), {
            query: '明快打字机',
            url: `https://www.xiaohongshu.com/search_result_ai?keyword=${encodeURIComponent(encodeURIComponent('明快打字机'))}`,
        });
        expect(rows).toEqual([
            { suggestion: '原理', type: 'refinement' },
            { suggestion: '测评', type: 'trending' },
        ]);
    });

    it('returns changed when the active URL does not match the requested query or route', () => {
        expect(runExtract(resultPageMarkup(), {
            query: '明快打字机',
            url: 'https://www.xiaohongshu.com/search_result?keyword=other',
        })).toEqual({ status: 'changed' });
        expect(runExtract(resultPageMarkup(), {
            query: '明快打字机',
            url: 'https://www.xiaohongshu.com/explore',
        })).toEqual({ status: 'changed' });
        expect(runExtract(resultPageMarkup(), {
            query: 'test',
            url: 'https://www.xiaohongshu.com/search_result?keyword=test&keyword=other',
        })).toEqual({ status: 'changed' });
    });

    it('ignores collapsed tab rows, collapsed query-note-items, and blank items', () => {
        const rows = runExtract(resultPageMarkup({ tags: ['综合', '原理', '隐藏'], trending: [['', '可见测评', '折叠测评']] }), {
            prepare: (document) => {
                const tabs = [...document.querySelectorAll('.tab')];
                markVisible(tabs[1]);
                // tabs[2] stays 0x0 (collapsed/offscreen render)
                const items = [...document.querySelectorAll('.query-note-item')];
                markVisible(items[0]);
                markVisible(items[0].querySelector('.item-text'));
                markVisible(items[1]);
                markVisible(items[1].querySelector('.item-text'));
                // items[2] stays 0x0 even if its label were measured
                markVisible(items[2].querySelector('.item-text'));
            },
        });
        expect(rows).toEqual([
            { suggestion: '原理', type: 'refinement' },
            { suggestion: '可见测评', type: 'trending' },
        ]);
    });

    it('filters hidden refinement tabs and .query-note-item nodes (aria-hidden, opacity, visibility, display)', () => {
        const rows = runExtract(resultPageMarkup({
            tags: ['综合', '保留标签', 'aria标签', '透明标签', '不可见标签', '隐藏标签'],
            trending: [['保留热搜', 'aria热搜', '透明热搜', '近透明热搜', '不可见热搜', 'display热搜', '父容器隐藏']],
        }), {
            prepare: (document) => {
                for (const el of document.querySelectorAll('.tab, .query-note-item, .query-note-item .item-text')) {
                    markVisible(el);
                }
                const tabs = [...document.querySelectorAll('.tab')];
                tabs[2].setAttribute('aria-hidden', 'true');
                tabs[3].style.opacity = '0';
                tabs[4].style.visibility = 'hidden';
                tabs[5].style.display = 'none';

                const items = [...document.querySelectorAll('.query-note-item')];
                items[1].setAttribute('aria-hidden', 'true');
                items[2].style.opacity = '0';
                items[3].style.opacity = '0.00001';
                items[4].style.visibility = 'hidden';
                items[5].style.display = 'none';
                items[6].querySelector('.item-wrapper').setAttribute('aria-hidden', 'true');
            },
        });
        expect(rows).toEqual([
            { suggestion: '保留标签', type: 'refinement' },
            { suggestion: '保留热搜', type: 'trending' },
        ]);
    });

    it('returns no rows when the page has neither block', () => {
        expect(runExtract('<section class="note-item"><a href="/explore/x">x</a></section>')).toEqual([]);
    });

    it('rejects an empty or whitespace query in buildSuggestExtractJs', () => {
        expect(() => buildSuggestExtractJs('')).toThrowError(expect.objectContaining({ code: 'ARGUMENT' }));
        expect(() => buildSuggestExtractJs('   \t ')).toThrowError(expect.objectContaining({ code: 'ARGUMENT' }));
    });
});

function createSuggestPage(extractResult, { withEvaluateOnce = true } = {}) {
    const evaluateImpl = async (script) => {
        const source = String(script);
        if (source.includes('search-icon')) return { status: 'ok', detail: '/search_result' };
        if (source.includes('findNoteCard')) return 'content';
        if (source.includes('query-note-item')) return extractResult;
        throw new Error(`Unexpected evaluate script: ${source.slice(0, 40)}`);
    };
    const evaluate = vi.fn(evaluateImpl);
    const page = {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate,
    };
    if (withEvaluateOnce) {
        page.evaluateOnce = vi.fn(evaluateImpl);
    }
    return page;
}

describe('xiaohongshu suggest command', () => {
    it('opens the in-site search via evaluateOnce like `search`, trims query, and returns ranked rows with declared columns', async () => {
        const cmd = getRegistry().get('xiaohongshu/suggest');
        expect(cmd?.func).toBeTypeOf('function');
        expect(cmd.columns).toEqual(['rank', 'suggestion', 'type']);
        expect(cmd.access).toBe('read');
        const page = createSuggestPage([
            { suggestion: '何同学', type: 'refinement' },
            { suggestion: '中文机械打字机', type: 'trending' },
        ]);
        const rows = await cmd.func(page, { query: '  明快打字机  ', limit: 20 });
        expect(rows).toEqual([
            { rank: 1, suggestion: '何同学', type: 'refinement' },
            { rank: 2, suggestion: '中文机械打字机', type: 'trending' },
        ]);
        expect(page.goto).toHaveBeenCalledWith('https://www.xiaohongshu.com/explore');
        expect(page.evaluateOnce).toHaveBeenCalledWith(expect.stringContaining('search-icon'));
        expect(page.evaluateOnce).toHaveBeenCalledWith(expect.stringContaining(JSON.stringify('明快打字机')));
        expect(page.evaluate).toHaveBeenCalledWith(expect.stringContaining('findNoteCard'));
        expect(page.evaluate).toHaveBeenCalledWith(expect.stringContaining('query-note-item'));
    });

    it('rejects empty or whitespace-only query with ArgumentError before any navigation', async () => {
        const cmd = getRegistry().get('xiaohongshu/suggest');
        for (const badQuery of ['', '   ', '\t\n', undefined]) {
            const untouched = createSuggestPage([]);
            await expect(cmd.func(untouched, { query: badQuery, limit: 20 })).rejects.toMatchObject({ code: 'ARGUMENT' });
            expect(untouched.goto).not.toHaveBeenCalled();
            expect(untouched.evaluate).not.toHaveBeenCalled();
            expect(untouched.evaluateOnce).not.toHaveBeenCalled();
        }
    });

    it('applies --limit after ranking and rejects an invalid limit before navigating', async () => {
        const cmd = getRegistry().get('xiaohongshu/suggest');
        const page = createSuggestPage([
            { suggestion: 'a', type: 'refinement' },
            { suggestion: 'b', type: 'refinement' },
            { suggestion: 'c', type: 'trending' },
        ]);
        expect(await cmd.func(page, { query: 'q', limit: 2 })).toHaveLength(2);
        const untouched = createSuggestPage([]);
        await expect(cmd.func(untouched, { query: 'q', limit: 0 })).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(untouched.goto).not.toHaveBeenCalled();
    });

    it('fails typed with target_navigated when the page navigated away or query changed before extraction', async () => {
        const cmd = getRegistry().get('xiaohongshu/suggest');
        await expect(cmd.func(createSuggestPage({ status: 'changed' }), { query: '明快打字机', limit: 20 }))
            .rejects.toMatchObject({ code: 'target_navigated' });
    });

    it('fails typed when the result page renders neither refinement tags nor trending queries', async () => {
        const cmd = getRegistry().get('xiaohongshu/suggest');
        await expect(cmd.func(createSuggestPage([]), { query: 'q', limit: 20 })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    });

    it('fails typed on a malformed extraction payload instead of emitting partial rows', async () => {
        const cmd = getRegistry().get('xiaohongshu/suggest');
        await expect(cmd.func(createSuggestPage([{ suggestion: 'ok', type: 'refinement' }, { nope: true }]), { query: 'q', limit: 20 }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('shape') });
        await expect(cmd.func(createSuggestPage([{ suggestion: 'ok', type: 'other' }]), { query: 'q', limit: 20 }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC', message: expect.stringContaining('shape') });
    });

    it('maps a login wall during the content wait to AUTH_REQUIRED', async () => {
        const cmd = getRegistry().get('xiaohongshu/suggest');
        const page = createSuggestPage([]);
        page.evaluate.mockImplementation(async (script) => {
            const source = String(script);
            if (source.includes('findNoteCard')) return 'login_wall';
            throw new Error('unexpected');
        });
        await expect(cmd.func(page, { query: 'q', limit: 20 })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    });

    it('wraps unexpected browser errors via pageReadError and preserves browser lifetime codes', async () => {
        const cmd = getRegistry().get('xiaohongshu/suggest');
        const lifetimePage = createSuggestPage([]);
        lifetimePage.evaluateOnce.mockRejectedValueOnce(
            Object.assign(new Error('raw internal bridge detail'), { code: 'command_result_unknown' }),
        );
        const lifetimeErr = await cmd.func(lifetimePage, { query: 'q', limit: 20 }).catch((e) => e);
        expect(lifetimeErr).toBeInstanceOf(CliError);
        expect(lifetimeErr.code).toBe('command_result_unknown');
        expect(lifetimeErr.message).not.toContain('raw internal bridge detail');

        const genericPage = createSuggestPage([]);
        genericPage.evaluate.mockRejectedValueOnce(new Error('raw transport failure'));
        const genericErr = await cmd.func(genericPage, { query: 'q', limit: 20 }).catch((e) => e);
        expect(genericErr).toBeInstanceOf(CliError);
        expect(genericErr.code).toBe('COMMAND_EXEC');
        expect(genericErr.message).not.toContain('raw transport failure');
    });
});
