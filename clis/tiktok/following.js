// List the accounts the logged-in user follows via page-context API.
//
// Replaces legacy DOM-link scraping which mistakenly hoovered up navigation
// links and "Profile" / "Upload" labels. We resolve the viewer's `secUid` from
// the current app context or embedded owner record, then page through
// `/api/user/list/?scene=21` (TikTok's own following endpoint).

import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import {
    BROWSER_HELPERS,
    VIEWER_SCRIPT,
    MAX_PAGES,
    SERVER_PAGE_MAX,
    TIKTOK_AID,
    USER_ITEM_NORMALIZER,
    requireLimit,
    throwTikTokPageContextError,
} from './utils.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

function buildFollowingScript(limit) {
    return `
(async () => {
  const limit = ${Number(limit)};
  const maxPages = ${MAX_PAGES * 2};
  const SERVER_PAGE_MAX = ${SERVER_PAGE_MAX};
  const pageSize = limit < SERVER_PAGE_MAX ? limit : SERVER_PAGE_MAX;
  const aid = ${JSON.stringify(TIKTOK_AID)};

  ${BROWSER_HELPERS}
  ${USER_ITEM_NORMALIZER}

  const currentViewer = () => ${VIEWER_SCRIPT}?.sec_uid;
  const initialViewer = currentViewer();
  let viewerSecUid = initialViewer;
  const msToken = getCookie('msToken');
  if (!viewerSecUid) {
    const me = await fetchJson('/api/user/info/?aid=' + aid + (msToken ? '&msToken=' + encodeURIComponent(msToken) : ''));
    assertTikTokApiSuccess(me, 'user-info');
    const user = me?.userInfo?.user ?? me?.user ?? me?.userInfo;
    const id = user?.secUid ?? user?.sec_uid;
    if (typeof id !== 'string' || !id.trim()) throw new Error('AUTH_REQUIRED: cannot resolve viewer secUid');
    viewerSecUid = id.trim();
  }

  const dedup = new Map();
  const cursors = new Set(['0']);
  let cursor = '0';
  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({
      aid,
      scene: '21',
      secUid: viewerSecUid,
      count: String(pageSize),
      minCursor: String(cursor),
      maxCursor: '0',
    });
    if (msToken) params.set('msToken', msToken);
    const data = await fetchJson('/api/user/list/?' + params.toString());
    const viewer = currentViewer();
    if ((viewer || initialViewer) && viewer !== viewerSecUid) throw new Error('AUTH_REQUIRED: TikTok viewer changed during pagination');
    assertTikTokApiSuccess(data, 'user-list');
    const list = data?.userList ?? data?.user_list;
    if (!Array.isArray(list)) throw new Error('Malformed TikTok following list');
    for (const entry of list) {
      const row = normalizeUserRow(entry?.user || entry, dedup.size + 1);
      if (!row) throw new Error('Malformed TikTok following entry');
      if (!dedup.has(row.username)) dedup.set(row.username, row);
      if (dedup.size === limit) return Array.from(dedup.values());
    }
    const more = data.hasMore ?? data.has_more;
    if (more == null || more === false || more === 0 || more === '0') return Array.from(dedup.values());
    const next = data.minCursor ?? data.min_cursor ?? data.cursor;
    if ((more !== true && more !== 1 && more !== '1') || !list.length
        || !(typeof next === 'string' ? /^[0-9]+$/.test(next) : Number.isSafeInteger(next) && next >= 0)
        || cursors.has(String(next))) {
      throw new Error('TikTok returned an invalid or repeated following cursor');
    }
    cursor = String(next);
    cursors.add(cursor);
  }
  throw new Error('TikTok following pagination did not finish within the page limit');
})()
`;
}

async function listFollowing(page, args) {
    const limit = requireLimit(args.limit, { fallback: DEFAULT_LIMIT, max: MAX_LIMIT });
    await page.goto('https://www.tiktok.com/following', { waitUntil: 'load', settleMs: 5000 });
    let rows;
    try {
        rows = await page.evaluate(buildFollowingScript(limit));
    } catch (error) {
        throwTikTokPageContextError(error, {
            authMessage: 'TikTok requires login to read your following list',
            emptyPattern: /No following entries/,
            emptyTarget: 'tiktok following',
            failureMessage: 'Failed to load TikTok following list',
        });
    }
    if (!Array.isArray(rows)) throw new CommandExecutionError('TikTok returned a malformed following result');
    if (rows.length === 0) {
        throw new EmptyResultError('tiktok following', 'TikTok returned no following entries');
    }
    return rows;
}

export const followingCommand = cli({
    site: 'tiktok',
    name: 'following',
    access: 'read',
    description: 'List accounts the logged-in user follows on TikTok via page-context APIs',
    domain: 'www.tiktok.com',
    strategy: Strategy.COOKIE,
    browser: true,
    args: [
        { name: 'limit', type: 'int', default: DEFAULT_LIMIT, help: `Number of accounts (max ${MAX_LIMIT})` },
    ],
    columns: ['index', 'username', 'name', 'secUid', 'verified', 'followers', 'following', 'url'],
    func: listFollowing,
});

export const __test__ = {
    buildFollowingScript,
    DEFAULT_LIMIT,
    MAX_LIMIT,
};
