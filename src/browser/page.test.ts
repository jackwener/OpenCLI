import { beforeEach, describe, expect, it, vi } from 'vitest';

const { sendCommandMock, sendCommandFullMock } = vi.hoisted(() => ({
  sendCommandMock: vi.fn(),
  sendCommandFullMock: vi.fn(),
}));
const { warnMock } = vi.hoisted(() => ({
  warnMock: vi.fn(),
}));

vi.mock('./daemon-client.js', () => ({
  sendCommand: sendCommandMock,
  sendCommandFull: sendCommandFullMock,
}));
vi.mock('../logger.js', () => ({
  log: {
    warn: warnMock,
  },
}));

import { isUnknownOutcomeError, shouldPreservePage } from './errors.js';
import { toEnvelope } from '../errors.js';
import { Page } from './page.js';
import { stepFetch } from '../pipeline/steps/fetch.js';
import { stepTap } from '../pipeline/steps/tap.js';
import { stepEvaluate, normalizePipelineTarget } from '../pipeline/steps/browser.js';

describe('Page.getCurrentUrl', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
    warnMock.mockReset();
  });

  it('reads the real browser URL when no local navigation cache exists', async () => {
    sendCommandMock.mockResolvedValueOnce('https://notebooklm.google.com/notebook/nb-live');

    const page = new Page('notebooklm', undefined, undefined, undefined, 'adapter');
    const url = await page.getCurrentUrl();

    expect(url).toBe('https://notebooklm.google.com/notebook/nb-live');
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock).toHaveBeenCalledWith('exec', expect.objectContaining({
      session: 'notebooklm',
      surface: 'adapter',
    }));
  });

  it('always queries live browser URL to avoid stale cache after SPA navigation while updating synchronous page.url()', async () => {
    sendCommandMock
      .mockResolvedValueOnce('https://notebooklm.google.com/notebook/nb-1')
      .mockResolvedValueOnce('https://notebooklm.google.com/notebook/nb-2');

    const page = new Page('notebooklm', undefined, undefined, undefined, 'adapter');
    expect(page.url()).toBe('');
    expect(await page.getCurrentUrl()).toBe('https://notebooklm.google.com/notebook/nb-1');
    expect(page.url()).toBe('https://notebooklm.google.com/notebook/nb-1');
    expect(await page.getCurrentUrl()).toBe('https://notebooklm.google.com/notebook/nb-2');
    expect(page.url()).toBe('https://notebooklm.google.com/notebook/nb-2');

    expect(sendCommandMock).toHaveBeenCalledTimes(2);
  });

  it('passes adapter site session lifecycle through daemon commands', async () => {
    sendCommandFullMock.mockResolvedValueOnce({ page: 'page-1', data: { url: 'https://chatgpt.com/' } });
    sendCommandMock.mockResolvedValueOnce(null);

    const page = new Page('site:chatgpt', undefined, undefined, undefined, 'adapter', 'persistent');

    await page.goto('https://chatgpt.com/', { waitUntil: 'none' });
    await page.evaluate('document.title');

    expect(sendCommandFullMock).toHaveBeenCalledWith('navigate', expect.objectContaining({
      session: 'site:chatgpt',
      surface: 'adapter',
      siteSession: 'persistent',
    }));
    expect(sendCommandMock).toHaveBeenCalledWith('exec', expect.objectContaining({
      session: 'site:chatgpt',
      surface: 'adapter',
      siteSession: 'persistent',
      page: 'page-1',
    }));
  });
});

describe('Page.goto after navigation', () => {
  const detached = Object.assign(new Error('Detached while handling command'), { code: 'detached_mid_command' });
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
  });

  it('marks only the idempotent setup for a confirmed target, never navigation or user code', async () => {
    const page = new Page('test', undefined, 'profile-1');
    sendCommandFullMock.mockResolvedValueOnce({ page: 'page-1', data: { url: 'https://example.com/', timedOut: false } });
    await page.goto('https://example.com/');
    expect(sendCommandFullMock).toHaveBeenCalledExactlyOnceWith('navigate', expect.not.objectContaining({ navigationSettle: true }));
    expect(sendCommandMock).toHaveBeenCalledExactlyOnceWith('exec', expect.objectContaining({
      navigationSettle: true, page: 'page-1', session: 'test', contextId: 'profile-1',
    }));
    for (const invoke of [() => page.evaluate('read()'), () => page.evaluateOnce('write()')]) {
      sendCommandMock.mockClear().mockRejectedValueOnce(detached);
      await expect(invoke()).rejects.toBe(detached);
      expect(sendCommandMock).toHaveBeenCalledExactlyOnceWith('exec', expect.not.objectContaining({ navigationSettle: true }));
    }
  });

  it.each([
    { data: { timedOut: false } },
    { page: 'page-1', data: { timedOut: true } },
    { page: 'page-1', data: {} },
  ])('does not allow recovery from cached page IDs or incomplete navigations', async result => {
    const page = new Page('test');
    page.setActivePage('cached');
    sendCommandFullMock.mockResolvedValueOnce(result);
    sendCommandMock.mockRejectedValueOnce(detached);
    await expect(page.goto('https://example.com/')).rejects.toBe(detached);
    expect(sendCommandMock).toHaveBeenCalledExactlyOnceWith('exec', expect.not.objectContaining({ navigationSettle: true }));
  });

  it('does not replay an interrupted navigate', async () => {
    const page = new Page('test');
    sendCommandFullMock.mockRejectedValueOnce(detached);
    await expect(page.goto('https://example.com/')).rejects.toBe(detached);
    expect(sendCommandFullMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock).not.toHaveBeenCalled();
  });
});

describe('Page.evaluate', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
    warnMock.mockReset();
  });

  it('retries once when the inspected target navigated during exec', async () => {
    sendCommandMock
      .mockRejectedValueOnce(new Error('{"code":-32000,"message":"Inspected target navigated or closed"}'))
      .mockResolvedValueOnce(42);

    const page = new Page('notebooklm', undefined, undefined, undefined, 'adapter');
    const value = await page.evaluate('21 + 21');

    expect(value).toBe(42);
    expect(sendCommandMock).toHaveBeenCalledTimes(2);
  });

  it('serializes function-form evaluate calls with JSON args', async () => {
    sendCommandMock.mockResolvedValueOnce('/opencli');

    const page = new Page('twitter', undefined, undefined, undefined, 'adapter');
    const href = await page.evaluate((selector: string) => {
      const link = document.querySelector(selector);
      return link ? link.getAttribute('href') : null;
    }, 'a[data-testid="AppTabBar_Profile_Link"]');

    expect(href).toBe('/opencli');
    expect(sendCommandMock).toHaveBeenCalledWith('exec', expect.objectContaining({
      session: 'twitter',
      surface: 'adapter',
      code: expect.stringContaining('(...["a[data-testid=\\"AppTabBar_Profile_Link\\"]"])'),
    }));
    const code = sendCommandMock.mock.calls[0]?.[1]?.code as string;
    expect(code).toContain('document.querySelector(selector)');
  });

  it('rejects non-JSON-serializable evaluate args before sending to the daemon', async () => {
    const page = new Page('default');
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(page.evaluate((value: unknown) => value, circular)).rejects.toThrow('JSON-serializable');
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it('keeps string evaluate behavior unchanged', async () => {
    sendCommandMock.mockResolvedValueOnce(42);

    const page = new Page('default');
    await expect(page.evaluate('21 + 21')).resolves.toBe(42);

    expect(sendCommandMock).toHaveBeenCalledWith('exec', expect.objectContaining({
      code: '21 + 21',
    }));
  });
});

describe('Page network capture compatibility', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
    warnMock.mockReset();
  });

  it('treats unknown network-capture-start as unsupported and memoizes it', async () => {
    sendCommandMock.mockRejectedValueOnce(new Error('Unknown action: network-capture-start'));

    const page = new Page('notebooklm', undefined, undefined, undefined, 'adapter');

    await expect(page.startNetworkCapture()).resolves.toBe(false);
    await expect(page.startNetworkCapture()).resolves.toBe(false);

    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('does not support network capture'));
    expect(sendCommandMock).toHaveBeenCalledWith('network-capture-start', expect.objectContaining({
      session: 'notebooklm',
      surface: 'adapter',
    }));
  });

  it('returns an empty capture when network-capture-read is unsupported', async () => {
    sendCommandMock.mockRejectedValueOnce(new Error('Unknown action: network-capture-read'));

    const page = new Page('notebooklm', undefined, undefined, undefined, 'adapter');

    await expect(page.readNetworkCapture()).resolves.toEqual([]);
    await expect(page.readNetworkCapture()).resolves.toEqual([]);

    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock).toHaveBeenCalledWith('network-capture-read', expect.objectContaining({
      session: 'notebooklm',
      surface: 'adapter',
    }));
  });

  it('forwards the opt-in incomplete-capture retention flag', async () => {
    sendCommandMock.mockResolvedValueOnce([]);
    const page = new Page('suno', undefined, undefined, undefined, 'adapter');
    await page.readNetworkCapture({ retainIncomplete: true });
    expect(sendCommandMock).toHaveBeenCalledWith('network-capture-read', expect.objectContaining({
      session: 'suno',
      retainIncomplete: true,
    }));
  });

  it('rethrows unrelated network capture failures', async () => {
    sendCommandMock.mockRejectedValueOnce(new Error('Extension disconnected'));

    const page = new Page('notebooklm', undefined, undefined, undefined, 'adapter');

    await expect(page.startNetworkCapture()).rejects.toThrow('Extension disconnected');
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(warnMock).not.toHaveBeenCalled();
  });

  it('warns only once even if both start and read hit the compatibility fallback', async () => {
    sendCommandMock
      .mockRejectedValueOnce(new Error('Unknown action: network-capture-start'))
      .mockRejectedValueOnce(new Error('Unknown action: network-capture-read'));

    const page = new Page('notebooklm', undefined, undefined, undefined, 'adapter');

    await expect(page.startNetworkCapture()).resolves.toBe(false);
    await expect(page.readNetworkCapture()).resolves.toEqual([]);

    expect(warnMock).toHaveBeenCalledTimes(1);
  });
});

describe('Page download waits', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
    warnMock.mockReset();
  });

  it('sends wait-download through the daemon with session and timeout', async () => {
    sendCommandMock.mockResolvedValueOnce({
      downloaded: true,
      filename: '/tmp/receipt.pdf',
      state: 'complete',
      elapsedMs: 5,
    });

    const page = new Page('mercury', undefined, undefined, undefined, 'adapter');
    const result = await page.waitForDownload('receipt', 1234);

    expect(result).toEqual({
      downloaded: true,
      filename: '/tmp/receipt.pdf',
      state: 'complete',
      elapsedMs: 5,
    });
    expect(sendCommandMock).toHaveBeenCalledWith('wait-download', expect.objectContaining({
      session: 'mercury',
      surface: 'adapter',
      pattern: 'receipt',
      timeoutMs: 1234,
    }));
  });
});

describe('Page CDP helpers', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
    warnMock.mockReset();
  });

  it('handles JavaScript dialogs through the CDP passthrough', async () => {
    sendCommandMock.mockResolvedValueOnce({});

    const page = new Page('default');
    await page.handleJavaScriptDialog(true, 'confirm');

    expect(sendCommandMock).toHaveBeenCalledWith('cdp', expect.objectContaining({
      session: 'default',
      surface: 'browser',
      cdpMethod: 'Page.handleJavaScriptDialog',
      cdpParams: { accept: true, promptText: 'confirm' },
    }));
  });
});

describe('Page active target tracking', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
    warnMock.mockReset();
  });

  it('tracks only one active page identity at a time', async () => {
    sendCommandFullMock
      .mockResolvedValueOnce({ data: { url: 'https://first.example' }, page: 'page-1' })
      .mockResolvedValueOnce({ data: { selected: true }, page: 'page-2' });
    sendCommandMock.mockResolvedValue('ok');

    const page = new Page('default');

    await page.goto('https://first.example', { waitUntil: 'none' });
    expect(page.getActivePage()).toBe('page-1');

    await page.selectTab(1);
    expect(page.getActivePage()).toBe('page-2');

    await page.evaluate('1 + 1');

    expect(sendCommandMock).toHaveBeenLastCalledWith('exec', expect.objectContaining({
      session: 'default',
      surface: 'browser',
      page: 'page-2',
    }));
  });

  it('allows the caller to bind a specific active page identity explicitly', async () => {
    sendCommandMock.mockResolvedValue('bound');

    const page = new Page('default');
    page.setActivePage?.('page-explicit');

    await page.evaluate('1 + 1');

    expect(sendCommandMock).toHaveBeenCalledWith('exec', expect.objectContaining({
      session: 'default',
      surface: 'browser',
      page: 'page-explicit',
    }));
  });

  // Regression: a Page instance can keep re-sending a cached targetId after the tab
  // has been closed externally, so the extension throws
  // "Page not found: <id> — stale page identity" on follow-up navigation.
  // goto() now drops the stale identity and retries once without it so the extension's
  // session lease can resolve through to a live tab.
  it('drops a stale page identity and retries navigate once', async () => {
    sendCommandFullMock
      .mockResolvedValueOnce({ data: { url: 'https://example.com/first' }, page: 'page-1' })
      .mockRejectedValueOnce(new Error('Page not found: deadbeef — stale page identity'))
      .mockResolvedValueOnce({ data: { url: 'https://example.com/second' }, page: 'page-2' });

    const page = new Page('site:youtube', undefined, undefined, undefined, 'adapter', 'persistent');

    await page.goto('https://example.com/first', { waitUntil: 'none' });
    expect(page.getActivePage()).toBe('page-1');

    await page.goto('https://example.com/second', { waitUntil: 'none' });
    expect(page.getActivePage()).toBe('page-2');

    expect(sendCommandFullMock).toHaveBeenCalledTimes(3);
    // First retry attempt carried the stale page; the recovery call must drop it.
    const retryCall = sendCommandFullMock.mock.calls[2];
    expect(retryCall[0]).toBe('navigate');
    expect(retryCall[1]).not.toHaveProperty('page');
  });

  it('retries on a bare "Page not found:" error without the stale-identity suffix', async () => {
    // Under concurrent adapter calls the extension can reject with just
    // "Page not found: <id>" (no "— stale page identity" suffix) when the cached
    // targetId was evicted. That still means the identity is dead, so goto() must
    // drop it and retry once instead of cascading failures.
    sendCommandFullMock
      .mockResolvedValueOnce({ data: { url: 'https://example.com/first' }, page: 'page-1' })
      .mockRejectedValueOnce(new Error('Page not found: deadbeef'))
      .mockResolvedValueOnce({ data: { url: 'https://example.com/second' }, page: 'page-2' });

    const page = new Page('site:youtube', undefined, undefined, undefined, 'adapter', 'persistent');

    await page.goto('https://example.com/first', { waitUntil: 'none' });
    await page.goto('https://example.com/second', { waitUntil: 'none' });
    expect(page.getActivePage()).toBe('page-2');

    expect(sendCommandFullMock).toHaveBeenCalledTimes(3);
    const retryCall = sendCommandFullMock.mock.calls[2];
    expect(retryCall[0]).toBe('navigate');
    expect(retryCall[1]).not.toHaveProperty('page');
  });

  it('does not retry stale page errors when no identity was cached', async () => {
    // _page is undefined on a fresh Page — there's nothing to drop, so propagate the
    // error instead of silently retrying with the same params.
    sendCommandFullMock
      .mockRejectedValueOnce(new Error('Page not found: deadbeef — stale page identity'));

    const page = new Page('site:youtube', undefined, undefined, undefined, 'adapter', 'persistent');

    await expect(page.goto('https://example.com', { waitUntil: 'none' }))
      .rejects.toThrow('stale page identity');
    expect(sendCommandFullMock).toHaveBeenCalledTimes(1);
  });

  it('propagates non-stale navigate errors unchanged', async () => {
    sendCommandFullMock
      .mockResolvedValueOnce({ data: { url: 'https://example.com/first' }, page: 'page-1' })
      .mockRejectedValueOnce(new Error('Extension disconnected'));

    const page = new Page('site:youtube', undefined, undefined, undefined, 'adapter', 'persistent');

    await page.goto('https://example.com/first', { waitUntil: 'none' });
    await expect(page.goto('https://example.com/second', { waitUntil: 'none' }))
      .rejects.toThrow('Extension disconnected');
    // No retry for unrelated errors — exactly two navigate calls total.
    expect(sendCommandFullMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry unrelated navigate errors that only mention Page not found in details', async () => {
    sendCommandFullMock
      .mockResolvedValueOnce({ data: { url: 'https://example.com/first' }, page: 'page-1' })
      .mockRejectedValueOnce(new Error('Navigation failed: upstream says Page not found: /missing'));

    const page = new Page('site:youtube', undefined, undefined, undefined, 'adapter', 'persistent');

    await page.goto('https://example.com/first', { waitUntil: 'none' });
    await expect(page.goto('https://example.com/missing', { waitUntil: 'none' }))
      .rejects.toThrow('Navigation failed');
    expect(sendCommandFullMock).toHaveBeenCalledTimes(2);
  });

  it('creates a new tab without changing the current active page binding', async () => {
    sendCommandFullMock
      .mockResolvedValueOnce({ data: { url: 'https://first.example' }, page: 'page-1' })
      .mockResolvedValueOnce({
        data: { url: 'https://second.example' },
        page: 'page-2',
      });
    sendCommandMock.mockResolvedValue('ok');

    const page = new Page('default');
    await page.goto('https://first.example', { waitUntil: 'none' });

    const created = await page.newTab?.('https://second.example');

    expect(created).toBe('page-2');
    expect(page.getActivePage()).toBe('page-1');
    await page.evaluate('1 + 1');
    expect(sendCommandMock).toHaveBeenLastCalledWith('exec', expect.objectContaining({
      session: 'default',
      surface: 'browser',
      page: 'page-1',
    }));
  });

  it('allows the caller to adopt a new tab explicitly after creation', async () => {
    sendCommandFullMock.mockResolvedValueOnce({
      data: { url: 'https://second.example' },
      page: 'page-2',
    });

    const page = new Page('default');
    const created = await page.newTab?.('https://second.example');

    expect(created).toBe('page-2');
    expect(page.getActivePage()).toBeUndefined();

    page.setActivePage?.(created);
    expect(page.getActivePage()).toBe('page-2');
    expect(sendCommandFullMock).toHaveBeenCalledWith('tabs', expect.objectContaining({
      op: 'new',
      url: 'https://second.example',
      session: 'default',
      surface: 'browser',
    }));
  });

  it('closes a tab by explicit page identity', async () => {
    sendCommandMock.mockResolvedValueOnce({ closed: 'page-2' });

    const page = new Page('default');
    await page.closeTab?.('page-2');

    expect(sendCommandMock).toHaveBeenCalledWith('tabs', expect.objectContaining({
      op: 'close',
      session: 'default',
      surface: 'browser',
      page: 'page-2',
    }));
  });

  it('keeps the fresh active binding when closing an exact old page', async () => {
    sendCommandMock.mockResolvedValueOnce({ closed: 'page-old' });

    const page = new Page('site:xiaohongshu');
    page.setActivePage?.('page-fresh');
    await page.closeTab?.('page-old');

    expect(sendCommandMock).toHaveBeenCalledWith('tabs', expect.objectContaining({
      op: 'close',
      session: 'site:xiaohongshu',
      surface: 'browser',
      page: 'page-old',
    }));
    expect(page.getActivePage()).toBe('page-fresh');
  });

  it('clears the active page binding when closing the selected tab by numeric index', async () => {
    sendCommandFullMock.mockResolvedValueOnce({ data: { selected: true }, page: 'page-2' });
    sendCommandMock
      .mockResolvedValueOnce({ closed: 'page-2' })
      .mockResolvedValueOnce('ok');

    const page = new Page('default');

    await page.selectTab(1);
    expect(page.getActivePage()).toBe('page-2');

    await page.closeTab?.(1);
    expect(page.getActivePage()).toBeUndefined();

    await page.evaluate('1 + 1');

    const evalCall = sendCommandMock.mock.calls.at(-1);
    expect(evalCall?.[0]).toBe('exec');
    expect(evalCall?.[1]).toEqual(expect.objectContaining({
      session: 'default',
      surface: 'browser',
    }));
    expect(evalCall?.[1]).not.toHaveProperty('page');
  });
});

describe('Page.screenshot', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
    warnMock.mockReset();
  });

  it('forwards width / height / fullPage options to the bridge', async () => {
    sendCommandMock.mockResolvedValueOnce('BASE64');

    const page = new Page('default');
    const data = await page.screenshot({ fullPage: true, width: 1080 });

    expect(data).toBe('BASE64');
    expect(sendCommandMock).toHaveBeenCalledWith('screenshot', expect.objectContaining({
      session: 'default',
      surface: 'browser',
      fullPage: true,
      width: 1080,
    }));
  });

  it('omits viewport overrides when none are set', async () => {
    sendCommandMock.mockResolvedValueOnce('BASE64');

    const page = new Page('default');
    await page.screenshot();

    const call = sendCommandMock.mock.calls.at(-1);
    expect(call?.[0]).toBe('screenshot');
    const args = call?.[1] as Record<string, unknown>;
    expect(args.width).toBeUndefined();
    expect(args.height).toBeUndefined();
    expect(args.fullPage).toBeUndefined();
  });
});

describe('Page.getCookies error classification', () => {
  it('requires a scope before talking to the browser', async () => {
    sendCommandMock.mockReset().mockResolvedValue([]);
    await expect(new Page('auth').getCookies()).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it.each(['command_result_unknown', 'javascript_dialog_open'])('keeps %s without exposing transport details', async code => {
    const cause = Object.assign(new Error('private-fixture-detail'), { code });
    sendCommandMock.mockReset().mockRejectedValue(new Error('cookie-fixture-detail', { cause }));
    const error = await new Page('auth').getCookies({ url: 'https://example.com/' }).catch(e => e);
    expect(JSON.stringify(toEnvelope(error))).not.toContain('fixture-detail');
    expect(shouldPreservePage(error)).toBe(true);
    expect(isUnknownOutcomeError(error)).toBe(code === 'command_result_unknown');
  });

  it.each([null, undefined, {}, { error: 'disconnected' }, [null], [{ name: 'sid' }], [{ name: 'sid', value: '1' }]])('rejects malformed transport data %j instead of returning anonymous cookies', async result => {
    sendCommandMock.mockReset().mockResolvedValue(result);
    await expect(new Page('auth').getCookies({ url: 'https://example.com' })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
  });
  it('preserves a valid empty cookie jar', async () => {
    sendCommandMock.mockReset().mockResolvedValue([]);
    await expect(new Page('auth').getCookies({ url: 'https://example.com' })).resolves.toEqual([]);
  });
});

describe('Page.evaluateOnce', () => {
  beforeEach(() => { sendCommandMock.mockReset(); });

  it('never replays a write when the target navigates after dispatch', async () => {
    let writes = 0;
    const error = Object.assign(new Error('Inspected target navigated or closed'), { code: 'target_navigated' });
    sendCommandMock.mockImplementation(async () => { writes++; throw error; });
    const page = new Page('site:youtube', undefined, undefined, undefined, 'adapter');
    await expect(page.evaluateOnce('publishComment()')).rejects.toBe(error);
    expect(writes).toBe(1);
  });

  it('preserves routing and returns the write result', async () => {
    sendCommandMock.mockResolvedValue({ commentId: 'created' });
    const page = new Page('site:youtube', 60, 'profile', 'background', 'adapter', 'persistent');
    await expect(page.evaluateOnce('publishComment()')).resolves.toEqual({ commentId: 'created' });
    expect(sendCommandMock).toHaveBeenCalledWith('exec', expect.objectContaining({
      session: 'site:youtube', contextId: 'profile', windowMode: 'background',
      surface: 'adapter', siteSession: 'persistent', idleTimeout: 60,
    }));
  });
});


describe('daemon-backed native input visibility', () => {
  beforeEach(() => { sendCommandMock.mockReset(); sendCommandFullMock.mockReset(); });
  it.each([true, false])('uses the targeted tab for hidden key guidance (active=%s)', async (active) => {
    const page = new Page('a');
    page.setActivePage('target');
    sendCommandMock.mockImplementation(async action => action === 'tabs'
      ? [{ page: 'other', active: !active }, { page: 'target', active }]
      : 'hidden');
    await expect(page.pressKey('Enter')).rejects.toMatchObject({
      code: 'COMMAND_EXEC',
      hint: active ? expect.stringMatching(/already (active|selected)/i) : expect.stringContaining('opencli browser tab select <page>'),
    });
    expect(sendCommandMock.mock.calls.map(([action]) => action)).toEqual(['exec', 'tabs']);
  });

  it('keeps the refusal when the diagnostic tab list is unavailable', async () => {
    sendCommandMock.mockResolvedValueOnce('hidden').mockRejectedValueOnce(new Error('Tab list unavailable'));
    await expect(new Page('a').nativeClick(1, 2)).rejects.toMatchObject({
      code: 'COMMAND_EXEC', hint: expect.stringContaining('opencli browser tab select <page>'),
    });
  });

  it('blocks hidden native clicks, key presses and quad clicks before CDP dispatch', async () => {
    sendCommandMock.mockResolvedValue('hidden');
    const page = new Page('hidden-session');
    await expect(page.nativeClick(1, 2)).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    await expect(page.pressKey('Enter')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    await expect(page.clickWithQuads('1')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(sendCommandMock.mock.calls.map(([action]) => action)).toEqual(['exec', 'tabs', 'exec', 'tabs', 'exec', 'tabs']);
    for (const [action, args] of sendCommandMock.mock.calls) {
      if (action === 'tabs') expect(args.op).toBe('list');
      else expect(args.code).toContain('document.visibilityState');
    }
  });
  it('keeps the lifetime signal when a visibility probe is interrupted', async () => {
    const error = Object.assign(new Error('interrupted'), { code: 'cdp_timeout' });
    sendCommandMock.mockRejectedValue(error);
    await expect(new Page('input').nativeKeyPress('Enter')).rejects.toBe(error);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch input when the visibility probe fails', async () => {
    sendCommandMock.mockRejectedValue(new Error('Execution context unavailable'));
    const page = new Page('unavailable-session');
    await expect(page.nativeKeyPress('Enter')).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(sendCommandMock.mock.calls.some(([action]) => action === 'cdp')).toBe(false);
  });
});

describe('browser dispatch count', () => {
  it.each(['post', 'batch', 'tap', 'script'])('does not repeat %s after document invalidation', async kind => {
    const page = new Page('test');
    const error = Object.assign(new Error('Inspected target navigated or closed'), { code: 'target_navigated' });
    sendCommandMock.mockReset().mockRejectedValue(error);
    const invoke = () => {
      if (kind === 'tap') return stepTap(page, { store: 'feed', action: 'load', capture: '/list' }, null, {});
      if (kind === 'script') return stepEvaluate(page, 'doWork()', null, {});
      return stepFetch(page, { method: 'POST', url: '/api', forEach: kind === 'batch', body: { a: 1 } }, [1, 2], {});
    };
    await expect(invoke()).rejects.toThrow();
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });
});

describe('bridge action fallback', () => {
  it('blocks quad clicks before geometry lookup when the ref is stale', async () => {
    const page = new Page('stale-ref');
    sendCommandMock.mockReset().mockResolvedValueOnce('visible')
      .mockResolvedValue({ ok: false, code: 'stale_ref', message: 'Copied reference', hint: 'Refresh' });
    const cdp = vi.spyOn(page, 'cdp').mockResolvedValue({});
    await expect(page.clickWithQuads('1')).rejects.toMatchObject({ code: 'stale_ref' });
    expect(cdp).not.toHaveBeenCalled();
  });

  it('does not retarget a navigation from a typed unknown result containing stale identity text', async () => {
    const error = Object.assign(new Error('Page not found: original — stale page identity'), { code: 'command_result_unknown' });
    const page = new Page('test');
    page.setActivePage('original');
    sendCommandFullMock.mockReset().mockRejectedValue(error);
    await expect(page.goto('https://example.org')).rejects.toBe(error);
    expect(sendCommandFullMock).toHaveBeenCalledTimes(1);
    expect(page.getActivePage()).toBe('original');
  });

  it.each(['DOM.enable', 'DOM.getDocument', 'DOM.getContentQuads', 'DOM.getBoxModel'])(
    'stops quad click after an interrupted %s', async method => {
      const page = new Page('test');
      const error = Object.assign(new Error('interrupted'), { code: 'detached_mid_command' });
      sendCommandMock.mockReset().mockResolvedValueOnce('visible')
        .mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' })
        .mockResolvedValue({ status: 'clicked' });
      vi.spyOn(page, 'evaluateWithArgs').mockResolvedValue({ ok: true });
      const cdp = vi.spyOn(page, 'cdp').mockImplementation(async op => {
        if (method === op) throw error;
        return { root: { nodeId: 1 }, nodeIds: [2] };
      });
      await expect(page.clickWithQuads('1')).rejects.toBe(error);
      expect(cdp.mock.calls.at(-1)?.[0]).toBe(method);
      expect(sendCommandMock).toHaveBeenCalledTimes(3);
    });

  it('does not try a second geometry method after dispatching a quad click', async () => {
    const page = new Page('test-once');
    sendCommandMock.mockReset().mockResolvedValue('visible')
      .mockResolvedValueOnce('visible')
      .mockResolvedValueOnce({ ok: true, matches_n: 1, match_level: 'exact' });
    vi.spyOn(page, 'evaluateWithArgs').mockResolvedValue({ ok: true });
    const error = Object.assign(new Error('detached'), { code: 'detached_mid_command' });
    vi.spyOn(page, 'cdp').mockResolvedValueOnce({}).mockResolvedValueOnce({ root: { nodeId: 1 } })
      .mockResolvedValueOnce({ nodeIds: [1] }).mockResolvedValueOnce({ quads: [[1, 1, 2, 1, 2, 2, 1, 2]] })
      .mockResolvedValueOnce({ model: { content: [1, 1, 2, 1, 2, 2, 1, 2] } });
    const click = vi.spyOn(page, 'nativeClick').mockRejectedValueOnce(error).mockResolvedValue(undefined);
    await expect(page.clickWithQuads('1')).rejects.toBe(error);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('does not replay a DOM key event after target navigation', async () => {
    const page = new Page('test-once');
    const error = Object.assign(new Error('navigation'), { code: 'target_navigated' });
    sendCommandMock.mockReset().mockRejectedValueOnce(error).mockResolvedValue('done');
    vi.spyOn(page, 'nativeKeyPress').mockRejectedValueOnce(new Error('Unknown action: cdp'));
    await expect(page.pressKey('Enter')).rejects.toBe(error);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });
});

it('does not mistake a page exception for an unsupported bridge action', async () => {
  const page = new Page('test-once');
  const error = Object.assign(new Error('Unknown action: interact'), { code: 'evaluation_failed' });
  sendCommandMock.mockReset().mockRejectedValueOnce(error).mockResolvedValue(false);
  await expect(page.locatorClick({ css: '#submit' })).rejects.toBe(error);
  expect(sendCommandMock).toHaveBeenCalledTimes(1);
});

describe('Page.newTab', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
  });

  it('uses op new-fresh when fresh is requested and op new by default', async () => {
    sendCommandFullMock
      .mockResolvedValueOnce({ page: 'tab-fresh', data: { url: 'about:blank' } })
      .mockResolvedValueOnce({ page: 'tab-default', data: { url: 'https://example.com' } });

    const page = new Page('work');
    await expect(page.newTab(undefined, { fresh: true })).resolves.toBe('tab-fresh');
    await expect(page.newTab('https://example.com')).resolves.toBe('tab-default');

    expect(sendCommandFullMock).toHaveBeenNthCalledWith(1, 'tabs', expect.objectContaining({
      op: 'new-fresh',
      session: 'work',
    }));
    expect(sendCommandFullMock.mock.calls[0]?.[1]).not.toHaveProperty('url');
    expect(sendCommandFullMock).toHaveBeenNthCalledWith(2, 'tabs', expect.objectContaining({
      op: 'new',
      url: 'https://example.com',
      session: 'work',
    }));
  });

  it('fails closed with an actionable hint when an older extension rejects new-fresh', async () => {
    sendCommandFullMock.mockRejectedValueOnce(new Error('Unknown tabs op: new-fresh'));
    const page = new Page('work');

    await expect(page.newTab(undefined, { fresh: true })).rejects.toMatchObject({
      code: 'COMMAND_EXEC',
      message: expect.stringContaining('--fresh'),
      hint: expect.stringContaining('extension'),
    });
  });

  it('skips stale-page fallback retry in goto when allowStaleRetry is false', async () => {
    const staleErr = new Error('Page not found: target-fresh');
    sendCommandFullMock.mockRejectedValueOnce(staleErr);

    const page = new Page('work');
    page.setActivePage('target-fresh');

    await expect(page.goto('https://example.com', { allowStaleRetry: false })).rejects.toBe(staleErr);
    expect(sendCommandFullMock).toHaveBeenCalledTimes(1);
    expect(page.getActivePage()).toBe('target-fresh');
  });
});

describe('Page.locatorClick acknowledgement', () => {
  const receipt = { clicked: true, matches_n: 1, match_level: 'exact', click_method: 'cdp' };

  it.each([null, {}, { ...receipt, clicked: false }, { ...receipt, clicked: undefined },
    { ...receipt, matches_n: 2 }, { ...receipt, match_level: 'maybe' }, { ...receipt, click_method: undefined }])(
    'preserves an unconfirmed outcome without dispatching a fallback (%#)', async reply => {
      const page = new Page('unconfirmed');
      sendCommandMock.mockReset().mockResolvedValueOnce(reply);
      await expect(page.locatorClick({ css: '#submit' })).rejects.toMatchObject({ code: 'command_result_unknown' });
      expect(sendCommandMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['js', 'cdp'])('uses the received %s method for a confirmed interaction', async method => {
    const page = new Page('verified');
    sendCommandMock.mockReset().mockResolvedValueOnce({ ...receipt, click_method: method });
    await expect(page.locatorClick({ role: 'button', name: 'Submit' })).resolves.toEqual({
      matches_n: 1, match_level: 'exact', click_method: method,
    });
  });

  it('uses a legacy locator only on an explicit unsupported action', async () => {
    const page = new Page('legacy');
    sendCommandMock.mockReset().mockRejectedValueOnce(new Error('Unknown action: interact')).mockResolvedValueOnce(true);
    const click = vi.spyOn(page, 'click').mockResolvedValue({ matches_n: 1, match_level: 'exact', click_method: 'js' });
    await expect(page.locatorClick({ css: '#submit' })).resolves.toMatchObject({ click_method: 'js' });
    expect(click).toHaveBeenCalledExactlyOnceWith('#submit');
  });
});

describe('input and page continuity', () => {
  it.each([null, { count: 1 }, { count: '2' }])('requires acknowledgement for every requested file (%#)', async ack => {
    sendCommandMock.mockReset().mockResolvedValue(ack);
    await expect(new Page('work').setFileInput(['one.png', 'two.png'])).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, { inserted: 'false' }])('rejects a missing or malformed insertion acknowledgement (%#)', async ack => {
    sendCommandMock.mockReset().mockResolvedValue(ack);
    await expect(new Page('work').insertText('example')).rejects.toMatchObject({ code: 'command_result_unknown' });
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });

  it('stops probing a tab that no longer belongs to the session', async () => {
    const lost = Object.assign(new Error('wrong page'), { code: 'bind_identity_mismatch' });
    sendCommandMock.mockReset().mockRejectedValue(lost);
    await expect(new Page('work').getCurrentUrl()).rejects.toBe(lost);
  });
});

describe('Page Wave 2 parity methods & pipeline target normalization', () => {
  beforeEach(() => {
    sendCommandMock.mockReset();
    sendCommandFullMock.mockReset();
    warnMock.mockReset();
  });

  it('dispatches atomic locatorInteract and updates tracked url() from pageMeta', async () => {
    const page = new Page('interact-sess');
    sendCommandMock.mockResolvedValueOnce({
      filled: true,
      matches_n: 1,
      pageMeta: {
        url: 'https://example.com/after-fill',
        title: 'After Fill',
        dialog: null,
      },
    });

    const res = await page.locatorInteract(
      'fill',
      { role: 'textbox', name: 'Search' },
      { value: 'opencli', timeoutMs: 5000, frameIndex: 1 },
    );

    expect(sendCommandMock).toHaveBeenCalledWith('interact', {
      op: 'fill',
      locator: { role: 'textbox', name: 'Search' },
      value: 'opencli',
      timeoutMs: 5000,
      frameIndex: 1,
      session: 'interact-sess',
      surface: 'browser',
    });
    expect(res.pageMeta).toEqual({
      url: 'https://example.com/after-fill',
      title: 'After Fill',
      dialog: null,
    });
    expect(page.url()).toBe('https://example.com/after-fill');
  });

  it('reads consoleMessages via sendCommand("console"), normalizing "all" and unwrapping { messages }', async () => {
    const page = new Page('console-sess');
    sendCommandMock
      .mockResolvedValueOnce({ messages: [{ type: 'log', text: 'ready' }, { type: 'error', text: 'boom' }] })
      .mockResolvedValueOnce([{ type: 'error', text: 'boom' }]);

    await expect(page.consoleMessages('all')).resolves.toEqual([
      { type: 'log', text: 'ready' },
      { type: 'error', text: 'boom' },
    ]);
    expect(sendCommandMock).toHaveBeenNthCalledWith(1, 'console', {
      session: 'console-sess',
      surface: 'browser',
    });

    await expect(page.consoleMessages('error')).resolves.toEqual([{ type: 'error', text: 'boom' }]);
    expect(sendCommandMock).toHaveBeenNthCalledWith(2, 'console', {
      level: 'error',
      session: 'console-sess',
      surface: 'browser',
    });
  });

  it('surfaces an actionable reload hint when an outdated extension lacks console/dialog/finish', async () => {
    const page = new Page('legacy-ext');
    sendCommandMock
      .mockRejectedValueOnce(new Error('Unknown action: console'))
      .mockRejectedValueOnce(new Error('Unknown action: dialog'))
      .mockRejectedValueOnce(new Error('Unknown action: finish'));

    await expect(page.consoleMessages()).rejects.toMatchObject({
      code: 'COMMAND_EXEC',
      hint: expect.stringContaining('Update or reload the Browser Bridge extension'),
    });
    await expect(page.handleDialog('status')).rejects.toMatchObject({
      code: 'COMMAND_EXEC',
      hint: expect.stringContaining('Update or reload the Browser Bridge extension'),
    });
    await expect(page.finishSession()).rejects.toMatchObject({
      code: 'COMMAND_EXEC',
      hint: expect.stringContaining('Update or reload the Browser Bridge extension'),
    });
  });

  it('handles JavaScript dialogs via sendCommand("dialog") and validates dialogAction', async () => {
    const page = new Page('dialog-sess');
    sendCommandMock
      .mockResolvedValueOnce({
        open: true,
        dialog: { type: 'prompt', message: 'Enter code', url: 'https://example.com', openedAt: 100 },
      })
      .mockResolvedValueOnce({
        open: false,
        handled: 'accept',
        dialog: { type: 'prompt', message: 'Enter code', url: 'https://example.com', openedAt: 100 },
      });

    await expect(page.handleDialog('status')).resolves.toEqual({
      open: true,
      dialog: { type: 'prompt', message: 'Enter code', url: 'https://example.com', openedAt: 100 },
    });
    await expect(page.handleDialog('accept', '4242')).resolves.toEqual({
      open: false,
      handled: 'accept',
      dialog: { type: 'prompt', message: 'Enter code', url: 'https://example.com', openedAt: 100 },
    });
    expect(sendCommandMock).toHaveBeenNthCalledWith(2, 'dialog', {
      dialogAction: 'accept',
      promptText: '4242',
      session: 'dialog-sess',
      surface: 'browser',
    });

    await expect(page.handleDialog('nope' as 'status')).rejects.toMatchObject({
      code: 'ARGUMENT',
    });
  });

  it('finishes sessions with handoff/close modes and resets local active page state', async () => {
    const page = new Page('finish-sess');
    sendCommandFullMock.mockResolvedValueOnce({
      data: 'https://example.com/work',
      page: 'tab-9',
    });
    await page.goto('https://example.com/work', { waitUntil: 'none' });
    expect(page.url()).toBe('https://example.com/work');

    sendCommandMock.mockResolvedValueOnce({
      finished: true,
      session: 'finish-sess',
      mode: 'handoff',
      ownership: 'owned',
      handedOffPages: ['tab-9'],
      closedPages: [],
    });

    const res = await page.finishSession({ mode: 'handoff', keepPages: ['tab-9'] });
    expect(sendCommandMock).toHaveBeenCalledWith('finish', {
      finishMode: 'handoff',
      keepPages: ['tab-9'],
      session: 'finish-sess',
      surface: 'browser',
    });
    expect(res).toEqual({
      finished: true,
      session: 'finish-sess',
      mode: 'handoff',
      ownership: 'owned',
      handedOffPages: ['tab-9'],
      closedPages: [],
    });
    expect(page.url()).toBe('');

    await expect(page.finishSession({ mode: 'invalid' as 'close' })).rejects.toMatchObject({
      code: 'ARGUMENT',
    });
  });

  it('supports serialized function + args overload on evaluateInFrame and validates frameIndex', async () => {
    const page = new Page('frame-sess');
    sendCommandMock.mockResolvedValueOnce('hello:7');

    const out = await page.evaluateInFrame((prefix: string, n: number) => `${prefix}:${n}`, 2, 'hello', 7);
    expect(out).toBe('hello:7');
    expect(sendCommandMock).toHaveBeenCalledWith('exec', expect.objectContaining({
      frameIndex: 2,
      session: 'frame-sess',
      code: expect.stringContaining('"hello"'),
    }));

    await expect(page.evaluateInFrame('1+1', -1)).rejects.toMatchObject({ code: 'ARGUMENT' });
    await expect(page.evaluateInFrame('1+1', 1.5)).rejects.toMatchObject({ code: 'ARGUMENT' });
  });

  it('normalizes canonical and legacy ref tokens in pipeline browser steps', () => {
    expect(normalizePipelineTarget('@5')).toBe('5');
    expect(normalizePipelineTarget('e12')).toBe('12');
    expect(normalizePipelineTarget('[ref=e12]')).toBe('12');
    expect(normalizePipelineTarget('ax7')).toBe('ax7');
    expect(normalizePipelineTarget('[ref=ax7]')).toBe('ax7');
    expect(normalizePipelineTarget('role=button[name="Save"]')).toBe('role=button[name="Save"]');
    expect(normalizePipelineTarget('css=#submit')).toBe('css=#submit');
    expect(normalizePipelineTarget('@more')).toBe('more');
  });
});
