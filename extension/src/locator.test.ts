import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  cdpKeyPressEvents,
  keyModifierFlags,
  locatorConfirmExpression,
  locatorDomFillFallbackExpression,
  locatorFocusExpression,
  locatorPrepareFillExpression,
  locatorReadCheckableExpression,
  locatorSelectOptionExpression,
  locatorVerifyFillExpression,
  locatorWaitExpression,
  parseKeyChord,
} from './locator';

function makeVisualDom(html: string) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    writable: true,
    value(this: HTMLElement) {
      if (this.style?.display === 'none' || this.hasAttribute('hidden')) {
        return new dom.window.DOMRect(0, 0, 0, 0);
      }
      return new dom.window.DOMRect(0, 0, 40, 20);
    },
  });
  return dom;
}

describe('locatorWaitExpression', () => {
  it.each(['before', 'during'])('rejects hidden native input %s frame stability without waiting for a paused frame', async (when) => {
    const dom = makeVisualDom('<button id="b">Go</button>');
    try {
      const { window } = dom;
      const hide = () => {
        Object.defineProperty(window.document, 'visibilityState', { value: 'hidden' });
        window.document.dispatchEvent(new window.Event('visibilitychange'));
      };
      if (when === 'before') hide();
      // A hidden renderer never calls back. Make a switch during the first frame deterministic.
      const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => {
        if (when === 'during') queueMicrotask(hide);
        return 1;
      });
      const result = await window.eval(locatorWaitExpression({ css: '#b' }, 8000, {
        forClick: true, requireVisibleDocument: true,
      }));
      expect(result).toMatchObject({ error: { code: 'native_input_hidden' } });
      expect(frame).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      expect(await window.eval(locatorWaitExpression({ css: '#b' }, 300, false))).toMatchObject({ matches_n: 1 });
    } finally {
      dom.window.close();
    }
  }, 1500);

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

  it('follows W3C ACCNAME precedence without concatenating aria-label, title, and textContent', async () => {
    const dom = makeVisualDom(`
      <span id="hdr-lbl">Primary Submit</span>
      <button id="b1" aria-labelledby="hdr-lbl" aria-label="Fallback">Ignored Text</button>
      <button id="b2" aria-label="Close" title="Close dialog">×</button>
      <label>Country <select id="s1"><option value="us">United States</option><option value="ca">Canada</option></select></label>
      <img id="img1" alt="Brand Logo" src="/logo.png" />
      <input id="sub1" type="submit" value="Publish Post" />
    `);
    try {
      const r1 = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Primary Submit', exact: true }, 300));
      expect(r1).toMatchObject({ matches_n: 1, tag: 'button' });
      expect((dom.window as any).__resolved.id).toBe('b1');

      const r2 = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Close', exact: true }, 300));
      expect(r2).toMatchObject({ matches_n: 1, tag: 'button' });
      expect((dom.window as any).__resolved.id).toBe('b2');

      const r3 = await dom.window.eval(locatorWaitExpression({ role: 'combobox', name: 'Country', exact: true }, 300));
      expect(r3).toMatchObject({ matches_n: 1, tag: 'select' });
      expect((dom.window as any).__resolved.id).toBe('s1');

      const r4 = await dom.window.eval(locatorWaitExpression({ role: 'img', name: 'Brand Logo', exact: true }, 300));
      expect(r4).toMatchObject({ matches_n: 1, tag: 'img' });

      const r5 = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Publish Post', exact: true }, 300));
      expect(r5).toMatchObject({ matches_n: 1, tag: 'input' });
    } finally {
      dom.window.close();
    }
  });

  it('maps complete implicit ARIA roles (heading, nav, main, dialog, summary, table, slider, spinbutton, listbox, contenteditable)', async () => {
    const dom = makeVisualDom(`
      <nav aria-label="Site"><a>Home</a></nav>
      <main>
        <h2>Billing Summary</h2>
        <details><summary>More Options</summary></details>
        <input type="range" aria-label="Volume" />
        <input type="number" placeholder="Quantity" />
        <select multiple aria-label="Tags"><option>A</option></select>
        <div contenteditable="true" aria-label="Composer"></div>
        <table><tr><th scope="col">Item</th><td>Pro</td></tr></table>
        <dialog open aria-label="Confirm Delete"><p>Sure?</p></dialog>
      </main>
    `);
    try {
      const checks: Array<[Parameters<typeof locatorWaitExpression>[0], string]> = [
        [{ role: 'navigation', name: 'Site' }, 'nav'],
        [{ role: 'main' }, 'main'],
        [{ role: 'heading', name: 'Billing Summary', exact: true }, 'h2'],
        [{ role: 'button', name: 'More Options', exact: true }, 'summary'],
        [{ role: 'slider', name: 'Volume' }, 'input'],
        [{ role: 'spinbutton', placeholder: 'Quantity' }, 'input'],
        [{ role: 'listbox', name: 'Tags' }, 'select'],
        [{ role: 'textbox', name: 'Composer' }, 'div'],
        [{ role: 'table' }, 'table'],
        [{ role: 'row' }, 'tr'],
        [{ role: 'columnheader', name: 'Item' }, 'th'],
        [{ role: 'cell', name: 'Pro' }, 'td'],
        [{ role: 'dialog', name: 'Confirm Delete' }, 'dialog'],
      ];
      for (const [spec, expectedTag] of checks) {
        const res = await dom.window.eval(locatorWaitExpression(spec, 300, false));
        expect(res, JSON.stringify(spec)).toMatchObject({ matches_n: 1, tag: expectedTag });
      }
    } finally {
      dom.window.close();
    }
  });

  it('disambiguates exact vs substring, regex, innermost text, exact testid, and surfaces colliding candidates in hint', async () => {
    const dom = makeVisualDom(`
      <div><span>Continue</span></div>
      <button>Save</button>
      <button>Save draft</button>
      <button data-testid="submit">Submit</button>
      <button data-testid="submit-cancel">Cancel</button>
    `);
    try {
      // Substring hits both "Save" and "Save draft" with actionable hint
      const ambig = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Save' }, 250)) as {
        error: { code: string; hint: string };
        matches_n: number;
      };
      expect(ambig.error.code).toBe('semantic_ambiguous');
      expect(ambig.matches_n).toBe(2);
      expect(ambig.error.hint).toContain('Save');
      expect(ambig.error.hint).toContain('Save draft');
      expect(ambig.error.hint).toContain('--exact');
      expect(ambig.error.hint).toContain('--nth');

      // exact: true selects "Save" cleanly
      const exactRes = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Save', exact: true }, 300));
      expect(exactRes).toMatchObject({ matches_n: 1, tag: 'button' });
      expect((dom.window as any).__resolved.textContent).toBe('Save');

      // nameRegex
      const regexRes = await dom.window.eval(
        locatorWaitExpression({ role: 'button', nameRegex: { source: '^save\\s+draft$', flags: 'i' } }, 300),
      );
      expect(regexRes).toMatchObject({ matches_n: 1 });
      expect((dom.window as any).__resolved.textContent).toBe('Save draft');

      // Innermost text match without role resolves <span> rather than colliding with ancestor <div>
      const textRes = await dom.window.eval(locatorWaitExpression({ text: 'Continue', exact: true }, 300, false));
      expect(textRes).toMatchObject({ matches_n: 1, tag: 'span' });

      // testid exact match does not collide with submit-cancel
      const testIdRes = await dom.window.eval(locatorWaitExpression({ testid: 'submit' }, 300));
      expect(testIdRes).toMatchObject({ matches_n: 1 });
      expect((dom.window as any).__resolved.textContent).toBe('Submit');
    } finally {
      dom.window.close();
    }
  });

  it('filters visible elements before checking uniqueness and supports nth (0-based & -1), chain, and ref ("12" / "e12")', async () => {
    const dom = makeVisualDom(`
      <button id="mobile-save" style="display:none">Deploy</button>
      <button id="desktop-save">Deploy</button>
      <div class="card"><h3>Free</h3><button id="free-btn">Choose</button></div>
      <div class="card"><h3>Enterprise</h3><button id="ent-btn">Choose</button></div>
    `);
    try {
      // Hidden mobile duplicate does not cause false semantic_ambiguous
      const visFirst = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Deploy' }, 300));
      expect(visFirst).toMatchObject({ matches_n: 1 });
      expect((dom.window as any).__resolved.id).toBe('desktop-save');

      // Parent-to-child chain scoping with hasText
      const chained = await dom.window.eval(locatorWaitExpression({
        css: '.card',
        hasText: 'Enterprise',
        chain: [{ role: 'button', name: 'Choose' }],
      }, 300));
      expect(chained).toMatchObject({ matches_n: 1 });
      expect((dom.window as any).__resolved.id).toBe('ent-btn');

      // Explicit nth (0 and -1 for last)
      const firstChoose = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Choose', nth: 0 }, 300));
      expect(firstChoose).toMatchObject({ matches_n: 1 });
      expect((dom.window as any).__resolved.id).toBe('free-btn');

      const lastChoose = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Choose', nth: -1 }, 300));
      expect(lastChoose).toMatchObject({ matches_n: 1 });
      expect((dom.window as any).__resolved.id).toBe('ent-btn');

      // Ref resolution ("12", "e12", "[ref=e12]")
      const entBtn = dom.window.document.getElementById('ent-btn')!;
      (dom.window as any).__opencli_ref_identity = {
        '12': { tag: 'button', id: 'ent-btn', element: new WeakRef(entBtn) },
      };
      for (const refToken of ['12', 'e12', '[ref=e12]']) {
        const byRef = await dom.window.eval(locatorWaitExpression({ ref: refToken }, 300));
        expect(byRef).toMatchObject({ matches_n: 1, tag: 'button' });
        expect((dom.window as any).__resolved.id).toBe('ent-btn');
      }
    } finally {
      dom.window.close();
    }
  });

  it('pierces open Shadow DOM and passes deepElementFromPoint + locatorConfirmExpression hit-testing', async () => {
    const dom = makeVisualDom('<div id="host"></div>');
    try {
      const doc = dom.window.document;
      const host = doc.getElementById('host')!;
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<button id="shadow-btn">Shadow Save</button>';
      const shadowBtn = shadow.getElementById('shadow-btn')!;
      shadowBtn.getBoundingClientRect = () => new dom.window.DOMRect(10, 20, 60, 30);

      // Outer document.elementFromPoint returns the shadow host; shadowRoot.elementFromPoint returns inner button
      doc.elementFromPoint = () => host;
      (shadow as unknown as { elementFromPoint: (x: number, y: number) => Element | null }).elementFromPoint = () => shadowBtn;
      Object.defineProperty(doc, 'visibilityState', { value: 'visible', configurable: true });

      const waited = await dom.window.eval(locatorWaitExpression({ role: 'button', name: 'Shadow Save' }, 400)) as {
        matches_n: number;
        rect: { x: number; y: number };
      };
      expect(waited.matches_n).toBe(1);
      expect(waited.rect).toMatchObject({ x: 40, y: 35 });

      const confirmed = dom.window.eval(locatorConfirmExpression(40, 35, false));
      expect(confirmed).toBe(true);
    } finally {
      dom.window.close();
    }
  });

  it('waits for 2-rAF bounding-box stability when an element is animating', async () => {
    const dom = makeVisualDom('<button id="anim">Slide In</button>');
    try {
      const btn = dom.window.document.getElementById('anim')!;
      let calls = 0;
      btn.getBoundingClientRect = () => {
        calls += 1;
        // Shift X for the first 3 measurements, then stabilize at x=100
        const x = calls <= 3 ? calls * 25 : 100;
        return new dom.window.DOMRect(x, 10, 40, 20);
      };
      const res = await dom.window.eval(locatorWaitExpression({ css: '#anim' }, 600, true)) as {
        matches_n: number;
        rect: { x: number; y: number };
      };
      expect(res.matches_n).toBe(1);
      expect(res.rect.x).toBe(120); // stabilized 100 + 40/2
    } finally {
      dom.window.close();
    }
  });

  it('supports wait states attached, hidden, and detached', async () => {
    const dom = makeVisualDom('<div id="spinner" style="display:none">Loading</div>');
    try {
      // attached succeeds even while display:none
      const attached = await dom.window.eval(
        locatorWaitExpression({ css: '#spinner' }, 300, { state: 'attached', forClick: false }),
      );
      expect(attached).toMatchObject({ state: 'attached', matches_n: 1 });

      // hidden succeeds immediately while display:none
      const hidden = await dom.window.eval(
        locatorWaitExpression({ css: '#spinner' }, 300, { state: 'hidden', forClick: false }),
      );
      expect(hidden).toMatchObject({ state: 'hidden' });

      // detached waits until node is removed from DOM
      setTimeout(() => {
        dom.window.document.getElementById('spinner')?.remove();
      }, 40);
      const detached = await dom.window.eval(
        locatorWaitExpression({ css: '#spinner' }, 400, { state: 'detached', forClick: false }),
      );
      expect(detached).toMatchObject({ state: 'detached', matches_n: 0 });
    } finally {
      dom.window.close();
    }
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

describe('atomic interaction helpers & key chords', () => {
  it('prepares and verifies fill for empty-string clear, number/date inputs, and contenteditable', () => {
    const dom = makeVisualDom(`
      <input id="txt" type="text" value="existing" />
      <input id="num" type="number" value="42" />
      <input id="dt" type="date" value="" />
      <div id="ce" contenteditable="true">Old note</div>
      <button id="btn">Not editable</button>
    `);
    try {
      // Empty-string clear on text input clears in-page and verifies ""
      (dom.window as any).__resolved = dom.window.document.getElementById('txt');
      const clearPrep = dom.window.eval(locatorPrepareFillExpression(''));
      expect(clearPrep).toMatchObject({ ok: true, mode: 'input', filledInPage: true });
      expect(dom.window.eval(locatorVerifyFillExpression(''))).toMatchObject({ ok: true, actual: '', length: 0 });

      // input[type=number] is accepted (not rejected as not_editable!) and clears existing value
      (dom.window as any).__resolved = dom.window.document.getElementById('num');
      const numPrep = dom.window.eval(locatorPrepareFillExpression('108'));
      expect(numPrep).toMatchObject({ ok: true, mode: 'input', inputType: 'number' });
      dom.window.eval(locatorDomFillFallbackExpression('108'));
      expect(dom.window.eval(locatorVerifyFillExpression('108'))).toMatchObject({ ok: true, actual: '108' });

      // input[type=date] sets value via native prototype setter directly
      (dom.window as any).__resolved = dom.window.document.getElementById('dt');
      const dtPrep = dom.window.eval(locatorPrepareFillExpression('2026-12-21'));
      expect(dtPrep).toMatchObject({ ok: true, filledInPage: true });
      expect(dom.window.eval(locatorVerifyFillExpression('2026-12-21'))).toMatchObject({ ok: true, actual: '2026-12-21' });

      // non-editable button fails closed with reason: not_editable
      (dom.window as any).__resolved = dom.window.document.getElementById('btn');
      expect(dom.window.eval(locatorPrepareFillExpression('hi'))).toMatchObject({ ok: false, reason: 'not_editable' });
    } finally {
      dom.window.close();
    }
  });

  it('rejects readonly and aria-readonly controls without mutating their values and returns structured focus receipts', () => {
    const dom = makeVisualDom(`
      <input id="ro-text" type="text" readonly value="locked-text" />
      <input id="ro-date" type="date" readonly value="2026-01-01" />
      <textarea id="ro-area" readonly>locked-area</textarea>
      <div id="ro-aria" role="textbox" aria-readonly="true">locked-aria</div>
      <input id="focus-in" type="text" />
      <div id="plain-div">Plain</div>
    `);
    try {
      for (const id of ['ro-text', 'ro-date', 'ro-area', 'ro-aria']) {
        const el = dom.window.document.getElementById(id) as HTMLInputElement;
        (dom.window as any).__resolved = el;
        expect(dom.window.eval(locatorPrepareFillExpression('hacked'))).toMatchObject({
          ok: false,
          reason: 'not_editable',
        });
        expect(dom.window.eval(locatorDomFillFallbackExpression('hacked'))).toBe(false);
      }
      expect((dom.window.document.getElementById('ro-text') as HTMLInputElement).value).toBe('locked-text');
      expect((dom.window.document.getElementById('ro-date') as HTMLInputElement).value).toBe('2026-01-01');
      expect((dom.window.document.getElementById('ro-area') as HTMLTextAreaElement).value).toBe('locked-area');

      // Focus receipt returns { ok: true, active: true } on tabbable input, { ok: false } when detached
      const focusInput = dom.window.document.getElementById('focus-in')!;
      (dom.window as any).__resolved = focusInput;
      expect(dom.window.eval(locatorFocusExpression())).toEqual({ ok: true, active: true });

      const detached = dom.window.document.createElement('input');
      (dom.window as any).__resolved = detached;
      expect(dom.window.eval(locatorFocusExpression())).toEqual({ ok: false });
    } finally {
      dom.window.close();
    }
  });

  it('selects single and multiple <select> options by value or label and reads checkable states', () => {
    const dom = makeVisualDom(`
      <select id="single">
        <option value="d">Draft</option>
        <option value="p">Published</option>
      </select>
      <select id="multi" multiple>
        <option value="ts">TypeScript</option>
        <option value="rs">Rust</option>
        <option value="py">Python</option>
      </select>
      <input id="cb" type="checkbox" />
      <div id="sw" role="switch" aria-checked="true"></div>
    `);
    try {
      (dom.window as any).__resolved = dom.window.document.getElementById('single');
      const singleRes = dom.window.eval(locatorSelectOptionExpression(['Published']));
      expect(singleRes).toMatchObject({ ok: true, values: ['p'], labels: ['Published'] });

      (dom.window as any).__resolved = dom.window.document.getElementById('multi');
      const multiRes = dom.window.eval(locatorSelectOptionExpression(['ts', 'Python']));
      expect(multiRes).toMatchObject({ ok: true, values: ['ts', 'py'], labels: ['TypeScript', 'Python'] });

      (dom.window as any).__resolved = dom.window.document.getElementById('cb');
      expect(dom.window.eval(locatorReadCheckableExpression())).toMatchObject({ ok: true, checked: false, kind: 'checkbox' });

      (dom.window as any).__resolved = dom.window.document.getElementById('sw');
      expect(dom.window.eval(locatorReadCheckableExpression())).toMatchObject({ ok: true, checked: true, kind: 'switch' });
    } finally {
      dom.window.close();
    }
  });

  it('parses key chords and builds CDP keyDown/keyUp descriptors', () => {
    expect(parseKeyChord('Control+a')).toEqual({ key: 'a', modifiers: ['Ctrl'] });
    expect(parseKeyChord('Meta+Shift+p')).toEqual({ key: 'p', modifiers: ['Meta', 'Shift'] });
    expect(parseKeyChord('Control++')).toEqual({ key: '+', modifiers: ['Ctrl'] });

    const enter = cdpKeyPressEvents('Enter', 0);
    expect(enter.keyDown).toMatchObject({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    expect(enter.keyUp).toMatchObject({ type: 'keyUp', key: 'Enter', code: 'Enter' });

    const ctrlA = cdpKeyPressEvents('a', keyModifierFlags(['Ctrl']));
    expect(ctrlA.keyDown).toMatchObject({ type: 'rawKeyDown', key: 'a', code: 'KeyA', modifiers: 2 });
    expect(ctrlA.keyDown).not.toHaveProperty('text');
  });
});
