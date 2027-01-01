import { describe, expect, it } from 'vitest';
import { webFixture } from './__fixtures__/test-web.js';
import './profile.js';

const user = {
    username: 'Fixture', full_name: 'Fixture', biography: 'first\nsecond',
    follower_count: 0, following_count: 4, media_count: 8, is_verified: true,
    hd_profile_pic_url_info: { url: 'https://scontent.cdninstagram.com/image.jpg' },
};
const response = { json: { data: { user } } };
const fixture = (...responses) => webFixture('profile', [responses]);

describe('instagram profile via the web client', () => {
    it('attributes responses to this operation, origin, path and requested user, then restores the page', async () => {
        const other = { json: { data: { user: { username: 'other' } } } };
        const f = fixture({ ...other, path: 'https://elsewhere.test/api/graphql' },
            { ...other, path: '/api/graphql-archive' }, { ...other, name: 'PolarisProfileNoteBubbleQuery' },
            { ...other, variables: { username: 'other' } }, { ...response, path: '/graphql/query/' });
        const send = f.window.XMLHttpRequest.prototype.send;
        await expect(f.run()).resolves.toEqual([{
            username: 'Fixture', name: 'Fixture', followers: 0, following: 4, posts: 8, verified: 'Yes',
            bio: 'first second', avatar_url: user.hd_profile_pic_url_info.url,
        }]);
        expect(f.window.location.pathname).toBe('/fixture/');
        expect(f.window.XMLHttpRequest.prototype.send).toBe(send);
    });

    it('distinguishes missing counts and verification from zero or a negative flag', async () => {
        const f = fixture({ json: { data: { user: { username: 'fixture', profile_pic_url: 'javascript:alert(1)' } } } });
        await expect(f.run()).resolves.toMatchObject([{ followers: null, posts: null, verified: '', avatar_url: '' }]);
    });

    it.each([
        [{ status: 429, text: '<html>private</html>' }, 'RATE_LIMITED'],
        [{ status: 404, text: '<html>private</html>' }, 'COMMAND_EXEC'],
        [{ text: '<html><form action="/accounts/login/"></form></html>' }, 'AUTH_REQUIRED'],
        [{ json: { data: { user: null } } }, 'EMPTY_RESULT'],
        [{ json: { data: { user: null }, errors: [{ message: 'private' }] } }, 'COMMAND_EXEC'],
        [{ json: { data: { user: { username: 'wrong' } } } }, 'COMMAND_EXEC'],
    ])('classifies a rejected or unconfirmed page without replay or response text (%#)', async (reply, code) => {
        const f = fixture(reply);
        const send = f.window.XMLHttpRequest.prototype.send;
        const result = f.run();
        await expect(result).rejects.toMatchObject(code === 'RATE_LIMITED' ? { code, exitCode: 75 } : { code });
        await expect(result).rejects.not.toThrow('private');
        expect(f.requests).toHaveLength(1);
        expect(f.window.XMLHttpRequest.prototype.send).toBe(send);
    });

    it('rejects dot routes before opening the page', async () => {
        const f = webFixture('profile', [], { username: '..' });
        await expect(f.run()).rejects.toMatchObject({ code: 'ARGUMENT' });
        expect(f.page.goto).not.toHaveBeenCalled();
    });

    it('does not route a login redirect or retry a destroyed context', async () => {
        const f = webFixture('profile', [[response]], { origin: 'https://www.instagram.com/accounts/login/' });
        await expect(f.run()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
        expect(f.requests).toHaveLength(0);
        f.page.evaluate.mockRejectedValue(new Error('Execution context was destroyed.'));
        await expect(f.run()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
        expect(f.page.evaluate).toHaveBeenCalledTimes(2);
    });
});

it.each([['{"errors":[{"message":"private"}]}', 'COMMAND_EXEC'], ['not json', 'COMMAND_EXEC'],
    ['{"errors":[{"message":"login_required"}]}', 'AUTH_REQUIRED']])('checks trailing response records (%#)', async (tail, code) => {
    const f = fixture({ text: JSON.stringify(response.json) + '\n' + tail });
    await expect(f.run()).rejects.toMatchObject({ code });
});

it('does not repeat route changes or expose transport details on interruption', async () => {
    const f = fixture(response);
    f.page.evaluateOnce = async () => { throw Object.assign(new Error('private'), { code: 'command_result_unknown' }); };
    const error = await f.run().catch(e => e);
    expect(error).toMatchObject({ code: 'command_result_unknown' });
    expect(error.message).not.toContain('private');
    expect(f.page.evaluate).not.toHaveBeenCalled();
});

it('allows pretty printing and an extensions trailer but rejects a second data set', async () => {
    const data = JSON.stringify(response.json);
    for (const text of [JSON.stringify(response.json, null, 2), data + '\n{"extensions":{"is_final":true}}\n']) {
        await expect(fixture({ text }).run()).resolves.toMatchObject([{ username: 'Fixture' }]);
    }
    await expect(fixture({ text: data + '\n' + data }).run()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
});
