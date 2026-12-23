import { describe, expect, it } from 'vitest';
import { boundingRectResolvedJs } from './target-resolver.js';

/**
 * Build a fake element usable by the generated boundingRectResolvedJs. Rects are
 * {left,top,width,height}; getBoundingClientRect derives right/bottom.
 */
function makeEl(opts: {
  tag: string; rect: { left: number; top: number; width: number; height: number };
  cursor?: string; onclick?: boolean; role?: string; attrs?: Record<string, string>;
}) {
  const attrs = opts.attrs ?? {};
  const el: any = {
    nodeType: 1,
    tagName: opts.tag.toUpperCase(),
    _cursor: opts.cursor ?? 'auto',
    onclick: opts.onclick ? () => {} : null,
    parentElement: null,
    children: [] as any[],
    scrollIntoView() {},
    getBoundingClientRect() {
      const r = opts.rect;
      return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height };
    },
    getAttribute(k: string) { return k === 'role' ? (opts.role ?? null) : (attrs[k] ?? null); },
    hasAttribute(k: string) { return k === 'role' ? opts.role != null : k in attrs; },
    contains(other: any) {
      if (other === el) return true;
      for (const c of el.children) { if (c === other || (c.contains && c.contains(other))) return true; }
      return false;
    },
  };
  return el;
}

/** Resolve computed cursor with CSS inheritance, so the fake DOM matches the
 * browser: a child with no own cursor inherits its ancestors' pointer cursor. */
function inheritedCursor(node: any): string {
  let n = node;
  while (n) {
    if (n._cursor && n._cursor !== 'auto') return n._cursor;
    n = n.parentElement;
  }
  return 'auto';
}

/** Run the generated boundingRectResolvedJs against a fake DOM. */
function runRect(resolved: any, elementAt: (x: number, y: number) => any) {
  const fakeWindow: any = { __resolved: resolved, getComputedStyle: (n: any) => ({ cursor: inheritedCursor(n) }) };
  const fakeDoc: any = { elementFromPoint: (x: number, y: number) => elementAt(x, y) };
  const js = boundingRectResolvedJs({ skipScroll: true, forClick: true });
  // js is an IIFE expression `(() => {...})()`; arrow captures window/document
  // params. Wrap in parens so ASI doesn't turn `return\n(` into `return;`.
  return new Function('window', 'document', 'return (' + js + ')')(fakeWindow, fakeDoc);
}

describe('boundingRectResolvedJs runtime behavior', () => {
  it('reports hit=target and no retarget when the centre lands on the element', () => {
    const btn = makeEl({ tag: 'button', rect: { left: 0, top: 0, width: 100, height: 40 } });
    const out = runRect(btn, () => btn);
    expect(out.visible).toBe(true);
    expect(out.hit).toBe('target');
    expect(out.retargeted).toBe(false);
    expect(out.x).toBe(50); expect(out.y).toBe(20);
  });

  it('retargets an <svg> icon to its clickable <div> ancestor (#2071)', () => {
    const div = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 80, height: 80 }, cursor: 'pointer' });
    const svg = makeEl({ tag: 'svg', rect: { left: 20, top: 20, width: 40, height: 40 } });
    svg.parentElement = div; div.children = [svg];
    // elementFromPoint at the div centre returns the svg (topmost paint), which
    // is contained by div → hit=target on the retargeted element.
    const out = runRect(svg, () => svg);
    expect(out.retargeted).toBe(true);
    expect(out.hit).toBe('target');
    // measured rect is the div's (80x80 → centre 40,40), not the svg's
    expect(out.w).toBe(80); expect(out.x).toBe(40); expect(out.y).toBe(40);
  });

  it('retargets to an ancestor that owns an onclick handler even without cursor:pointer (#2071)', () => {
    const div = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 60, height: 60 }, onclick: true });
    const svg = makeEl({ tag: 'svg', rect: { left: 10, top: 10, width: 40, height: 40 } });
    svg.parentElement = div; div.children = [svg];
    const out = runRect(svg, () => svg);
    expect(out.retargeted).toBe(true);
    expect(out.w).toBe(60);
  });

  it('does not retarget when no ancestor is clickable', () => {
    const wrap = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 60, height: 60 } });
    const span = makeEl({ tag: 'span', rect: { left: 10, top: 10, width: 40, height: 40 } });
    span.parentElement = wrap; wrap.children = [span];
    const out = runRect(span, () => span);
    expect(out.retargeted).toBe(false);
    expect(out.w).toBe(40);
  });

  it('treats an ancestor hit as trustworthy (open shadow-DOM host / own wrapper) and keeps the centre', () => {
    // elementFromPoint returns a light-DOM ancestor (e.g. the shadow host) that
    // contains the target — CDP pierces to the target, so this must NOT fall back.
    const host = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 120, height: 60 } });
    const btn = makeEl({ tag: 'button', rect: { left: 10, top: 10, width: 100, height: 40 } });
    btn.parentElement = host; host.children = [btn];
    const out = runRect(btn, () => host); // topmost at every point is the host (ancestor)
    expect(out.hit).toBe('ancestor');
    expect(out.retargeted).toBe(false);
    // centre kept — no wasted probing when the hit is already trustworthy
    expect(out.x).toBe(60); expect(out.y).toBe(30);
  });

  it('hover/dblClick mode (forClick omitted) returns the plain element centre with no hit-test', () => {
    const div = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 80, height: 80 }, cursor: 'pointer' });
    const svg = makeEl({ tag: 'svg', rect: { left: 20, top: 20, width: 40, height: 40 } });
    svg.parentElement = div; div.children = [svg];
    const js = boundingRectResolvedJs({ skipScroll: true }); // no forClick
    const out = new Function('window', 'document', 'return (' + js + ')')(
      { __resolved: svg, getComputedStyle: () => ({ cursor: 'pointer' }) },
      { elementFromPoint: () => div },
    );
    // no retarget, no hit field — svg's own centre (40,40), unchanged behavior
    expect(out.hit).toBeUndefined();
    expect(out.retargeted).toBeUndefined();
    expect(out.x).toBe(40); expect(out.y).toBe(40); expect(out.w).toBe(40);
  });

  it('reports hit=other when an overlay covers the element and no probe point lands (#2076)', () => {
    const btn = makeEl({ tag: 'button', rect: { left: 0, top: 0, width: 100, height: 40 } });
    const overlay = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 1000, height: 1000 } });
    const out = runRect(btn, () => overlay); // every point hits the overlay
    expect(out.hit).toBe('other');
    expect(out.retargeted).toBe(false);
  });

  it('recovers a hitting point by probing when the centre is occluded but a corner is clear (#2076)', () => {
    const btn = makeEl({ tag: 'button', rect: { left: 0, top: 0, width: 100, height: 40 } });
    const overlay = makeEl({ tag: 'div', rect: { left: 40, top: 15, width: 20, height: 10 } });
    // Centre (50,20) is covered by the overlay; the top-left inset (3,3) is clear.
    const out = runRect(btn, (x, y) => (x === 50 && y === 20 ? overlay : btn));
    expect(out.hit).toBe('target');
    // the returned point moved off the occluded centre (50,20)
    expect(out.x === 50 && out.y === 20).toBe(false);
  });

  it('keeps the retargeted aim point inside the resolved chip, not the cursor:pointer container centre (#2674)', () => {
    // XHS filter panel: .tag-container (cursor:pointer) spans two chip rows; the
    // resolved chip sits in the top row, so the container's centre is the gap
    // between rows. The old code clicked that gap — elementFromPoint answered
    // with the container, the hit-test passed, and nothing activated.
    const container = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 200, height: 100 }, cursor: 'pointer' });
    const chip = makeEl({ tag: 'div', rect: { left: 144, top: 0, width: 96, height: 40 }, cursor: 'pointer' });
    chip.parentElement = container; container.children = [chip];
    // topmost element at a point: the chip inside its rect, otherwise the container
    const at = (x: number, y: number) =>
      (x >= 144 && x < 240 && y >= 0 && y < 40) ? chip : container;
    const out = runRect(chip, at);
    expect(out.retargeted).toBe(true);
    expect(out.hit).toBe('target');
    // the point must be the chip's centre (192,20), never the container gap (100,50)
    expect(out.x).toBe(192); expect(out.y).toBe(20);
  });

  it('bounds the occlusion probes to the resolved element when retargeted, so a fallback never lands on a sibling (#2674)', () => {
    const container = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 200, height: 100 }, cursor: 'pointer' });
    const chip = makeEl({ tag: 'div', rect: { left: 144, top: 0, width: 96, height: 40 }, cursor: 'pointer' });
    chip.parentElement = container; container.children = [chip];
    // a tooltip covers the chip's centre (and only part of the container)
    const tooltip = makeEl({ tag: 'div', rect: { left: 180, top: 10, width: 30, height: 20 } });
    const at = (x: number, y: number) => {
      if (x >= 180 && x < 210 && y >= 10 && y < 30) return tooltip;
      return (x >= 144 && x < 240 && y >= 0 && y < 40) ? chip : container;
    };
    const out = runRect(chip, at);
    expect(out.hit).toBe('target');
    // recovered probe stays inside the chip's own rect
    expect(out.x).toBeGreaterThanOrEqual(144); expect(out.x).toBeLessThan(240);
    expect(out.y).toBeGreaterThanOrEqual(0); expect(out.y).toBeLessThan(40);
  });

  it('does not trust a sibling overlay inside the clickable ancestor', () => {
    const container = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 200, height: 100 }, onclick: true });
    const chip = makeEl({ tag: 'div', rect: { left: 10, top: 10, width: 40, height: 20 } });
    const overlay = makeEl({ tag: 'div', rect: { left: 10, top: 10, width: 40, height: 20 } });
    chip.parentElement = container; overlay.parentElement = container;
    container.children = [chip, overlay];
    expect(runRect(chip, () => overlay).hit).toBe('other');
    const recovered = runRect(chip, (x, y) => x === 30 && y === 20 ? overlay : chip);
    expect(recovered.hit).toBe('target');
    expect([recovered.x, recovered.y]).not.toEqual([30, 20]);
  });

  it('keeps all probes within a tiny resolved box', () => {
    const chip = makeEl({ tag: 'button', rect: { left: 10, top: 10, width: 2, height: 2 } });
    const overlay = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 100, height: 100 } });
    const points: number[][] = [];
    runRect(chip, (x, y) => { points.push([x, y]); return overlay; });
    for (const [x, y] of points) {
      expect(x).toBeGreaterThanOrEqual(10); expect(x).toBeLessThan(12);
      expect(y).toBeGreaterThanOrEqual(10); expect(y).toBeLessThan(12);
    }
  });

  it('keeps the ancestor centre when the resolved element has no measurable box', () => {
    // a zero-rect icon inside a big clickable card cannot be hit-tested, so the
    // old aim (the ancestor's centre) is the only usable point.
    const card = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 200, height: 100 }, onclick: true });
    const icon = makeEl({ tag: 'svg', rect: { left: 30, top: 30, width: 0, height: 0 } });
    icon.parentElement = card; card.children = [icon];
    const out = runRect(icon, () => card);
    expect(out.retargeted).toBe(true);
    expect(out.hit).toBe('target');
    expect(out.x).toBe(100); expect(out.y).toBe(50);
  });
});

it.each(['disabled', 'aria-disabled="true"', 'inert'])('checks %s before native and DOM activations', async attr => {
  const { JSDOM } = await import('jsdom');
  const { clickResolvedJs } = await import('./target-resolver.js');
  const dom = new JSDOM(`<button ${attr}>Save</button>`, { runScripts: 'outside-only' });
  const button = dom.window.document.querySelector('button')!;
  Object.assign(dom.window, { __resolved: button });
  try {
    for (const js of [boundingRectResolvedJs({ skipScroll: true, forClick: true }), clickResolvedJs({ skipScroll: true })]) {
      expect(() => dom.window.eval(js)).toThrow(/disabled/);
    }
  } finally {
    dom.window.close();
  }
});

describe('Shadow DOM deepElementFromPoint, iframe offsets, normalized refs, editable inputs, and TargetError', () => {
  it('descends open shadowRoot.elementFromPoint(x, y) to pass hit-testing and detect shadow overlays', () => {
    const host = makeEl({ tag: 'x-host', rect: { left: 0, top: 0, width: 200, height: 100 } });
    const shadowBtn = makeEl({ tag: 'button', rect: { left: 20, top: 20, width: 80, height: 40 } });
    const shadowOverlay = makeEl({ tag: 'div', rect: { left: 0, top: 0, width: 200, height: 100 } });
    const shadowRootObj: any = {
      host,
      elementFromPoint: () => shadowBtn,
    };
    host.shadowRoot = shadowRootObj;
    shadowBtn.getRootNode = () => shadowRootObj;
    shadowOverlay.getRootNode = () => shadowRootObj;

    // Unoccluded shadow button passes hit-testing directly as 'target'
    const hitOut = runRect(shadowBtn, () => host);
    expect(hitOut.hit).toBe('target');
    expect(hitOut.x).toBe(60);
    expect(hitOut.y).toBe(40);

    // Shadow overlay covering shadowBtn inside the same shadowRoot is caught as 'other' (never false 'ancestor'!)
    shadowRootObj.elementFromPoint = () => shadowOverlay;
    const occludedOut = runRect(shadowBtn, () => host);
    expect(occludedOut.hit).toBe('other');
  });

  it('adds cumulative same-origin iframe client offsets (frameRect.left + clientLeft, frameRect.top + clientTop)', () => {
    const outerFrame: any = {
      clientLeft: 2,
      clientTop: 3,
      getBoundingClientRect: () => ({ left: 100, top: 200, width: 400, height: 300, right: 500, bottom: 500 }),
    };
    const innerFrame: any = {
      clientLeft: 1,
      clientTop: 4,
      getBoundingClientRect: () => ({ left: 30, top: 40, width: 200, height: 150, right: 230, bottom: 190 }),
    };
    const btn = makeEl({ tag: 'button', rect: { left: 10, top: 20, width: 60, height: 30 } });
    const innerDoc: any = { elementFromPoint: () => btn };
    btn.ownerDocument = innerDoc;

    const fakeWindow: any = {
      __resolved: btn,
      __resolved_frames: [outerFrame, innerFrame],
      getComputedStyle: () => ({ cursor: 'auto' }),
    };
    const fakeTopDoc: any = { elementFromPoint: () => outerFrame };
    outerFrame.contains = (n: any) => n === outerFrame;

    const clickOut = new Function('window', 'document', 'return (' + boundingRectResolvedJs({ skipScroll: true, forClick: true }) + ')')(
      fakeWindow,
      fakeTopDoc,
    );
    // Local center = (40, 35); cumulative offset = (100+2 + 30+1, 200+3 + 40+4) = (133, 247) -> top (173, 282)
    expect(clickOut.hit).toBe('target');
    expect(clickOut.x).toBe(173);
    expect(clickOut.y).toBe(282);

    const hoverOut = new Function('window', 'document', 'return (' + boundingRectResolvedJs({ skipScroll: true }) + ')')(
      fakeWindow,
      fakeTopDoc,
    );
    expect(hoverOut.x).toBe(173);
    expect(hoverOut.y).toBe(282);
  });

  it('resolves all normalized ref notations and Playwright selector strings in resolveTargetJs', async () => {
    const { JSDOM } = await import('jsdom');
    const { resolveTargetJs } = await import('./target-resolver.js');
    const { buildFindJs } = await import('./find.js');

    const dom = new JSDOM(`
      <dialog open>
        <button id="cancel">Cancel</button>
        <button id="save">Save</button>
      </dialog>
    `, { runScripts: 'outside-only' });
    try {
      dom.window.eval(buildFindJs('button'));
      const saveBtn = dom.window.document.getElementById('save')!;

      for (const token of [
        '2', '[2]', '@2', '[@2]', 'e2', '@e2', '[e2]', 'ax2',
        'ref=2', 'ref=e2', '[ref=2]', '[ref=e2]', '[ref=ax2]',
        'aria-ref=2', 'aria-ref=e2',
      ]) {
        expect(dom.window.eval(resolveTargetJs(token)), token).toMatchObject({ ok: true, match_level: 'exact' });
        expect((dom.window as any).__resolved).toBe(saveBtn);
      }

      for (const pw of [
        'role=button[name="Save"i]',
        'role=button[name=/^save$/i][exact]',
        'text="Save"',
        'dialog >> role=button[name="Save"]',
        'dialog >> button >> nth=-1',
      ]) {
        expect(dom.window.eval(resolveTargetJs(pw)), pw).toMatchObject({ ok: true, match_level: 'exact' });
        expect((dom.window as any).__resolved).toBe(saveBtn);
      }
    } finally {
      dom.window.close();
    }
  });

  it('clears existing text on empty-string fill("") and supports number/date/time/datetime-local/month/week inputs', async () => {
    const { JSDOM } = await import('jsdom');
    const {
      prepareNativeTypeResolvedJs,
      resolveTargetJs,
      typeResolvedJs,
      verifyFilledResolvedJs,
    } = await import('./target-resolver.js');

    const dom = new JSDOM(`
      <input id="q" type="text" value="stale query" />
      <textarea id="notes">old notes</textarea>
      <div id="ce" contenteditable="true">old rich text</div>
      <input id="num" type="number" value="42" />
      <input id="dt" type="date" value="2026-01-01" />
      <input id="tm" type="time" value="09:30" />
      <input id="dtl" type="datetime-local" value="2026-01-01T09:30" />
      <input id="mo" type="month" value="2026-01" />
      <input id="wk" type="week" value="2026-W01" />
    `, { runScripts: 'outside-only' });

    try {
      // Simulate native CDP `fill(ref, '')` where CDP Input.insertText('') is a no-op
      for (const sel of ['#q', '#notes', '#ce', '#num', '#dt']) {
        expect(dom.window.eval(resolveTargetJs(sel))).toMatchObject({ ok: true });
        expect(dom.window.eval(prepareNativeTypeResolvedJs())).toMatchObject({ ok: true });
        // Input.insertText('') does nothing in Chromium; value must already be cleared & verified!
        expect(dom.window.eval(verifyFilledResolvedJs(''))).toMatchObject({
          ok: true,
          actual: '',
          expected: '',
          length: 0,
        });
      }

      // Expanded date/number types accept prepare + fill + verify
      const samples: Array<[string, string]> = [
        ['#num', '128'],
        ['#dt', '2026-12-21'],
        ['#tm', '14:45'],
        ['#dtl', '2026-12-21T14:45'],
        ['#mo', '2026-12'],
        ['#wk', '2026-W51'],
      ];
      for (const [sel, val] of samples) {
        expect(dom.window.eval(resolveTargetJs(sel))).toMatchObject({ ok: true });
        expect(dom.window.eval(prepareNativeTypeResolvedJs()), sel).toMatchObject({ ok: true, mode: 'input' });
        expect(dom.window.eval(typeResolvedJs(val))).toBe('typed');
        expect(dom.window.eval(verifyFilledResolvedJs(val))).toMatchObject({
          ok: true,
          actual: val,
          expected: val,
          mode: 'input',
        });
      }

      // End-to-end BasePage.fillText integration with Chromium-like Input.insertText
      const { BasePage } = await import('./base-page.js');
      class JsdomPage extends BasePage {
        async goto(): Promise<void> {}
        async evaluate<T = unknown>(js: any, ...args: unknown[]): Promise<T> {
          if (typeof js === 'function') return js(...args);
          return dom.window.eval(js) as T;
        }
        async getCookies(): Promise<[]> { return []; }
        async screenshot(): Promise<string> { return ''; }
        async tabs(): Promise<unknown[]> { return []; }
        async selectTab(): Promise<void> {}
        async nativeType(text: string): Promise<void> {
          // Chromium Input.insertText('') is a strict no-op; non-empty inserts into text inputs
          if (!text) return;
          const active = dom.window.document.activeElement as HTMLInputElement | null;
          if (active && active.tagName === 'INPUT' && ['text', 'number'].includes(active.type)) {
            active.value += text;
          }
        }
      }
      const page = new JsdomPage();
      (dom.window.document.getElementById('q') as HTMLInputElement).value = 'must be cleared';
      await expect(page.fillText('#q', '')).resolves.toMatchObject({
        filled: true,
        verified: true,
        expected: '',
        actual: '',
        length: 0,
      });
      await expect(page.fillText('#num', '256')).resolves.toMatchObject({
        filled: true,
        verified: true,
        actual: '256',
      });
      await expect(page.fillText('#dt', '2026-11-30')).resolves.toMatchObject({
        filled: true,
        verified: true,
        actual: '2026-11-30',
      });

      // Readonly, disabled fieldset, inert, and aria-readonly targets fail closed with not_editable
      dom.window.document.body.insertAdjacentHTML('beforeend', `
        <input id="ro-in" type="text" readonly value="locked" />
        <fieldset disabled><input id="fs-in" type="text" value="locked-fs" /></fieldset>
        <div id="ro-ce" contenteditable="true" aria-readonly="true">locked-ce</div>
      `);
      await expect(page.fillText('#ro-in', 'hack')).rejects.toMatchObject({ code: 'not_editable' });
      expect((dom.window.document.getElementById('ro-in') as HTMLInputElement).value).toBe('locked');
      await expect(page.fillText('#fs-in', 'hack')).rejects.toMatchObject({ code: 'not_editable' });
      await expect(page.fillText('#ro-ce', 'hack')).rejects.toMatchObject({ code: 'not_editable' });
    } finally {
      dom.window.close();
    }
  });

  it('makes TargetError extend CliError so toEnvelope preserves code, message, and hint', async () => {
    const { CliError, toEnvelope } = await import('../errors.js');
    const { TargetError } = await import('./target-errors.js');

    const err = new TargetError({
      code: 'semantic_ambiguous',
      message: 'Matched 2 buttons',
      hint: 'Pass --exact or --nth 0',
      candidates: ['[ref=1] button "Save"', '[ref=2] button "Save draft"'],
      matches_n: 2,
    });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CliError);
    expect(err).toBeInstanceOf(TargetError);
    expect(err.name).toBe('TargetError');
    expect(err.code).toBe('semantic_ambiguous');
    expect(err.hint).toBe('Pass --exact or --nth 0');
    expect(toEnvelope(err)).toEqual({
      ok: false,
      error: {
        code: 'semantic_ambiguous',
        message: 'Matched 2 buttons',
        help: 'Pass --exact or --nth 0',
        exitCode: 1,
      },
    });
  });
});
