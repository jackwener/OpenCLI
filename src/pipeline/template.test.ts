/**
 * Tests for the pipeline template engine: render, evalExpr, resolvePath.
 */

import { describe, it, expect } from 'vitest';
import { render, evalExpr, resolvePath, normalizeEvaluateSource } from './template.js';

describe('resolvePath', () => {
  it('resolves args path', () => {
    expect(resolvePath('args.limit', { args: { limit: 20 } })).toBe(20);
  });
  it('resolves nested args path', () => {
    expect(resolvePath('args.query.keyword', { args: { query: { keyword: 'test' } } })).toBe('test');
  });
  it('resolves item path', () => {
    expect(resolvePath('item.title', { item: { title: 'Hello' } })).toBe('Hello');
  });
  it('resolves implicit item path (no prefix)', () => {
    expect(resolvePath('title', { item: { title: 'World' } })).toBe('World');
  });
  it('resolves index', () => {
    expect(resolvePath('index', { index: 5 })).toBe(5);
  });
  it('resolves data path', () => {
    expect(resolvePath('data.items', { data: { items: [1, 2, 3] } })).toEqual([1, 2, 3]);
  });
  it('resolves root path', () => {
    expect(resolvePath('root.items', { root: { items: [1, 2, 3] } })).toEqual([1, 2, 3]);
  });
  it('returns null for missing path', () => {
    expect(resolvePath('args.missing', { args: {} })).toBeUndefined();
  });
  it('resolves array index', () => {
    expect(resolvePath('data.0', { data: ['a', 'b'] })).toBe('a');
  });
});

describe('evalExpr', () => {
  it('evaluates default filter', () => {
    expect(evalExpr('args.limit | default(20)', { args: {} })).toBe(20);
  });
  it('uses actual value over default', () => {
    expect(evalExpr('args.limit | default(20)', { args: { limit: 10 } })).toBe(10);
  });
  it('evaluates string default', () => {
    expect(evalExpr("args.name | default('unknown')", { args: {} })).toBe('unknown');
  });
  it('evaluates arithmetic: index + 1', () => {
    expect(evalExpr('index + 1', { index: 0 })).toBe(1);
  });
  it('evaluates arithmetic: index * 2', () => {
    expect(evalExpr('index * 2', { index: 5 })).toBe(10);
  });
  it('evaluates || fallback', () => {
    expect(evalExpr("item.name || 'N/A'", { item: {} })).toBe('N/A');
  });
  it('evaluates || with truthy left', () => {
    expect(evalExpr("item.name || 'N/A'", { item: { name: 'Alice' } })).toBe('Alice');
  });
  it('evaluates chained || fallback (issue #303)', () => {
    // When first two are falsy, should evaluate through to the string literal
    expect(evalExpr("item.a || item.b || 'default'", { item: {} })).toBe('default');
  });
  it('evaluates chained || with middle value truthy', () => {
    expect(evalExpr("item.a || item.b || 'default'", { item: { b: 'middle' } })).toBe('middle');
  });
  it('evaluates chained || with first value truthy', () => {
    expect(evalExpr("item.a || item.b || 'default'", { item: { a: 'first', b: 'middle' } })).toBe('first');
  });
  it('evaluates || with 0 as falsy left (JS semantics)', () => {
    expect(evalExpr("item.count || 'N/A'", { item: { count: 0 } })).toBe('N/A');
  });
  it('evaluates || with empty string as falsy left', () => {
    expect(evalExpr("item.name || 'unknown'", { item: { name: '' } })).toBe('unknown');
  });
  it('evaluates || with numeric fallback returning number type', () => {
    expect(evalExpr('item.a || 42', { item: {} })).toBe(42);
  });
  it('evaluates 4-way chained ||', () => {
    expect(evalExpr("item.a || item.b || item.c || 'last'", { item: { c: 'third' } })).toBe('third');
  });
  it('handles || combined with pipe filter', () => {
    expect(evalExpr("item.a || item.b | upper", { item: { b: 'hello' } })).toBe('HELLO');
  });
  it.each(["'a|b'", '"a|b"', '`a|${item.suffix}`'])('preserves pipes in the string expression %s', (expr) => {
    expect(evalExpr(expr, { item: { suffix: 'b' } })).toBe('a|b');
  });
  it('preserves escaped quotes before literal pipes', () => {
    expect(evalExpr("'a\\'|b' | upper", {})).toBe("A'|B");
  });
  it('supports a quoted pipe as a join separator in a rendered template', () => {
    expect(render("tags: ${{ item.tags | join('|') }}", { item: { tags: ['a', 'b'] } })).toBe('tags: a|b');
  });
  it.each([
    ["replace('a','x,y')", 'a a', 'x,y x,y'],
    ["replace(',', ';')", 'a,b,c', 'a;b;c'],
    ['replace("x,y", "a,b") | upper', 'x,y!', 'A,B!'],
    ["replace('x,y')", 'x,y', 'x,y'],
    ['replace(a,b)', 'a', 'b'],
  ])('respects argument boundaries in %s', (filter, x, expected) => {
    expect(evalExpr('item.x | ' + filter, { item: { x } })).toBe(expected);
  });
  it('chains filters whose arguments contain pipes', () => {
    expect(evalExpr("item.title | replace('|', '-') | upper", { item: { title: 'a|b' } })).toBe('A-B');
  });
  it('keeps nested bitwise OR inside the JavaScript expression', () => {
    expect(evalExpr('(item.mask | 1)', { item: { mask: 2 } })).toBe(3);
  });
  it('preserves regular expression alternatives', () => {
    expect(evalExpr('/a|b/.test(item.title)', { item: { title: 'b' } })).toBe(true);
    expect(evalExpr('/a|b/.test(item.title)', { item: { title: 'c' } })).toBe(false);
  });
  it('allows a quoted pipe fallback before an outer filter', () => {
    expect(evalExpr("(item.title || 'a|b') | upper", { item: {} })).toBe('A|B');
  });
  it('retains legacy unquoted slash filter arguments', () => {
    expect(evalExpr('item.parts | join(/)', { item: { parts: ['a', 'b'] } })).toBe('a/b');
  });
  it('resolves simple path', () => {
    expect(evalExpr('item.title', { item: { title: 'Test' } })).toBe('Test');
  });
  it('evaluates JS helper expressions', () => {
    expect(evalExpr('encodeURIComponent(args.keyword)', { args: { keyword: 'hello world' } })).toBe('hello%20world');
  });
  it('evaluates ternary expressions', () => {
    expect(evalExpr("args.kind === 'tech' ? 'technology' : args.kind", { args: { kind: 'tech' } })).toBe('technology');
  });
  it('evaluates method calls on values', () => {
    expect(evalExpr("args.username.startsWith('@') ? args.username : '@' + args.username", { args: { username: 'alice' } })).toBe('@alice');
  });
  it('returns a plain quoted string literal', () => {
    expect(evalExpr("'hello'", {})).toBe('hello');
    expect(evalExpr('"it\'s"', {})).toBe("it's");
  });
  it('evaluates expressions that start and end with a quote', () => {
    expect(evalExpr("'@' + item.name + '!'", { item: { name: 'alice' } })).toBe('@alice!');
    expect(evalExpr("'a' === 'b'", {})).toBe(false);
    expect(evalExpr("'it\\'s'", {})).toBe("it's");
  });
  it('rejects constructor-based sandbox escapes', () => {
    expect(evalExpr("args['cons' + 'tructor']['constructor']('return process')()", { args: {} })).toBeUndefined();
  });
  it('applies join filter', () => {
    expect(evalExpr('item.tags | join(,)', { item: { tags: ['a', 'b', 'c'] } })).toBe('a,b,c');
  });

  it.each(["''", '""'])('preserves an explicit empty join separator %s', (separator) => {
    expect(render('${{ item.parts | join(' + separator + ') }}', {
      item: { parts: ['https://example.com/', 'article/', '123'] },
    })).toBe('https://example.com/article/123');
  });

  it('uses the default separator when join has no argument', () => {
    expect(evalExpr('item.tags | join', { item: { tags: ['a', 'b'] } })).toBe('a, b');
  });
  it('applies upper filter', () => {
    expect(evalExpr('item.name | upper', { item: { name: 'hello' } })).toBe('HELLO');
  });
  it('applies lower filter', () => {
    expect(evalExpr('item.name | lower', { item: { name: 'HELLO' } })).toBe('hello');
  });
  it('applies truncate filter', () => {
    expect(evalExpr('item.text | truncate(5)', { item: { text: 'Hello World!' } })).toBe('Hello...');
  });
  it('chains filters', () => {
    expect(evalExpr('item.name | upper | truncate(3)', { item: { name: 'hello' } })).toBe('HEL...');
  });
  it('applies length filter', () => {
    expect(evalExpr('item.items | length', { item: { items: [1, 2, 3] } })).toBe(3);
  });
  it.each([
    ['https://cdn.example/images/photo.jpg?token=a.b#preview', 'photo.jpg', '.jpg'],
    ['https://cdn.example/images/photo.jpg?next=/other/file.png', 'photo.jpg', '.jpg'],
    ['https://cdn.example/images/photo.jpg#preview/other.png', 'photo.jpg', '.jpg'],
    ['https://cdn.example/download?format=.json', 'download', ''],
    ['file:///tmp/report.pdf?version=2#page=1', 'report.pdf', '.pdf'],
    ['https://example.com/图片/中文 名.jpg', '中文 名.jpg', '.jpg'],
    ['https://example.com/%E5%9B%BE%E7%89%87%2Ejpg', '图片.jpg', '.jpg'],
    ['https://example.com/report.pdf/?next=/file.txt', 'report.pdf', '.pdf'],
    ['https://example.com/?download=1', '', ''],
    ['https://example.com/a%2Fb%5Cc.jpg', 'a%2Fb%5Cc.jpg', '.jpg'],
    ['https://example.com/bad%zz.txt', 'bad%zz.txt', '.txt'],
  ])('extracts filenames from the pathname of %s', (url, basename, ext) => {
    expect(evalExpr('item.url | basename', { item: { url } })).toBe(basename);
    expect(evalExpr('item.url | ext', { item: { url } })).toBe(ext);
  });
  it.each([
    ['/tmp/report.pdf', 'report.pdf', '.pdf'],
    [String.raw`C:\reports\report.pdf`, 'report.pdf', '.pdf'],
    ['report?draft#1.txt', 'report?draft#1.txt', '.txt'],
    ['archive.tar.gz', 'archive.tar.gz', '.gz'],
    ['README', 'README', ''],
    ['.gitignore', '.gitignore', ''],
    ['dir/.env', '.env', ''],
    ['dir/.env.local', '.env.local', '.local'],
  ])('preserves filename filters for the local path %s', (url, basename, ext) => {
    expect(evalExpr('item.url | basename', { item: { url } })).toBe(basename);
    expect(evalExpr('item.url | ext', { item: { url } })).toBe(ext);
  });
  it('applies json filter to strings with quotes', () => {
    expect(evalExpr('args.keyword | json', { args: { keyword: "O'Reilly" } })).toBe('"O\'Reilly"');
  });
  it('applies json filter to nullish values', () => {
    expect(evalExpr('args.keyword | json', { args: {} })).toBe('null');
  });
});

describe('render', () => {
  it('renders full expression', () => {
    expect(render('${{ args.limit }}', { args: { limit: 30 } })).toBe(30);
  });
  it('renders inline expression in string', () => {
    expect(render('Hello ${{ item.name }}!', { item: { name: 'World' } })).toBe('Hello World!');
  });
  it('renders multiple inline expressions', () => {
    expect(render('${{ item.first }}-${{ item.second }}', { item: { first: 'X', second: 'Y' } })).toBe('X-Y');
  });
  it('uses the same expression boundaries for typed and interpolated values', () => {
    const nested = '${{ {nested: {id: item.id}} }}';
    expect(render('  ' + nested + '  ', { item: { id: 2 } })).toEqual({ nested: { id: 2 } });
    expect(render('id=${{ ({nested: {id: item.id}}).nested.id }}-${{ index }}', { item: { id: 2 }, index: 1 })).toBe('id=2-1');
    expect(render('value=${{ `${item.id}}}` }}!', { item: { id: 2 } })).toBe('value=2}}!');
  });

  it('keeps a bare filter separator and an incomplete placeholder literal', () => {
    expect(render('path=${{ item.parts | join(/) }}&n=${{ index }} ${{ unfinished', { item: { parts: ['a', 'b'] }, index: 1 }))
      .toBe('path=a/b&n=1 ${{ unfinished');
  });

  it('returns non-string values as-is', () => {
    expect(render(42, {})).toBe(42);
    expect(render(null, {})).toBeNull();
    expect(render(undefined, {})).toBeUndefined();
  });
  it('returns full expression result as native type', () => {
    expect(render('${{ args.list }}', { args: { list: [1, 2, 3] } })).toEqual([1, 2, 3]);
  });
  it('renders URL template', () => {
    expect(render('https://api.example.com/search?q=${{ args.keyword }}', { args: { keyword: 'test' } })).toBe('https://api.example.com/search?q=test');
  });
  it('renders full expressions that concatenate quoted strings', () => {
    expect(render("${{ 'https://x.com/' + item.id + '/' }}", { item: { id: 42 } })).toBe('https://x.com/42/');
  });
  it('renders inline helper expressions', () => {
    expect(render('https://example.com/search?q=${{ encodeURIComponent(args.keyword) }}', { args: { keyword: 'hello world' } })).toBe('https://example.com/search?q=hello%20world');
  });
  it('renders full multiline expressions', () => {
    expect(render("${{\n  args.topic ? `https://medium.com/tag/${args.topic}` : 'https://medium.com/tag/technology'\n}}", { args: { topic: 'ai' } })).toBe('https://medium.com/tag/ai');
  });
  it('renders block expressions with surrounding whitespace', () => {
    expect(render("\n  ${{ args.kind === 'tech' ? 'technology' : args.kind }}\n", { args: { kind: 'tech' } })).toBe('technology');
  });
});

describe('normalizeEvaluateSource', () => {
  it('wraps bare expression', () => {
    expect(normalizeEvaluateSource('document.title')).toBe('() => (document.title)');
  });
  it('passes through arrow function', () => {
    expect(normalizeEvaluateSource('() => 42')).toBe('() => 42');
  });
  it('passes through async arrow function', () => {
    const src = 'async () => { return 1; }';
    expect(normalizeEvaluateSource(src)).toBe(src);
  });
  it('passes through named function', () => {
    const src = 'function foo() { return 1; }';
    expect(normalizeEvaluateSource(src)).toBe(src);
  });
  it('wraps IIFE pattern', () => {
    const src = '(async () => { return 1; })()';
    expect(normalizeEvaluateSource(src)).toBe(`() => (${src})`);
  });
  it('handles empty string', () => {
    expect(normalizeEvaluateSource('')).toBe('() => undefined');
  });
});

describe('sanitizeContext (via VM sandbox path)', () => {
  it('coerces BigInt fields to string instead of silently dropping the branch', () => {
    // Previously a BigInt anywhere in args would make JSON.stringify throw and
    // sanitizeContext returned {}, so any reference to args.id in the JS
    // sandbox would resolve to undefined. We now serialize BigInt as string
    // so the value survives the sandbox copy.
    const id = BigInt('9007199254740993'); // > Number.MAX_SAFE_INTEGER
    const ctx = { args: { id } };
    // Use an expression that forces evalJsExpr (not the resolvePath fast path)
    // so it goes through sanitizeContext + VM sandbox.
    expect(evalExpr('String(args.id)', ctx)).toBe('9007199254740993');
  });

  it('does not crash on circular references (returns {} after warning)', () => {
    // Circular refs still can't be safely round-tripped; verify the
    // fallback is the empty-object path, not a crash.
    const args: Record<string, unknown> = { keep: 'me' };
    args.self = args;
    const ctx = { args };
    // The expression must not throw even if the args object has a cycle.
    expect(() => evalExpr('args.keep || "fallback"', ctx)).not.toThrow();
  });

  it('leaves unused source collections untouched even for a row property named data', () => {
    let reads = 0;
    const source = [{ get n() { reads++; return 7; } }];
    const ctx = { item: { data: 3 }, index: 4, data: source, root: source };
    expect(evalExpr('index + 1', ctx)).toBe(5);
    expect(evalExpr('Number(item.data)', ctx)).toBe(3);
    expect(reads).toBe(0);
    expect(evalExpr('data[0].n + root.length', ctx)).toBe(8);
  });

  it('observes updates to a reused input object without leaking changes back', () => {
    const ctx = { item: { count: 1 } };
    expect(evalExpr('item.count++', ctx)).toBe(1);
    expect(ctx.item.count).toBe(1);
    ctx.item.count = 7;
    expect(evalExpr('item.count + 1', ctx)).toBe(8);
  });

  it('does not retain reassigned globals between evaluations', () => {
    expect(evalExpr('Math = 1', {})).toBe(1);
    expect(evalExpr('Math.ceil(1.5)', {})).toBe(2);
  });

  it('keeps indirect and escaped source reads isolated across VM evaluations', () => {
    const ctx = { data: [{ n: 7 }], root: [1, 2] };
    expect(evalExpr('this["data"][0].n + this.root.length', ctx)).toBe(9);
    expect(evalExpr('d\\u0061ta[0].n + r\\u006fot.length', ctx)).toBe(9);
    expect(evalExpr('data[0].n++', ctx)).toBe(7);
    expect(evalExpr('data[0].n++', ctx)).toBe(7);
    expect(ctx.data[0].n).toBe(7);
  });
});
