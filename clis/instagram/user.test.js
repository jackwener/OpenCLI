import { describe, expect, it } from 'vitest';
import { webFixture } from './__fixtures__/test-web.js';
import './user.js';

const post = (pk, extra = {}) => ({ pk, caption: { text: 'First\npost' }, media_type: 1, ...extra });
const grid = (nodes, after = null, end = null) => ({
    variables: { after },
    json: { data: { xdt_api__v1__feed__user_timeline_graphql_connection: {
        edges: nodes.map(node => ({ node })), page_info: { has_next_page: end != null, end_cursor: end },
    } } },
});

describe('Instagram user grid', () => {
    it('reads only this grid in display order and follows the matched cursor once', async () => {
        const pinned = post('1234567890123456789', { user: { username: 'collaborator' }, like_count: 0, code: 'abc' });
        const f = webFixture('user', [
            [
                { ...grid([post('99')]), variables: { username: 'other' } },
                { ...grid([post('98')]), path: '/graphql/query/related' },
                { ...grid([post('97')]), name: 'UnrelatedQuery' },
                grid([pinned, post('2', { media_type: 2 })], null, 'A'),
            ],
            [
                grid([post('96')], 'unrelated'),
                { ...grid([pinned, post('3', { media_type: 8 })], 'A'), name: 'PolarisProfilePostsTabContentQuery', path: '/graphql/query' },
            ],
        ], { username: '@Fixture', limit: 6 });
        const rows = await f.run();
        expect(rows.map(row => row.id)).toEqual([pinned.pk, '2', '3']);
        expect(rows[0]).toMatchObject({ index: 1, caption: 'First post', likes: 0, comments: null, type: 'photo', url: 'https://www.instagram.com/p/abc/' });
        expect(rows.map(row => row.type)).toEqual(['photo', 'video', 'carousel']);
        expect(f.window.scrollTo).toHaveBeenCalledTimes(1);
    });

    it('does not scroll for a satisfied limit or convert a 64-bit id to a JS number', async () => {
        const text = JSON.stringify(grid([post('9007199254740993'), post('2')], null, 'B').json).replace('"9007199254740993"', '9007199254740993');
        const f = webFixture('user', [[{ text }]], { limit: 1 });
        await expect(f.run()).resolves.toMatchObject([{ id: '9007199254740993' }]);
        expect(f.window.scrollTo).not.toHaveBeenCalled();
    });

    it.each([
        [[grid([])], 'EMPTY_RESULT'],
        [[grid([null])], 'COMMAND_EXEC'],
        [[grid([post('bad')])], 'COMMAND_EXEC'],
        [[grid([post('3', { media_type: 999 })])], 'COMMAND_EXEC'],
        [[{ text: '<html>private</html>' }], 'COMMAND_EXEC'],
        [[{ text: '<html>login_required</html>', status: 401 }], 'AUTH_REQUIRED'],
        [[{ text: '<html>accounts/login/</html>' }], 'AUTH_REQUIRED'],
        [[{ json: { message: 'login_required', status: 'fail' } }], 'AUTH_REQUIRED'],
        [[{ status: 429, text: 'private' }], 'RATE_LIMITED'],
        [[{ json: { errors: [{ message: 'private' }] } }], 'COMMAND_EXEC'],
    ])('stops on malformed data or access failures (%#)', async (batch, code) => {
        const f = webFixture('user', [batch]);
        await expect(f.run()).rejects.toMatchObject({ code });
        expect(f.requests).toHaveLength(1);
    });

    it.each([
        [grid([post('1')], 'A', 'B')],
        [grid([post('2')], 'A', 'A')],
        [grid([], 'A', 'C')],
    ])('rejects stalled and repeated cursors (%#)', async page => {
        const f = webFixture('user', [[grid([post('1')], null, 'A')], [page]]);
        await expect(f.run()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(f.window.scrollTo).toHaveBeenCalledTimes(1);
    });

    it('stops at the cap without presenting a partial grid as complete', async () => {
        const pages = Array.from({ length: 6 }, (_, i) => [grid([post(String(i + 1))], i ? String(i) : null, String(i + 1))]);
        const f = webFixture('user', pages, { limit: 10 });
        await expect(f.run()).rejects.toMatchObject({ code: 'COMMAND_EXEC', hint: expect.stringContaining('--limit') });
        expect(f.requests).toHaveLength(5);
    });

    it('validates the handle and limit before opening a page', async () => {
        for (const args of [{ username: 'bad/path' }, { limit: 0 }, { limit: 1.5 }]) {
            const f = webFixture('user', [], args);
            await expect(f.run()).rejects.toMatchObject({ code: 'ARGUMENT' });
            expect(f.page.goto).not.toHaveBeenCalled();
        }
    });
});

it('rejects already-rounded XHR numbers and preserves exact composite IDs', async () => {
    const wrong = webFixture('user', [[{ ...grid([post(9007199254740992)]), responseType: 'json' }]]);
    await expect(wrong.run()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    const exact = webFixture('user', [[{ ...grid([{ id: '9007199254740993_1', media_type: 1 }]), responseType: 'json' }]]);
    await expect(exact.run()).resolves.toMatchObject([{ id: '9007199254740993' }]);
});
