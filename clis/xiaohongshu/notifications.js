import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { log } from '@jackwener/opencli/logger';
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

function pickUserNickname(item) {
    for (const container of [item?.userInfo, item?.user, item?.user_info]) {
        if (!container || typeof container !== 'object') continue;
        for (const key of ['nickname', 'nickName', 'nick_name']) {
            const value = container[key];
            if (value != null && value !== '') return String(value);
        }
    }
    return '';
}

export function mapNotificationRow(item, index) {
    return {
        rank: index + 1,
        user: pickUserNickname(item),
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
      return !store.isFetching;
    };

    const targetType = ${JSON.stringify(type)};
    const targetTabKey = ${Number(tabKey)};
    const targetLimit = ${Number(limit)};

    const readTabState = () => {
      const map = store.notificationMap;
      if (!map || typeof map !== 'object') return null;
      return map[targetType] ?? null;
    };

    const readMessageList = () => {
      const tabState = readTabState();
      if (Array.isArray(tabState)) return tabState;
      if (Array.isArray(tabState?.messageList)) return tabState.messageList;
      if (Array.isArray(tabState?.messages)) return tabState.messages;
      if (store.activeTabKey === targetTabKey && Array.isArray(store.activeTabMessageList)) {
        return store.activeTabMessageList;
      }
      return null;
    };

    const readHasMore = () => {
      const tabState = readTabState();
      return tabState && typeof tabState === 'object' && !Array.isArray(tabState)
        ? tabState.hasMore
        : undefined;
    };

    const serializeItems = (list) => {
      const cloned = __xhsClone(list.slice(0, targetLimit));
      return Array.isArray(cloned) ? cloned : null;
    };

    const initialSettled = await waitNotFetching(${FETCH_SETTLE_TIMEOUT_MS});
    store.activeTabKey = targetTabKey;

    if (!initialSettled) {
      if (__xhsLoggedOut()) return { error: 'auth_required' };
      const partialList = readMessageList();
      if (Array.isArray(partialList) && partialList.length > 0) {
        const cloned = serializeItems(partialList);
        if (!cloned) return { error: 'clone_failed', detail: 'failed to serialize notification items from Pinia store' };
        return {
          error: null,
          items: cloned,
          stopReason: partialList.length >= targetLimit ? 'limit' : 'fetch_timeout',
          rounds: 0,
          hasMore: readHasMore() ?? null,
        };
      }
      return {
        error: 'fetch_timeout',
        detail: 'notification store remained fetching (isFetching=true) with 0 items collected',
      };
    }

    let prevLen = -1;
    let rounds = 0;
    let stopReason = null;
    for (let round = 0; round < ${MAX_PAGINATION_ROUNDS}; round++) {
      const currentList = readMessageList();
      const currentLen = Array.isArray(currentList) ? currentList.length : -1;
      if (currentLen >= targetLimit) {
        stopReason = 'limit';
        break;
      }
      const hasMore = readHasMore();
      if (hasMore === false && (round > 0 || currentLen > 0)) {
        stopReason = 'exhausted';
        break;
      }
      if (round > 0 && currentLen <= prevLen) {
        stopReason = hasMore === false ? 'exhausted' : 'stalled';
        break;
      }

      prevLen = currentLen;
      const preSettled = await waitNotFetching(${FETCH_SETTLE_TIMEOUT_MS});
      if (!preSettled) {
        if (__xhsLoggedOut()) return { error: 'auth_required' };
        const afterList = readMessageList();
        if (!Array.isArray(afterList) || afterList.length === 0) {
          return {
            error: 'fetch_timeout',
            detail: 'notification store remained fetching (isFetching=true) before pagination round ' + (round + 1) + ' with 0 items collected',
          };
        }
        stopReason = afterList.length >= targetLimit ? 'limit' : 'fetch_timeout';
        break;
      }

      store.activeTabKey = targetTabKey;
      try {
        await store.getNotification();
      } catch (e) {
        return { error: 'action_failed', detail: e?.message || String(e) };
      }
      rounds++;

      const postSettled = await waitNotFetching(${FETCH_SETTLE_TIMEOUT_MS});
      if (__xhsLoggedOut()) {
        return { error: 'auth_required' };
      }

      const afterList = readMessageList();
      if (!postSettled) {
        if (Array.isArray(afterList) && afterList.length >= targetLimit) {
          stopReason = 'limit';
          break;
        }
        if (!Array.isArray(afterList) || afterList.length === 0) {
          return {
            error: 'fetch_timeout',
            detail: 'notification store remained fetching (isFetching=true) after pagination round ' + rounds + ' with 0 items collected',
          };
        }
        stopReason = 'fetch_timeout';
        break;
      }

      if (!Array.isArray(afterList)) {
        return {
          error: 'missing_notification_tab',
          detail: 'notification store has no message list array for tab "' + targetType + '"',
        };
      }
      if (afterList.length >= targetLimit) {
        stopReason = 'limit';
        break;
      }
      const afterHasMore = readHasMore();
      if (afterHasMore === false) {
        stopReason = 'exhausted';
        break;
      }
      if (afterList.length <= prevLen) {
        stopReason = afterList.length === 0 ? 'empty' : 'stalled';
        break;
      }
    }

    if (__xhsLoggedOut()) {
      return { error: 'auth_required' };
    }

    const finalList = readMessageList();
    if (!Array.isArray(finalList)) {
      return {
        error: 'missing_notification_tab',
        detail: 'notification store has no message list array for tab "' + targetType + '"',
      };
    }

    const finalHasMore = readHasMore();
    if (!stopReason) {
      if (finalList.length >= targetLimit) {
        stopReason = 'limit';
      } else if (finalHasMore === false) {
        stopReason = 'exhausted';
      } else if (rounds >= ${MAX_PAGINATION_ROUNDS}) {
        stopReason = 'max_rounds';
      } else {
        stopReason = 'stalled';
      }
    }

    const cloned = serializeItems(finalList);
    if (!cloned) {
      return {
        error: 'clone_failed',
        detail: 'failed to serialize notification items from Pinia store',
      };
    }

    return {
      error: null,
      items: cloned,
      stopReason,
      rounds,
      hasMore: finalHasMore ?? null,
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
            choices: ['mentions', 'likes', 'connections'],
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
        const items = payload.items.slice(0, limit);
        if (items.length < limit && payload.hasMore !== false) {
            if (payload.stopReason === 'max_rounds') {
                log.warn(
                    `xiaohongshu/notifications: stopped after reaching max pagination rounds (${payload.rounds ?? MAX_PAGINATION_ROUNDS}) with ${items.length}/${limit} ${type} notifications; more may be available.`,
                );
            } else if (payload.stopReason === 'fetch_timeout') {
                log.warn(
                    `xiaohongshu/notifications: timed out waiting for notification store fetch to settle (isFetching remained true) after ${payload.rounds ?? 0} round(s); returning ${items.length}/${limit} ${type} notifications.`,
                );
            } else if (payload.stopReason === 'stalled') {
                log.warn(
                    `xiaohongshu/notifications: pagination stopped without new items after ${payload.rounds ?? 0} round(s) while hasMore was not false; returning ${items.length}/${limit} ${type} notifications.`,
                );
            }
        }
        return items.map((item, idx) => mapNotificationRow(item, idx));
    },
});
