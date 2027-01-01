import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '@jackwener/opencli/logger';
import './explore.js';
import './followers.js';
import './following.js';
import './saved.js';
import { webFixture } from './__fixtures__/test-web.js';

afterEach(() => vi.restoreAllMocks());

const ID = '4213518589';
const profile = { name: 'PolarisProfilePageContentQuery', json: { data: { user: { pk: ID, username: 'fixture' } } } };

/** Run a command against the real page scripts. `replies` answer the REST calls in order. */
function command(name, replies, args = {}) {
    const fixture = webFixture(name, [[profile]]);
    fixture.page.sleep = vi.fn();
    const fetch = vi.fn();
    for (const { status = 200, text, json } of replies) {
        fetch.mockResolvedValueOnce({ status, text: async () => text ?? JSON.stringify(json) });
    }
    fixture.window.fetch = fetch;
    return { ...fixture, fetch, result: fixture.run({ username: 'fixture', limit: 20, ...args }) };
}

const user = pk => ({
    pk, pk_id: String(pk), username: `user_${pk}`, full_name: `User ${pk}`, is_verified: pk % 2 === 0, is_private: pk % 3 === 0,
});
const users = (from, count) => Array.from({ length: count }, (_, i) => user(from + i));
const ok = json => ({ json: { status: 'ok', ...json } });

describe.each(['followers', 'following'])('instagram %s', (list) => {
    it('resolves the id from the profile page and follows the cursor', async () => {
        const { fetch, result } = command(list, [
            ok({ users: users(1000, 50), next_max_id: 'next' }),
            ok({ users: [user(1049), ...users(1050, 10)], next_max_id: null }),
        ], { limit: 100 });
        const rows = await result;
        expect(rows).toHaveLength(60);
        expect(rows[0]).toEqual({ rank: 1, username: 'user_1000', name: 'User 1000', verified: 'Yes', private: 'No' });
        expect(rows[59]).toMatchObject({ rank: 60, username: 'user_1059' });
        expect(fetch.mock.calls.map(([path]) => path)).toEqual([
            `/api/v1/friendships/${ID}/${list}/?count=50`,
            `/api/v1/friendships/${ID}/${list}/?count=50&max_id=next`,
        ]);
    });
});

describe('instagram following pagination', () => {
    it('warns that the list is incomplete only when Instagram reports more rows but stops advancing', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const limited = command('following', [ok({ users: users(1, 50), next_max_id: 'a' })], { limit: 5 });
        expect(await limited.result).toHaveLength(5);

        const ended = command('following', [ok({ users: users(1, 2), next_max_id: 'a', has_more: false })]);
        expect(await ended.result).toHaveLength(2);
        expect(ended.fetch).toHaveBeenCalledTimes(1);
        expect(await command('following', [ok({ users: [] })]).result).toEqual([]);
        expect(warn).not.toHaveBeenCalled();

        const looped = command('following', [
            ok({ users: users(1, 2), next_max_id: 'a' }), ok({ users: users(3, 2), next_max_id: 'a' }),
        ]);
        expect(await looped.result).toHaveLength(4);
        expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('Instagram following stopped advancing after 4 of 20'));

        const stalled = command('following', [
            ok({ users: users(1, 2), next_max_id: 'a' }), ok({ users: users(1, 2), next_max_id: 'b' }),
        ]);
        expect(await stalled.result).toHaveLength(2);
        expect(warn).toHaveBeenCalledTimes(2);
    });

    it('rejects a non-positive limit before opening Instagram', async () => {
        const { page, result } = command('following', [], { limit: 0 });
        await expect(result).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
    });

    it.each([
        [{ users: null }, 'malformed users payload'],
        [{ users: [{ pk: '1', full_name: 'No username' }] }, 'malformed user row'],
        [{ users: [{ pk: { bad: true }, username: 'bad' }] }, 'malformed user row'],
        [{ users: [user(1)], next_max_id: { cursor: 'bad' } }, 'malformed pagination cursor'],
        [{ users: [user(1)], has_more: true }, 'has_more without pagination cursor'],
        [{ users: [user(1)], next_max_id: 'next', has_more: 'yes' }, 'malformed has_more flag'],
    ])('typed-fails %j', async (json, message) => {
        await expect(command('following', [ok(json)]).result).rejects.toThrow(`Instagram following returned ${message}`);
    });

    it('propagates an error from a later page instead of returning a partial list', async () => {
        const { result } = command('following', [ok({ users: users(1, 50), next_max_id: 'next' }), { status: 429, text: '' }], { limit: 200 });
        await expect(result).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    });
});

describe('instagram REST failures', () => {
    it.each([
        [{ status: 401, text: '' }, { code: 'AUTH_REQUIRED' }],
        [{ text: '<html><a href="/accounts/login/">' }, { code: 'AUTH_REQUIRED' }],
        [{ status: 400, json: { status: 'fail', message: 'checkpoint_required' } }, { code: 'AUTH_REQUIRED' }],
        [{ status: 403, text: '<html><a href="/accounts/login/">' }, { code: 'AUTH_REQUIRED' }],
        [{ status: 403, json: { status: 'fail', message: '', require_login: true } }, { code: 'AUTH_REQUIRED' }],
        [{ status: 403, json: { status: 'fail', message: 'Not authorized to view user' } }, { code: 'COMMAND_EXEC', message: 'Instagram saved failed: HTTP 403 (Not authorized to view user)' }],
        [{ status: 404, text: '<html><a href="/accounts/login/">' }, { message: 'Instagram saved failed: HTTP 404' }],
        [{ text: '<html></html>' }, { message: 'Instagram saved returned a malformed response.' }],
        [{ json: { status: 'fail', message: 'nope' } }, { message: 'Instagram saved was rejected by Instagram.' }],
    ])('classifies %j', async (reply, error) => {
        await expect(command('saved', [reply]).result).rejects.toMatchObject(error);
    });
});

describe('instagram saved', () => {
    const entry = pk => ({ media: { pk, media_type: 1, user: { username: `u${pk}` } } });

    it('pages until the limit and skips entries without a post', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const { fetch, result } = command('saved', [
            ok({ items: [entry('1'), null], more_available: true, next_max_id: 'a' }),
            ok({ items: [entry('1'), entry('2'), entry('3')], more_available: true, next_max_id: 'b' }),
        ], { limit: 2 });
        expect(await result).toEqual([
            { index: 1, user: 'u1', caption: '', likes: null, comments: null, type: 'photo' },
            { index: 2, user: 'u2', caption: '', likes: null, comments: null, type: 'photo' },
        ]);
        expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/v1/feed/saved/posts/', '/api/v1/feed/saved/posts/?max_id=a']);
        expect(warn.mock.calls).toEqual([['Instagram saved skipped 1 entries without a post.']]);
    });

    it.each([0, -1])('rejects --limit %i before opening Instagram', async (limit) => {
        const { page, result } = command('saved', [], { limit });
        await expect(result).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('does not request a collection without an id', async () => {
        const { fetch, result } = command('saved', [ok({ items: [{ collection_name: 'Ideas', collection_id: '' }] })], { collection: 'ideas' });
        await expect(result).rejects.toThrow('Instagram collections returned no id for ideas.');
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});

describe('instagram explore', () => {
    const clip = pk => ({ layout_content: { one_by_two_item: { clips: { items: [{ media: { pk, media_type: 2, play_count: 7, user: { username: `u${pk}` } } }] } } } });

    it('collects nested media once and pages until the limit', async () => {
        const { fetch, result } = command('explore', [
            ok({ sectional_items: [clip('1'), clip('1')], more_available: true, next_max_id: 1 }),
            ok({ sectional_items: [clip('2'), clip('3')], more_available: true, next_max_id: 2 }),
        ], { limit: 2 });
        expect(await result).toEqual([
            { rank: 1, user: 'u1', caption: '', likes: 7, comments: null, type: 'video' },
            { rank: 2, user: 'u2', caption: '', likes: 7, comments: null, type: 'video' },
        ]);
        expect(fetch.mock.calls[1][0]).toContain('max_id=1');
    });

    it('does not report a changed payload as an empty feed', async () => {
        await expect(command('explore', [ok()]).result).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        await expect(command('explore', [ok({ sectional_items: [] })]).result).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
        await expect(command('explore', [ok({ sectional_items: [], more_available: true, next_max_id: 5 })]).result).rejects.toThrow('Instagram reports more');
    });
});
