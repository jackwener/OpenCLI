import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  AuthRequiredError,
  CliError,
  CommandExecutionError,
  EmptyResultError,
  LoginWallError,
} from '@jackwener/opencli/errors';
import { pageLifetimeCode } from '@jackwener/opencli/browser/utils';
import {
  buildSearchExtractScript,
  buildSearchUrls,
  classifyPageWall,
  getMirrors,
  hostOf,
  isZlibraryHost,
  probePage,
  readLimit,
  readMirror,
} from './utils.js';

const MIRROR_NAV_ERROR_RE = /\bnet::ERR_[A-Z0-9_]+\b/i;
const MIRROR_HOST_DEAD_RE = /\bnet::ERR_(?:NAME_NOT_RESOLVED|CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|CONNECTION_TIMED_OUT|TIMED_OUT|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|CERT_[A-Z0-9_]+|SSL_[A-Z0-9_]+|TUNNEL_CONNECTION_FAILED|PROXY_CONNECTION_FAILED)\b/i;

function isCliError(error) {
  if (error instanceof CliError) return true;
  return Boolean(
    error
    && typeof error === 'object'
    && typeof error.code === 'string'
    && typeof error.message === 'string'
    && typeof error.exitCode === 'number',
  );
}

function isMirrorNavigationError(error) {
  if (isCliError(error) || pageLifetimeCode(error)) return false;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return MIRROR_NAV_ERROR_RE.test(message);
}

function isBookUrl(url, extraMirrors) {
  try {
    return isZlibraryHost(new URL(url).hostname, extraMirrors);
  } catch {
    return false;
  }
}

/**
 * Walk the mirror list and return the first non-empty result set. Dead mirrors
 * are skipped as soon as the page reports `chrome-error` or a host-level
 * network error, while browser/transport/page-lifetime errors propagate
 * immediately and login/challenge walls raise AuthRequiredError / LoginWallError.
 *
 * Exported so it can be unit-tested with a fake page.
 */
export async function runSearch(page, { query, limit, mirrors }) {
  const size = readLimit(limit);
  if (!Array.isArray(mirrors) || mirrors.length === 0) {
    throw new ArgumentError('zlibrary mirror list is empty');
  }
  const candidates = mirrors.map(readMirror);
  const attempts = [];
  const authWalls = [];
  const challengeWalls = [];
  let cleanEmptyMirrors = 0;

  for (const mirror of candidates) {
    for (const url of buildSearchUrls(query, mirror)) {
      try {
        await page.goto(url, { waitUntil: 'load', settleMs: 1500 });
      } catch (error) {
        if (!isMirrorNavigationError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error ?? '');
        attempts.push(`${url} -> ${message.slice(0, 80)}`);
        if (MIRROR_HOST_DEAD_RE.test(message)) break;
        continue;
      }

      const probe = await probePage(page);
      if (String(probe.url || '').startsWith('chrome-error')) {
        attempts.push(`${url} -> unreachable`);
        break;
      }

      if (!probe.nodes) {
        const wall = classifyPageWall(probe, url);
        if (wall) {
          attempts.push(`${url} -> ${wall.kind === 'auth' ? 'login required' : 'challenge wall'} (${wall.summary.slice(0, 60)})`);
          if (wall.kind === 'auth') authWalls.push(wall);
          else challengeWalls.push(wall);
          break;
        }
        await page.wait({ time: 3 });
      }

      const raw = await page.evaluate(buildSearchExtractScript());
      let results = [];
      if (typeof raw === 'string' && raw.trim()) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) results = parsed;
        } catch {
          throw new CommandExecutionError(
            'zlibrary search received malformed extraction output',
            'The page structure or browser evaluation output was invalid.',
          );
        }
      } else if (Array.isArray(raw)) {
        results = raw;
      }

      // Rows feed `info` next, which only accepts allowlisted Z-Library hosts.
      // Slice AFTER host filtering so off-host ads never crowd out valid books.
      const rows = results
        .filter(row => isBookUrl(row.url, candidates))
        .slice(0, size);
      if (rows.length) {
        const host = hostOf(mirror);
        return rows.map((row, index) => ({ ...row, rank: index + 1, mirror: host }));
      }

      if (!probe.nodes) {
        const postProbe = await probePage(page);
        if (String(postProbe.url || '').startsWith('chrome-error')) {
          attempts.push(`${url} -> unreachable`);
          break;
        }
        const postWall = classifyPageWall(postProbe, url);
        if (postWall) {
          attempts.push(`${url} -> ${postWall.kind === 'auth' ? 'login required' : 'challenge wall'} (${postWall.summary.slice(0, 60)})`);
          if (postWall.kind === 'auth') authWalls.push(postWall);
          else challengeWalls.push(postWall);
          break;
        }
      }

      cleanEmptyMirrors += 1;
      attempts.push(`${url} -> ${results.length ? `${results.length} off-host links` : '0 rows'}`);
      // The page loaded and lists nothing the adapter can use: the alternate URL
      // shape serves the same list, so only a failed load earns another request.
      break;
    }
  }

  if (cleanEmptyMirrors === 0) {
    if (authWalls.length > 0) {
      const wall = authWalls[0];
      throw new AuthRequiredError(
        wall.domain,
        `Z-Library requires login on ${wall.domain}`,
        `Open Chrome and sign in to https://${wall.domain}, then retry. Tried: ${attempts.join('; ')}`,
      );
    }
    if (challengeWalls.length > 0) {
      const wall = challengeWalls[0];
      throw new LoginWallError(
        `Z-Library blocked by challenge/WAF wall: ${wall.summary}`,
        403,
        wall.url,
        wall.preview,
        `Open ${wall.url} in Chrome to complete the challenge, or pass another mirror via --mirror. Tried: ${attempts.join('; ')}`,
      );
    }
  }

  throw new EmptyResultError(
    'zlibrary search',
    `No results. Tried: ${attempts.join('; ') || 'no mirrors configured'}`,
  );
}

cli({
  site: 'zlibrary',
  name: 'search',
  access: 'read',
  description: 'Search Z-Library for books by title, author, ISBN, or keyword (tries official mirrors in order)',
  domain: 'z-library.sk',
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    {
      name: 'query',
      positional: true,
      required: true,
      help: 'Search keyword (title, author, ISBN, etc.)',
    },
    {
      name: 'limit',
      type: 'int',
      default: 10,
      help: 'Max results (1–25)',
    },
    {
      name: 'mirror',
      help: 'Z-Library mirror host or origin to use instead of the default list',
    },
  ],
  columns: ['rank', 'title', 'author', 'year', 'language', 'format', 'url', 'mirror'],
  func: async (page, args) => {
    const mirrors = args.mirror === undefined || args.mirror === null
      ? getMirrors()
      : [readMirror(args.mirror)];
    return runSearch(page, { query: args.query, limit: args.limit, mirrors });
  },
});
