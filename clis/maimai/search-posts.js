import { cli, Strategy } from '@jackwener/opencli/registry';
import { normalizeSearchArgs, searchPosts } from './search-posts-helpers.js';

cli({
  site: 'maimai', name: 'search-posts', access: 'read',
  description: 'Search Maimai community posts through signed-in Chrome and Browser Bridge. JSON ok=true confirms this bounded call, not exhaustive history. Inspect pagination.stop_reason (why reading stopped), pagination.exhausted (observed source end), and pagination.partial (incomplete request or date coverage).',
  example: 'opencli maimai search-posts "裁员" --max 20',
  domain: 'maimai.cn', strategy: Strategy.COOKIE, browser: true,
  navigateBefore: false, defaultFormat: 'json',
  args: [
    { name: 'query', positional: true, required: true, help: 'Community search keyword' },
    { name: 'sort', default: 'time', choices: ['time', 'comprehensive', 'hot'], help: 'time=newest first (default); comprehensive=Maimai website overall ranking; hot=Maimai website popularity ranking. Ranked results need not be chronological.' },
    { name: 'max', type: 'int', default: 20, help: 'Positive integer output limit. Reaching max does not mean the source is exhausted.' },
    { name: 'offset', type: 'int', default: 0, help: 'Nonnegative source offset, not a page or durable cursor. time advances by returned rows; comprehensive/hot by 10 candidates. Resume with overlapping windows and ID deduplication.' },
    { name: 'since', help: 'Inclusive client-side cutoff, time only; ISO timestamp with timezone. If max stops before full date coverage, pagination.since_satisfied=false and pagination.partial=true.' },
  ],
  columns: ['query', 'type', 'sort', 'fetched_at'],
  func: async (page, kwargs) => searchPosts(page, normalizeSearchArgs(kwargs)),
});
