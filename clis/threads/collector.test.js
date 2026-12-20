import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildCollectorJs, createStore, ingestDocument, ingestPayloadText, postRows, parsePostTarget, parseUsername, requireRows } from './utils.js';
import { command as post } from './post.js';

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const ids = rows => rows.map(row => row.url.split('/').pop());
const root = doc => doc.require[0][2][0].__bbox.require[0][3][0].__bbox.result.data;
const items = () => {
    const f = fixture('post');
    const s = createStore();
    for (const doc of [...f.scripts, ...f.xhr]) ingestDocument(doc, s);
    return [...s.posts.values()];
};

describe('Threads connection boundaries', () => {
    it('ignores the recommendation payload even when it contains a valid post', () => {
        const s = createStore();
        const doc = fixture('recommendations');
        expect(doc.require[0][3][0].__bbox.require[0][3][1].__bbox.result.data.relatedPosts.threads[0].thread_items[0].post.code).toBe('REL001');
        ingestDocument(doc, s);
        expect(s.posts.size).toBe(0);
    });
    it('excludes replies to other replies, even on the next page', () => {
        expect(ids(postRows(items(), 'CODE01', 20))).toEqual(['CODE01', 'CODE02', 'CODE03', 'CODE05', 'CODE07', 'CODE08', 'CODE09']);
        expect(ids(postRows(items(), 'CODE01', 3))).toEqual(['CODE01', 'CODE02', 'CODE03', 'CODE05']);
    });
    it('checks the author of a fully qualified permalink', async () => {
        const page = { goto: async () => {}, wait: async () => {}, evaluate: async () => ({ posts: items() }) };
        await expect(post.func(page, { target: 'https://www.threads.com/@other/post/CODE01' })).rejects.toMatchObject({code: 'EMPTY_RESULT'});
    });
    it('rejects lookalike and malformed links', () => {
        for (const url of ['https://notthreads.com/@a/post/CODE01', 'https://www.threads.com/@a/post/CODE01/more']) {
            expect(() => parsePostTarget(url)).toThrow();
        }
        expect(() => parseUsername('https://notthreads.net/@a')).toThrow();
    });
    it('does not let an unrelated thread consume a matching reply ID', () => {
        const s = createStore();
        const [main, replies] = fixture('post').scripts;
        const other = structuredClone(replies);
        root(other).media.id = 'OTHER';
        for (const doc of [other, main, replies]) ingestDocument(doc, s);
        expect(ids(postRows([...s.posts.values()], 'CODE01', 2))).toEqual(['CODE01','CODE02','CODE03']);
    });
    it('honors empty terminal pages without captions', () => {
        const s = createStore();
        ingestDocument(fixture('search').scripts[0], s);
        ingestPayloadText('{"data":{"searchResults":{"edges":[],"page_info":{"has_next_page":false}}}}', s, ingestDocument);
        expect(s.pages.search.hasNext).toBe(false);
    });
    it('does not mistake a 429 with a login link for missing credentials', () => {
        expect(() => requireRows([], {blocked:'rate_limit', loginLink:true}, 'user')).toThrow(/429/);
    });
});

// Exercise the serialized collector itself, including asynchronous page traffic.
async function visit({ scripts, onStep, kind = 'search', code = '', limit = 5, path = '/search', search = '', login = false, clock = Date, ...options }) {
    const tags = scripts.map(doc => ({ textContent: JSON.stringify(doc) }));
    class XHR extends EventTarget { send() { this.dispatchEvent(new Event('load')); } }
    const initial = XHR.prototype.send;
    let steps = 0;
    function emit(data, status = 200, url = 'https://www.threads.com/graphql/query') {
        Object.assign(new XHR(), { status, responseURL: url, responseText: JSON.stringify(data) }).send();
    }
    const context = {
        document: { querySelectorAll: () => tags, querySelector: () => login ? {} : null },
        location: { pathname: path, search, origin: 'https://www.threads.com' },
        XMLHttpRequest: XHR, URL, URLSearchParams, Date: clock, setTimeout: fn => queueMicrotask(fn),
        window: { scrollBy: () => onStep?.(++steps, emit, tags) },
    };
    try {
        const result = await runInNewContext(buildCollectorJs({ kind, code, limit, scrolls: 3, ...options }), context);
        return { result, steps };
    } finally {
        expect(XHR.prototype.send).toBe(initial);
    }
}

describe('Threads browser replay', () => {
    it.each([[true, 'AUTH_REQUIRED'], [false, 'COMMAND_EXEC']])('rejects a silently dropped recent filter (login link: %s)', async (login, code) => {
        const { result, steps } = await visit({
            scripts: fixture('search').scripts, query: 'coffee', sort: 'recent', search: '?q=coffee', login,
        });
        expect(steps).toBe(0);
        expect(result.posts).toEqual([]);
        expect(() => requireRows([], result, 'search')).toThrow(expect.objectContaining({ code }));
    });

    it('accepts an encoded query with the requested recent filter', async () => {
        const { result } = await visit({
            scripts: fixture('search').scripts, query: 'ice coffee', sort: 'recent', search: '?q=ice+coffee&filter=recent', limit: 3,
        });
        expect(result.stop).toBe('limit');
        expect(result.posts).toHaveLength(3);
    });

    it('does not fall back from replies to the profile feed', async () => {
        const { result } = await visit({ scripts: [], kind: 'profile', withReplies: true, path: '/@example/' });
        expect(result.mismatch).toBe('replies tab');
    });

    it('keeps server order through a GraphQL page and drops duplicate PKs', async () => {
        const f = fixture('search');
        const {result} = await visit({scripts:f.scripts, onStep(n, emit) { if (n === 1) emit(f.xhr[0]); }});
        expect(result.stop).toBe('limit');
        expect(result.posts.map(p=>p.code)).toEqual(['CODE01','CODE02','CODE03','CODE04','CODE05']);
    });
    it('does not let another thread signal the end of the target connection', async () => {
        const f = fixture('post');
        const other = structuredClone(f.scripts[1]);
        root(other).media.id = 'OTHER';
        root(other).media.text_post_app_info.direct_replies.page_info.has_next_page = false;
        const {result} = await visit({scripts:[...f.scripts, other], kind:'reply', code:'CODE01', limit:5,
            onStep(n, emit) { if(n===1) emit(f.xhr[0]); }});
        expect(ids(postRows(result.posts, 'CODE01', 5))).toEqual(['CODE01','CODE02','CODE03','CODE05','CODE07','CODE08']);
    });
    it('stops immediately on a 429 and retains partial results', async () => {
        const {result,steps} = await visit({scripts:fixture('search').scripts, onStep(n,emit){emit({},429)}});
        expect(steps).toBe(1);
        expect(result.blocked).toBe('rate_limit');
        expect(result.posts).toHaveLength(3);
    });
    it('stops at checkpoints before scrolling', async () => {
        const {result,steps} = await visit({scripts:[], path:'/challenge/'});
        expect(steps).toBe(0);
        expect(result.blocked).toBe('challenge');
    });
    it('returns partial results before the 30 second CDP evaluation timeout', async () => {
        let elapsed = 0;
        const { result, steps } = await visit({
            scripts: fixture('search').scripts,
            clock: { now: () => elapsed },
            onStep() { elapsed += 26000; },
        });
        expect(steps).toBe(1);
        expect(result.stop).toBe('scroll_cap');
        expect(result.posts).toHaveLength(3);
    });

    it('restores XHR after a failed scroll', async () => {
        await expect(visit({scripts:fixture('search').scripts,onStep(){throw new Error('closed')}})).rejects.toThrow('closed');
    });
});
