import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const { __test__ } = await import('./search.js');
const command = __test__.command;

function createPageMock(evaluateResult = []) {
  return {
    goto: vi.fn().mockResolvedValue(undefined),
    wait: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(evaluateResult),
  };
}

describe('duckduckgo search', () => {

  it('rejects empty query and out-of-range pagination before navigation', async () => {
    const page = createPageMock();
    await expect(command.func(page, { keyword: ' ', limit: 5 })).rejects.toMatchObject({ code: 'ARGUMENT' });
    await expect(command.func(page, { keyword: 'opencli', limit: 11 })).rejects.toMatchObject({ code: 'ARGUMENT' });
    await expect(command.func(page, { keyword: 'opencli', limit: 5, offset: 5 })).rejects.toMatchObject({ code: 'ARGUMENT' });
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('decodes DuckDuckGo redirect URLs and assigns listing rank', async () => {
    const page = createPageMock([
      [
        'OpenCLI',
        '/l/?uddg=https%3A%2F%2Fgithub.com%2Fjackwener%2FOpenCLI',
        'CLI browser tooling',
        'github.com/jackwener/OpenCLI',
        '',
        'web',
      ],
    ]);

    await expect(command.func(page, { keyword: 'opencli', limit: 1 })).resolves.toEqual([{
      rank: 1,
      title: 'OpenCLI',
      url: 'https://github.com/jackwener/OpenCLI',
      snippet: 'CLI browser tooling',
      displayUrl: 'github.com/jackwener/OpenCLI',
      icon: '',
      resultType: 'web',
    }]);
  });

  it('executes the DOM extractor, filters ads, and returns canonical rows', async () => {
    const dom = new JSDOM(`
      <div class="result result--ad">
        <a class="result__a" href="https://ads.example/">Sponsored result</a>
      </div>
      <div class="result">
        <a class="result__a" href="/l/?uddg=https%3A%2F%2Fexample.com%2Farticle">Organic result</a>
        <a class="result__snippet">Organic snippet</a>
        <span class="result__url">example.com/article</span>
        <img class="result__icon__img" src="https://icons.duckduckgo.com/ip3/example.com.ico">
      </div>
    `);
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(async (source) => Function('document', `return ${source};`)(dom.window.document)),
    };

    await expect(command.func(page, { keyword: 'opencli', limit: 5 })).resolves.toEqual([{
      rank: 1,
      title: 'Organic result',
      url: 'https://example.com/article',
      snippet: 'Organic snippet',
      displayUrl: 'example.com/article',
      icon: 'https://icons.duckduckgo.com/ip3/example.com.ico',
      resultType: 'web',
    }]);
  });

  it('unwraps browser envelopes for paginated extraction', async () => {
    const page = createPageMock({ session: 'site:duckduckgo', data: [
      ['Result', 'https://example.com/', 'snippet', 'example.com', '', 'web'],
    ] });

    const result = await command.func(page, { keyword: 'opencli', limit: 1, offset: 10 });

    expect(result[0]).toMatchObject({ rank: 11, url: 'https://example.com/' });
  });

  it('retries an empty first page once through the form POST, keeping region and time', async () => {
    const page = createPageMock();
    page.evaluate
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([['Result', 'https://example.com/', 'snippet', 'example.com', '', 'web']]);

    const result = await command.func(page, { keyword: 'opencli', limit: 1, region: 'us-en', time: 'w' });

    expect(result[0]).toMatchObject({ rank: 1, url: 'https://example.com/' });
    expect(page.evaluate).toHaveBeenCalledTimes(2);
    const postSource = page.evaluate.mock.calls[1][0];
    expect(postSource).toContain('"POST","/html/"');
    expect(postSource).toContain('&s=0&');
    expect(postSource).toContain('&kl=us-en');
    expect(postSource).toContain('&df=w');
  });

  it('passes the time filter to paginated POST requests', async () => {
    const page = createPageMock([['Result', 'https://example.com/', 'snippet', 'example.com', '', 'web']]);

    await command.func(page, { keyword: 'opencli', limit: 1, offset: 10, time: 'd' });

    expect(page.evaluate.mock.calls[0][0]).toContain('&df=d');
  });

  it('does not retry an empty paginated page', async () => {
    const page = createPageMock([]);

    await expect(command.func(page, { keyword: 'opencli', limit: 1, offset: 10 })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
    expect(page.evaluate).toHaveBeenCalledTimes(1);
  });

  it('fails typed instead of returning [] for malformed extraction payloads', async () => {
    const page = createPageMock({ rows: [] });

    await expect(command.func(page, { keyword: 'opencli', limit: 1 })).rejects.toMatchObject({
      code: 'COMMAND_EXEC',
      message: expect.stringContaining('payload shape'),
    });
  });
});
