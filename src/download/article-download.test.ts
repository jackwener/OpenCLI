import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downloadArticle } from './article-download.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors in tests.
    }
  }
  tempDirs.length = 0;
});

async function runAndRead(
  contentHtml: string,
  opts: { cleanSelectors?: string[] } = {},
): Promise<string> {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-'));
  tempDirs.push(tempDir);
  const result = await downloadArticle({
    title: 'Test Article',
    contentHtml,
  }, {
    output: tempDir,
    downloadImages: false,
    ...(opts.cleanSelectors && { cleanSelectors: opts.cleanSelectors }),
  });
  expect(result[0].status).toBe('success');
  return fs.readFileSync(result[0].saved, 'utf8');
}

describe('downloadArticle', () => {
  it.each(['$&', '$`', "$'", '$$'])(
    'preserves replacement token %s literally in restored code blocks', async (token) => {
      const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-code-'));
      tempDirs.push(tempDir);
      const code = `console.log("${token}");`;
      const result = await downloadArticle({
        title: 'Literal code',
        contentHtml: '<p>before</p><p>CODEBLOCK-PLACEHOLDER-0</p><p>after</p>',
        codeBlocks: [{ lang: 'javascript', code }],
      }, { output: tempDir, downloadImages: false });
      const markdown = fs.readFileSync(result[0].saved, 'utf8');
      expect(markdown).toContain('```javascript\n' + code + '\n```');
      expect(markdown).not.toContain('CODEBLOCK-PLACEHOLDER-0');
      expect(markdown.match(/before/g)).toHaveLength(1);
      expect(markdown.match(/after/g)).toHaveLength(1);
    },
  );

  it('links local copies of images with titles, parentheses and brackets', async ({ onTestFinished }) => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-links-'));
    tempDirs.push(tempDir);
    const server = http.createServer((_req, res) => res.end('image'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const urls = ['titled.png', 'pic_(1).png', 'alt.png', 'linked.png'].map(name => `${base}/${name}`);

    const result = await downloadArticle({
      title: 'Images',
      contentHtml: [
        `<p><img src="${urls[0]}" title="A (nice) title"></p>`,
        `<p><img src="${urls[1]}"></p>`,
        `<p><img src="${urls[2]}" alt="figure [1] of 2"></p>`,
        `<p><a href="${urls[3]}"><img src="${urls[3]}"></a> <a href="${urls[0]}">full size</a></p>`,
      ].join(''),
      imageUrls: urls,
    }, { output: tempDir, downloadImages: true });

    const markdown = fs.readFileSync(result[0].saved, 'utf8');
    expect(markdown).toContain('![](images/img_001.png "A (nice) title")');
    expect(markdown).toContain('![](images/img_002.png)');
    expect(markdown).toContain('![figure [1] of 2](images/img_003.png)');
    expect(markdown).toContain(`[![](images/img_004.png)](${urls[3]}) [full size](${urls[0]})`);
  });

  it('returns the saved markdown file path on success', async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-'));
    tempDirs.push(tempDir);

    const result = await downloadArticle({
      title: 'Test Article',
      author: 'Author',
      publishTime: '2026-04-20 12:00:00',
      sourceUrl: 'https://example.com/article',
      contentHtml: '<p>Hello world</p>',
    }, {
      output: tempDir,
      downloadImages: false,
    });

    expect(result).toHaveLength(1);
    expect(result[0].status).toBe('success');
    expect(result[0].saved).toMatch(new RegExp(`^${tempDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    expect(path.extname(result[0].saved)).toBe('.md');
    expect(fs.existsSync(result[0].saved)).toBe(true);
    expect(fs.readFileSync(result[0].saved, 'utf8')).toContain('Hello world');
  });

  it('opts into supported image MIME extensions without changing existing callers', async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-'));
    tempDirs.push(tempDir);
    const server = http.createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/equation' });
        res.end();
        return;
      }
      if (req.url === '/photo.jpeg') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('png bytes');
        return;
      }
      if (req.url === '/error') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>not an image</html>');
        return;
      }
      if (req.url === '/unknown') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end('unknown bytes');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('test server did not expose a TCP port');
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const imageUrl = `${baseUrl}/redirect`;
      const extensionUrl = `${baseUrl}/photo.jpeg`;
      const errorUrl = `${baseUrl}/error`;
      const unknownUrl = `${baseUrl}/unknown`;
      const result = await downloadArticle({
        title: 'SVG Article',
        contentHtml: [
          `<p><img alt="formula" src="${imageUrl}"></p>`,
          `<p><img alt="extension" src="${extensionUrl}"></p>`,
          `<p><img alt="error" src="${errorUrl}"></p>`,
          `<p><img alt="unknown" src="${unknownUrl}"></p>`,
        ].join(''),
        imageUrls: [imageUrl, extensionUrl, errorUrl, unknownUrl],
      }, {
        output: tempDir,
        downloadImages: true,
        requireImageContentType: true,
      });

      const markdown = fs.readFileSync(result[0].saved, 'utf8');
      expect(markdown).toContain('![formula](images/img_001.svg)');
      expect(markdown).toContain('![extension](images/img_002.jpeg)');
      expect(markdown).toContain(`![error](${errorUrl})`);
      expect(markdown).toContain(`![unknown](${unknownUrl})`);
      expect(fs.readFileSync(path.join(path.dirname(result[0].saved), 'images', 'img_001.svg'), 'utf8'))
        .toContain('<svg');
      expect(fs.existsSync(path.join(path.dirname(result[0].saved), 'images', 'img_003.jpg'))).toBe(false);
      expect(fs.existsSync(path.join(path.dirname(result[0].saved), 'images', 'img_004.jpg'))).toBe(false);

      const legacyResult = await downloadArticle({
        title: 'Legacy Article',
        contentHtml: `<p><img alt="legacy" src="${baseUrl}/declared.png"></p>`,
        imageUrls: [`${baseUrl}/declared.png`],
      }, {
        output: tempDir,
        downloadImages: true,
      });
      const legacyMarkdown = fs.readFileSync(legacyResult[0].saved, 'utf8');
      expect(legacyMarkdown).toContain('![legacy](images/img_001.png)');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  describe('markdown pipeline', () => {
    it('converts GFM tables', async () => {
      const md = await runAndRead(
        '<table><thead><tr><th>a</th><th>b</th></tr></thead>' +
        '<tbody><tr><td>1</td><td>2</td></tr></tbody></table>',
      );
      expect(md).toMatch(/\|\s*a\s*\|\s*b\s*\|/);
      expect(md).toMatch(/\|\s*---\s*\|\s*---\s*\|/);
      expect(md).toMatch(/\|\s*1\s*\|\s*2\s*\|/);
    });

    // A caption is the only child that survives inside a row-less table: the parser
    // foster-parents any other content out of the table before turndown sees it.
    it('keeps the text of a table that carries no rows instead of failing the download', async () => {
      const md = await runAndRead(
        '<p>before</p>' +
        '<table><caption>orphan cell</caption></table>' +
        '<p>after</p>',
      );
      expect(md).toContain('orphan cell');
      expect(md).toContain('before');
      expect(md).toContain('after');
    });

    it('drops an empty table and still converts a real one beside it', async () => {
      const md = await runAndRead(
        '<table></table>' +
        '<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>',
      );
      expect(md).toMatch(/\|\s*a\s*\|/);
      expect(md).toMatch(/\|\s*1\s*\|/);
    });

    it('converts strikethrough and task lists', async () => {
      const md = await runAndRead(
        '<p><del>gone</del></p>' +
        '<ul><li><input type="checkbox" checked>done</li><li><input type="checkbox">todo</li></ul>',
      );
      expect(md).toContain('~~gone~~');
      expect(md).toContain('[x] done');
      expect(md).toContain('[ ] todo');
    });

    it('strips script / style / noscript / form but keeps iframe as a link', async () => {
      const md = await runAndRead(
        '<p>keep</p>' +
        '<script>alert(1)</script>' +
        '<style>.x{color:red}</style>' +
        '<noscript>nojs</noscript>' +
        '<iframe src="https://www.youtube.com/embed/abc" title="Demo video"></iframe>' +
        '<form><button>click</button></form>',
      );
      expect(md).toContain('keep');
      expect(md).not.toContain('alert');
      expect(md).not.toContain('color:red');
      expect(md).not.toContain('nojs');
      expect(md).not.toContain('click');
      // Iframe degrades to a link preserving the embedded URL.
      expect(md).toContain('[Demo video](https://www.youtube.com/embed/abc)');
    });

    it('strips SVG nodes entirely', async () => {
      const md = await runAndRead(
        '<p>before</p><svg><circle cx="5" cy="5" r="4"/></svg><p>after</p>',
      );
      expect(md).toContain('before');
      expect(md).toContain('after');
      expect(md).not.toContain('svg');
      expect(md).not.toContain('circle');
    });

    it('drops base64 data URI images but keeps regular images', async () => {
      const md = await runAndRead(
        '<p><img alt="inline" src="data:image/png;base64,iVBORw0KGgo="></p>' +
        '<p><img alt="keep" src="https://example.com/a.jpg"></p>',
      );
      expect(md).not.toContain('data:image');
      expect(md).toContain('![keep](https://example.com/a.jpg)');
    });

    it('collapses 3+ blank lines and strips lone bullet / middle-dot residue', async () => {
      const md = await runAndRead(
        '<p>top</p>' +
        '<p>-</p>' +
        '<p>·</p>' +
        '<p>bottom</p>',
      );
      expect(md).not.toMatch(/\n{3,}/);
      expect(md).not.toMatch(/^\s*-\s*$/m);
      expect(md).not.toMatch(/^\s*·\s*$/m);
      expect(md).toContain('top');
      expect(md).toContain('bottom');
    });

    it('strips page chrome (header / footer / nav / aside)', async () => {
      const md = await runAndRead(
        '<header><p>page-header-text</p></header>' +
        '<nav><a href="/">home-link</a></nav>' +
        '<p>article-body</p>' +
        '<aside><p>sidebar-text</p></aside>' +
        '<footer><p>page-footer-text</p></footer>',
      );
      expect(md).toContain('article-body');
      expect(md).not.toContain('page-header-text');
      expect(md).not.toContain('home-link');
      expect(md).not.toContain('sidebar-text');
      expect(md).not.toContain('page-footer-text');
    });

    it('cleanSelectors removes matching nodes before conversion', async () => {
      const md = await runAndRead(
        '<p>keep-me</p>' +
        '<div class="vote-card">折叠卡</div>' +
        '<section class="reward-panel">赞赏栏</section>' +
        '<p>also-keep</p>',
        { cleanSelectors: ['.vote-card', '.reward-panel'] },
      );
      expect(md).toContain('keep-me');
      expect(md).toContain('also-keep');
      expect(md).not.toContain('折叠卡');
      expect(md).not.toContain('赞赏栏');
    });

    it('cleanSelectors silently ignores invalid selectors', async () => {
      const md = await runAndRead(
        '<p>survives</p><div class="x">and-this-too</div>',
        { cleanSelectors: ['!!!not-a-valid-selector', '.missing'] },
      );
      expect(md).toContain('survives');
      expect(md).toContain('and-this-too');
    });

    it('cleanSelectors keeps valid selectors active when one selector is invalid', async () => {
      const md = await runAndRead(
        '<p>keep</p><div class="vote-card">strip-me</div><p>also-keep</p>',
        { cleanSelectors: ['!!!not-a-valid-selector', '.vote-card'] },
      );
      expect(md).toContain('keep');
      expect(md).toContain('also-keep');
      expect(md).not.toContain('strip-me');
    });

    it('preserves <video> as inline HTML with src + poster', async () => {
      const md = await runAndRead(
        '<p>before</p>' +
        '<video src="https://cdn.example.com/clip.mp4" poster="https://cdn.example.com/poster.jpg"></video>' +
        '<p>after</p>',
      );
      expect(md).toContain('<video src="https://cdn.example.com/clip.mp4" controls poster="https://cdn.example.com/poster.jpg"></video>');
      expect(md).toContain('before');
      expect(md).toContain('after');
    });

    it('falls back to <source> inside <video> when src attribute is absent', async () => {
      const md = await runAndRead(
        '<video><source src="https://cdn.example.com/clip.mp4" type="video/mp4"></video>',
      );
      expect(md).toContain('<video src="https://cdn.example.com/clip.mp4" controls></video>');
    });

    it('drops <video> with no src and no <source>', async () => {
      const md = await runAndRead('<p>before</p><video></video><p>after</p>');
      expect(md).not.toContain('<video');
      expect(md).toContain('before');
      expect(md).toContain('after');
    });

    it('preserves <audio> as inline HTML', async () => {
      const md = await runAndRead(
        '<audio src="https://cdn.example.com/podcast.mp3"></audio>',
      );
      expect(md).toContain('<audio src="https://cdn.example.com/podcast.mp3" controls></audio>');
    });

    it('degrades <iframe> to a markdown link with title', async () => {
      const md = await runAndRead(
        '<iframe src="https://codepen.io/pen/abc" title="Live demo"></iframe>',
      );
      expect(md).toContain('[Live demo](https://codepen.io/pen/abc)');
    });

    it('defaults iframe title to "Embedded content" when missing', async () => {
      const md = await runAndRead(
        '<iframe src="https://example.com/embed"></iframe>',
      );
      expect(md).toContain('[Embedded content](https://example.com/embed)');
    });

    it('drops <iframe> with no src', async () => {
      const md = await runAndRead('<p>before</p><iframe></iframe><p>after</p>');
      expect(md).not.toContain('iframe');
      expect(md).toContain('before');
      expect(md).toContain('after');
    });
  });

  describe('stdout mode', () => {
    it('writes markdown to process.stdout and skips file write', async () => {
      const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-'));
      tempDirs.push(tempDir);

      const chunks: string[] = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;

      try {
        const result = await downloadArticle({
          title: 'Piped',
          contentHtml: '<p>Streaming body</p>',
          sourceUrl: 'https://example.com/a',
        }, {
          output: tempDir,
          stdout: true,
        });

        expect(result[0].status).toBe('success');
        expect(result[0].saved).toBe('-');
        expect(fs.readdirSync(tempDir)).toHaveLength(0);

        const emitted = chunks.join('');
        expect(emitted).toContain('# Piped');
        expect(emitted).toContain('Streaming body');
        expect(emitted.endsWith('\n')).toBe(true);
      } finally {
        process.stdout.write = originalWrite;
      }
    });

    it('keeps remote image URLs intact in stdout mode (no download)', async () => {
      const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-'));
      tempDirs.push(tempDir);

      const chunks: string[] = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string | Uint8Array): boolean => {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;

      try {
        await downloadArticle({
          title: 'WithImage',
          contentHtml: '<p><img src="https://example.com/a.jpg"></p>',
          imageUrls: ['https://example.com/a.jpg'],
        }, {
          output: tempDir,
          downloadImages: true,
          stdout: true,
        });

        expect(fs.readdirSync(tempDir)).toHaveLength(0);
        expect(chunks.join('')).toContain('https://example.com/a.jpg');
      } finally {
        process.stdout.write = originalWrite;
      }
    });
  });
});

describe('downloadArticle output paths', () => {
  it.each(['..', '.', '???'])('keeps a %s title inside the output directory', async (title) => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-path-'));
    tempDirs.push(root);
    const tempDir = path.join(root, 'out');

    const result = await downloadArticle({ title, contentHtml: '<p>body</p>' }, {
      output: tempDir,
      downloadImages: false,
    });

    expect(result[0].status).toBe('success');
    expect(fs.existsSync(result[0].saved)).toBe(true);
    // Never the output directory itself or its parent.
    const folder = path.dirname(result[0].saved);
    expect(path.dirname(folder)).toBe(tempDir);
    expect(path.basename(folder)).toMatch(/^untitled-/);
    expect(fs.readdirSync(tempDir)).toEqual([path.basename(folder)]);
  });

  it('keeps distinct punctuation-only articles and gives each a stable fallback name', async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'opencli-article-dupe-'));
    tempDirs.push(tempDir);

    const first = await downloadArticle({ title: '???', contentHtml: '<p>first</p>' }, { output: tempDir, downloadImages: false });
    const second = await downloadArticle({ title: '***', contentHtml: '<p>second</p>' }, { output: tempDir, downloadImages: false });

    const again = await downloadArticle({ title: '???', contentHtml: '<p>first</p>' }, { output: tempDir, downloadImages: false });

    expect(first[0].saved).not.toBe(second[0].saved);
    expect(again[0].saved).toBe(first[0].saved);
    expect(fs.readFileSync(first[0].saved, 'utf8')).toContain('first');
    expect(fs.readFileSync(second[0].saved, 'utf8')).toContain('second');
  });
});
