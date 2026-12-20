import { describe, expect, it, vi } from 'vitest';
import { __test__, loadSubstackArchive, loadSubstackFeed } from './utils.js';
function createPageMock(evaluateResult) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue(evaluateResult),
        snapshot: vi.fn().mockResolvedValue(undefined),
        click: vi.fn().mockResolvedValue(undefined),
        typeText: vi.fn().mockResolvedValue(undefined),
        pressKey: vi.fn().mockResolvedValue(undefined),
        scrollTo: vi.fn().mockResolvedValue(undefined),
        getFormState: vi.fn().mockResolvedValue({}),
        wait: vi.fn().mockResolvedValue(undefined),
        tabs: vi.fn().mockResolvedValue([]),
        selectTab: vi.fn().mockResolvedValue(undefined),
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
}
describe('substack utils wait selectors', () => {
    it('waits for both feed link shapes before scraping the feed', async () => {
        const page = createPageMock([]);
        await loadSubstackFeed(page, 'https://substack.com/', 5);
        expect(page.wait).toHaveBeenCalledWith({
            selector: __test__.FEED_POST_LINK_SELECTOR,
            timeout: 5,
        });
    });
    it('keeps feed cards without a read-time line and prefers text anchors over earlier image links for the same URL', async () => {
        const { JSDOM } = await import('jsdom');
        const dom = new JSDOM(
            '<a href="/home/post/p-1"><img alt="Image-only post"></a>'
            + '<a href="https://example.substack.com/p/second"><img alt="Avatar"></a>'
            + '<a href="https://example.substack.com/p/second">Second</a>'
            + '<a href="https://example.substack.com/p/second/comments">12 comments</a>',
            { url: 'https://substack.com/', runScripts: 'outside-only' },
        );
        // jsdom has no layout, so give the anchors the innerText a browser would.
        for (const a of dom.window.document.querySelectorAll('a')) Object.defineProperty(a, 'innerText', { value: a.textContent });
        const page = createPageMock([]);
        page.evaluate.mockImplementation(async (script) => dom.window.eval(script.replace('setTimeout(resolve, 3000)', 'setTimeout(resolve, 0)')));
        const posts = await loadSubstackFeed(page, 'https://substack.com/', 5);
        dom.window.close();
        expect(posts.map((post) => post.title)).toEqual(['Image-only post', 'Second']);
        expect(posts[0].url).toBe('https://substack.com/home/post/p-1');
    });
    it('waits for archive post links before scraping archive pages', async () => {
        const page = createPageMock([]);
        await loadSubstackArchive(page, 'https://example.substack.com', 5);
        expect(page.wait).toHaveBeenCalledWith({
            selector: __test__.ARCHIVE_POST_LINK_SELECTOR,
            timeout: 5,
        });
    });
});
