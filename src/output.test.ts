import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render } from './output.js';

describe('output TTY detection', () => {
  const originalIsTTY = process.stdout.isTTY;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, writable: true });
    logSpy.mockRestore();
  });

  it('rejects unsupported render formats even for empty output', () => {
    expect(() => render(null, { fmt: 'bogus' })).toThrow('--format must be one of');
    expect(logSpy).not.toHaveBeenCalled();
  });

  it.each([['yml', 'yaml'], ['markdown', 'md']])('preserves the %s alias', (alias, canonical) => {
    render([{ value: 'hello' }], { fmt: alias });
    const aliasOutput = logSpy.mock.calls.map((call: unknown[]) => call[0]);
    logSpy.mockClear();
    render([{ value: 'hello' }], { fmt: canonical });
    expect(logSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual(aliasOutput);
  });

  it('defaults to a JSON envelope in non-TTY', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, writable: true });
    // commanderAdapter always passes fmt:'table' as default — this must still trigger downgrade
    render([{ name: 'alice', score: 10 }], { columns: ['name', 'score'] });
    const out = logSpy.mock.calls.map((c: unknown[]) => c[0]).join('\n');
    expect(JSON.parse(out)).toEqual({ok:true,data:[{name:'alice',score:10}]});
  });

  it('outputs table in TTY when format is default table', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, writable: true });
    render([{ name: 'alice', score: 10 }], { fmt: 'table', columns: ['name', 'score'] });
    const out = logSpy.mock.calls.map((c: unknown[]) => c[0]).join('\n');
    expect(out).toContain('alice');
  });

  it('respects explicit -f json even in non-TTY', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, writable: true });
    render([{ name: 'alice', note: 'line 1\nline 2' }], { fmt: 'json' });
    const out = logSpy.mock.calls.map((c: unknown[]) => c[0]).join('\n');
    expect(JSON.parse(out)).toEqual({ok:true,data:[{ name: 'alice', note: 'line 1\nline 2' }]});
  });

  it('emits one JSONL record per row without dropping fields or adding a footer', () => {
    const rows = [{ name: 'alice', note: 'line 1\nline 2' }, { name: 'bob', detail: { active: true } }];
    render(rows, { fmt: 'jsonl', columns: ['name'], title: 'ignored', elapsed: 0 });
    expect(logSpy.mock.calls).toEqual(rows.map(row => [JSON.stringify(row)]));
  });

  it('emits a single object as one record and no records for an empty result', () => {
    render({ status: 'ready' }, { fmt: 'jsonl' });
    render([], { fmt: 'jsonl' });
    render(null, { fmt: 'jsonl' });
    expect(logSpy.mock.calls).toEqual([['{"status":"ready"}']]);
  });

  it.each(['table', 'md', 'plain', 'csv'])('renders a coverage object instead of empty post columns in %s', fmt => {
    const result = { posts: [{ text: 'a|b', id: 'post-42' }], receipt: { stop_reason: 'page_limit', completed: false } };
    render(result, { fmt, columns: ['id', 'text'] });
    const output = logSpy.mock.calls.flat().join('\n');
    expect(output).toContain('post-42');
    expect(output).toContain('page_limit');
    expect(output).toContain('false');
    expect(output).not.toContain('[object Object]');
  });

  it('infers sparse columns in first-seen order and still respects declared projections', () => {
    const rows = [{ id: 0 }, { id: 1, details: { n: 2 } }];
    render(rows, { fmt: 'csv' });
    expect(logSpy.mock.calls.flat()).toEqual(['id,details', '0,', '1,"{""n"":2}"']);
    logSpy.mockClear();
    render(rows, { fmt: 'csv', columns: ['id'] });
    expect(logSpy.mock.calls.flat()).toEqual(['id', '0', '1']);
  });

  it.each(['csv', 'md', 'table'])('leaves absent fields blank in sparse %s rows', (fmt) => {
    const rows: Record<string, unknown>[] = [{ id: 1, constructor: 'Lotus' }, { id: 2 }];
    render(rows, { fmt });
    const output = logSpy.mock.calls.flat().join('\n');
    expect(output).toContain('Lotus');
    expect(output).not.toContain('[native code]');
    if (fmt === 'csv') expect(output).toBe('id,constructor\n1,Lotus\n2,');
    if (fmt === 'md') expect(output).toContain('| 2 |  |');
  });

  it('uses only own values for explicitly selected columns', () => {
    const row = Object.assign(Object.create({ team: 'inherited' }), { rank: 0, active: false });
    render([row], { fmt: 'csv', columns: ['rank', 'active', 'team', 'toString'] });
    expect(logSpy.mock.calls.flat()).toEqual(['rank,active,team,toString', '0,false,,']);
  });

  it('keeps structured payloads intact, including single-field chat results', () => {
    const data = { response: [{ citation: 'link' }] };
    render(data, { fmt: 'plain' });
    render(data, { fmt: 'json' });
    render(data, { fmt: 'jsonl' });
    expect(logSpy.mock.calls.flat()).toEqual(['[{"citation":"link"}]', JSON.stringify({ ok: true, data }), JSON.stringify(data)]);
  });

  it('shows elapsed time when elapsed is 0', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, writable: true });
    render([{ name: 'alice' }], { fmt: 'table', columns: ['name'], elapsed: 0 });
    const out = logSpy.mock.calls.map((c: unknown[]) => c[0]).join('\n');
    expect(out).toContain('0.0s');
  });

  it('explicit -f table overrides non-TTY auto-downgrade', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, writable: true });
    render([{ name: 'alice' }], { fmt: 'table', fmtExplicit: true, columns: ['name'] });
    const out = logSpy.mock.calls.map((c: unknown[]) => c[0]).join('\n');
    // Should be table output, not YAML
    expect(out).not.toContain('name: alice');
    expect(out).toContain('alice');
  });

  it('keeps sibling fields when a response includes metadata', () => {
    render([{ response: 'Answer', id: 7 }], { fmt: 'md' });
    expect(logSpy).toHaveBeenCalledWith('| Answer | 7 |');
  });

  // `plain` and `md` are two renderings of the same chat-style commands
  // (claude/gemini/grok ask return `response`). A key added to one and not the
  // other silently changes the output shape with `-f`.
  it.each(['response', 'content', 'markdown', 'text', 'value'])(
    'prints a single %s payload verbatim for both plain and md',
    (key) => {
      const payload = '# Title\n\n**bold** and a | pipe';
      for (const fmt of ['plain', 'md']) {
        logSpy.mockClear();
        render([{ [key]: payload }], { fmt });
        const out = logSpy.mock.calls.map((c: unknown[]) => c[0]).join('\n');
        expect(out).toBe(payload);
        expect(out).not.toContain('<br>');
      }
    },
  );

  it('keeps markdown records on one physical row across embedded line breaks', () => {
    render([
      { id: 'mixed', cell: 'left|right\r\nmiddle\n\nlast\rtail' },
      { id: 'null', cell: null },
      { id: 'undefined', cell: undefined },
    ], { fmt: 'md', columns: ['id', 'cell'] });

    const lines = logSpy.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines).toEqual([
      '| id | cell |',
      '| --- | --- |',
      '| mixed | left\\|right<br>middle<br><br>last<br>tail |',
      '| null |  |',
      '| undefined |  |',
    ]);
    expect(lines.every((line: string) => !/[\r\n]/.test(line))).toBe(true);
  });

  it('escapes pipe characters in markdown table cells', () => {
    render([{ name: 'a|b', score: 10 }], { fmt: 'md', columns: ['name', 'score'] });
    const out = logSpy.mock.calls.map((c: unknown[]) => c[0]).join('\n');

    expect(out).toContain('| a\\|b | 10 |');
  });

  it('escapes CSV headers with the same field rules as data cells', () => {
    const columns = ['name,alias', 'quoted"name', 'line\nbreak', 'carriage\rreturn', 'plain'];
    const values = ['a,b', 'a"b', 'a\nb', 'a\rb', 'unchanged'];
    render([Object.fromEntries(columns.map((key, index) => [key, values[index]]))], { fmt: 'csv', columns });

    expect(logSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      '"name,alias","quoted""name","line\nbreak","carriage\rreturn",plain',
      '"a,b","a""b","a\nb","a\rb",unchanged',
    ]);
  });

  it('escapes inferred CSV headers while preserving column order and nullish cells', () => {
    render([{ 'first,name': 'Ada', 'other"name': null, plain: undefined, count: 0, enabled: false }], { fmt: 'csv' });

    expect(logSpy.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      '"first,name","other""name",plain,count,enabled',
      'Ada,,,0,false',
    ]);
  });

  it('keeps Markdown headers on one physical row and escapes their pipe separators', () => {
    const columns = ['name|alias', 'line\r\nbreak\n\nlast\rtail', 'plain'];
    render([Object.fromEntries(columns.map((key) => [key, 'value']))], { fmt: 'md', columns });

    const lines = logSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(lines).toEqual([
      '| name\\|alias | line<br>break<br><br>last<br>tail | plain |',
      '| --- | --- | --- |',
      '| value | value | value |',
    ]);
    expect(lines.every((line: string) => !/[\r\n]/.test(line))).toBe(true);
  });
});
