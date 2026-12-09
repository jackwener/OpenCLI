import { describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { JSDOM } from 'jsdom';
import {
    __test__,
    buildScrollHarvestJs,
    buildSearchExtractJs,
    buildScrollUntilJs,
    mergeHarvestedRow,
    noteIdToDate,
    noteKeyFromUrl,
    noteUrlInfo,
    shouldStopScrolling,
    usableRowCount,
} from './search.js';

function markVisible(el) {
    el.getBoundingClientRect = () => ({ width: 100, height: 100, top: 0 });
}
function createPageMock(evaluateResults) {
    const queuedResults = [...evaluateResults];
    const evaluate = vi.fn(async (script) => {
        if (String(script).includes('search-icon')) {
            return { status: 'ok' };
        }
        if (String(script).includes('const requestedFilters =')) {
            return { status: 'ok' };
        }
        return queuedResults.shift();
    });
    let activePage = 'page-old';
    const page = {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate,
        snapshot: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        typeText: vi.fn().mockResolvedValue(undefined),
        pressKey: vi.fn().mockResolvedValue(undefined),
        scrollTo: vi.fn().mockResolvedValue(undefined),
        getFormState: vi.fn().mockResolvedValue({ forms: [], orphanFields: [] }),
        wait: vi.fn().mockResolvedValue(undefined),
        tabs: vi.fn().mockResolvedValue([]),
        getActivePage: vi.fn(() => activePage),
        newTab: vi.fn().mockResolvedValue('page-new'),
        setActivePage: vi.fn((pageId) => {
            activePage = pageId;
        }),
        selectTab: vi.fn(async (pageId) => {
            activePage = pageId;
        }),
        closeTab: vi.fn().mockResolvedValue(undefined),
        networkRequests: vi.fn().mockResolvedValue([]),
        consoleMessages: vi.fn().mockResolvedValue([]),
        scroll: vi.fn().mockResolvedValue(undefined),
        autoScroll: vi.fn().mockResolvedValue(undefined),
        installInterceptor: vi.fn().mockResolvedValue(undefined),
        getInterceptedRequests: vi.fn().mockResolvedValue([]),
        getCookies: vi.fn().mockResolvedValue([]),
        screenshot: vi.fn().mockResolvedValue(''),
        waitForCapture: vi.fn().mockResolvedValue(undefined),
    };
    return page;
}
function harvestPayload(rows, diag = {}) {
    return {
        rows,
        diag: {
            securityBlock: false,
            stopReason: 'target',
            scrollHeight: 2818,
            clientHeight: 900,
            cardCount: rows.length,
            feedClientHeight: 2509,
            distinctCardTops: rows.length,
            ...diag,
        },
    };
}
function noteCard({ id, title = '', likes = '0', signed = false, host = 'www.xiaohongshu.com' }) {
    const token = signed ? '?xsec_token=signed-token' : '';
    return `
      <section class="note-item">
        <a class="cover mask" href="https://${host}/explore/${id}${token}"><span>${title}</span></a>
        <div class="title">${title}</div>
        <a class="author" href="/user/profile/author123"><span class="name">作者</span></a>
        <span class="count like-count">${likes}</span>
      </section>
    `;
}

function createCollapsedAiSearchPage({ activeSort = '综合', previousResults } = {}) {
    const ids = Array.from({ length: 5 }, (_, index) => `68e90be80000000004022e6${index}`);
    const entry = (index, displayTitle = `Note ${index + 1}`) => ({
        id: ids[index],
        xsecToken: 'fixture-note-token',
        noteCard: {
            displayTitle,
            user: { nickname: 'Author', userId: '68e90be80000000004022e99' },
            interactInfo: index === 3 ? { likedCount: '42', collectedCount: 0, commentCount: '5' } : {},
        },
    });
    const filterGroups = FILTER_FIXTURE.map(([group, choices], index) =>
        `<div class="filters"><span>${group}</span><div class="tag-container">
          <div class="tags active">${index === 0 ? activeSort : choices[0]}</div>
        </div></div>`,
    ).join('');
    const dom = new JSDOM(`<div id="app">
      <div class="filter ai-chat-filter"><div class="filter-panel">${filterGroups}</div></div>
      <div class="feeds-container">
      ${noteCard({ id: ids[0], title: 'Note 1', signed: true })}
      ${noteCard({ id: ids[1], title: 'Note 2', signed: true })}
    </div></div>`, { url: 'https://www.xiaohongshu.com/search_result_ai?keyword=%25E6%25B5%258B%25E8%25AF%2595' });
    const { document } = dom.window;
    document.querySelectorAll('section, .filter-panel, .filters, .tags').forEach(markVisible);
    dom.window.scrollBy = vi.fn();
    const store = {
        searchValue: '测试',
        state: 'success',
        feeds: [entry(0), entry(1)],
        hasMore: true,
        loadMore: vi.fn(),
    };
    if (previousResults === 'with suggestion') {
        store.feeds.push({ id: 'suggestion' }, entry(2));
    }
    document.querySelector('#app').__vue_app__ = {
        config: { globalProperties: { $pinia: { _s: new Map([['search', store]]) } } },
    };

    const page = createPageMock(['content', 'content']);
    page.nativeClick = vi.fn(async (_x, _y, beforePress) => beforePress());
    const defaultEvaluate = page.evaluate.getMockImplementation();
    page.evaluate.mockImplementation(async (script) => {
        if (previousResults && script.includes('const requestedFilters =')) {
            if (!script.includes('const clickTarget = null')) {
                if (previousResults === 'with suggestion') {
                    const tag = document.querySelector('.filters .tags');
                    tag.classList.remove('active');
                    document.elementFromPoint = () => tag;
                    try {
                        return await Function('document', 'window', 'getComputedStyle', `return (${script})`)(
                            document, dom.window, dom.window.getComputedStyle.bind(dom.window),
                        );
                    } finally {
                        tag.classList.add('active');
                    }
                }
                return {
                    status: 'ok',
                    previousFeedIds: previousResults === 'same' ? ids.slice(0, 3) : ids.slice(2, 4),
                };
            }
            if (script.includes('const clickedIndex = -1')) return { status: 'click', index: 0, x: 1, y: 1 };
        }
        if (!script.includes('const targetCount =')) return defaultEvaluate(script);
        return Function('document', 'window', 'location', 'getComputedStyle', `return (${script})`)(
            document, dom.window, dom.window.location, dom.window.getComputedStyle.bind(dom.window),
        );
    });
    return { dom, page, store, entry };
}

const FILTER_FIXTURE = [
    ['排序依据', ['综合', '最新', '最多点赞', '最多评论', '最多收藏']],
    ['笔记类型', ['不限', '视频', '图文']],
    ['发布时间', ['不限', '一天内', '一周内', '半年内']],
    ['搜索范围', ['不限', '已看过', '未看过', '已关注']],
    ['位置距离', ['不限', '同城', '附近']],
];

function createFilterBehaviorPage(options = {}) {
    const filterMarkup = options.layout === 'ai-chat'
        ? '<div class="ai-chat-inner"><div class="filter ai-chat-filter"><span>筛选</span></div></div>'
        : '<div class="search-layout__top"><div class="filter"><span>筛选</span></div></div>';
    const dom = new JSDOM(`
      <body>
        ${filterMarkup}
        <div class="search-layout__main"><div class="feeds-container"></div></div>
      </body>
    `, { url: 'https://www.xiaohongshu.com/search_result?keyword=test' });
    const { document } = dom.window;
    const state = Object.fromEntries(FILTER_FIXTURE.map(([group, choices]) => [group, choices[0]]));
    Object.assign(state, options.initial || {});
    const clicks = [];
    const triggerEvents = [];
    const harvestStates = [];
    let panelRenders = 0;
    let geometry = 1000;
    let trigger = document.querySelector('.filter');
    const main = document.querySelector('.search-layout__main');
    const feeds = document.querySelector('.feeds-container');
    markVisible(trigger);
    Object.defineProperty(document.body, 'innerText', {
        configurable: true,
        get: () => document.body.textContent || '',
    });
    Object.defineProperty(document.documentElement, 'scrollHeight', {
        configurable: true,
        get: () => options.unstableGeometry ? geometry++ : geometry,
    });
    Object.defineProperty(feeds, 'clientHeight', { configurable: true, value: 640 });

    const renderResults = (empty = false) => {
        main.innerHTML = empty
            ? '<div class="search-empty-wrapper">没有筛选到相关内容</div>'
            : noteCard({ id: '68e90be80000000004022e66', title: '相同首条', likes: '8' });
        for (const element of main.querySelectorAll('section.note-item, .search-empty-wrapper')) markVisible(element);
        if (!empty) {
            for (const element of main.querySelectorAll('a, .title, .author, .count')) markVisible(element);
        }
    };
    renderResults(false);

    const renderPanel = () => {
        document.querySelector('.filter-panel')?.remove();
        const panel = document.createElement('div');
        panel.className = 'filter-panel';
        for (const [groupIndex, [groupLabel, choices]] of FILTER_FIXTURE.entries()) {
            const group = document.createElement('div');
            group.className = 'filters';
            const label = document.createElement('span');
            label.textContent = groupLabel;
            group.append(label);
            const container = document.createElement('div');
            container.className = 'tag-container';
            for (const [choiceIndex, choice] of choices.entries()) {
                if (options.missing === `${groupLabel}/${choice}`) continue;
                const copies = options.ghosts || options.ambiguous === `${groupLabel}/${choice}` ? 2 : 1;
                for (let copy = 0; copy < copies; copy++) {
                    const option = document.createElement('div');
                    option.className = `tags${state[groupLabel] === choice ? ' active' : ''}`;
                    const optionLabel = document.createElement('span');
                    optionLabel.textContent = choice;
                    option.append(optionLabel);
                    // The native input stub dispatches events directly. A production
                    // regression to synthetic option.click() must remain observable.
                    option.click = () => {
                        clicks.push('SYNTHETIC');
                        option.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
                    };
                    if (options.ghosts && copy === 0) {
                        if (options.ghosts !== 'opacity') option.setAttribute('aria-hidden', 'true');
                        if (options.ghosts !== 'aria') option.style.opacity = '0.00001';
                        option.addEventListener('click', () => clicks.push('GHOST'));
                    }
                    option.addEventListener('click', (event) => {
                        event.stopPropagation();
                        if (!option.isConnected) {
                            clicks.push('DETACHED');
                            return;
                        }
                        clicks.push(`${groupLabel}/${choice}`);
                        const closeOnSelect = options.closeOnSelect === true ||
                            options.closeOnSelect === `${groupLabel}/${choice}`;
                        if (closeOnSelect) panel.remove();
                        if (options.locationDenied && groupLabel === '位置距离' && choice !== '不限') {
                            const toast = document.createElement('div');
                            toast.textContent = '请开启浏览器地理位置权限';
                            document.body.append(toast);
                            return;
                        }
                        if (options.inactive === `${groupLabel}/${choice}`) return;
                        state[groupLabel] = choice;
                        if (!closeOnSelect) renderPanel();
                        const loading = document.createElement('div');
                        loading.className = 'filter-loading';
                        loading.setAttribute('aria-busy', 'true');
                        main.append(loading);
                        setTimeout(() => {
                            renderResults(options.emptyOn === `${groupLabel}/${choice}`);
                            if (options.resetOnSettle?.after === `${groupLabel}/${choice}`) {
                                state[options.resetOnSettle.group] = options.resetOnSettle.value;
                                if (document.querySelector('.filter-panel')) renderPanel();
                            }
                            if (options.wallOnSettle === 'captcha') {
                                dom.window.history.pushState({}, '', '/website-login/captcha');
                            }
                            if (options.wallOnSettle === 'security') {
                                const wall = document.createElement('div');
                                wall.textContent = '请求太频繁，请稍后再试';
                                document.body.append(wall);
                            }
                            if (options.wallOnSettle === 'login') {
                                const login = document.createElement('button');
                                login.id = 'login-btn';
                                login.textContent = '登录';
                                markVisible(login);
                                document.body.append(login);
                            }
                            if (options.closeOnSettle) document.querySelector('.filter-panel')?.remove();
                        }, 300);
                    });
                    container.append(option);
                    markVisible(option);
                    markVisible(optionLabel);
                    const rect = {
                        left: 20 + choiceIndex * 120,
                        top: 20 + groupIndex * 50,
                        width: 100,
                        height: 30,
                    };
                    option.getBoundingClientRect = () => rect;
                    optionLabel.getBoundingClientRect = () => rect;
                }
            }
            group.append(container);
            panel.append(group);
            markVisible(group);
            markVisible(label);
            markVisible(container);
        }
        trigger.append(panel);
        panelRenders++;
        markVisible(panel);
    };
    const bindTrigger = (element, remount = Boolean(options.remountOnOpen)) => {
        let remountBeforeOpen = remount;
        let openingTimer;
        markVisible(element);
        element.addEventListener('click', () => {
            if (!element.isConnected) {
                triggerEvents.push('detached');
                return;
            }
            const panel = document.querySelector('.filter-panel');
            if (panel) {
                triggerEvents.push('close');
                panel.remove();
            }
            else if (openingTimer !== undefined) {
                triggerEvents.push('cancel');
                clearTimeout(openingTimer);
                openingTimer = undefined;
            }
            else if (remountBeforeOpen) {
                triggerEvents.push('remount');
                trigger = element.cloneNode(true);
                element.replaceWith(trigger);
                bindTrigger(trigger, false);
            }
            else {
                triggerEvents.push('open');
                if (options.openDelay || options.remountOnOpen) {
                    openingTimer = setTimeout(() => {
                        openingTimer = undefined;
                        remountBeforeOpen = Boolean(options.remountOnOpen);
                        renderPanel();
                    }, options.openDelay || 250);
                }
                else renderPanel();
            }
        });
    };
    bindTrigger(trigger);

    const overlay = document.createElement('div');
    overlay.className = 'filter-overlay';
    let hitOverlay = options.hitOverlay;
    if (hitOverlay) document.body.append(overlay);
    document.elementFromPoint = (x, y) => {
        if (hitOverlay) return overlay;
        const option = Array.from(document.querySelectorAll('.filter-panel .tags')).find((element) => {
            if (element.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
            for (let node = element; node; node = node.parentElement) {
                const style = dom.window.getComputedStyle(node);
                if (style.display === 'none' || style.visibility === 'hidden' ||
                    (style.opacity !== '' && Number(style.opacity) < 0.01)) return false;
            }
            const rect = element.getBoundingClientRect();
            return x >= rect.left && x < rect.left + rect.width && y >= rect.top && y < rect.top + rect.height;
        });
        return option?.querySelector('span') || null;
    };

    const page = createPageMock([]);
    if (options.nativeClick !== false) {
        page.nativeClick = vi.fn(async (x, y, beforePress) => {
            if (options.overlayOnMove) {
                document.body.append(overlay);
                hitOverlay = true;
            }
            await beforePress();
            const target = document.elementFromPoint(x, y);
            if (!target) throw new Error(`No filter control at ${x}, ${y}`);
            target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
        });
    }
    page.evaluate.mockImplementation(async (script) => {
        const source = String(script);
        if (source.includes('search-icon')) return { status: 'ok' };
        if (source.includes('findNoteCard')) return 'content';
        if (source.includes('const requestedFilters =')) {
            return Function(
                'document',
                'window',
                'getComputedStyle',
                'setTimeout',
                `return (${source})`,
            )(
                document,
                dom.window,
                dom.window.getComputedStyle.bind(dom.window),
                setTimeout,
            );
        }
        if (source.includes('const targetCount =')) {
            harvestStates.push({ ...state });
            const empty = Boolean(document.querySelector('.search-empty-wrapper'));
            return harvestPayload(empty ? [] : [{
                title: state['排序依据'],
                author: '作者',
                likes: '8',
                url: 'https://www.xiaohongshu.com/search_result/68e90be80000000004022e66',
                author_url: '',
            }], { stopReason: empty ? 'exhausted' : 'target' });
        }
        throw new Error(`Unexpected evaluate script: ${source.slice(0, 40)}`);
    });
    page.filterState = state;
    page.filterClicks = clicks;
    page.filterTriggerEvents = triggerEvents;
    page.filterHarvestStates = harvestStates;
    page.panelRenderCount = () => panelRenders;
    page.closeFilterPanel = () => document.querySelector('.filter-panel')?.remove();
    return page;
}

async function runFilterCommand(page, args) {
    const command = getRegistry().get('xiaohongshu/search');
    const settled = command.func(page, { query: '美食', limit: 1, ...args }).then(
        (value) => ({ value }),
        (error) => ({ error }),
    );
    await vi.runAllTimersAsync();
    const outcome = await settled;
    if (outcome.error) throw outcome.error;
    return outcome.value;
}

async function runHarvestFrames(frames, { target = frames.length, stallsBeforeAdvance = 0, layout = 'classic' } = {}) {
    const dom = new JSDOM('<body></body>', {
        url: 'https://www.xiaohongshu.com/search_result?keyword=test',
    });
    const { document } = dom.window;
    const root = document.documentElement;
    const viewport = 600;
    const innerScroller = layout === 'ai-chat' ? document.createElement('div') : null;
    if (innerScroller) {
        innerScroller.className = 'search-layout-wrapper';
        innerScroller.style.overflowY = 'auto';
        document.body.append(innerScroller);
    }
    let frameIndex = 0;
    let scrollTop = 0;
    let scrollCalls = 0;
    let rootScrollCalls = 0;
    const scrollDeltas = [];

    const currentFrame = () => frames[frameIndex];
    const render = () => {
        const frame = currentFrame();
        const markup = frame.securityBlock
            ? '<main>请求太频繁，请稍后再试</main>'
            : frame.cards.map(noteCard).join('');
        if (innerScroller) innerScroller.innerHTML = markup;
        else document.body.innerHTML = markup;
        for (const el of document.querySelectorAll('section.note-item')) markVisible(el);
    };
    render();

    Object.defineProperty(document.body, 'innerText', {
        configurable: true,
        get: () => document.body.textContent || '',
    });
    for (const el of [root, document.body]) {
        Object.defineProperty(el, 'scrollHeight', {
            configurable: true,
            get: () => innerScroller ? viewport : currentFrame().height,
        });
        Object.defineProperty(el, 'scrollTop', {
            configurable: true,
            get: () => scrollTop,
            set: (value) => { scrollTop = Number(value) || 0; },
        });
    }
    if (innerScroller) {
        Object.defineProperty(innerScroller, 'scrollHeight', {
            configurable: true,
            get: () => currentFrame().height,
        });
        Object.defineProperty(innerScroller, 'clientHeight', { configurable: true, value: viewport });
        Object.defineProperty(innerScroller, 'scrollTop', {
            configurable: true,
            get: () => scrollTop,
            set: (value) => {
                scrollTop = Number(value) || 0;
                scrollCalls++;
                scrollDeltas.push(scrollTop);
                if (scrollCalls > stallsBeforeAdvance && frameIndex < frames.length - 1) {
                    frameIndex++;
                    scrollTop = Math.min(scrollTop, Math.max(0, currentFrame().height - viewport));
                    render();
                }
            },
        });
    }
    Object.defineProperty(root, 'clientHeight', { configurable: true, value: viewport });
    Object.defineProperty(dom.window, 'innerHeight', { configurable: true, value: viewport });
    Object.defineProperty(dom.window, 'scrollY', { configurable: true, get: () => scrollTop });
    Object.defineProperty(dom.window, 'pageYOffset', { configurable: true, get: () => scrollTop });
    dom.window.scrollBy = (_x, delta) => {
        rootScrollCalls++;
        scrollCalls++;
        scrollDeltas.push(delta);
        if (!innerScroller && scrollCalls > stallsBeforeAdvance && frameIndex < frames.length - 1) {
            frameIndex++;
            scrollTop = Math.min(scrollTop + delta, Math.max(0, currentFrame().height - viewport));
            render();
        }
    };

    const immediateTimeout = (resolve) => {
        resolve();
        return 1;
    };
    const script = buildScrollHarvestJs('www.xiaohongshu.com', target, {
        maxRounds: 12,
        budgetMs: 30_000,
        step: 900,
    });
    const result = await Function(
        'document',
        'window',
        'getComputedStyle',
        'setTimeout',
        `return (${script})`,
    )(
        document,
        dom.window,
        dom.window.getComputedStyle.bind(dom.window),
        immediateTimeout,
    );
    return { result, scrollDeltas, rootScrollCalls };
}
describe('xiaohongshu search', () => {
    it('submits the query through the visible search UI and waits for the SPA result layout', async () => {
        vi.useFakeTimers();
        try {
            const dom = new JSDOM(`
              <body>
                <input id="search-input">
                <button class="search-icon">Search</button>
                <section class="note-item"><a href="/explore/old">Old result</a></section>
              </body>
            `, { url: 'https://www.xiaohongshu.com/explore' });
            const { document } = dom.window;
            const input = document.querySelector('#search-input');
            const button = document.querySelector('.search-icon');
            markVisible(input);
            markVisible(button);
            let inputEvents = 0;
            let clicked = false;
            input.addEventListener('input', () => inputEvents++);
            button.addEventListener('click', () => {
                clicked = true;
                dom.window.history.pushState({}, '', '/search_result?keyword=测试');
                const filter = document.createElement('div');
                filter.className = 'filter ai-chat-filter';
                document.body.append(filter);
            });
            const script = __test__.buildInSiteSearchJs('测试');
            const pending = Function(
                'document', 'location', 'HTMLInputElement', 'Event', 'setTimeout',
                `return (${script})`,
            )(document, dom.window.location, dom.window.HTMLInputElement, dom.window.Event, setTimeout);

            await vi.runAllTimersAsync();
            await expect(pending).resolves.toMatchObject({ status: 'ok', detail: '/search_result' });
            expect(input.value).toBe('测试');
            expect(inputEvents).toBe(1);
            expect(clicked).toBe(true);
        }
        finally {
            vi.useRealTimers();
        }
    });

    it.each([
        ['hidden clones', 'ok'],
        ['duplicate input', 'layout'],
        ['duplicate button', 'layout'],
        ['disabled button', 'layout'],
        ['cards only', 'ok'],
        ['login after click', 'auth'],
        ['captcha after click', 'security_block'],
        ['wrong query', 'timeout'],
    ])('handles %s without unsafe or premature submission', async (scenario, expected) => {
        vi.useFakeTimers();
        const dom = new JSDOM('<input id="search-input"><button class="search-icon">Search</button>', {
            url: 'https://www.xiaohongshu.com/explore',
        });
        try {
            const { document } = dom.window;
            const input = document.querySelector('input');
            const button = document.querySelector('button');
            markVisible(input);
            markVisible(button);
            const cloneClick = vi.fn();
            if (scenario === 'hidden clones' || scenario.startsWith('duplicate')) {
                const container = document.createElement('div');
                if (scenario === 'hidden clones') container.style.opacity = '0';
                for (const control of scenario === 'duplicate input' ? [input] : scenario === 'duplicate button' ? [button] : [input, button]) {
                    const clone = control.cloneNode(true);
                    markVisible(clone);
                    clone.addEventListener('click', cloneClick);
                    container.append(clone);
                }
                document.body.prepend(container);
            }
            if (scenario === 'disabled button') button.disabled = true;
            const click = vi.fn(() => {
                dom.window.history.pushState({}, '', scenario === 'captcha after click'
                    ? '/website-login/captcha' : '/search_result?keyword=' + (scenario === 'wrong query' ? 'old' : '测试'));
                const card = document.createElement('section');
                card.className = 'note-item';
                document.body.append(card);
                if (scenario === 'login after click') {
                    const login = document.createElement('button');
                    login.id = 'login-btn';
                    markVisible(login);
                    document.body.append(login);
                }
            });
            button.addEventListener('click', click);
            const pending = Function('document', 'location', 'HTMLInputElement', 'Event', 'setTimeout',
                `return (${__test__.buildInSiteSearchJs('测试')})`)(
                document, dom.window.location, dom.window.HTMLInputElement, dom.window.Event, setTimeout,
            );
            await vi.runAllTimersAsync();
            await expect(pending).resolves.toMatchObject({ status: expected });
            expect(cloneClick).not.toHaveBeenCalled();
            expect(click).toHaveBeenCalledTimes(expected === 'layout' ? 0 : 1);
        }
        finally {
            dom.window.close();
            vi.useRealTimers();
        }
    });

    function createAiLayoutSearchDom({ routeKeyword = '测试' } = {}) {
        // AI-search homepage: the classic input/button exist but render at 0x0; the live control is a
        // textarea with a near-transparent honeypot clone stacked under it. Submit is Enter, and the
        // SPA lands on /search_result_ai with the keyword percent-encoded twice.
        const dom = new JSDOM(`
          <body>
            <input id="search-input">
            <div class="search-icon"></div>
            <div class="textarea-wrapper">
              <textarea name="aiSearchTextarea" aria-hidden="true" tabindex="-1" style="opacity: 1e-05"></textarea>
              <textarea id="search-input-in-feeds" name="aiSearchTextarea" data-hp-bound="1"></textarea>
            </div>
          </body>
        `, { url: 'https://www.xiaohongshu.com/explore' });
        const { document } = dom.window;
        const [clone, textarea] = document.querySelectorAll('textarea');
        markVisible(clone);
        markVisible(textarea);
        const classicClick = vi.fn();
        document.querySelector('.search-icon').addEventListener('click', classicClick);
        const cloneEvents = vi.fn();
        for (const type of ['input', 'keydown', 'click']) clone.addEventListener(type, cloneEvents);
        let inputEvents = 0;
        textarea.addEventListener('input', () => inputEvents++);
        const submit = vi.fn((event) => {
            if (event.key !== 'Enter') return;
            dom.window.history.pushState({}, '', `/search_result_ai?keyword=${encodeURIComponent(encodeURIComponent(routeKeyword))}&source=web_explore_feed`);
            const filter = document.createElement('div');
            filter.className = 'filter ai-chat-filter';
            document.body.append(filter);
        });
        textarea.addEventListener('keydown', submit);
        return { dom, document, textarea, classicClick, cloneEvents, submit, inputEvents: () => inputEvents };
    }

    function runInSiteSearch(dom, document, query) {
        return Function('document', 'location', 'HTMLInputElement', 'Event', 'setTimeout',
            `return (${__test__.buildInSiteSearchJs(query)})`)(
            document, dom.window.location, dom.window.HTMLInputElement, dom.window.Event, setTimeout,
        );
    }

    it('submits through the AI-layout textarea with Enter and accepts the double-encoded /search_result_ai route', async () => {
        vi.useFakeTimers();
        const fixture = createAiLayoutSearchDom();
        try {
            const pending = runInSiteSearch(fixture.dom, fixture.document, '测试');
            await vi.runAllTimersAsync();
            await expect(pending).resolves.toMatchObject({ status: 'ok', detail: '/search_result_ai' });
            expect(fixture.textarea.value).toBe('测试');
            expect(fixture.inputEvents()).toBe(1);
            expect(fixture.submit).toHaveBeenCalledTimes(1);
            expect(fixture.classicClick).not.toHaveBeenCalled();
            expect(fixture.cloneEvents).not.toHaveBeenCalled();
        }
        finally {
            fixture.dom.window.close();
            vi.useRealTimers();
        }
    });

    it('still times out when the AI route carries a different keyword', async () => {
        vi.useFakeTimers();
        const fixture = createAiLayoutSearchDom({ routeKeyword: '别的' });
        try {
            const pending = runInSiteSearch(fixture.dom, fixture.document, '测试');
            await vi.runAllTimersAsync();
            await expect(pending).resolves.toMatchObject({ status: 'timeout', detail: '/search_result_ai' });
        }
        finally {
            fixture.dom.window.close();
            vi.useRealTimers();
        }
    });

    function runDirectLanding(url, body, query = '测试') {
        const dom = new JSDOM(`<body>${body}</body>`, { url });
        for (const card of dom.window.document.querySelectorAll('section')) markVisible(card);
        const pending = Function('document', 'location', 'setTimeout',
            `return (${__test__.buildAwaitDirectSearchJs(query)})`)(
            dom.window.document, dom.window.location, setTimeout,
        );
        return { dom, pending };
    }

    it.each([
        ['the classic result page for the query', 'https://www.xiaohongshu.com/search_result?keyword=%E6%B5%8B%E8%AF%95&source=web_search_result_notes', 'ok'],
        ['a redirect back to the explore feed', 'https://www.xiaohongshu.com/explore', 'timeout'],
        ['a result page for another keyword', 'https://www.xiaohongshu.com/search_result?keyword=%E5%88%AB%E7%9A%84', 'timeout'],
        ['a captcha redirect', 'https://www.xiaohongshu.com/website-login/captcha?redirectPath=x', 'security_block'],
    ])('direct landing check accepts only the result page for the query: %s', async (_name, url, expected) => {
        vi.useFakeTimers();
        // Explore feed cards also match the generic note-card selectors, so the
        // route and keyword checks are what keep them out of search results.
        const { dom, pending } = runDirectLanding(url, '<section class="note-item"><a href="/explore/68e90be80000000004022e66">feed</a></section>');
        try {
            await vi.runAllTimersAsync();
            await expect(pending).resolves.toMatchObject({ status: expected });
        }
        finally {
            dom.window.close();
            vi.useRealTimers();
        }
    });

    function createEntryPageMock({ inSite, direct, rows = [] }) {
        const page = createPageMock(['content', harvestPayload(rows)]);
        const queued = page.evaluate.getMockImplementation();
        page.evaluate.mockImplementation(async (script) => {
            const source = String(script);
            if (source.includes('search-icon')) return inSite;
            if (source.includes('decodedKeyword')) return direct;
            return queued(script);
        });
        return page;
    }

    it.each([
        'search_input_not_available',
        'ambiguous_search_input',
        'ambiguous_or_missing_search_button',
    ])('falls back to the direct result URL when the homepage reports %s before submitting', async (detail) => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const url = 'https://www.xiaohongshu.com/search_result/68e90be80000000004022e66?xsec_token=test-token&xsec_source=';
        const page = createEntryPageMock({
            inSite: { status: 'layout', detail },
            direct: { status: 'ok', detail: '/search_result' },
            rows: [{ title: '机器学习实习', author: '作者', likes: '9', url, author_url: '' }],
        });

        const result = await cmd.func(page, { query: '机器学习 实习', limit: 1 });
        expect(page.goto.mock.calls.map(([target]) => target)).toEqual([
            'https://www.xiaohongshu.com/explore',
            'https://www.xiaohongshu.com/search_result?keyword=%E6%9C%BA%E5%99%A8%E5%AD%A6%E4%B9%A0%20%E5%AE%9E%E4%B9%A0&source=web_search_result_notes',
        ]);
        expect(result).toMatchObject([{ rank: 1, title: '机器学习实习', url }]);
    });

    it.each([
        [{ status: 'timeout', detail: '/explore' }, 'TIMEOUT'],
        [{ status: 'security_block', detail: '/website-login/captcha' }, 'SECURITY_BLOCK'],
        [{ status: 'auth', detail: 'login_wall' }, 'AUTH_REQUIRED'],
    ])('does not load the result URL after the homepage path ends in %o', async (inSite, code) => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createEntryPageMock({ inSite, direct: { status: 'ok', detail: '/search_result' } });

        await expect(cmd.func(page, { query: '特斯拉', limit: 1 })).rejects.toMatchObject({ code });
        expect(page.goto.mock.calls.map(([target]) => target)).toEqual(['https://www.xiaohongshu.com/explore']);
    });

    it.each([
        [{ status: 'timeout', detail: '/explore' }, 'TIMEOUT', /direct result page/],
        [{ status: 'security_block', detail: '/website-login/captcha' }, 'SECURITY_BLOCK', /security controls/],
        [{ status: 'unexpected', detail: 'x' }, 'COMMAND_EXEC', /search_input_not_available.*direct result page did not load/],
    ])('fails typed when the direct fallback lands on %o', async (direct, code, message) => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createEntryPageMock({ inSite: { status: 'layout', detail: 'search_input_not_available' }, direct });

        await expect(cmd.func(page, { query: '特斯拉', limit: 1 })).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
        expect(page.goto).toHaveBeenCalledTimes(2);
    });

    it('rejects invalid limit before browser navigation', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock([]);

        await expect(cmd.func(page, { query: '特斯拉', limit: 0 })).rejects.toMatchObject({
            code: 'ARGUMENT',
            message: expect.stringContaining('--limit'),
        });
        expect(page.goto).not.toHaveBeenCalled();
    });
    it('rejects invalid filter values before browser navigation', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock([]);

        await expect(cmd.func(page, { query: '特斯拉', limit: 5, sort: 'oldest' })).rejects.toMatchObject({
            code: 'ARGUMENT',
            message: expect.stringContaining('--sort'),
        });
        expect(page.goto).not.toHaveBeenCalled();
    });
    it('throws a clear error when the search page is blocked by a login wall', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        expect(cmd?.func).toBeTypeOf('function');
        const page = createPageMock([
            // First evaluate: MutationObserver wait (login wall detected)
            'login_wall',
        ]);
        await expect(cmd.func(page, { query: '特斯拉', limit: 5 })).rejects.toThrow('Xiaohongshu search results are blocked behind a login wall');
        // No scroll-until / autoScroll call when a login wall is detected early.
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(page.autoScroll).not.toHaveBeenCalled();
    });
    it('unwraps a browser-bridge envelope before handling login-wall wait result', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock([
            { session: 'site:xiaohongshu', data: 'login_wall' },
        ]);

        await expect(cmd.func(page, { query: '特斯拉', limit: 5 })).rejects.toMatchObject({
            code: 'AUTH_REQUIRED',
            message: expect.stringContaining('blocked behind a login wall'),
        });
        expect(page.evaluate).toHaveBeenCalledTimes(2);
    });
    it('returns ranked results with search_result url and author_url preserved', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        expect(cmd?.func).toBeTypeOf('function');
        const detailUrl = 'https://www.xiaohongshu.com/search_result/68e90be80000000004022e66?xsec_token=test-token&xsec_source=';
        const authorUrl = 'https://www.xiaohongshu.com/user/profile/635a9c720000000018028b40?xsec_token=user-token&xsec_source=pc_search';
        const rows = [
            {
                title: '某鱼买FSD被坑了4万',
                author: '随风',
                likes: '261',
                url: detailUrl,
                author_url: authorUrl,
            },
        ];
        const page = createPageMock([
            // First evaluate: MutationObserver wait (content appeared)
            'content',
            // Second evaluate: scroll + harvest through Browser Bridge envelope.
            { session: 'site:xiaohongshu', data: harvestPayload(rows) },
        ]);
        const result = await cmd.func(page, { query: '特斯拉', limit: 1 });
        expect(page.goto).toHaveBeenCalledWith('https://www.xiaohongshu.com/explore');
        expect(page.evaluate).toHaveBeenCalledWith(expect.stringContaining("getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')"));
        // Search does not navigate to individual note details.
        expect(page.goto.mock.calls).toHaveLength(1);
        expect(result).toEqual([
            {
                rank: 1,
                title: '某鱼买FSD被坑了4万',
                author: '随风',
                likes: '261',
                collects: '',
                comments: '',
                published_at: '2025-10-10',
                url: detailUrl,
                author_url: authorUrl,
            },
        ]);
    });
    it('fails typed instead of silently returning [] for malformed extraction payloads', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock([
            'content',
            { session: 'site:xiaohongshu', data: { rows: 'nope' } },
        ]);

        await expect(cmd.func(page, { query: '测试', limit: 1 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('payload shape'),
        });
    });
    it('fails typed instead of silently dropping malformed harvest rows', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock([
            'content',
            harvestPayload([null]),
        ]);

        await expect(cmd.func(page, { query: '测试', limit: 1 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('harvest row 1 shape'),
        });
    });
    it('fails typed instead of emitting untrusted harvest row URLs', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock([
            'content',
            harvestPayload([
                {
                    title: '外站结果',
                    author: 'UserA',
                    likes: '10',
                    url: 'https://evil.example/explore/68e90be80000000004022e66',
                    author_url: '',
                },
            ]),
        ]);

        await expect(cmd.func(page, { query: '测试', limit: 1 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('trusted note URL'),
        });
    });
    it('fails typed for malformed wait envelopes and raw bridge failures', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const malformedPage = createPageMock([{ session: 'site:xiaohongshu', data: { state: 'content' } }]);
        await expect(cmd.func(malformedPage, { query: '测试', limit: 1 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('wait payload'),
        });

        const failedPage = createPageMock([]);
        failedPage.evaluate.mockRejectedValueOnce(new Error('bridge disconnected'));
        await expect(cmd.func(failedPage, { query: '测试', limit: 1 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('bridge disconnected'),
        });
    });
    it('maps a harvested risk-control interstitial to SECURITY_BLOCK', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock([
            'content',
            harvestPayload([], { securityBlock: true, stopReason: 'security-block' }),
        ]);

        await expect(cmd.func(page, { query: '测试', limit: 5 })).rejects.toMatchObject({
            code: 'SECURITY_BLOCK',
        });
    });
    it('maps a risk-control interstitial detected before hydration to SECURITY_BLOCK', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock(['security_block']);

        await expect(cmd.func(page, { query: '风控', limit: 5 })).rejects.toMatchObject({
            code: 'SECURITY_BLOCK',
        });
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(page.newTab).not.toHaveBeenCalled();
    });
    it('recognizes an English captcha redirect before the content timeout', async () => {
        vi.useFakeTimers();
        try {
            const dom = new JSDOM('<body>Security Verification</body>', {
                url: 'https://www.xiaohongshu.com/website-login/captcha',
            });
            const page = createPageMock([]);
            page.evaluate.mockImplementation((script) => Function(
                'document', 'location', 'MutationObserver', 'setTimeout',
                `return (${String(script)})`,
            )(
                dom.window.document,
                dom.window.location,
                dom.window.MutationObserver,
                setTimeout,
            ));
            const pending = getRegistry().get('xiaohongshu/search').func(page, { query: '验证码', limit: 5 }).then(
                (value) => ({ value }),
                (error) => ({ error }),
            );

            await vi.runAllTimersAsync();
            expect((await pending).error).toMatchObject({ code: 'SECURITY_BLOCK' });
        }
        finally {
            vi.useRealTimers();
        }
    });
    it('filters out results with no title and respects the limit', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        expect(cmd?.func).toBeTypeOf('function');
        const page = createPageMock([
            // First evaluate: MutationObserver wait (content appeared)
            'content',
            // Second evaluate: scroll + harvest result.
            harvestPayload([
                    {
                        title: 'Result A',
                        author: 'UserA',
                        likes: '10',
                        url: 'https://www.xiaohongshu.com/search_result/68e90be80000000004022e66',
                        author_url: '',
                    },
                    {
                        title: '',
                        author: 'UserB',
                        likes: '5',
                        url: 'https://www.xiaohongshu.com/search_result/697f6c74000000002103de17',
                        author_url: '',
                    },
                    {
                        title: 'Result C',
                        author: 'UserC',
                        likes: '3',
                        url: 'https://www.xiaohongshu.com/search_result/69b739f00000000000000000',
                        author_url: '',
                    },
                ], { cardCount: 3, feedClientHeight: 500, distinctCardTops: 1 }),
        ]);
        const result = (await cmd.func(page, { query: '测试', limit: 1 }));
        // limit=1 should return only the first valid-titled result
        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({ rank: 1, title: 'Result A' });
        expect(page.newTab).not.toHaveBeenCalled();
    });
    it('maps a healthy empty harvest to EmptyResultError without replacing the tab', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        expect(cmd?.func).toBeTypeOf('function');
        const page = createPageMock([
            // First evaluate: MutationObserver wait (content appeared)
            'content',
            // Second evaluate: scroll + harvest completes with no rows.
            harvestPayload([], { stopReason: 'exhausted' }),
        ]);
        await expect(cmd.func(page, { query: '测试等待', limit: 5 })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
        expect(page.goto).toHaveBeenCalledTimes(1);
        expect(page.evaluate).toHaveBeenCalledTimes(4);
        expect(page.newTab).not.toHaveBeenCalled();
    });
    it('maps an ordinary hydration timeout to TimeoutError without replacing the tab', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const page = createPageMock(['timeout']);

        await expect(cmd.func(page, { query: '加载超时', limit: 5 })).rejects.toMatchObject({ code: 'TIMEOUT' });
        expect(page.evaluate).toHaveBeenCalledTimes(2);
        expect(page.newTab).not.toHaveBeenCalled();
    });
    it('keeps complete results when the AI search layout collapses', async () => {
        const { dom, page, store } = createCollapsedAiSearchPage();
        try {
            const cmd = getRegistry().get('xiaohongshu/search');
            await expect(cmd.func(page, { query: '测试', limit: 2 })).resolves.toHaveLength(2);
            expect(store.loadMore).not.toHaveBeenCalled();
            expect(page.newTab).not.toHaveBeenCalled();
        } finally {
            dom.window.close();
        }
    });
    it('waits for delayed pages and keeps distinct titled results from a collapsed AI search', async () => {
        vi.useFakeTimers();
        const { dom, page, store, entry } = createCollapsedAiSearchPage({
            activeSort: '最新', previousResults: 'different',
        });
        store.loadMore.mockImplementationOnce(() => {
            setTimeout(() => store.feeds.push(entry(1), entry(2, ''), entry(3)), 450);
        }).mockImplementationOnce(() => {
            setTimeout(() => {
                store.feeds.push(entry(4));
                store.hasMore = false;
            }, 450);
        });
        try {
            const cmd = getRegistry().get('xiaohongshu/search');
            const result = cmd.func(page, { query: '测试', sort: 'latest', limit: 5 });
            const check = expect(result).resolves.toEqual([
                expect.objectContaining({ rank: 1, title: 'Note 1' }),
                expect.objectContaining({ rank: 2, title: 'Note 2' }),
                expect.objectContaining({
                    rank: 3, title: 'Note 4', likes: '42', collects: '0', comments: '5',
                    url: expect.stringContaining('xsec_token=fixture-note-token'),
                }),
                expect.objectContaining({
                    rank: 4, title: 'Note 5', likes: '', collects: '', comments: '',
                    url: expect.stringContaining('xsec_token=fixture-note-token'),
                }),
            ]);
            await vi.runAllTimersAsync();
            await check;
            expect(store.loadMore).toHaveBeenCalledTimes(2);
            expect(page.newTab).not.toHaveBeenCalled();
        } finally {
            dom.window.close();
            vi.useRealTimers();
        }
    });
    it.each([
        ['different active filters', '综合', 'different'],
        ['different rendered order', '最新', 'different'],
        ['the shortened pre-click feed', '最新', 'same'],
        ['the unchanged feed with a non-note entry', '最新', 'with suggestion'],
        ['a preselected filter', '最新', undefined],
    ])(
        'does not paginate a same-keyword collapsed AI store with %s', async (scenario, activeSort, previousResults) => {
            vi.useFakeTimers();
            const { dom, page, store } = createCollapsedAiSearchPage({ activeSort, previousResults });
            if (scenario === 'different rendered order') store.feeds.reverse();
            try {
                const cmd = getRegistry().get('xiaohongshu/search');
                const result = cmd.func(page, { query: '测试', sort: 'latest', limit: 3 });
                const check = expect(result).rejects.toMatchObject({
                    code: 'COMMAND_EXEC', message: expect.stringContaining('remained collapsed'),
                });
                await vi.runAllTimersAsync();
                await check;
                expect(store.loadMore).not.toHaveBeenCalled();
                expect(page.newTab).toHaveBeenCalledTimes(1);
            } finally {
                dom.window.close();
                vi.useRealTimers();
            }
        },
    );
    it.each(['rendered order', 'store prefix'])('stops collapsed recovery when pagination changes the %s', async (scenario) => {
        vi.useFakeTimers();
        const { dom, page, store, entry } = createCollapsedAiSearchPage({
            activeSort: '最新', previousResults: 'different',
        });
        store.loadMore.mockImplementationOnce(() => {
            store.feeds.push(entry(2));
        }).mockImplementationOnce(() => {
            if (scenario === 'rendered order') {
                const link = dom.window.document.querySelectorAll('a.cover')[1];
                link.setAttribute('href', `/explore/${entry(4).id}`);
            } else {
                store.feeds[2] = entry(3);
            }
            store.feeds.push(entry(4));
            store.hasMore = false;
        });
        page.newTab.mockImplementationOnce(async () => {
            store.feeds = [];
            return 'page-new';
        });
        try {
            const cmd = getRegistry().get('xiaohongshu/search');
            const result = cmd.func(page, { query: '测试', sort: 'latest', limit: 4 }).catch(error => error);
            await vi.runAllTimersAsync();
            expect(await result).toMatchObject({
                code: 'COMMAND_EXEC', message: expect.stringContaining('remained collapsed'),
            });
            expect(store.loadMore).toHaveBeenCalledTimes(2);
            expect(page.newTab).toHaveBeenCalledTimes(1);
        } finally {
            dom.window.close();
            vi.useRealTimers();
        }
    });
    it('replaces one proven-collapsed target and closes the old target after rebinding', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const recoveredRow = {
            title: 'Recovered',
            author: 'UserA',
            likes: '10',
            url: 'https://www.xiaohongshu.com/search_result/68e90be80000000004022e66',
            author_url: '',
        };
        const page = createPageMock([
            'content',
            harvestPayload([], { cardCount: 22, feedClientHeight: 0, distinctCardTops: 1 }),
            'content',
            harvestPayload([recoveredRow]),
        ]);

        const result = await cmd.func(page, { query: '塌陷恢复', limit: 1 });

        expect(result).toHaveLength(1);
        expect(result[0].title).toBe('Recovered');
        expect(page.newTab).toHaveBeenCalledTimes(1);
        expect(page.setActivePage).toHaveBeenCalledWith('page-new');
        expect(page.selectTab).not.toHaveBeenCalled();
        expect(page.closeTab).toHaveBeenCalledWith('page-old');
        expect(page.newTab.mock.invocationCallOrder[0]).toBeLessThan(page.setActivePage.mock.invocationCallOrder[0]);
        expect(page.setActivePage.mock.invocationCallOrder[0]).toBeLessThan(page.closeTab.mock.invocationCallOrder[0]);
        expect(page.closeTab.mock.invocationCallOrder[0]).toBeLessThan(page.evaluate.mock.invocationCallOrder[4]);
        expect(page.evaluate.mock.calls.filter(([script]) => String(script).includes('const requestedFilters ='))).toHaveLength(2);
        expect(page.getActivePage()).toBe('page-new');
    });
    it('fails execution after one fresh target also renders with the proven collapsed signature', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const collapsed = harvestPayload([], { cardCount: 22, feedClientHeight: 0, distinctCardTops: 1 });
        const page = createPageMock(['content', collapsed, 'content', collapsed]);

        await expect(cmd.func(page, { query: '持续塌陷', limit: 5 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('remained collapsed'),
        });
        expect(page.newTab).toHaveBeenCalledTimes(1);
        expect(page.closeTab).toHaveBeenCalledTimes(1);
        expect(page.getActivePage()).toBe('page-new');
    });
    it('preserves the old target when opening the fresh target fails', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const collapsed = harvestPayload([], { cardCount: 22, feedClientHeight: 0, distinctCardTops: 1 });
        const page = createPageMock(['content', collapsed]);
        page.newTab.mockRejectedValueOnce(new Error('new tab failed'));

        await expect(cmd.func(page, { query: '开页失败', limit: 5 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('new tab failed'),
        });
        expect(page.closeTab).not.toHaveBeenCalled();
        expect(page.getActivePage()).toBe('page-old');
    });
    it('restores the old preferred target and closes the fresh target when Node rebinding fails', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const collapsed = harvestPayload([], { cardCount: 22, feedClientHeight: 0, distinctCardTops: 1 });
        const page = createPageMock(['content', collapsed]);
        page.setActivePage.mockImplementationOnce(() => {
            throw new Error('bind failed');
        });

        await expect(cmd.func(page, { query: '绑定失败', limit: 5 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('bind failed'),
        });
        expect(page.setActivePage).toHaveBeenCalledWith('page-new');
        expect(page.selectTab).toHaveBeenCalledOnce();
        expect(page.selectTab).toHaveBeenCalledWith('page-old');
        expect(page.closeTab).toHaveBeenCalledWith('page-new');
        expect(page.closeTab).not.toHaveBeenCalledWith('page-old');
        expect(page.getActivePage()).toBe('page-old');
    });
    it('rolls back to the old target when closing it after rebinding fails', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const collapsed = harvestPayload([], { cardCount: 22, feedClientHeight: 0, distinctCardTops: 1 });
        const page = createPageMock(['content', collapsed]);
        page.closeTab.mockRejectedValueOnce(new Error('close old failed'));

        await expect(cmd.func(page, { query: '关旧页失败', limit: 5 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringContaining('close old failed'),
        });
        expect(page.closeTab).toHaveBeenNthCalledWith(1, 'page-old');
        expect(page.selectTab).toHaveBeenCalledOnce();
        expect(page.selectTab).toHaveBeenCalledWith('page-old');
        expect(page.closeTab).toHaveBeenNthCalledWith(2, 'page-new');
        expect(page.getActivePage()).toBe('page-old');
    });
    it('keeps the fresh target when an ambiguous old-close failure cannot restore the old target', async () => {
        const cmd = getRegistry().get('xiaohongshu/search');
        const collapsed = harvestPayload([], { cardCount: 22, feedClientHeight: 0, distinctCardTops: 1 });
        const page = createPageMock(['content', collapsed]);
        page.selectTab.mockRejectedValueOnce(new Error('old target is already gone'));
        page.closeTab.mockRejectedValueOnce(new Error('close old response lost'));

        await expect(cmd.func(page, { query: '旧页状态不明', limit: 5 })).rejects.toMatchObject({
            code: 'COMMAND_EXEC',
            message: expect.stringMatching(/close old response lost.*Cleanup also failed: old target is already gone/),
        });
        expect(page.selectTab).toHaveBeenCalledOnce();
        expect(page.selectTab).toHaveBeenCalledWith('page-old');
        expect(page.closeTab).toHaveBeenCalledTimes(1);
        expect(page.closeTab).toHaveBeenCalledWith('page-old');
        expect(page.getActivePage()).toBe('page-new');
    });
});

describe('xiaohongshu search filter behavior', () => {
    it.each([
        ['classic', { closeOnSelect: true }],
        ['ai-chat', { closeOnSelect: '排序依据/最新' }],
        ['classic', { remountOnOpen: true }],
        ['ai-chat', { closeOnSelect: true, remountOnOpen: true }],
        ['classic', { closeOnSelect: true, closeOnSettle: true, remountOnOpen: true }],
    ])('reopens and reacquires controls for multiple filters in %s with %j', async (layout, behavior) => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ layout, ...behavior });
            const result = await runFilterCommand(page, {
                sort: 'latest', 'note-type': 'video', 'publish-time': 'day', scope: 'following', location: 'nearby',
            });
            const expected = {
                '排序依据': '最新', '笔记类型': '视频', '发布时间': '一天内', '搜索范围': '已关注', '位置距离': '附近',
            };
            expect(result[0].title).toBe('最新');
            expect(page.filterState).toEqual(expected);
            expect(page.filterHarvestStates).toEqual([expected]);
            expect(page.filterClicks).toEqual([
                '排序依据/最新', '笔记类型/视频', '发布时间/一天内', '搜索范围/已关注', '位置距离/附近',
            ]);
            expect(page.nativeClick).toHaveBeenCalledTimes(5);
            expect(new Set(page.nativeClick.mock.calls.map(([x, y]) => `${x},${y}`)).size).toBe(5);
            expect(page.filterTriggerEvents.every((event) => event === 'open' || event === 'remount')).toBe(true);
            if (behavior.remountOnOpen) expect(page.filterTriggerEvents).toContain('remount');
            if (behavior.closeOnSelect) {
                expect(page.filterTriggerEvents.filter((event) => event === 'open').length).toBeGreaterThan(1);
            }
        }
        finally { vi.useRealTimers(); }
    });

    it('clicks an unchanged trigger only once while its panel opens asynchronously', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ openDelay: 450, closeOnSelect: true });
            await runFilterCommand(page, { sort: 'latest', 'note-type': 'video' });
            expect(page.filterClicks).toEqual(['排序依据/最新', '笔记类型/视频']);
            expect(page.filterTriggerEvents).toEqual(['open', 'open', 'open']);
            expect(page.filterHarvestStates).toHaveLength(1);
        }
        finally { vi.useRealTimers(); }
    });

    it.each([false, true])('fails if the selected chip stays inactive after close with remount=%s', async (remountOnOpen) => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ closeOnSelect: true, remountOnOpen, inactive: '排序依据/最新' });
            await expect(runFilterCommand(page, { sort: 'latest', 'note-type': 'video' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC', message: expect.stringContaining('did not become active (排序依据/最新)'),
            });
            expect(page.filterClicks).toEqual(['排序依据/最新']);
            expect(page.nativeClick).toHaveBeenCalledTimes(1);
            expect(page.filterHarvestStates).toEqual([]);
            expect(page.filterTriggerEvents.filter((event) => event === 'open')).toHaveLength(2);
            expect(page.filterTriggerEvents).not.toContain('cancel');
            expect(page.filterTriggerEvents).not.toContain('detached');
        }
        finally { vi.useRealTimers(); }
    });

    it.each([
        ['the selected chip', { after: '排序依据/最新', group: '排序依据', value: '综合' }, { sort: 'latest' }],
        ['an earlier chip', { after: '笔记类型/视频', group: '排序依据', value: '综合' }, { sort: 'latest', 'note-type': 'video' }],
    ])('rejects stale active references when settling resets %s', async (_label, resetOnSettle, args) => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ resetOnSettle, closeOnSettle: true, remountOnOpen: true });
            await expect(runFilterCommand(page, args)).rejects.toMatchObject({
                code: 'COMMAND_EXEC', message: expect.stringContaining('did not become active (排序依据/最新)'),
            });
            expect(page.filterState['排序依据']).toBe('综合');
            expect(page.filterHarvestStates).toEqual([]);
            expect(page.filterClicks).toEqual(args['note-type']
                ? ['排序依据/最新', '笔记类型/视频'] : ['排序依据/最新']);
            expect(page.filterTriggerEvents).not.toContain('detached');
        }
        finally { vi.useRealTimers(); }
    });

    it.each([
        ['captcha', 'SECURITY_BLOCK'],
        ['security', 'SECURITY_BLOCK'],
        ['login', 'AUTH_REQUIRED'],
    ])('stops before harvest when %s appears while filtered results settle', async (wallOnSettle, code) => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ wallOnSettle, closeOnSelect: true, remountOnOpen: true });
            await expect(runFilterCommand(page, { sort: 'latest', 'note-type': 'video' })).rejects.toMatchObject({ code });
            expect(page.filterClicks).toEqual(['排序依据/最新']);
            expect(page.nativeClick).toHaveBeenCalledTimes(1);
            expect(page.filterHarvestStates).toEqual([]);
        }
        finally { vi.useRealTimers(); }
    });

    it('fails before selecting or harvesting when the browser has no native click capability', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ nativeClick: false });
            await expect(runFilterCommand(page, { sort: 'latest' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC', message: expect.stringContaining('require a trusted native click'),
            });
            expect(page.filterClicks).toEqual([]);
            expect(page.filterHarvestStates).toEqual([]);
        }
        finally { vi.useRealTimers(); }
    });

    it('fails closed when an overlay intercepts the native click target', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ hitOverlay: true });
            await expect(runFilterCommand(page, { sort: 'latest' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC', message: expect.stringContaining('hit_target_mismatch'),
            });
            expect(page.nativeClick).not.toHaveBeenCalled();
            expect(page.filterClicks).toEqual([]);
            expect(page.filterHarvestStates).toEqual([]);
        }
        finally { vi.useRealTimers(); }
    });

    it('does not press when the native pointer movement reveals an overlay', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ overlayOnMove: true });
            await expect(runFilterCommand(page, { sort: 'latest' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC', message: expect.stringContaining('hit_target_changed'),
            });
            expect(page.nativeClick).toHaveBeenCalledTimes(1);
            expect(page.filterClicks).toEqual([]);
            expect(page.filterHarvestStates).toEqual([]);
        }
        finally { vi.useRealTimers(); }
    });

    it('ignores hidden overlapping clones for default and explicit filters without clicking them', async () => {
        vi.useFakeTimers();
        try {
            for (const ghosts of ['aria', 'opacity', true]) {
                const page = createFilterBehaviorPage({ ghosts });
                await runFilterCommand(page, {});
                await runFilterCommand(page, { sort: 'latest', 'note-type': 'video' });
                expect(page.filterState).toMatchObject({ '排序依据': '最新', '笔记类型': '视频' });
                expect(page.filterClicks).toEqual(['排序依据/最新', '笔记类型/视频']);
            }
        } finally { vi.useRealTimers(); }
    });

    it('converges reused-tab state for filtered -> default and filter set A -> B', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage();
            await runFilterCommand(page, { sort: 'latest', 'note-type': 'video' });
            expect(page.filterState).toMatchObject({ '排序依据': '最新', '笔记类型': '视频' });

            page.closeFilterPanel();
            await runFilterCommand(page, {});
            expect(page.filterState).toEqual({
                '排序依据': '综合',
                '笔记类型': '不限',
                '发布时间': '不限',
                '搜索范围': '不限',
                '位置距离': '不限',
            });

            await runFilterCommand(page, { sort: 'most-liked', 'note-type': 'image' });
            await runFilterCommand(page, { sort: 'most-commented', 'note-type': 'video' });
            expect(page.filterState).toMatchObject({ '排序依据': '最多评论', '笔记类型': '视频' });
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('does not toggle an already-active chip and accepts settled rows with the same first href', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ initial: { '排序依据': '最新' } });
            const result = await runFilterCommand(page, { sort: 'latest' });
            expect(result[0].title).toBe('最新');
            expect(page.filterClicks).toEqual([]);
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('reacquires a re-rendered panel while applying a multi-filter combination', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage();
            await runFilterCommand(page, { sort: 'latest', 'publish-time': 'day', scope: 'following' });
            expect(page.panelRenderCount()).toBeGreaterThan(3);
            expect(page.filterState).toMatchObject({
                '排序依据': '最新',
                '发布时间': '一天内',
                '搜索范围': '已关注',
            });
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('fails closed for ambiguous visible options and unavailable account-scoped options', async () => {
        vi.useFakeTimers();
        try {
            const ambiguous = createFilterBehaviorPage({ ambiguous: '排序依据/最新' });
            await expect(runFilterCommand(ambiguous, { sort: 'latest' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC',
                message: expect.stringContaining('ambiguous_option'),
            });
            expect(ambiguous.nativeClick).not.toHaveBeenCalled();
            expect(ambiguous.filterClicks).toEqual([]);
            expect(ambiguous.filterHarvestStates).toEqual([]);

            const unavailable = createFilterBehaviorPage({ missing: '搜索范围/已关注' });
            await expect(runFilterCommand(unavailable, { scope: 'following' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC',
                message: expect.stringContaining('account-scoped filter was unavailable'),
            });
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('reports location denial and a non-activating ordinary chip as distinct execution failures', async () => {
        vi.useFakeTimers();
        try {
            const denied = createFilterBehaviorPage({ locationDenied: true });
            await expect(runFilterCommand(denied, { location: 'nearby' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC',
                message: expect.stringContaining('geolocation_denied'),
            });

            const inactive = createFilterBehaviorPage({ inactive: '排序依据/最新' });
            await expect(runFilterCommand(inactive, { sort: 'latest' })).rejects.toMatchObject({
                code: 'COMMAND_EXEC',
                message: expect.stringContaining('did not become active'),
            });
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('types an active-but-never-stable result surface as a timeout', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ unstableGeometry: true });
            await expect(runFilterCommand(page, { sort: 'latest' })).rejects.toMatchObject({ code: 'TIMEOUT' });
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('applies requested filters in the AI-chat result layout', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ layout: 'ai-chat' });
            await runFilterCommand(page, { sort: 'latest' });
            expect(page.filterState['排序依据']).toBe('最新');
            expect(page.filterClicks).toEqual(['排序依据/最新']);
        }
        finally {
            vi.useRealTimers();
        }
    });

    it('preserves a legitimate filtered zero-result state as EmptyResultError', async () => {
        vi.useFakeTimers();
        try {
            const page = createFilterBehaviorPage({ emptyOn: '发布时间/一天内' });
            await expect(runFilterCommand(page, { 'publish-time': 'day' })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
        }
        finally {
            vi.useRealTimers();
        }
    });
});

describe('buildSearchExtractJs', () => {
    it('separates fallback author text from appended relative date', () => {
        const dom = new JSDOM(`
          <section class="note-item">
            <a class="cover mask" href="/search_result/68e90be80000000004022e66?xsec_token=test-token"></a>
            <div class="title">数字作者测试</div>
            <a class="author" href="/user/profile/author123">
              <span>数字3天前端</span><span>3天前</span>
            </a>
            <span class="count">8</span>
          </section>
        `, { url: 'https://www.xiaohongshu.com/search_result?keyword=test' });
        markVisible(dom.window.document.querySelector('section.note-item'));
        const script = buildSearchExtractJs('www.xiaohongshu.com');
        const result = Function('document', 'getComputedStyle', `return (${script})`)(dom.window.document, dom.window.getComputedStyle.bind(dom.window));

        expect(result[0]).toMatchObject({
            title: '数字作者测试',
            author: '数字3天前端',
            likes: '',
            author_url: 'https://www.xiaohongshu.com/user/profile/author123',
        });
    });
});
describe('noteKeyFromUrl', () => {
    it('extracts a 24-character note id from supported paths', () => {
        expect(noteKeyFromUrl('https://www.xiaohongshu.com/search_result/68e90be80000000004022e66?xsec_token=a')).toBe('68e90be80000000004022e66');
        expect(noteKeyFromUrl('https://www.xiaohongshu.com/explore/68E90BE80000000004022E66')).toBe('68e90be80000000004022e66');
        expect(noteKeyFromUrl('https://www.xiaohongshu.com/note/68e90be80000000004022e66/')).toBe('68e90be80000000004022e66');
    });
    it('returns an empty key when no supported note id is present', () => {
        expect(noteKeyFromUrl('https://www.xiaohongshu.com/user/profile/635a9c720000000018028b40')).toBe('');
        expect(noteKeyFromUrl('')).toBe('');
    });
    it('binds note identity and signed-token provenance to the expected host', () => {
        const id = '68e90be80000000004022e66';
        expect(noteKeyFromUrl(`https://evil.example/explore/${id}`, 'www.xiaohongshu.com')).toBe('');
        expect(noteUrlInfo(`http://www.xiaohongshu.com/explore/${id}?xsec_token=token`, 'www.xiaohongshu.com'))
            .toEqual({ key: '', signed: false });
        expect(noteUrlInfo(`https://www.xiaohongshu.com/explore/${id}?xsec_token=`, 'www.xiaohongshu.com'))
            .toEqual({ key: id, signed: false });
        expect(noteUrlInfo(`https://www.xiaohongshu.com/explore/${id}?xsec_token=token`, 'www.xiaohongshu.com'))
            .toEqual({ key: id, signed: true });
    });
});
describe('mergeHarvestedRow', () => {
    const noteId = '68e90be80000000004022e66';
    const unsignedUrl = `https://www.xiaohongshu.com/explore/${noteId}`;
    const signedUrl = `https://www.xiaohongshu.com/search_result/${noteId}?xsec_token=signed`;
    const webHost = 'www.xiaohongshu.com';

    it('backfills an empty title from a later render', () => {
        const acc = new Map();
        mergeHarvestedRow(acc, { title: '', author: '', likes: '0', url: unsignedUrl, author_url: '' }, webHost);
        mergeHarvestedRow(acc, { title: '后渲染标题', author: '作者', likes: '7', url: signedUrl, author_url: '/user/profile/a' }, webHost);
        expect(acc.get(noteId)).toMatchObject({
            title: '后渲染标题',
            author: '作者',
            author_url: '/user/profile/a',
        });
    });
    it('does not overwrite a non-empty title', () => {
        const acc = new Map();
        mergeHarvestedRow(acc, { title: '原始标题', author: '', likes: '1', url: unsignedUrl, author_url: '' }, webHost);
        mergeHarvestedRow(acc, { title: '后续标题', author: '', likes: '2', url: signedUrl, author_url: '' }, webHost);
        expect(acc.get(noteId).title).toBe('原始标题');
    });
    it("preserves a real '0' likes value from an earlier render", () => {
        const acc = new Map();
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '0', url: unsignedUrl, author_url: '' }, webHost);
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '42', url: signedUrl, author_url: '' }, webHost);
        expect(acc.get(noteId).likes).toBe('0');
    });
    it("backfills an unknown empty-string likes value from a later render", () => {
        const acc = new Map();
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '', url: unsignedUrl, author_url: '' }, webHost);
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '42', url: signedUrl, author_url: '' }, webHost);
        expect(acc.get(noteId).likes).toBe('42');
    });
    it('upgrades an unsigned URL to a signed xsec_token URL', () => {
        const acc = new Map();
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '1', url: unsignedUrl, author_url: '' }, webHost);
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '1', url: signedUrl, author_url: '' }, webHost);
        expect(acc.get(noteId).url).toBe(signedUrl);
    });
    it('does not downgrade a signed URL to an unsigned URL', () => {
        const acc = new Map();
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '1', url: signedUrl, author_url: '' }, webHost);
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '1', url: unsignedUrl, author_url: '' }, webHost);
        expect(acc.get(noteId).url).toBe(signedUrl);
    });
    it('deduplicates different token URLs for the same note id', () => {
        const acc = new Map();
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '1', url: `${signedUrl}-a`, author_url: '' }, webHost);
        mergeHarvestedRow(acc, { title: '标题', author: '', likes: '1', url: `${signedUrl}-b`, author_url: '' }, webHost);
        expect(acc.size).toBe(1);
    });
    it('rejects an untrusted-host row instead of letting it collide by note id', () => {
        const acc = new Map();
        expect(mergeHarvestedRow(acc, {
            title: '外站',
            author: '',
            likes: '1',
            url: `https://evil.example/explore/${noteId}`,
            author_url: '',
        }, webHost)).toBe(false);
        expect(acc.size).toBe(0);
    });
});
describe('usableRowCount', () => {
    it('counts only rows that survive the post-harvest title filter', () => {
        // Regression lock: a --limit 100 run stopped at collected=100 but emitted
        // 84 rows, because 16 cards had not rendered their title yet when the
        // target check fired.
        const acc = new Map();
        acc.set('a', { title: '有标题', url: 'https://www.xiaohongshu.com/explore/a' });
        acc.set('b', { title: '', url: 'https://www.xiaohongshu.com/explore/b' });
        acc.set('c', { url: 'https://www.xiaohongshu.com/explore/c' });
        expect(usableRowCount(acc)).toBe(1);
    });
    it('returns zero for an empty accumulator', () => {
        expect(usableRowCount(new Map())).toBe(0);
    });
});
describe('shouldStopScrolling', () => {
    const baseState = {
        collected: 5,
        target: 100,
        round: 3,
        maxRounds: 30,
        elapsedMs: 5_000,
        budgetMs: 60_000,
        atBottom: false,
        idleRounds: 0,
    };

    it('does not stop for a row plateau while scroll geometry still changes', () => {
        // Regression lock: the old plateau rule exited at scrollTop=4500 / scrollHeight=6960.
        expect(shouldStopScrolling({ ...baseState, idleRounds: 0 })).toEqual({ stop: false, reason: '' });
    });
    it('stops when the target count is collected', () => {
        expect(shouldStopScrolling({ ...baseState, collected: 100 })).toEqual({ stop: true, reason: 'target' });
    });
    it('stops when the time budget is exhausted', () => {
        expect(shouldStopScrolling({ ...baseState, elapsedMs: 60_000 })).toEqual({ stop: true, reason: 'budget' });
    });
    it('stops when the maximum round count is reached', () => {
        expect(shouldStopScrolling({ ...baseState, round: 30 })).toEqual({ stop: true, reason: 'max-rounds' });
    });
    it('stops after repeated stalls at the real bottom', () => {
        expect(shouldStopScrolling({ ...baseState, atBottom: true, idleRounds: 3 })).toEqual({ stop: true, reason: 'exhausted' });
    });
    it('stops after repeated stalls when scrolling is wedged', () => {
        expect(shouldStopScrolling({ ...baseState, idleRounds: 3 })).toEqual({ stop: true, reason: 'wedged' });
    });
});
describe('buildScrollHarvestJs', () => {
    it('keeps the largest harvest budget below the 60s Browser Bridge evaluate deadline', () => {
        expect(__test__.harvestOptionsForLimit(100).budgetMs).toBe(45_000);
    });
    it('harvests virtualized frames, backfills staged fields, and never skips beyond one viewport', async () => {
        const a = '68e90be80000000004022e66';
        const b = '697f6c74000000002103de17';
        const c = '69b739f00000000000000000';
        const { result, scrollDeltas, rootScrollCalls } = await runHarvestFrames([
            { height: 1200, cards: [{ id: a, title: '', likes: '' }] },
            {
                height: 1800,
                cards: [
                    { id: a, title: '后渲染标题', likes: '7', signed: true },
                    { id: b, title: '第二屏', likes: '0' },
                ],
            },
            { height: 2400, cards: [{ id: c, title: '第三屏', likes: '3' }] },
        ], { target: 3 });

        expect(result.diag).toMatchObject({
            usable: 3,
            stopReason: 'target',
            securityBlock: false,
            feedClientHeight: null,
            distinctCardTops: 1,
        });
        expect(result.rows.map((row) => row.title)).toEqual(['后渲染标题', '第二屏', '第三屏']);
        expect(result.rows[0]).toMatchObject({ likes: '7' });
        expect(result.rows[0].url).toContain('xsec_token=signed-token');
        expect(scrollDeltas.length).toBeGreaterThan(0);
        expect(Math.max(...scrollDeltas)).toBeLessThanOrEqual(600);
    });
    it('survives two slow no-movement rounds when later height/data progress arrives', async () => {
        const { result } = await runHarvestFrames([
            { height: 600, cards: [{ id: '68e90be80000000004022e66', title: '第一屏' }] },
            { height: 1200, cards: [{ id: '697f6c74000000002103de17', title: '慢加载第二屏' }] },
        ], { target: 2, stallsBeforeAdvance: 2 });

        expect(result.rows.map((row) => row.title)).toEqual(['第一屏', '慢加载第二屏']);
        expect(result.diag).toMatchObject({ usable: 2, stopReason: 'target' });
    });
    it('stops only after stable idle rounds at the real bottom', async () => {
        const { result } = await runHarvestFrames([
            { height: 600, cards: [{ id: '68e90be80000000004022e66', title: '唯一结果' }] },
        ], { target: 5 });

        expect(result.rows).toHaveLength(1);
        expect(result.diag).toMatchObject({ usable: 1, stopReason: 'exhausted', rounds: 4 });
    });
    it('scrolls the AI-chat feed container when the document is not scrollable', async () => {
        const { result, scrollDeltas, rootScrollCalls } = await runHarvestFrames([
            { height: 1200, cards: [{ id: '68e90be80000000004022e66', title: '第一屏' }] },
            { height: 1800, cards: [{ id: '697f6c74000000002103de17', title: '第二屏' }] },
        ], { target: 2, layout: 'ai-chat' });

        expect(result.rows.map((row) => row.title)).toEqual(['第一屏', '第二屏']);
        expect(result.diag).toMatchObject({ usable: 2, stopReason: 'target' });
        expect(scrollDeltas.length).toBeGreaterThan(0);
        expect(rootScrollCalls).toBe(0);
    });
    it('detects a security block before spending the scroll budget', async () => {
        const { result } = await runHarvestFrames([
            { height: 600, cards: [], securityBlock: true },
        ], { target: 5 });

        expect(result.rows).toEqual([]);
        expect(result.diag).toMatchObject({ securityBlock: true, stopReason: 'security-block', rounds: 1 });
    });
    it('rejects invalid targetCount and maxRounds arguments', () => {
        expect(() => buildScrollHarvestJs('www.xiaohongshu.com', 0)).toThrow(/targetCount/);
        expect(() => buildScrollHarvestJs('www.xiaohongshu.com', 10, { maxRounds: 0 })).toThrow(/maxRounds/);
    });
});
describe('buildScrollUntilJs', () => {
    it('inlines the target count and default maxScrolls into the generated IIFE', () => {
        const js = buildScrollUntilJs(40);
        // Target count must drive the early-exit check (#1471: --limit > 13 was capped).
        expect(js).toContain('countItems() >= 40');
        // Default safety cap of 15 to bound runtime on infinite-scroll pages.
        expect(js).toContain('i < 15');
        // Plateau detection so the loop exits early when XHS stops lazy-loading
        // instead of spinning all 15 iterations against an exhausted feed.
        expect(js).toContain('plateauRounds');
        // Related-search rows must not count toward the target.
        expect(js).toContain("classList.contains('query-note-item')");
    });
    it('respects a custom maxScrolls override', () => {
        const js = buildScrollUntilJs(100, 5);
        expect(js).toContain('countItems() >= 100');
        expect(js).toContain('i < 5');
    });
    it('counts only visible real note rows', async () => {
        const dom = new JSDOM(`
          <section class="note-item" id="visible"></section>
          <section class="note-item query-note-item" id="query"></section>
          <section class="note-item" id="hidden" style="display:none"></section>
        `, { url: 'https://www.xiaohongshu.com/search_result?keyword=test' });
        markVisible(dom.window.document.querySelector('#visible'));
        markVisible(dom.window.document.querySelector('#query'));
        markVisible(dom.window.document.querySelector('#hidden'));

        const result = await Function('document', 'window', 'MutationObserver', 'getComputedStyle', `return (${buildScrollUntilJs(1)})`)(dom.window.document, dom.window, dom.window.MutationObserver, dom.window.getComputedStyle.bind(dom.window));

        expect(result).toBe(1);
    });
    it('rejects unsafe helper arguments instead of interpolating them into code', () => {
        expect(() => buildScrollUntilJs(0)).toThrow(/targetCount/);
        expect(() => buildScrollUntilJs(10, 0)).toThrow(/maxScrolls/);
    });
});
describe('stripXhsAuthorDateSuffix', () => {
    it('only strips trailing date suffixes and preserves date-like author text', () => {
        expect(__test__.stripXhsAuthorDateSuffix('作者名 3天前')).toBe('作者名');
        expect(__test__.stripXhsAuthorDateSuffix('作者名2026-04-01')).toBe('作者名');
        expect(__test__.stripXhsAuthorDateSuffix('3天前端工程师')).toBe('3天前端工程师');
        expect(__test__.stripXhsAuthorDateSuffix('刚刚好')).toBe('刚刚好');
        expect(__test__.stripXhsAuthorDateSuffix('刚刚')).toBe('刚刚');
    });
});
describe('noteIdToDate (ObjectID timestamp parsing)', () => {
    it('parses a known note ID to the correct China-timezone date', () => {
        // 0x697f6c74 = 1769958516 → 2026-02-01 in UTC+8
        expect(noteIdToDate('https://www.xiaohongshu.com/search_result/697f6c74000000002103de17')).toBe('2026-02-01');
        // 0x68e90be8 → 2025-10-10 in UTC+8
        expect(noteIdToDate('https://www.xiaohongshu.com/explore/68e90be80000000004022e66')).toBe('2025-10-10');
    });
    it('returns China date when UTC+8 crosses into the next day', () => {
        // 0x69b739f0 = 2026-03-15 23:00 UTC = 2026-03-16 07:00 CST
        // Without UTC+8 offset this would incorrectly return 2026-03-15
        expect(noteIdToDate('https://www.xiaohongshu.com/search_result/69b739f00000000000000000')).toBe('2026-03-16');
    });
    it('handles /note/ path variant', () => {
        expect(noteIdToDate('https://www.xiaohongshu.com/note/697f6c74000000002103de17')).toBe('2026-02-01');
    });
    it('handles URL with query parameters', () => {
        expect(noteIdToDate('https://www.xiaohongshu.com/search_result/697f6c74000000002103de17?xsec_token=abc')).toBe('2026-02-01');
    });
    it('returns empty string for non-matching URLs', () => {
        expect(noteIdToDate('https://www.xiaohongshu.com/user/profile/635a9c720000000018028b40')).toBe('');
        expect(noteIdToDate('https://www.xiaohongshu.com/')).toBe('');
    });
    it('returns empty string for IDs shorter than 24 hex chars', () => {
        expect(noteIdToDate('https://www.xiaohongshu.com/search_result/abcdef')).toBe('');
    });
    it('returns empty string when timestamp is out of range', () => {
        // All zeros → ts = 0
        expect(noteIdToDate('https://www.xiaohongshu.com/search_result/000000000000000000000000')).toBe('');
    });
});


describe('search readiness before body creation', () => {
    it.each(['initially missing', 'replaced'])('observes content when body is %s', async (mode) => {
        const dom = new JSDOM('<html><body></body></html>', { runScripts: 'outside-only' });
        const { window } = dom;
        if (mode === 'initially missing') window.document.body.remove();
        try {
            const pending = window.eval(__test__.WAIT_FOR_CONTENT_JS);
            const body = window.document.createElement('body');
            body.innerHTML = '<section class="note-item">result</section>';
            if (window.document.body) window.document.body.replaceWith(body);
            else window.document.documentElement.append(body);
            await expect(pending).resolves.toBe('content');
        } finally { window.close(); }
    });

    it.each(['login_wall', 'security_block'])('does not let stale cards conceal %s', async (status) => {
        const dom = new JSDOM('<section class="note-item">old result</section>', {
            runScripts: 'outside-only',
            url: status === 'security_block' ? 'https://www.xiaohongshu.com/website-login/captcha' : 'https://www.xiaohongshu.com/search_result',
        });
        try {
            if (status === 'login_wall') {
                const login = dom.window.document.createElement('button');
                login.id = 'login-btn';
                dom.window.document.body.append(login);
            }
            await expect(dom.window.eval(__test__.WAIT_FOR_CONTENT_JS)).resolves.toBe(status);
        } finally { dom.window.close(); }
    });

    it('keeps the shared scroll helper bounded without a body', async () => {
        const dom = new JSDOM('<html></html>', { runScripts: 'outside-only' });
        dom.window.document.body.remove();
        dom.window.scrollTo = vi.fn();
        dom.window.setTimeout = callback => setTimeout(callback, 0);
        try {
            await expect(dom.window.eval(buildScrollUntilJs(1, 1))).resolves.toBe(0);
        } finally { dom.window.close(); }
    });

    it('keeps a finite timeout when no body ever arrives', async () => {
        const dom = new JSDOM('<html></html>', { runScripts: 'outside-only' });
        dom.window.document.body.remove();
        let expire;
        dom.window.setTimeout = vi.fn(callback => { expire = callback; return 1; });
        try {
            const pending = dom.window.eval(__test__.WAIT_FOR_CONTENT_JS);
            expect(dom.window.setTimeout).toHaveBeenCalledWith(expect.any(Function), 20_000);
            expect(expire).toBeTypeOf('function');
            expire();
            await expect(pending).resolves.toBe('timeout');
        } finally { dom.window.close(); }
    });
});
