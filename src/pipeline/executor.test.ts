/**
 * Tests for pipeline/executor.ts: pipeline execution with mock page.
 */

import { describe, it, expect, vi } from 'vitest';
import { executePipeline } from './index.js';
import { ConfigError } from '../errors.js';
import type { IPage } from '../types.js';

/** Create a minimal mock page for testing */
function createMockPage(overrides: Partial<IPage> = {}): IPage {
  return {
    goto: vi.fn(),
    evaluate: vi.fn().mockResolvedValue(null),
    fetchJson: vi.fn().mockResolvedValue(null),
    getCookies: vi.fn().mockResolvedValue([]),
    snapshot: vi.fn().mockResolvedValue(''),
    click: vi.fn(),
    typeText: vi.fn(),
    fillText: vi.fn(),
    pressKey: vi.fn(),
    getFormState: vi.fn().mockResolvedValue({}),
    wait: vi.fn(),
    sleep: vi.fn().mockResolvedValue(undefined),
    tabs: vi.fn().mockResolvedValue([]),
    selectTab: vi.fn(),
    networkRequests: vi.fn().mockResolvedValue([]),
    consoleMessages: vi.fn().mockResolvedValue(''),
    scroll: vi.fn(),
    scrollTo: vi.fn(),
    autoScroll: vi.fn(),
    installInterceptor: vi.fn(),
    getInterceptedRequests: vi.fn().mockResolvedValue([]),
    screenshot: vi.fn().mockResolvedValue(''),
    waitForCapture: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('executePipeline', () => {
  it('returns null for empty pipeline', async () => {
    const result = await executePipeline(null, []);
    expect(result).toBeNull();
  });

  it('skips null/invalid steps', async () => {
    const result = await executePipeline(null, [null, undefined, 42]);
    expect(result).toBeNull();
  });

  it('executes navigate step', async () => {
    const page = createMockPage();
    await executePipeline(page, [
      { navigate: 'https://example.com' },
    ]);
    expect(page.goto).toHaveBeenCalledWith('https://example.com');
  });

  it('executes evaluate + select pipeline', async () => {
    const page = createMockPage({
      evaluate: vi.fn().mockResolvedValue({ data: { list: [{ name: 'a' }, { name: 'b' }] } }),
    });
    const result = await executePipeline(page, [
      { evaluate: '() => ({ data: { list: [{name: "a"}, {name: "b"}] } })' },
      { select: 'data.list' },
    ]);
    expect(result).toEqual([{ name: 'a' }, { name: 'b' }]);
  });

  it('executes map step to transform items', async () => {
    const page = createMockPage({
      evaluate: vi.fn().mockResolvedValue([
        { title: 'Hello', count: 10 },
        { title: 'World', count: 20 },
      ]),
    });
    const result = await executePipeline(page, [
      { evaluate: 'test' },
      { map: { name: '${{ item.title }}', score: '${{ item.count }}' } },
    ]);
    expect(result).toEqual([
      { name: 'Hello', score: 10 },
      { name: 'World', score: 20 },
    ]);
  });

  it('runs inline select inside map step', async () => {
    const page = createMockPage({
      evaluate: vi.fn().mockResolvedValue({
        posts: [
          { title: 'First', rank: 1 },
          { title: 'Second', rank: 2 },
        ],
      }),
    });
    const result = await executePipeline(page, [
      { evaluate: 'test' },
      {
        map: {
          select: 'posts',
          title: '${{ item.title }}',
          rank: '${{ item.rank }}',
        },
      },
    ]);

    expect(result).toEqual([
      { title: 'First', rank: 1 },
      { title: 'Second', rank: 2 },
    ]);
  });

  it('executes limit step', async () => {
    const page = createMockPage({
      evaluate: vi.fn().mockResolvedValue([1, 2, 3, 4, 5]),
    });
    const result = await executePipeline(page, [
      { evaluate: 'test' },
      { limit: '3' },
    ]);
    expect(result).toEqual([1, 2, 3]);
  });

  it('executes sort step', async () => {
    const page = createMockPage({
      evaluate: vi.fn().mockResolvedValue([{ n: 3 }, { n: 1 }, { n: 2 }]),
    });
    const result = await executePipeline(page, [
      { evaluate: 'test' },
      { sort: { by: 'n', order: 'asc' } },
    ]);
    expect(result).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it('executes sort step with desc order', async () => {
    const page = createMockPage({
      evaluate: vi.fn().mockResolvedValue([{ n: 1 }, { n: 3 }, { n: 2 }]),
    });
    const result = await executePipeline(page, [
      { evaluate: 'test' },
      { sort: { by: 'n', order: 'desc' } },
    ]);
    expect(result).toEqual([{ n: 3 }, { n: 2 }, { n: 1 }]);
  });

  it('executes wait step with number', async () => {
    const page = createMockPage();
    await executePipeline(page, [
      { wait: 2 },
    ]);
    expect(page.wait).toHaveBeenCalledWith(2);
  });

  it('fails fast on unknown steps', async () => {
    await expect(executePipeline(null, [
      { unknownStep: 'test' },
    ], { debug: true })).rejects.toBeInstanceOf(ConfigError);
    await expect(executePipeline(null, [
      { unknownStep: 'test' },
    ], { debug: true })).rejects.toThrow('Unknown pipeline step "unknownStep"');
  });

  it('passes args through template rendering', async () => {
    const page = createMockPage({
      evaluate: vi.fn().mockResolvedValue([1, 2, 3, 4, 5]),
    });
    const result = await executePipeline(page, [
      { evaluate: 'test' },
      { limit: '${{ args.count }}' },
    ], { args: { count: 2 } });
    expect(result).toEqual([1, 2]);
  });

  it('click step calls page.click', async () => {
    const page = createMockPage();
    await executePipeline(page, [
      { click: '@5' },
    ]);
    expect(page.click).toHaveBeenCalledWith('5');
  });

  it('fill step calls page.fillText with raw rendered text', async () => {
    const page = createMockPage();
    await executePipeline(page, [
      { fill: { ref: '@5', text: 'line1\\n/ / ${{ args.tail }}' } },
    ], { args: { tail: 'raw' } });
    expect(page.fillText).toHaveBeenCalledWith('5', 'line1\\n/ / raw');
  });

  it('navigate preserves existing data through pipeline', async () => {
    const page = createMockPage({
      evaluate: vi.fn().mockResolvedValue([{ a: 1 }]),
    });
    const result = await executePipeline(page, [
      { evaluate: 'test' },
      { navigate: 'https://example.com' },
    ]);
    // navigate should preserve existing data
    expect(result).toEqual([{ a: 1 }]);
    expect(page.goto).toHaveBeenCalledWith('https://example.com');
  });
});

describe('pipeline action outcomes', () => {
  it.each(['command_result_unknown', 'detached_mid_command', 'cdp_timeout', 'javascript_dialog_open'])(
    'keeps the target available after %s', async code => {
      const error = Object.assign(new Error('interrupted'), { code });
      const page = createMockPage({ click: vi.fn().mockRejectedValue(error), closeWindow: vi.fn() });
      await expect(executePipeline(page, [{ click: '1' }])).rejects.toBe(error);
      expect(page.click).toHaveBeenCalledTimes(1);
      expect(page.closeWindow).not.toHaveBeenCalled();
    },
  );

  it('does not replay a click after a document change even with step retries', async () => {
    const error = Object.assign(new Error('Inspected target navigated or closed'), { code: 'target_navigated' });
    const page = createMockPage({ click: vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined) });
    await expect(executePipeline(page, [{ click: '1' }], { stepRetries: 1 })).rejects.toBe(error);
    expect(page.click).toHaveBeenCalledTimes(1);
  });

  it('retains retry for a read-only snapshot', async () => {
    const page = createMockPage({ snapshot: vi.fn().mockRejectedValueOnce(new Error('Extension disconnected')).mockResolvedValue('ok') });
    vi.useFakeTimers();
    try {
      const result = executePipeline(page, [{ snapshot: {} }]);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(result).resolves.toBe('ok');
      expect(page.snapshot).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('document-scoped intercept', () => {
  it('rejects navigation before installing a hook or changing pages', async () => {
    const page = createMockPage();
    await expect(executePipeline(page, [
      { intercept: { capture: '/items', trigger: 'navigate:https://example.org' } },
    ])).rejects.toThrow(ConfigError);
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.installInterceptor).not.toHaveBeenCalled();
  });

  it('cannot mistake upstream data for a matching response', async () => {
    const page = createMockPage({ evaluate: vi.fn().mockResolvedValue({ id: 'old' }) });
    await expect(executePipeline(page, [
      { evaluate: 'source' }, { intercept: { capture: '/items', trigger: 'scroll' } },
    ])).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
  });

  it('normalizes whitespace around a click reference before dispatch', async () => {
    const page = createMockPage({ getInterceptedRequests: vi.fn().mockResolvedValue([null]) });
    await expect(executePipeline(page, [
      { intercept: { capture: '/items', trigger: 'click: @more ' } },
    ])).resolves.toBeNull();
    expect(page.click).toHaveBeenCalledWith('more');
  });

  it.each(['click:@', 'click: ${{ args.ref }}', 'evaluate: ${{ args.script }}'])(
    'rejects empty resolved triggers before installation (%s)', async trigger => {
      const page = createMockPage();
      await expect(executePipeline(page, [
        { intercept: { capture: '/items', trigger } },
      ], { args: { ref: ' ', script: ' ' } })).rejects.toThrow(ConfigError);
      expect(page.installInterceptor).not.toHaveBeenCalled();
      expect(page.click).not.toHaveBeenCalled();
      expect(page.evaluate).not.toHaveBeenCalled();
    },
  );

  it('selects indexed data from same-document actions with the normal select semantics', async () => {
    const page = createMockPage({ getInterceptedRequests: vi.fn().mockResolvedValue([{ items: [0] }]) });
    await expect(executePipeline(page, [
      { intercept: { capture: '/items', trigger: 'click:@more', select: 'items.0' } },
    ])).resolves.toBe(0);
    expect(page.installInterceptor).toHaveBeenCalledBefore(vi.mocked(page.click));
  });
});
