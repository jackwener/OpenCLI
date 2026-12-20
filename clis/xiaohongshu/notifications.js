import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { PINIA_ACCESS_JS } from './pinia-helpers.js';
import { unwrapEvaluateResult } from './shared.js';

export const NOTIFICATION_TAB_KEYS = Object.freeze({
    mentions: 0,
    likes: 1,
    connections: 2,
});

const MAX_PAGINATION_ROUNDS = 10;
const HYDRATION_TIMEOUT_MS = 8000;
const FETCH_SETTLE_TIMEOUT_MS = 5000;

export function parseNotificationType(raw) {
    const type = String(raw ?? 'mentions').trim();
    if (!Object.hasOwn(NOTIFICATION_TAB_KEYS, type)) {
        throw new ArgumentError(
            `xiaohongshu/notifications: --type must be one of mentions, likes, or connections, got ${JSON.stringify(raw)}`,
        );
    }
    return type;
}

export function parseNotificationLimit(raw) {
    const parsed = Number(raw ?? 20);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
        throw new ArgumentError(
            `xiaohongshu/notifications: --limit must be a positive integer, got ${JSON.stringify(raw)}`,
        );
    }
    return parsed;
}

export function mapNotificationRow(item, index) {
    return {
        rank: index + 1,
        user: item?.userInfo?.nickname || item?.user?.nickname || item?.user_info?.nickname || '',
        action: item?.title ?? '',
        content: item?.commentInfo?.content ?? item?.comment_info?.content ?? '',
        note: item?.itemInfo?.content ?? item?.item_info?.content ?? '',
        time: item?.time ?? '',
    };
}

export function buildNotificationsScript(type, limit) {
    const tabKey = NOTIFICATION_TAB_KEYS[type];
    return `
  (async () => {
    ${PINIA_ACCESS_JS}
    if (__xhsLoggedOut()) {
      return { error: 'auth_required' };
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const hydrateDeadline = Date.now() + ${HYDRATION_TIMEOUT_MS};
    let store = __xhsStore('notification');
    while (!store && Date.now() < hydrateDeadline) {
      if (__xhsLoggedOut()) return { error: 'auth_required' };
      await sleep(200);
      store = __xhsStore('notification');
    }
    if (!store) {
      if (__xhsLoggedOut()) return { error: 'auth_required' };
      return { error: 'no_notification_store' };
    }
    if (typeof store.getNotification !== 'function') {
      return { error: 'no_getNotification_action' };
    }

    const waitNotFetching = async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (store.isFetching && Date.now() < deadline) {
        await sleep(100);
      }
    };

    await waitNotFetching(${FETCH_SETTLE_TIMEOUT_MS});

    const targetType = ${JSON.stringify(type)};
    const targetTabKey = ${Number(tabKey)};
    const targetLimit = ${Number(limit)};

    const readTabState = () => {
      const map = store.notificationMap;
      if (!map || typeof map !== 'object') return null;
      return map[targetType] || null;
    };

    const readMessageList = () => {
      const tabState = readTabState();
      if (Array.isArray(tabState?.messageList)) return tabState.messageList;
      if (Array.isArray(tabState?.messages)) return tabState.messages;
      if (store.activeTabKey === targetTabKey && Array.isArray(store.activeTabMessageList)) {
        return store.activeTabMessageList;
      }
      return [];
    };

    store.activeTabKey = targetTabKey;

    let prevLen = -1;
    for (let round = 0; round < ${MAX_PAGINATION_ROUNDS}; round++) {
      const currentList = readMessageList();
      if (currentList.length >= targetLimit) break;
      const tabState = readTabState();
      if (tabState && tabState.hasMore === false && (round > 0 || currentList.length > 0)) break;
      if (round > 0 && currentList.length <= prevLen) break;

      prevLen = currentList.length;
      await waitNotFetching(${FETCH_SETTLE_TIMEOUT_MS});
      store.activeTabKey = targetTabKey;
      try {
        await store.getNotification();
      } catch (e) {
        return { error: 'action_failed', detail: e?.message || String(e) };
      }
      await waitNotFetching(${FETCH_SETTLE_TIMEOUT_MS});
    }

    if (__xhsLoggedOut()) {
      return { error: 'auth_required' };
    }

    const rawList = readMessageList().slice(0, targetLimit);
    return {
      error: null,
      items: __xhsClone(rawList) || [],
    };
  })()
`;
}

export const command = cli({
    site: 'xiaohongshu',
    name: 'notifications',
    access: 'read',
    description: '小红书通知 (mentions/likes/connections)',
    domain: 'www.xiaohongshu.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    browser: true,
    args: [
        {
            name: 'type',
            default: 'mentions',
            help: 'Notification type: mentions, likes, or connections',
        },
        { name: 'limit', type: 'int', default: 20, help: 'Number of notifications to return' },
    ],
    columns: ['rank', 'user', 'action', 'content', 'note', 'time'],
    func: async (page, kwargs) => {
        const type = parseNotificationType(kwargs.type);
        const limit = parseNotificationLimit(kwargs.limit);
        await page.goto('https://www.xiaohongshu.com/notification');
        const payload = unwrapEvaluateResult(await page.evaluate(buildNotificationsScript(type, limit)));
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new CommandExecutionError('xiaohongshu/notifications: unexpected evaluate response');
        }
        if (payload.error === 'auth_required') {
            throw new AuthRequiredError(
                'xiaohongshu.com',
                'Xiaohongshu notifications require login; sign in to www.xiaohongshu.com and retry.',
            );
        }
        if (payload.error) {
            throw new CommandExecutionError(
                `xiaohongshu/notifications: ${payload.error}${payload.detail ? ` (${payload.detail})` : ''}`,
                'Reload www.xiaohongshu.com/notification and retry.',
            );
        }
        if (!Array.isArray(payload.items)) {
            throw new CommandExecutionError('xiaohongshu/notifications: malformed items array');
        }
        if (payload.items.length === 0) {
            throw new EmptyResultError(
                'xiaohongshu/notifications',
                `No ${type} notifications found.`,
            );
        }
        return payload.items.slice(0, limit).map((item, idx) => mapNotificationRow(item, idx));
    },
});
