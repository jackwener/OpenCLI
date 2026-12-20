import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import {
  ArgumentError,
  AuthRequiredError,
  BrowserConnectError,
  EmptyResultError,
  LoginWallError,
  TimeoutError,
} from '@jackwener/opencli/errors';

import { runSearch } from './search.js';
import './info.js';
import {
  DEFAULT_MIRRORS,
  buildSearchExtractScript,
  buildSearchUrls,
  classifyPageWall,
  getMirrors,
  isZlibraryHost,
  normalizeZlibraryBookUrl,
  readMirror,
  resolveOrigin,
} from './utils.js';

function runExtract(html, url = 'https://z-library.sk/s?q=test') {
  const dom = new JSDOM(html, { url });
  const script = buildSearchExtractScript();
  return JSON.parse(Function('window', 'document', `return (${script});`)(dom.window, dom.window.document));
}

describe('zlibrary commands', () => {

  it('defaults strictly to verified official mirrors and declares domain z-library.sk', () => {
    expect(DEFAULT_MIRRORS).toEqual(['z-library.sk', '1lib.sk']);
    const searchCmd = getRegistry().get('zlibrary/search');
    const infoCmd = getRegistry().get('zlibrary/info');
    expect(searchCmd?.domain).toBe('z-library.sk');
    expect(infoCmd?.domain).toBe('z-library.sk');
  });

  it('normalizes search query and rejects empty searches', () => {
    expect(buildSearchUrls('  test book  ', 'z-library.sk')[0]).toBe('https://z-library.sk/s?q=test%20book');
    expect(() => buildSearchUrls('   ', 'z-library.sk')).toThrow(ArgumentError);
    expect(() => buildSearchUrls('test', ' ')).toThrow(ArgumentError);
  });

  it('offers both search URL shapes so either UI can answer', () => {
    expect(buildSearchUrls('test book', 'z-library.sk')).toEqual([
      'https://z-library.sk/s?q=test%20book',
      'https://z-library.sk/s/test%20book',
    ]);
    expect(buildSearchUrls('test', 'http://127.0.0.1:8086')).toEqual([
      'http://127.0.0.1:8086/s?q=test',
      'http://127.0.0.1:8086/s/test',
    ]);
  });

  it('rejects an env mirror override that lists no mirrors', () => {
    const previous = process.env.OPENCLI_ZLIBRARY_MIRROR;
    try {
      process.env.OPENCLI_ZLIBRARY_MIRROR = ',';
      expect(() => getMirrors()).toThrow(ArgumentError);
      process.env.OPENCLI_ZLIBRARY_MIRROR = '  ';
      expect(getMirrors()).toEqual(['z-library.sk', '1lib.sk']);
    } finally {
      if (previous === undefined) delete process.env.OPENCLI_ZLIBRARY_MIRROR;
      else process.env.OPENCLI_ZLIBRARY_MIRROR = previous;
    }
  });

  it('defaults to official mirrors and honours the env override', () => {
    const previous = process.env.OPENCLI_ZLIBRARY_MIRROR;
    try {
      delete process.env.OPENCLI_ZLIBRARY_MIRROR;
      expect(getMirrors()).toEqual(['z-library.sk', '1lib.sk']);
      process.env.OPENCLI_ZLIBRARY_MIRROR = 'https://1lib.sk, z-library.sk';
      expect(getMirrors()).toEqual(['https://1lib.sk', 'z-library.sk']);
    } finally {
      if (previous === undefined) delete process.env.OPENCLI_ZLIBRARY_MIRROR;
      else process.env.OPENCLI_ZLIBRARY_MIRROR = previous;
    }
  });

  it('enforces an explicit mirror allowlist and rejects phishing clone z-lib.id by default', () => {
    const previous = process.env.OPENCLI_ZLIBRARY_MIRROR;
    try {
      delete process.env.OPENCLI_ZLIBRARY_MIRROR;

      // Verified official mirrors and their subdomains are allowed.
      expect(isZlibraryHost('z-library.sk')).toBe(true);
      expect(isZlibraryHost('www.z-library.sk')).toBe(true);
      expect(isZlibraryHost('z-library.sk.')).toBe(true);
      expect(isZlibraryHost('1lib.sk')).toBe(true);
      expect(isZlibraryHost('en.1lib.sk')).toBe(true);

      // Known phishing clone z-lib.id and unverified lookalike/wildcard domains are rejected by default.
      expect(isZlibraryHost('z-lib.id')).toBe(false);
      expect(isZlibraryHost('z-lib.id.')).toBe(false);
      expect(isZlibraryHost('www.z-lib.id')).toBe(false);
      expect(isZlibraryHost('z-library.im')).toBe(false);
      expect(isZlibraryHost('z-lib.gs')).toBe(false);
      expect(isZlibraryHost('z-lib.ai')).toBe(false);
      expect(isZlibraryHost('z-lib.fm')).toBe(false);
      expect(isZlibraryHost('example.com')).toBe(false);
      expect(isZlibraryHost('z-library.sk.evil.com')).toBe(false);
      expect(isZlibraryHost('z-library.attacker.tld')).toBe(false);
      expect(isZlibraryHost('1lib.evil.io')).toBe(false);

      expect(normalizeZlibraryBookUrl('https://z-library.sk/book/demo')).toBe('https://z-library.sk/book/demo');
      expect(normalizeZlibraryBookUrl('https://www.z-library.sk/book/demo')).toBe('https://www.z-library.sk/book/demo');
      expect(normalizeZlibraryBookUrl('https://1lib.sk/book/demo')).toBe('https://1lib.sk/book/demo');
      expect(() => normalizeZlibraryBookUrl('https://z-lib.id/book/demo')).toThrow(ArgumentError);
      expect(() => normalizeZlibraryBookUrl('https://example.com/book/demo')).toThrow(ArgumentError);
      // Credentials never leak into the url column.
      expect(normalizeZlibraryBookUrl('https://user:pw@z-library.sk/book/demo')).toBe('https://z-library.sk/book/demo');
      expect(() => normalizeZlibraryBookUrl('not a url')).toThrow(ArgumentError);

      // Explicitly provided mirrors (--mirror or OPENCLI_ZLIBRARY_MIRROR) are accepted.
      expect(isZlibraryHost('my-mirror.example', ['https://my-mirror.example'])).toBe(true);
      expect(isZlibraryHost('127.0.0.1', ['http://127.0.0.1:8086'])).toBe(true);

      process.env.OPENCLI_ZLIBRARY_MIRROR = 'https://personal.example';
      expect(isZlibraryHost('personal.example')).toBe(true);
      expect(isZlibraryHost('z-library.sk')).toBe(true);
      expect(isZlibraryHost('z-lib.id')).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.OPENCLI_ZLIBRARY_MIRROR;
      else process.env.OPENCLI_ZLIBRARY_MIRROR = previous;
    }
  });

  it('extracts the legacy resItemBox result list', () => {
    const rows = runExtract(`
      <div class="resItemBox resItemBoxBooks">
        <table><tr class="bookRow">
          <td>
            <h3 itemprop="name"><a href="/book/tales-of-the-black-widowers">Tales of the Black Widowers</a></h3>
            <div class="authors">
              <a class="color1" href="/author/Asimov">Asimov</a>,
              <a class="color1" href="/author/Isaac">Isaac</a>
            </div>
            <div class="bookProperty"><span>Year:</span> <span>1974</span></div>
            <div class="bookProperty"><span>Language:</span> <span>English</span></div>
            <div class="bookProperty"><span>File:</span> <span>EPUB, 181.93 KB</span></div>
          </td>
        </tr></table>
      </div>
      <div class="resItemBox resItemBoxBooks">
        <table><tr class="bookRow">
          <td>
            <h3 itemprop="name"><a href="/book/cuentos-de-los-viudos-negros">Cuentos de los viudos negros</a></h3>
            <div class="authors"><a class="color1" href="/author/Asimov">Asimov</a></div>
            <div class="bookProperty"><span>File:</span> <span>PDF</span></div>
          </td>
        </tr></table>
      </div>
    `);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      rank: 1,
      title: 'Tales of the Black Widowers',
      author: 'Asimov, Isaac',
      year: '1974',
      language: 'English',
      format: 'EPUB',
      url: 'https://z-library.sk/book/tales-of-the-black-widowers',
    });
    expect(rows[1]).toMatchObject({ rank: 2, format: 'PDF', url: 'https://z-library.sk/book/cuentos-de-los-viudos-negros' });
  });

  it('extracts z-bookcard results whose link lives in a shadow root', () => {
    const dom = new JSDOM('<div id="results"></div>', { url: 'https://z-library.sk/s/test' });
    const { document } = dom.window;
    const card = document.createElement('z-bookcard');
    card.textContent = 'More Tales of the Black Widowers\nAsimov, Isaac';
    const shadow = card.attachShadow({ mode: 'open' });
    const link = document.createElement('a');
    link.setAttribute('href', 'https://z-library.sk/book/more-tales');
    link.textContent = 'More Tales of the Black Widowers';
    shadow.appendChild(link);
    document.getElementById('results').appendChild(card);

    const script = buildSearchExtractScript();
    const rows = JSON.parse(Function('window', 'document', `return (${script});`)(dom.window, document));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rank: 1,
      title: 'More Tales of the Black Widowers',
      author: 'Asimov, Isaac',
      url: 'https://z-library.sk/book/more-tales',
    });
  });

  it('extracts all valid candidates without premature slicing and drops rows without a title or URL', () => {
    const html = Array.from({ length: 5 }, (_, index) => `
      <div class="resItemBox">
        <h3 itemprop="name"><a href="/book/b${index}">Book ${index}</a></h3>
      </div>
    `).join('') + '<div class="resItemBox"><h3>No link here</h3></div>';

    expect(runExtract(html)).toHaveLength(5);
  });

});

describe('zlibrary mirror fallback and error handling', () => {

  function fakePage({ deadHosts = [], rowsByHost = {}, probeByHost = {} } = {}) {
    const page = {
      currentUrl: '',
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(async (script) => {
        const host = new URL(page.currentUrl).hostname;
        if (script.includes('nodes:')) {
          if (deadHosts.includes(host)) {
            return JSON.stringify({ url: 'chrome-error://chromewebdata/', nodes: 0 });
          }
          if (probeByHost[host]) {
            return JSON.stringify(probeByHost[host]);
          }
          const rows = rowsByHost[host] || [];
          return JSON.stringify({ url: page.currentUrl, title: 'Z-Library', text: '', nodes: rows.length });
        }
        return JSON.stringify(rowsByHost[host] || []);
      }),
    };
    page.goto = vi.fn(async (url) => {
      page.currentUrl = url;
    });
    return page;
  }

  it('breaks out of the URL-shape loop on chrome-error and returns rows from the next mirror', async () => {
    const page = fakePage({
      deadHosts: ['z-library.sk'],
      rowsByHost: {
        '1lib.sk': [{ rank: 1, title: 'Tales of the Black Widowers', author: 'Asimov, Isaac', url: 'https://1lib.sk/book/x' }],
      },
    });

    const rows = await runSearch(page, {
      query: 'tales',
      limit: 5,
      mirrors: ['z-library.sk', '1lib.sk'],
    });

    expect(rows).toEqual([
      {
        rank: 1,
        title: 'Tales of the Black Widowers',
        author: 'Asimov, Isaac',
        url: 'https://1lib.sk/book/x',
        mirror: '1lib.sk',
      },
    ]);
    // Must break immediately on chrome-error (1 goto on dead mirror + 1 goto on live mirror = 2).
    expect(page.goto.mock.calls.map(call => call[0])).toEqual([
      'https://z-library.sk/s?q=tales',
      'https://1lib.sk/s?q=tales',
    ]);
    const extractCalls = page.evaluate.mock.calls.filter(call => String(call[0]).includes('Language:'));
    expect(extractCalls).toHaveLength(1);
  });

  it('does not retry the alternate URL shape when the first one loads empty', async () => {
    const page = fakePage({
      probeByHost: { 'z-library.sk': { url: 'https://z-library.sk/s?q=x', title: 'Z-Library', text: 'Nothing found', nodes: 2 } },
      rowsByHost: { 'z-library.sk': [] },
    });

    await expect(
      runSearch(page, { query: 'x', limit: 5, mirrors: ['z-library.sk'] }),
    ).rejects.toThrow(EmptyResultError);

    expect(page.goto.mock.calls.map(call => call[0])).toEqual(['https://z-library.sk/s?q=x']);
  });

  it('falls back to the alternate URL shape on path-level redirect errors and skips dead hosts on DNS errors', async () => {
    const page = fakePage({
      rowsByHost: { 'z-library.sk': [{ rank: 1, title: 'Row', url: 'https://z-library.sk/book/y' }] },
    });
    page.goto = vi.fn(async (url) => {
      page.currentUrl = url;
      if (url.includes('/s?q=')) throw new Error('net::ERR_TOO_MANY_REDIRECTS');
    });

    const rows = await runSearch(page, { query: 'x', limit: 5, mirrors: ['z-library.sk'] });

    expect(rows).toHaveLength(1);
    expect(page.goto.mock.calls.map(call => call[0])).toEqual([
      'https://z-library.sk/s?q=x',
      'https://z-library.sk/s/x',
    ]);

    const dnsPage = fakePage({
      rowsByHost: { '1lib.sk': [{ rank: 1, title: 'Row', url: 'https://1lib.sk/book/y' }] },
    });
    dnsPage.goto = vi.fn(async (url) => {
      dnsPage.currentUrl = url;
      if (url.includes('z-library.sk')) throw new Error('net::ERR_NAME_NOT_RESOLVED');
    });

    const dnsRows = await runSearch(dnsPage, { query: 'x', limit: 5, mirrors: ['z-library.sk', '1lib.sk'] });
    expect(dnsRows).toHaveLength(1);
    expect(dnsPage.goto.mock.calls.map(call => call[0])).toEqual([
      'https://z-library.sk/s?q=x',
      'https://1lib.sk/s?q=x',
    ]);
  });

  it('applies limit AFTER filtering out off-host ads and phishing links', async () => {
    const page = fakePage({
      rowsByHost: {
        'z-library.sk': [
          { rank: 1, title: 'Ad 1', url: 'https://ads.example/x' },
          { rank: 2, title: 'Phish', url: 'https://z-lib.id/book/phish' },
          { rank: 3, title: 'Real 1', url: 'https://z-library.sk/book/1' },
          { rank: 4, title: 'Real 2', url: 'https://z-library.sk/book/2' },
          { rank: 5, title: 'Real 3', url: 'https://z-library.sk/book/3' },
        ],
      },
    });

    const rows = await runSearch(page, { query: 'x', limit: 2, mirrors: ['z-library.sk'] });

    expect(rows).toEqual([
      { rank: 1, title: 'Real 1', url: 'https://z-library.sk/book/1', mirror: 'z-library.sk' },
      { rank: 2, title: 'Real 2', url: 'https://z-library.sk/book/2', mirror: 'z-library.sk' },
    ]);
  });

  it('accepts book links on an explicitly passed --mirror host', async () => {
    const page = fakePage({
      rowsByHost: {
        'custom-mirror.example': [
          { rank: 1, title: 'Custom Book', url: 'https://custom-mirror.example/book/1' },
        ],
      },
    });

    const rows = await runSearch(page, { query: 'x', limit: 5, mirrors: ['https://custom-mirror.example'] });
    expect(rows).toEqual([
      { rank: 1, title: 'Custom Book', url: 'https://custom-mirror.example/book/1', mirror: 'custom-mirror.example' },
    ]);
  });

  it('propagates browser, transport, timeout, and page-lifetime errors instead of collapsing to EmptyResultError', async () => {
    const connectPage = fakePage();
    connectPage.goto = vi.fn().mockRejectedValue(new BrowserConnectError('Extension disconnected'));
    await expect(
      runSearch(connectPage, { query: 'x', limit: 5, mirrors: ['z-library.sk', '1lib.sk'] }),
    ).rejects.toBeInstanceOf(BrowserConnectError);
    expect(connectPage.goto).toHaveBeenCalledTimes(1);

    const timeoutPage = fakePage();
    timeoutPage.goto = vi.fn().mockRejectedValue(new TimeoutError('navigate', 30));
    await expect(
      runSearch(timeoutPage, { query: 'x', limit: 5, mirrors: ['z-library.sk', '1lib.sk'] }),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(timeoutPage.goto).toHaveBeenCalledTimes(1);

    const lifetimeErr = Object.assign(new Error('Tab detached mid-command'), { code: 'detached_mid_command' });
    const lifetimePage = fakePage();
    lifetimePage.goto = vi.fn().mockRejectedValue(lifetimeErr);
    await expect(
      runSearch(lifetimePage, { query: 'x', limit: 5, mirrors: ['z-library.sk', '1lib.sk'] }),
    ).rejects.toThrow('Tab detached mid-command');
    expect(lifetimePage.goto).toHaveBeenCalledTimes(1);

    const disconnectPage = fakePage();
    disconnectPage.goto = vi.fn().mockRejectedValue(new Error('Extension disconnected'));
    await expect(
      runSearch(disconnectPage, { query: 'x', limit: 5, mirrors: ['z-library.sk', '1lib.sk'] }),
    ).rejects.toThrow('Extension disconnected');
    expect(disconnectPage.goto).toHaveBeenCalledTimes(1);
  });

  it('distinguishes login walls (AuthRequiredError) and challenge walls (LoginWallError) from EmptyResultError', async () => {
    expect(classifyPageWall({
      url: 'https://z-library.sk/s?q=x',
      title: 'Just a moment...',
      text: 'Checking your browser before accessing z-library.sk',
      nodes: 0,
    })?.kind).toBe('challenge');
    expect(classifyPageWall({
      url: 'https://z-library.sk/login',
      title: 'Sign in - Z-Library',
      text: 'Please log in',
      hasPasswordInput: true,
      nodes: 0,
    })?.kind).toBe('auth');

    const challengePage = fakePage({
      probeByHost: {
        'z-library.sk': {
          url: 'https://z-library.sk/s?q=x',
          title: '513 DiamWall',
          text: 'DiamWall security verification',
          hasChallengeWidget: true,
          nodes: 0,
        },
      },
    });
    await expect(
      runSearch(challengePage, { query: 'x', limit: 5, mirrors: ['z-library.sk'] }),
    ).rejects.toBeInstanceOf(LoginWallError);
    expect(challengePage.wait).not.toHaveBeenCalled();

    const authPage = fakePage({
      probeByHost: {
        'z-library.sk': {
          url: 'https://singlelogin.re/?redirect=https://z-library.sk/s?q=x',
          title: 'SingleLogin',
          text: 'Sign in to continue',
          hasPasswordInput: true,
          nodes: 0,
        },
      },
    });
    await expect(
      runSearch(authPage, { query: 'x', limit: 5, mirrors: ['z-library.sk'] }),
    ).rejects.toBeInstanceOf(AuthRequiredError);

    // Falls back past a challenged mirror when the next official mirror succeeds.
    const fallbackPage = fakePage({
      probeByHost: {
        'z-library.sk': {
          url: 'https://z-library.sk/s?q=x',
          title: 'Just a moment...',
          text: 'Verify you are human',
          hasChallengeWidget: true,
          nodes: 0,
        },
      },
      rowsByHost: {
        '1lib.sk': [{ rank: 1, title: 'Found', url: 'https://1lib.sk/book/ok' }],
      },
    });
    const rows = await runSearch(fallbackPage, { query: 'x', limit: 5, mirrors: ['z-library.sk', '1lib.sk'] });
    expect(rows).toEqual([{ rank: 1, title: 'Found', url: 'https://1lib.sk/book/ok', mirror: '1lib.sk' }]);
  });

  it('surfaces login and challenge walls from zlibrary info instead of EmptyResultError', async () => {
    const infoCmd = getRegistry().get('zlibrary/info');
    expect(infoCmd?.func).toBeTypeOf('function');

    const makeInfoPage = (probe) => ({
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(async (script) => {
        if (script.includes('nodes:')) return JSON.stringify(probe);
        if (script.includes("res = { pdf: '', epub: '' }")) return JSON.stringify({ pdf: '', epub: '' });
        return '';
      }),
    });

    await expect(
      infoCmd.func(makeInfoPage({
        url: 'https://z-library.sk/login',
        title: 'Sign in',
        text: 'Please sign in to continue',
        hasPasswordInput: true,
        nodes: 0,
      }), { url: 'https://z-library.sk/book/demo' }),
    ).rejects.toBeInstanceOf(AuthRequiredError);

    await expect(
      infoCmd.func(makeInfoPage({
        url: 'https://z-library.sk/book/demo',
        title: 'Attention Required! | Cloudflare',
        text: 'Sorry, you have been blocked',
        hasChallengeWidget: true,
        nodes: 0,
      }), { url: 'https://z-library.sk/book/demo' }),
    ).rejects.toBeInstanceOf(LoginWallError);
  });

  it('keeps mirror credentials out of URLs and the error hint', async () => {
    expect(resolveOrigin('https://user:pw@z-library.sk')).toBe('https://z-library.sk');

    const page = fakePage({
      probeByHost: { 'z-library.sk': { url: 'https://z-library.sk/s?q=x', title: 'Z-Library', text: '', nodes: 2 } },
      rowsByHost: { 'z-library.sk': [] },
    });

    const failure = await runSearch(page, {
      query: 'x',
      limit: 5,
      mirrors: ['https://user:pw@z-library.sk'],
    }).catch(error => error);

    expect(failure).toBeInstanceOf(EmptyResultError);
    expect(String(failure.hint)).not.toContain('pw@');
    expect(String(failure.hint)).toContain('https://z-library.sk/s?q=x');
  });

  it('reports every attempt when no mirror yields results', async () => {
    const page = fakePage({ deadHosts: ['a.example', 'b.example'], rowsByHost: {} });

    await expect(
      runSearch(page, { query: 'x', limit: 5, mirrors: ['a.example', 'b.example'] }),
    ).rejects.toThrow(EmptyResultError);
    expect(page.goto).toHaveBeenCalledTimes(2);
  });

  it('rejects empty, path, query, hash, and non-http(s) values in readMirror', async () => {
    expect(() => readMirror('')).toThrow(ArgumentError);
    expect(() => readMirror('   ')).toThrow(ArgumentError);
    expect(readMirror(' z-library.sk ')).toBe('z-library.sk');
    expect(readMirror('https://z-library.sk/')).toBe('https://z-library.sk/');
    // Book URLs, queries, fragments, and non-http(s) schemes are rejected.
    expect(() => readMirror('z-library.sk/book/123')).toThrow(ArgumentError);
    expect(() => readMirror('https://z-library.sk/s?q=x')).toThrow(ArgumentError);
    expect(() => readMirror('https://z-library.sk#frag')).toThrow(ArgumentError);
    expect(() => readMirror('https://z-library.sk#')).toThrow(ArgumentError);
    expect(() => readMirror('z-library.sk#section')).toThrow(ArgumentError);
    expect(() => readMirror('ftp://z-library.sk')).toThrow(ArgumentError);

    const page = fakePage();
    await expect(runSearch(page, { query: 'x', limit: 5, mirrors: [] })).rejects.toThrow(ArgumentError);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range limit instead of clamping it', async () => {
    const page = fakePage();
    await expect(runSearch(page, { query: 'x', limit: 999, mirrors: ['z-library.sk'] })).rejects.toThrow(ArgumentError);
    await expect(runSearch(page, { query: 'x', limit: 0, mirrors: ['z-library.sk'] })).rejects.toThrow(ArgumentError);
    await expect(runSearch(page, { query: 'x', limit: 'abc', mirrors: ['z-library.sk'] })).rejects.toThrow(ArgumentError);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('rejects an empty query before opening the browser', async () => {
    const page = fakePage();
    await expect(runSearch(page, { query: '   ', limit: 5, mirrors: ['z-library.sk'] })).rejects.toThrow(ArgumentError);
    expect(page.goto).not.toHaveBeenCalled();
  });

});
