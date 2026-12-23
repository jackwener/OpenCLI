import { afterEach, describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
import { getRegistry } from '@jackwener/opencli/registry';
import {
    buildNotificationsScript,
    mapNotificationRow,
    NOTIFICATION_TAB_KEYS,
    parseNotificationLimit,
    parseNotificationType,
} from './notifications.js';

function createPageMock(evaluateImpl) {
    return {
        goto: vi.fn().mockResolvedValue(undefined),
        evaluate: evaluateImpl,
    };
}

function createPiniaPageMock(notificationStore, { loggedIn = true, pathname = '/notification', fastClock = false } = {}) {
    const stores = new Map([
        ['user', { loggedIn }],
        ['notification', notificationStore],
    ]);
    const mockDocument = {
        querySelector: (sel) => (sel === '#app'
            ? { __vue_app__: { config: { globalProperties: { $pinia: { _s: stores } } } } }
            : null),
    };
    return createPageMock(async (script) => {
        if (!fastClock) {
            return await vm.runInNewContext(script, {
                document: mockDocument,
                location: { pathname },
                setTimeout,
                Date,
                Promise,
                JSON,
            });
        }
        let now = 1_700_000_000_000;
        const fakeDate = { now: () => now };
        const fakeSetTimeout = (fn, ms = 0) => {
            now += Number(ms) || 0;
            Promise.resolve().then(fn);
            return 0;
        };
        return await vm.runInNewContext(script, {
            document: mockDocument,
            location: { pathname },
            setTimeout: fakeSetTimeout,
            Date: fakeDate,
            Promise,
            JSON,
        });
    });
}

describe('xiaohongshu/notifications (#3047)', () => {
    const command = getRegistry().get('xiaohongshu/notifications');

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('exposes cookie-mode registration and tab mapping constants', () => {
        expect(command.site).toBe('xiaohongshu');
        expect(command.name).toBe('notifications');
        expect(command.strategy).toBe('cookie');
        expect(command.navigateBefore).toBe(false);
        expect(command.columns).toEqual(['rank', 'user', 'action', 'content', 'note', 'time']);
        expect(command.args.find((a) => a.name === 'type')?.choices).toEqual(['mentions', 'likes', 'connections']);
        expect(NOTIFICATION_TAB_KEYS).toEqual({ mentions: 0, likes: 1, connections: 2 });
    });

    it('validates --type and --limit with ArgumentError before page navigation', async () => {
        expect(() => parseNotificationType('mentions')).not.toThrow();
        expect(() => parseNotificationType('likes')).not.toThrow();
        expect(() => parseNotificationType('connections')).not.toThrow();
        expect(() => parseNotificationType('unknown')).toThrow(ArgumentError);

        expect(() => parseNotificationLimit(15)).not.toThrow();
        expect(() => parseNotificationLimit(0)).toThrow(ArgumentError);
        expect(() => parseNotificationLimit(-3)).toThrow(ArgumentError);
        expect(() => parseNotificationLimit('abc')).toThrow(ArgumentError);

        const page = createPageMock(vi.fn());
        await expect(command.func(page, { type: 'bogus', limit: 10 })).rejects.toBeInstanceOf(ArgumentError);
        await expect(command.func(page, { type: 'likes', limit: 0 })).rejects.toBeInstanceOf(ArgumentError);
        expect(page.goto).not.toHaveBeenCalled();
    });

    it('maps user column from userInfo.nickname, user.nickname (connections), and user_info.nickname', () => {
        expect(mapNotificationRow({
            userInfo: { nickname: 'Alice' },
            title: '评论了你的笔记',
            commentInfo: { content: '好看' },
            itemInfo: { content: 'Cafe' },
            time: '1h',
        }, 0)).toEqual({
            rank: 1,
            user: 'Alice',
            action: '评论了你的笔记',
            content: '好看',
            note: 'Cafe',
            time: '1h',
        });

        expect(mapNotificationRow({
            user: { nickname: 'FollowerBob' },
            title: '关注了你',
            time: '2h',
        }, 1)).toEqual({
            rank: 2,
            user: 'FollowerBob',
            action: '关注了你',
            content: '',
            note: '',
            time: '2h',
        });

        expect(mapNotificationRow({
            user_info: { nickname: 'LegacyUser' },
            title: '赞了你的笔记',
            item_info: { content: 'Note' },
            time: '3h',
        }, 2)).toEqual({
            rank: 3,
            user: 'LegacyUser',
            action: '赞了你的笔记',
            content: '',
            note: 'Note',
            time: '3h',
        });
    });

    it('drives Pinia activeTabKey, waits for isFetching, paginates, and extracts requested tab data', async () => {
        const tabsFetched = [];
        const notificationStore = {
            activeTabKey: 0,
            isFetching: false,
            notificationMap: {
                mentions: { messageList: [{ userInfo: { nickname: 'WrongTab' }, title: 'mention' }], hasMore: false },
                likes: { messageList: [], hasMore: true },
                connections: { messageList: [], hasMore: true },
            },
            async getNotification() {
                tabsFetched.push(this.activeTabKey);
                if (this.activeTabKey === 2) {
                    const existing = this.notificationMap.connections.messageList;
                    if (existing.length === 0) {
                        this.notificationMap.connections.messageList.push(
                            { user: { nickname: 'Conn1' }, title: '开始关注你了', time: '10m' },
                        );
                    } else {
                        this.notificationMap.connections.messageList.push(
                            { user: { nickname: 'Conn2' }, title: '开始关注你了', time: '20m' },
                        );
                        this.notificationMap.connections.hasMore = false;
                    }
                }
            },
        };
        const stores = new Map([
            ['user', { loggedIn: true }],
            ['notification', notificationStore],
        ]);
        const mockDocument = {
            querySelector: (sel) => (sel === '#app'
                ? { __vue_app__: { config: { globalProperties: { $pinia: { _s: stores } } } } }
                : null),
        };
        const page = createPageMock(async (script) => {
            return await vm.runInNewContext(script, {
                document: mockDocument,
                location: { pathname: '/notification' },
                setTimeout,
                Date,
                Promise,
                JSON,
            });
        });

        const rows = await command.func(page, { type: 'connections', limit: 2 });
        expect(page.goto).toHaveBeenCalledWith('https://www.xiaohongshu.com/notification');
        expect(tabsFetched).toEqual([2, 2]);
        expect(notificationStore.activeTabKey).toBe(2);
        expect(rows).toEqual([
            { rank: 1, user: 'Conn1', action: '开始关注你了', content: '', note: '', time: '10m' },
            { rank: 2, user: 'Conn2', action: '开始关注你了', content: '', note: '', time: '20m' },
        ]);
    });

    it('throws typed AuthRequiredError, EmptyResultError, and CommandExecutionError', async () => {
        const authPage = createPageMock(vi.fn().mockResolvedValue({ session: 's', data: { error: 'auth_required' } }));
        await expect(command.func(authPage, { type: 'mentions', limit: 5 })).rejects.toBeInstanceOf(AuthRequiredError);

        const emptyPage = createPageMock(vi.fn().mockResolvedValue({ error: null, items: [] }));
        await expect(command.func(emptyPage, { type: 'likes', limit: 5 })).rejects.toBeInstanceOf(EmptyResultError);

        const storeErrPage = createPageMock(vi.fn().mockResolvedValue({ error: 'no_notification_store' }));
        await expect(command.func(storeErrPage, { type: 'likes', limit: 5 })).rejects.toBeInstanceOf(CommandExecutionError);

        const script = buildNotificationsScript('likes', 10);
        expect(script).toContain('targetTabKey = 1');
    });

    it('maps nickName and nick_name variants across userInfo, user, and user_info', () => {
        expect(mapNotificationRow({ userInfo: { nickName: 'CamelUserInfo' }, title: '赞了' }, 0).user).toBe('CamelUserInfo');
        expect(mapNotificationRow({ userInfo: { nick_name: 'SnakeUserInfo' }, title: '赞了' }, 0).user).toBe('SnakeUserInfo');
        expect(mapNotificationRow({ user: { nickName: 'CamelUser' }, title: '关注了' }, 0).user).toBe('CamelUser');
        expect(mapNotificationRow({ user: { nick_name: 'SnakeUser' }, title: '关注了' }, 0).user).toBe('SnakeUser');
        expect(mapNotificationRow({ user_info: { nickName: 'CamelLegacy' }, title: '评论了' }, 0).user).toBe('CamelLegacy');
        expect(mapNotificationRow({ user_info: { nick_name: 'SnakeLegacy' }, title: '评论了' }, 0).user).toBe('SnakeLegacy');
        expect(mapNotificationRow({ userInfo: {}, user: { nickName: 'FallbackUser' }, title: '关注了' }, 0).user).toBe('FallbackUser');
    });

    it('throws CommandExecutionError (missing_notification_tab) instead of EmptyResultError on Pinia schema drift', async () => {
        const missingMapStore = {
            activeTabKey: 0,
            isFetching: false,
            async getNotification() {},
        };
        const missingMapPage = createPiniaPageMock(missingMapStore);
        await expect(command.func(missingMapPage, { type: 'mentions', limit: 5 })).rejects.toSatisfy(
            (err) => err instanceof CommandExecutionError && /missing_notification_tab/.test(err.message),
        );

        const driftedTabStore = {
            activeTabKey: 1,
            isFetching: false,
            notificationMap: {
                likes: { items: [], hasMore: false },
            },
            async getNotification() {},
        };
        const driftedTabPage = createPiniaPageMock(driftedTabStore);
        await expect(command.func(driftedTabPage, { type: 'likes', limit: 5 })).rejects.toSatisfy(
            (err) => err instanceof CommandExecutionError && /missing_notification_tab/.test(err.message),
        );

        // Genuine empty tab still throws EmptyResultError without emitting a truncation warning
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const genuineEmptyStore = {
            activeTabKey: 1,
            isFetching: false,
            notificationMap: {
                likes: { messageList: [], hasMore: false },
            },
            async getNotification() {},
        };
        const genuineEmptyPage = createPiniaPageMock(genuineEmptyStore);
        await expect(command.func(genuineEmptyPage, { type: 'likes', limit: 5 })).rejects.toBeInstanceOf(EmptyResultError);
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('fails explicitly on waitNotFetching timeout with 0 progress and warns on partial timeout', async () => {
        const stuckEmptyStore = {
            activeTabKey: 0,
            isFetching: true,
            notificationMap: {
                mentions: { messageList: [], hasMore: true },
            },
            async getNotification() {},
        };
        const stuckEmptyPage = createPiniaPageMock(stuckEmptyStore, { fastClock: true });
        await expect(command.func(stuckEmptyPage, { type: 'mentions', limit: 5 })).rejects.toSatisfy(
            (err) => err instanceof CommandExecutionError && /fetch_timeout/.test(err.message),
        );

        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
        let calls = 0;
        const stuckPartialStore = {
            activeTabKey: 0,
            isFetching: false,
            notificationMap: {
                likes: { messageList: [], hasMore: true },
            },
            async getNotification() {
                calls++;
                if (calls === 1) {
                    this.notificationMap.likes.messageList.push(
                        { userInfo: { nickname: 'Alice' }, title: '赞了你的笔记', time: '1m' },
                    );
                } else {
                    this.isFetching = true;
                }
            },
        };
        const stuckPartialPage = createPiniaPageMock(stuckPartialStore, { fastClock: true });
        const rows = await command.func(stuckPartialPage, { type: 'likes', limit: 5 });
        expect(rows).toHaveLength(1);
        expect(rows[0].user).toBe('Alice');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/isFetching|timed out/i));
    });

    it('warns via log.warn when stopping at MAX_PAGINATION_ROUNDS or stalling with items < limit and hasMore !== false', async () => {
        const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
        let counter = 0;
        const endlessStore = {
            activeTabKey: 0,
            isFetching: false,
            notificationMap: {
                mentions: { messageList: [], hasMore: true },
            },
            async getNotification() {
                counter++;
                this.notificationMap.mentions.messageList.push({
                    userInfo: { nickname: `User${counter}` },
                    title: '评论了你',
                    time: `${counter}m`,
                });
            },
        };
        const endlessPage = createPiniaPageMock(endlessStore, { fastClock: true });
        const rows = await command.func(endlessPage, { type: 'mentions', limit: 25 });
        expect(rows).toHaveLength(10);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/max pagination rounds.*10\/25/i));

        warnSpy.mockClear();
        let stallCalls = 0;
        const stalledStore = {
            activeTabKey: 0,
            isFetching: false,
            notificationMap: {
                connections: { messageList: [], hasMore: true },
            },
            async getNotification() {
                stallCalls++;
                if (stallCalls === 1) {
                    this.notificationMap.connections.messageList.push({
                        user: { nickName: 'OnlyOne' },
                        title: '关注了你',
                        time: '5m',
                    });
                }
            },
        };
        const stalledPage = createPiniaPageMock(stalledStore, { fastClock: true });
        const stalledRows = await command.func(stalledPage, { type: 'connections', limit: 5 });
        expect(stalledRows).toHaveLength(1);
        expect(stalledRows[0].user).toBe('OnlyOne');
        expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/without new items.*1\/5/i));
    });
});
