import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const mockDownloadMedia = vi.hoisted(() => vi.fn());
vi.mock('@jackwener/opencli/download/media-download', () => ({
    downloadMedia: mockDownloadMedia,
}));
import { getRegistry } from '@jackwener/opencli/registry';
import { log } from '@jackwener/opencli/logger';
import { buildSearchExtractJs } from '../xiaohongshu/search.js';
import {
    assertCommentsLoaded,
    buildCommentsExtractJs,
    parseXhsCommentTotal,
    warnIfPartialCommentsLoaded,
} from '../xiaohongshu/comments.js';
import './search.js';
import './user.js';
import './note.js';
import './comments.js';
import './download.js';

function createPageMock(evaluateImpl = vi.fn()) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        autoScroll: vi.fn().mockResolvedValue(undefined),
        evaluate: evaluateImpl,
        getCookies: vi.fn().mockResolvedValue([{ name: 'web_session', value: 'abc', domain: '.rednote.com' }]),
        getActivePage: vi.fn(() => 'tab-1'),
        newTab: vi.fn().mockResolvedValue('tab-2'),
        setActivePage: vi.fn(),
        selectTab: vi.fn().mockResolvedValue(undefined),
        closeTab: vi.fn().mockResolvedValue(undefined),
    };
}

function makeNoteId(index) {
    return `69aadbcb000000002202${String(index).padStart(4, '0')}`;
}

describe('rednote search (shared runner — #2901, #2903)', () => {
    const command = getRegistry().get('rednote/search');

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('harvests 30 rows via scroll-harvest without invoking Chinese filter scripts and preserves author_url', async () => {
        const harvestedRows = Array.from({ length: 30 }, (_, i) => ({
            title: `Coffee Note ${i + 1}`,
            author: `Author ${i + 1}`,
            likes: i === 0 ? '0' : String(i * 10),
            url: `https://www.rednote.com/search_result/${makeNoteId(i + 1)}?xsec_token=tok${i + 1}`,
            author_url: `https://www.rednote.com/user/profile/user${i + 1}`,
        }));

        const page = createPageMock(vi.fn()
            .mockResolvedValueOnce({ status: 'ok', detail: '/search_result' })
            .mockResolvedValueOnce('content')
            .mockResolvedValueOnce({
                rows: harvestedRows,
                collected: 30,
                diag: {
                    usable: 30,
                    scrollTop: 2400,
                    scrollHeight: 4000,
                    clientHeight: 900,
                    cardCount: 12,
                    feedClientHeight: 3200,
                    distinctCardTops: 8,
                    rounds: 5,
                    stopReason: 'target',
                    elapsedMs: 2500,
                    securityBlock: false,
                },
            }));

        const rows = await command.func(page, { query: 'coffee', limit: 30 });
        expect(page.goto).toHaveBeenCalledWith('https://www.rednote.com/explore');
        // 3 evaluates only: in-site search, wait for content, scroll harvest (NO filter apply step!)
        expect(page.evaluate).toHaveBeenCalledTimes(3);
        expect(String(page.evaluate.mock.calls[2][0])).toContain('www.rednote.com');
        expect(rows).toHaveLength(30);
        expect(rows[0]).toMatchObject({
            rank: 1,
            title: 'Coffee Note 1',
            likes: '0',
            author_url: 'https://www.rednote.com/user/profile/user1',
        });
    });

    it('surfaces typed SECURITY_BLOCK, AUTH_REQUIRED, TIMEOUT, and EMPTY_RESULT instead of silent []', async () => {
        const secPage = createPageMock(vi.fn()
            .mockResolvedValueOnce({ status: 'ok', detail: '/search_result' })
            .mockResolvedValueOnce('security_block'));
        await expect(command.func(secPage, { query: 'coffee', limit: 10 })).rejects.toMatchObject({ code: 'SECURITY_BLOCK' });

        const authPage = createPageMock(vi.fn()
            .mockResolvedValueOnce({ status: 'auth', detail: 'login_wall' }));
        await expect(command.func(authPage, { query: 'coffee', limit: 10 })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

        const timeoutPage = createPageMock(vi.fn()
            .mockResolvedValueOnce({ status: 'ok', detail: '/search_result' })
            .mockResolvedValueOnce('timeout'));
        await expect(command.func(timeoutPage, { query: 'coffee', limit: 10 })).rejects.toMatchObject({ code: 'TIMEOUT' });

        const emptyPage = createPageMock(vi.fn()
            .mockResolvedValueOnce({ status: 'ok', detail: '/search_result' })
            .mockResolvedValueOnce('content')
            .mockResolvedValueOnce({
                rows: [],
                collected: 0,
                diag: {
                    usable: 0,
                    scrollTop: 0,
                    scrollHeight: 900,
                    clientHeight: 900,
                    cardCount: 0,
                    feedClientHeight: 0,
                    distinctCardTops: 0,
                    rounds: 4,
                    stopReason: 'exhausted',
                    elapsedMs: 1200,
                    securityBlock: false,
                },
            }));
        await expect(command.func(emptyPage, { query: 'coffee', limit: 10 })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    });

    it('normalizes English zero-like button label "Like" to "0" in search DOM extraction', () => {
        const dom = new JSDOM(`
            <section class="note-item">
                <a class="cover mask" href="/search_result/${makeNoteId(1)}?xsec_token=tok1"></a>
                <a class="title"><span>Pour over coffee</span></a>
                <a class="author" href="/user/profile/u1"><span class="name">Barista</span></a>
                <span class="like-wrapper"><span class="count">Like</span></span>
            </section>
        `, { url: 'https://www.rednote.com/search_result?keyword=coffee', runScripts: 'outside-only' });
        dom.window.document.querySelector('section.note-item').getBoundingClientRect = () => ({ width: 200, height: 300 });

        const rows = dom.window.eval(buildSearchExtractJs('www.rednote.com'));
        expect(rows).toEqual([{
            title: 'Pour over coffee',
            author: 'Barista',
            likes: '0',
            url: `https://www.rednote.com/search_result/${makeNoteId(1)}?xsec_token=tok1`,
            author_url: 'https://www.rednote.com/user/profile/u1',
        }]);
        dom.window.close();
    });
});

describe('rednote user (shared runner — #2902, #2903)', () => {
    const command = getRegistry().get('rednote/user');
    const noteEntry = (id) => ({
        noteCard: { noteId: id, displayTitle: `Note ${id}`, type: 'normal', interactInfo: { likedCount: 5 } },
    });
    const snap = (overrides = {}) => ({
        noteGroups: [],
        pageData: {},
        storePresent: true,
        notesPresent: true,
        pageDataPresent: true,
        loginWall: false,
        hasMore: false,
        visibilityState: 'visible',
        ...overrides,
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('throws AUTH_REQUIRED on login wall instead of EMPTY_RESULT', async () => {
        const page = createPageMock(vi.fn().mockResolvedValue(snap({ loginWall: true })));
        await expect(command.func(page, { id: 'user42', limit: 15 })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    });

    it('paginates beyond 4 scrolls, uses www.rednote.com URLs, and warns with hidden-window guidance when stalled with hasMore=true', async () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const page = createPageMock(vi.fn()
            .mockResolvedValueOnce(snap({ noteGroups: [[noteEntry('n1'), noteEntry('n2')]], hasMore: true, visibilityState: 'hidden' }))
            .mockResolvedValue(snap({ noteGroups: [[noteEntry('n1'), noteEntry('n2')]], hasMore: true, visibilityState: 'hidden' })));

        const rows = await command.func(page, { id: 'user42', limit: 100 });
        expect(rows).toHaveLength(2);
        expect(rows[0].url).toBe('https://www.rednote.com/user/profile/user42/n1');
        expect(page.autoScroll).toHaveBeenCalledTimes(3);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('browser window was hidden'));
    });
});

describe('rednote & xiaohongshu comments (#2900, #2903)', () => {
    const command = getRegistry().get('rednote/comments');

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('parses English comment header totals (~60 comments, No comments) while keeping bar "Comments" unknown', () => {
        expect(parseXhsCommentTotal('~60 comments', '')).toBe(60);
        expect(parseXhsCommentTotal('1.2k comments', '')).toBe(1200);
        expect(parseXhsCommentTotal('No comments', '')).toBe(0);
        expect(parseXhsCommentTotal('', 'Comments')).toBeNull();
    });

    it('warns when partial comments stall in a hidden window or when hasMore=true, without false warnings on visible completed threads', () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});

        warnIfPartialCommentsLoaded({ visibilityState: 'hidden', scrollStalled: true, commentHasMore: true }, 10, 30, 'rednote/comments');
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining('browser window was hidden'));

        warnIfPartialCommentsLoaded({ visibilityState: 'visible', scrollStalled: true, commentHasMore: false }, 10, 30, 'rednote/comments');
        expect(warnSpy).toHaveBeenCalledTimes(1);

        warnIfPartialCommentsLoaded({ visibilityState: 'visible', scrollStalled: false, commentHasMore: true }, 10, 30, 'rednote/comments');
        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenLastCalledWith(expect.stringContaining('hasMore=true'));
    });

    it('assertCommentsLoaded fails with COMMENTS_NOT_LOADED when 0 rows loaded and commentHasMore is true', () => {
        expect(() => assertCommentsLoaded({ commentHasMore: true, skippedEmpty: 0 }, 0, 'rednote/comments'))
            .toThrowError(/more comments/);
    });

    it('retries once on security block via readXhsDetailPage and enriches rednote userId/profileUrl', async () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const page = createPageMock(vi.fn()
            .mockResolvedValueOnce({ securityBlock: true })
            .mockResolvedValueOnce({
                securityBlock: false,
                loginWall: false,
                notFound: false,
                commentTotal: 60,
                skippedEmpty: 0,
                scrollStalled: true,
                visibilityState: 'hidden',
                commentHasMore: true,
                results: [
                    {
                        author: 'Alice',
                        authorHrefRaw: '/user/profile/abc123?xsec_token=tok',
                        text: 'Nice coffee!',
                        likes: 5,
                        time: '1d ago',
                        is_reply: false,
                        reply_to: '',
                        images: [],
                    },
                ],
            }));

        const rows = await command.func(page, {
            'note-id': 'https://www.rednote.com/explore/69c131c9000000002800be4c?xsec_token=abc',
            limit: 30,
        });
        expect(page.goto).toHaveBeenCalledTimes(2);
        expect(rows).toEqual([
            expect.objectContaining({
                rank: 1,
                author: 'Alice',
                userId: 'abc123',
                profileUrl: 'https://www.rednote.com/user/profile/abc123',
                text: 'Nice coffee!',
            }),
        ]);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('browser window was hidden'));
    });

    it('extracts English reply expanders and records visibilityState + scrollStalled in JSDOM', async () => {
        const dom = new JSDOM(`
            <div class="comments-container"><span class="total">~60 comments</span></div>
            <section class="parent-comment">
                <div class="comment-item">
                    <span class="name">Alice</span>
                    <div class="content">Top comment</div>
                </div>
                <button id="expand">View 2 replies</button>
            </section>
        `, { url: 'https://www.rednote.com/explore/abc123?xsec_token=tok', runScripts: 'outside-only' });
        Object.defineProperty(dom.window.document, 'visibilityState', { value: 'hidden', configurable: true });
        let expanded = false;
        dom.window.document.querySelector('#expand').addEventListener('click', () => { expanded = true; });
        const data = await dom.window.eval(buildCommentsExtractJs(true, 1));
        expect(expanded).toBe(true);
        expect(data.commentTotal).toBe(60);
        expect(data.visibilityState).toBe('hidden');
        expect(data.scrollStalled).toBe(false);
        dom.window.close();
    });
});

describe('rednote note & download (shared runners — #2903)', () => {
    const noteCmd = getRegistry().get('rednote/note');
    const downloadCmd = getRegistry().get('rednote/download');

    afterEach(() => {
        mockDownloadMedia.mockReset();
        vi.restoreAllMocks();
    });

    it('rednote note accepts English zero labels and throws SECURITY_BLOCK after cooldown retry', async () => {
        const url = 'https://www.rednote.com/explore/69c131c9000000002800be4c?xsec_token=abc';
        const okPage = createPageMock(vi.fn().mockResolvedValue({
            pageUrl: url,
            securityBlock: false,
            loginWall: false,
            notFound: false,
            title: 'Coffee Guide',
            desc: 'Body',
            author: 'Alice',
            likes: 'Like',
            likesPresent: true,
            collects: 'Collect',
            comments: 'Comment',
            tags: [],
        }));
        const rows = await noteCmd.func(okPage, { 'note-id': url });
        expect(rows.find((r) => r.field === 'likes').value).toBe('0');
        expect(rows.find((r) => r.field === 'collects').value).toBe('0');
        expect(rows.find((r) => r.field === 'comments').value).toBe('0');

        const blockedPage = createPageMock(vi.fn().mockResolvedValue({ securityBlock: true }));
        await expect(noteCmd.func(blockedPage, { 'note-id': url })).rejects.toMatchObject({
            code: 'SECURITY_BLOCK',
            message: expect.stringContaining('Rednote security block'),
        });
        expect(blockedPage.goto).toHaveBeenCalledTimes(2);
    });

    it('passes only validated media to the downloader without exporting a Rednote session', async () => {
        const noteId = makeNoteId(1);
        const url = 'https://sns-video-bd.xhscdn.com/clip.mp4?quality=high';
        const page = createPageMock(vi.fn().mockResolvedValue({ noteId, media: [{ type: 'video', url, filename: 'ignored' }] }));
        await downloadCmd.func(page, { 'note-id': `https://www.rednote.com/explore/${noteId}?xsec_token=fixture`, output: './out' });
        expect(mockDownloadMedia.mock.calls.at(-1)[0]).toEqual([{ type: 'video', url }]);
        expect(mockDownloadMedia.mock.calls.at(-1)[1]).not.toHaveProperty('cookies');
        expect(page.getCookies).not.toHaveBeenCalled();
    });

    it('rednote download throws CommandExecutionError on malformed payload and SECURITY_BLOCK on persistent block', async () => {
        const url = 'https://www.rednote.com/explore/69c131c9000000002800be4c?xsec_token=abc';
        const malformedPage = createPageMock(vi.fn().mockResolvedValue(null));
        await expect(downloadCmd.func(malformedPage, { 'note-id': url, output: './out' }))
            .rejects.toMatchObject({ code: 'COMMAND_EXEC' });

        const blockedPage = createPageMock(vi.fn().mockResolvedValue({ securityBlock: true }));
        await expect(downloadCmd.func(blockedPage, { 'note-id': url, output: './out' }))
            .rejects.toMatchObject({ code: 'SECURITY_BLOCK' });
        expect(blockedPage.goto).toHaveBeenCalledTimes(2);
    });
});
