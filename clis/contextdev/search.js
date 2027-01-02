import { stripVTControlCharacters } from 'node:util';
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError, AuthRequiredError, CommandExecutionError, ConfigError, EmptyResultError, TimeoutError,
} from '@jackwener/opencli/errors';
import { requireBoundedInteger, requireSearchQuery, toHttpsUrl } from '../_shared/search-adapter.js';

const DOMAIN = 'api.context.dev';
const DEFAULT_LIMIT = 10;
const TIMEOUT_SECONDS = 20;

function isDomain(value) {
  const labels = value.split('.');
  return value.length <= 253 && labels.length > 1
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function searchIndex({ domains, language, from, to }) {
  const index = { id: 'web' };
  if (domains != null) {
    if (typeof domains !== 'string') throw new ArgumentError('--domains needs a value', 'Use --domains example.org,example.net.');
    const hosts = domains.split(',').map(host => host.trim().toLowerCase());
    if (hosts.length > 100 || !hosts.every(isDomain)) {
      throw new ArgumentError('Invalid --domains', 'Provide up to 100 comma-separated domains without schemes or paths.');
    }
    index.includeDomains = hosts;
  }
  if (language != null) {
    if (!/^[a-z]{2,3}$/i.test(language)) {
      throw new ArgumentError('Invalid --language', 'Specify a single language code such as en or de.');
    }
    index.languages = [language.toLowerCase()];
  }
  for (const [name, value] of Object.entries({ from, to })) {
    if (value == null) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value))
      || new Date(value).toISOString().slice(0, 10) !== value) {
      throw new ArgumentError(`Invalid --${name}`, 'Use a calendar date in YYYY-MM-DD format.');
    }
  }
  if (from && to && from > to) {
    throw new ArgumentError('Invalid publication window', 'Use a --from date on or before --to.');
  }
  if (from || to) index.date = { from, to };
  return index;
}

async function requestSearch(body) {
  const key = process.env.CONTEXT_DEV_API_KEY?.trim();
  if (!key) {
    throw new ConfigError('Missing CONTEXT_DEV_API_KEY', 'Set CONTEXT_DEV_API_KEY in the environment.');
  }
  const signal = AbortSignal.timeout(TIMEOUT_SECONDS * 1000);
  try {
    const response = await fetch(`https://${DOMAIN}/v1/search`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new AuthRequiredError(DOMAIN, 'Context.dev denied access', 'Check CONTEXT_DEV_API_KEY and its search permissions.');
    }
    if (!response.ok) {
      throw new CommandExecutionError(`Context.dev search returned HTTP ${response.status}`,
        response.status === 429 ? 'Wait for the rate limit to reset.' : 'Check your search filters and account status.');
    }
    return await response.json();
  } catch (error) {
    if (error instanceof AuthRequiredError || error instanceof CommandExecutionError) throw error;
    if (signal.aborted || error?.name === 'TimeoutError') {
      throw new TimeoutError('Context.dev search', TIMEOUT_SECONDS, 'Check your network connection.');
    }
    throw new CommandExecutionError('Context.dev search failed', 'Check connectivity and the API response format.');
  }
}

function pageText(value) {
  return stripVTControlCharacters(value).replace(/\p{Cc}+/gu, ' ').trim();
}

function searchRow(hit, i) {
  const url = toHttpsUrl(hit?.url);
  if (!url || typeof hit.title !== 'string' || typeof hit.description !== 'string'
    || (hit.published_at !== null && (typeof hit.published_at !== 'string' || !Number.isFinite(Date.parse(hit.published_at))))) {
    throw new CommandExecutionError(`Invalid Context.dev result at rank ${i + 1}.`,
      'Check that results include a web URL, title, description and publication date or null.');
  }
  return {
    rank: i + 1,
    title: pageText(hit.title),
    url,
    published_at: hit.published_at,
    snippet: pageText(hit.description),
  };
}

cli({
  site: 'contextdev',
  name: 'search',
  access: 'read',
  description: 'Search the web by domain, language and publication date (requires CONTEXT_DEV_API_KEY)',
  domain: DOMAIN,
  strategy: Strategy.PUBLIC,
  browser: false,
  args: [
    { name: 'query', positional: true, required: true, help: 'Web search terms (up to 500 characters)' },
    { name: 'domains', help: 'Comma-separated domains to include, e.g. docs.python.org,peps.python.org' },
    { name: 'language', help: 'Page language code, e.g. en or de' },
    { name: 'from', help: 'Earliest publication date (YYYY-MM-DD, inclusive)' },
    { name: 'to', help: 'Latest publication date (YYYY-MM-DD, inclusive)' },
    { name: 'limit', type: 'int', default: DEFAULT_LIMIT, help: 'Maximum results (1-100, first page only)' },
  ],
  columns: ['rank', 'title', 'url', 'published_at', 'snippet'],
  func: async (args) => {
    const query = requireSearchQuery(args.query, 'query');
    if (query.length > 500) throw new ArgumentError('Query too long', 'Shorten the query to 500 characters or fewer.');
    const limit = requireBoundedInteger(args.limit, DEFAULT_LIMIT, 1, 100, '--limit');
    const data = await requestSearch({ query, limit, index: searchIndex(args) });
    if (!Array.isArray(data?.results)) {
      throw new CommandExecutionError('Invalid Context.dev response', 'Check that the API returned a results array.');
    }
    if (!data.results.length) {
      throw new EmptyResultError('contextdev search', 'Try fewer search terms or a wider publication window.');
    }
    return data.results.slice(0, limit).map(searchRow);
  },
});
