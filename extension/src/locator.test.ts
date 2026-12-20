import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { locatorWaitExpression } from './locator';

describe('locatorWaitExpression', () => {
  it('resolves a unique CSS match with a center rect', async () => {
    const js = locatorWaitExpression({ css: 'button.primary' }, 400);
    const dom = new JSDOM('<button class="primary">Go</button>', { runScripts: 'outside-only', pretendToBeVisual: true });
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
      value() { return { x: 0, y: 0, width: 20, height: 10, top: 0, left: 0, bottom: 10, right: 20 }; },
    });
    const result = await (dom.window as unknown as { eval: (code: string) => Promise<unknown> }).eval(js) as {
      matches_n: number;
      rect: { x: number; y: number };
    };
    expect(result.matches_n).toBe(1);
    expect(result.rect).toEqual({ x: 10, y: 5, w: 20, h: 10 });
  });

  it('times out when the locator never matches', async () => {
    const js = locatorWaitExpression({ role: 'button', name: 'Nope' }, 250);
    const dom = new JSDOM('<p>empty</p>', { runScripts: 'outside-only', pretendToBeVisual: true });
    const result = await (dom.window as unknown as { eval: (code: string) => Promise<unknown> }).eval(js) as {
      error: { code: string };
    };
    expect(result.error.code).toBe('locator_timeout');
  });
});

it.each(['disabled', 'aria-disabled="true"', 'inert'])('does not expose a blocked click point for %s', async attrs => {
  const dom = new JSDOM(`<button ${attrs}>Save</button>`, { runScripts: 'outside-only', pretendToBeVisual: true });
  const button = dom.window.document.querySelector('button')!;
  button.getBoundingClientRect = () => new dom.window.DOMRect(1, 2, 40, 20);
  try {
    const result = await dom.window.eval(locatorWaitExpression({ css: 'button' }, 200));
    expect(result).toMatchObject({ error: { code: 'locator_timeout' } });
    expect(result).not.toHaveProperty('rect');
  } finally {
    dom.window.close();
  }
});

it('does not report an unrelated overlay as a clickable point', async () => {
  const dom = new JSDOM('<button>Save</button><aside>Overlay</aside>', { runScripts: 'outside-only', pretendToBeVisual: true });
  const doc = dom.window.document;
  doc.querySelector('button')!.getBoundingClientRect = () => new dom.window.DOMRect(1, 2, 40, 20);
  doc.elementFromPoint = () => doc.querySelector('aside');
  try {
    const result = await dom.window.eval(locatorWaitExpression({ css: 'button' }, 200));
    expect(result).toMatchObject({ error: { code: 'locator_timeout' } });
  } finally {
    dom.window.close();
  }
});
