import { describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const { __test__ } = await import('./search.js');
const command = __test__.command;

function createPage(html) {
  const dom = new JSDOM(html);
  return {
    goto: vi.fn().mockResolvedValue(undefined),
    wait: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn(async (source) => Function('document', `return ${source.trim()};`)(dom.window.document)),
  };
}

function snippet(href, title, cite = '') {
  return `<div class="snippet"><div class="result-content">
    <a href="${href}"><cite>${cite}</cite><div class="search-snippet-title">${title}</div></a>
    <div class="generic-snippet"><div class="content">About ${title}</div></div>
  </div></div>`;
}

describe('brave search', () => {
  it('keeps redirect and direct results but skips internal links', async () => {
    const page = createPage([
      snippet('/go/v1#token-a', 'Fragment redirect', 'https://example.com  › docs'),
      snippet('/go/v1/token-b', 'Path redirect', 'https://example.org'),
      snippet('/images?q=opencli', 'Internal link'),
      snippet('https://example.net/', 'Direct link'),
    ].join(''));

    await expect(command.func(page, { keyword: 'opencli', limit: 5 })).resolves.toEqual([
      { rank: 1, title: 'Fragment redirect', url: 'https://search.brave.com/go/v1#token-a', snippet: 'About Fragment redirect', display_url: 'https://example.com › docs' },
      { rank: 2, title: 'Path redirect', url: 'https://search.brave.com/go/v1/token-b', snippet: 'About Path redirect', display_url: 'https://example.org' },
      { rank: 3, title: 'Direct link', url: 'https://example.net/', snippet: 'About Direct link', display_url: '' },
    ]);
  });

  it('reports EMPTY_RESULT when the page has no results', async () => {
    await expect(command.func(createPage(''), { keyword: 'opencli', limit: 5 })).rejects.toMatchObject({ code: 'EMPTY_RESULT' });
  });
});
