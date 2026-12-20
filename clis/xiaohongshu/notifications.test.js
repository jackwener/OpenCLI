import { afterEach, describe, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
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
});
