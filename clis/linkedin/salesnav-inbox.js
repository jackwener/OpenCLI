import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { LINKEDIN_DOMAIN, parseLimit, requireLinkedInCookie } from './shared.js';
import { SALES_INBOX_URL, iterateSalesnavInbox } from './salesnav-messaging.js';

const DEFAULT_LIMIT = 40;

cli({
  site: 'linkedin',
  name: 'salesnav-inbox',
  access: 'read',
  description: 'List LinkedIn Sales Navigator message conversations with API pagination',
  domain: LINKEDIN_DOMAIN,
  strategy: Strategy.UI,
  browser: true,
  args: [
    { name: 'limit', type: 'number', default: DEFAULT_LIMIT, help: 'Maximum conversations to return (1-500)' },
    { name: 'max-pages', type: 'number', default: 30, help: 'Maximum Sales Navigator API pages to fetch' },
    { name: 'unread-only', type: 'bool', default: false, help: 'Return only unread conversations' },
  ],
  columns: ['rank', 'thread_id', 'thread_url', 'person_name', 'last_message_snippet', 'last_activity_time', 'unread', 'unread_count', 'total_message_count', 'archived', 'participants', 'next_page_starts_at'],
  func: async (page, args) => {
    if (!page) throw new CommandExecutionError('Browser session required for linkedin salesnav-inbox');
    const limit = parseLimit(args.limit, DEFAULT_LIMIT, 500);
    const maxPages = parseLimit(args['max-pages'], 30, 500, '--max-pages');
    await page.goto(SALES_INBOX_URL);
    await page.wait(4);
    const csrf = await requireLinkedInCookie(page, 'linkedin salesnav-inbox');
    const rows = [];
    for await (const row of iterateSalesnavInbox(page, csrf, maxPages)) {
      if (args['unread-only'] && !row.unread) continue;
      rows.push({ ...row, rank: rows.length + 1 });
      if (rows.length === limit) break;
    }
    if (!rows.length && !args['unread-only']) {
      throw new EmptyResultError('linkedin salesnav-inbox', 'No Sales Navigator conversations were found.');
    }
    return rows;
  },
});
