import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { buildEvaluateExpression, serializeFunctionForEval, wrapForEval } from './utils.js';

describe('browser eval utils', () => {
  it('keeps existing string eval wrapping behavior', () => {
    expect(wrapForEval('21 + 21')).toBe('21 + 21');
    expect(wrapForEval('() => 42')).toBe('(() => 42)()');
  });

  it('serializes function eval arguments as JSON', () => {
    const code = buildEvaluateExpression((selector: string) => {
      return document.querySelector(selector)?.textContent ?? null;
    }, ['.title']);

    expect(code).toContain('document.querySelector(selector)');
    expect(code).toContain('(...[".title"])');
  });

  it('accepts compact async arrow functions', () => {
    const fn = new Function('return async()=>42')() as () => Promise<number>;
    expect(buildEvaluateExpression(fn)).toBe('(async()=>42)(...[])');
  });

  it('handles nested parens in default parameters and object/class method shorthand', () => {
    const arrowWithNestedDefault = (
      a = Math.max(1, (2 + 3)),
      { label = String('ok').toUpperCase() }: { label?: string } = {},
    ) => `${a}:${label}`;
    const arrowExpr = serializeFunctionForEval(arrowWithNestedDefault as (...args: never[]) => unknown);
    expect(eval(arrowExpr)).toBe('5:OK');

    const obj = {
      compute(x = Number('7'), y = (1 + 2)) {
        return x * y;
      },
      async fetchValue(v = (10 + 11)) {
        return v * 2;
      },
    };
    expect(eval(serializeFunctionForEval(obj.compute as (...args: never[]) => unknown))).toBe(21);
    return expect(eval(serializeFunctionForEval(obj.fetchValue as (...args: never[]) => unknown))).resolves.toBe(42);
  });

  it('preserves undefined arguments instead of coercing them to null so default params work', () => {
    const fn = (name: string, opts: { retries?: number } = { retries: 3 }) => ({
      name,
      retries: opts.retries,
      isNull: opts === null,
    });
    const code = buildEvaluateExpression(fn, ['sync', undefined]);
    expect(code).toContain('["sync",undefined]');
    expect(eval(code)).toEqual({ name: 'sync', retries: 3, isNull: false });

    const nestedFn = (items: Array<string | undefined>, cfg: { tag?: string }) => [
      items[1] === undefined,
      cfg.tag === undefined,
    ];
    expect(eval(buildEvaluateExpression(nestedFn, [['a', undefined], { tag: undefined }]))).toEqual([true, true]);
  });

  it('wraps multi-statement / const / top-level return / await snippets without lexical pollution or touching window.eval', async () => {
    const dom = new JSDOM('<!doctype html><title>OpenCLI</title>', { runScripts: 'outside-only' });
    const origEval = dom.window.eval;
    try {
      // Repeated `const x = ...` calls in the same global context must not throw Identifier already declared
      expect(dom.window.eval(wrapForEval('const x = 10; const y = 32; x + y'))).toBe(42);
      expect(dom.window.eval(wrapForEval('const x = 99; x + 1'))).toBe(100);
      expect((dom.window as any).x).toBeUndefined();

      // Top-level `return`
      expect(dom.window.eval(wrapForEval('const t = document.title; return t.toLowerCase();'))).toBe('opencli');
      expect(dom.window.eval(wrapForEval('return 7 * 6;'))).toBe(42);

      // Top-level `await` + `const` + completion expression or `return`
      await expect(dom.window.eval(wrapForEval('const v = await Promise.resolve(21); v * 2'))).resolves.toBe(42);
      await expect(dom.window.eval(wrapForEval('const v = await Promise.resolve(21); return v + 1;'))).resolves.toBe(22);

      // Trailing line comment on arrow expression must not swallow closing `)`
      expect(dom.window.eval(wrapForEval('() => 42 // trailing comment'))).toBe(42);

      // Same-line expression after a top-level closing brace should return its completion value
      expect(dom.window.eval(wrapForEval('function f() { return 42 } f()'))).toBe(42);
      expect(dom.window.eval(wrapForEval('if (true) { var x = 1 } 42'))).toBe(42);
      expect(dom.window.eval(wrapForEval('try { var y = 1 } catch {} "ok"'))).toBe('ok');

      // LESSONS.md 1c161bf2: window.eval must never be wrapped or replaced
      expect(dom.window.eval).toBe(origEval);
    } finally {
      dom.window.close();
    }
  });

  it('rejects string eval with stray args', () => {
    expect(() => buildEvaluateExpression('document.title', ['ignored']))
      .toThrow('use page.evaluate(fn, ...args)');
  });

  it('rejects non-JSON-serializable function args', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(() => buildEvaluateExpression((value: unknown) => value, [circular]))
      .toThrow('JSON-serializable');
  });
});
