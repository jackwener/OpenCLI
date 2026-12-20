import { afterEach, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { getTextResolvedJs, resolveTargetJs, scrollResolvedJs } from './target-resolver.js';
import { buildFindJs, buildSemanticFindJs, buildSemanticLocatorWaitJs, isFindError, type FindError, type FindResult } from './find.js';

describe('isFindError', () => {
  it('narrows { error: ... } as FindError', () => {
    const payload: unknown = { error: { code: 'invalid_selector', message: 'x' } };
    expect(isFindError(payload)).toBe(true);
    if (isFindError(payload)) {
      const err: FindError = payload;
      expect(err.error.code).toBe('invalid_selector');
    }
  });

  it('rejects successful envelopes', () => {
    expect(isFindError({ matches_n: 0, entries: [] })).toBe(false);
    expect(isFindError(null)).toBe(false);
    expect(isFindError(undefined)).toBe(false);
    expect(isFindError('string')).toBe(false);
  });
});

describe('buildSemanticFindJs', () => {
  function runSemanticFind(html: string, opts: Parameters<typeof buildSemanticFindJs>[0]) {
    const dom = page(html);
    return {
      dom,
      result: dom.window.eval(buildSemanticFindJs(opts)),
    };
  }

  it('executes semantic role/name/testid matching and allocates a clickable ref', () => {
    const { dom, result } = runSemanticFind(
      '<button aria-label="Save expense" data-testid="save-button">Ignored copy</button>',
      { role: 'button', name: 'Save', testid: 'save' },
    );
    expect(result).toMatchObject({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 1, tag: 'button', role: 'button', attrs: { 'aria-label': 'Save expense', 'data-testid': 'save-button' } },
      ],
    });
    const button = dom.window.document.querySelector('button')!;
    expect(dom.window.eval(resolveTargetJs('1'))).toMatchObject({ ok: true });
    expect(dom.window.__resolved).toBe(button);
    expect((dom.window as any).__opencli_ref_identity['1']).toMatchObject({ tag: 'button', ariaLabel: 'Save expense' });
  });

  it('matches associated labels and placeholders with strict W3C ACCNAME precedence', () => {
    const { result } = runSemanticFind(
      '<label for="category">Category</label><input id="category" placeholder="Expense category" value="Travel" />',
      { role: 'textbox', label: 'Category', placeholder: 'Expense category', name: 'Category', exact: true },
    );
    expect(result).toMatchObject({
      matches_n: 1,
      entries: [
        { nth: 0, ref: 1, tag: 'input', role: 'textbox' },
      ],
    });

    // When no <label> or aria-label is present, placeholder serves as accessible name
    const { result: placeholderFallback } = runSemanticFind(
      '<input id="search" placeholder="Expense category" value="Travel" />',
      { role: 'textbox', name: 'Expense category', exact: true },
    );
    expect(placeholderFallback).toMatchObject({
      matches_n: 1,
      entries: [{ nth: 0, ref: 1, tag: 'input', role: 'textbox' }],
    });
  });

  it('pierces open Shadow DOM and supports visible-first disambiguation + rich ambiguity hints', async () => {
    const dom = new JSDOM(
      '<button style="display:none">Save</button><x-host id="host"></x-host>',
      { runScripts: 'outside-only', pretendToBeVisual: true },
    );
    pages.push(dom);
    const host = dom.window.document.getElementById('host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<button id="s-save">Save</button><button id="s-draft">Save draft</button>';

    Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
      value(this: HTMLElement) {
        if (this.style?.display === 'none') {
          return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0, toJSON() { return this; } };
        }
        return { x: 10, y: 20, width: 80, height: 20, top: 20, left: 10, bottom: 40, right: 90, toJSON() { return this; } };
      },
    });

    // CSS find pierces open shadowRoot
    const cssFind = dom.window.eval(buildFindJs('#s-save')) as FindResult;
    expect(cssFind.matches_n).toBe(1);

    // Substring "Save" sees 2 visible shadow buttons (ignoring the hidden light-DOM duplicate)
    // and reports colliding candidates + --exact / --nth hint
    const ambig = await (dom.window as any).eval(
      buildSemanticLocatorWaitJs({ role: 'button', name: 'Save', timeoutMs: 300 }),
    );
    expect(isFindError(ambig)).toBe(true);
    expect(ambig.error.code).toBe('semantic_ambiguous');
    expect(ambig.matches_n).toBe(2);
    expect(ambig.error.hint).toContain('button "Save"');
    expect(ambig.error.hint).toContain('button "Save draft"');
    expect(ambig.error.hint).toContain('--exact');
    expect(ambig.error.hint).toContain('--nth');

    // With exact: true, hidden light-DOM duplicate is filtered out and #s-save resolves uniquely
    const exactWait = await (dom.window as any).eval(
      buildSemanticLocatorWaitJs({ role: 'button', name: 'Save', exact: true, timeoutMs: 300 }),
    );
    expect(exactWait).toMatchObject({ matches_n: 1, rect: { x: 50, y: 30 } });
  });

  it('locator wait returns a center rect for an already-visible unique match', async () => {
    const js = buildSemanticLocatorWaitJs({ role: 'button', name: 'Save', timeoutMs: 400 });
    const dom = new JSDOM('<button aria-label="Save now">Save</button>', { runScripts: 'outside-only', pretendToBeVisual: true });
    pages.push(dom);
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getBoundingClientRect', {
      value() { return { x: 10, y: 20, width: 80, height: 20, top: 20, left: 10, bottom: 40, right: 90, toJSON() { return this; } }; },
    });
    const result = await (dom.window as unknown as { eval: (code: string) => Promise<unknown> }).eval(js) as {
      matches_n: number;
      rect: { x: number; y: number };
      ref: number;
    };
    expect(result.matches_n).toBe(1);
    expect(result.rect).toMatchObject({ x: 50, y: 30 });
    expect(result.ref).toBe(1);
  });

  it('locator wait times out when nothing matches', async () => {
    const js = buildSemanticLocatorWaitJs({ role: 'button', name: 'Missing', timeoutMs: 250 });
    const dom = new JSDOM('<p>empty</p>', { runScripts: 'outside-only', pretendToBeVisual: true });
    pages.push(dom);
    const result = await (dom.window as unknown as { eval: (code: string) => Promise<unknown> }).eval(js);
    expect(isFindError(result)).toBe(true);
    expect((result as FindError).error.code).toBe('locator_timeout');
  });
});

// Exercise the generated find → resolve contract rather than private helper names.
function page(html: string) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  pages.push(dom);
  return dom;
}
const pages: JSDOM[] = [];
afterEach(() => { for (const dom of pages.splice(0)) dom.window.close(); });

describe('rendered browser text', () => {
  it('keeps script data and hidden descendants out of text and interaction previews', () => {
    const dom = page('<button>Read<script type="application/json">SCRIPT_MARKER</script><span hidden>HIDDEN_MARKER</span></button><button>More</button>');
    const run = (js: string) => dom.window.eval(js);
    const first = dom.window.document.querySelector('button')!;
    Object.defineProperty(first, 'innerText', { value: '  Read  ' });
    expect(run(resolveTargetJs('button', { nth: 0 }))).toMatchObject({ ok: true });
    expect(run(getTextResolvedJs())).toBe('Read');
    expect(run(getTextResolvedJs({ raw: true }))).toBe('ReadSCRIPT_MARKERHIDDEN_MARKER');
    expect(run(scrollResolvedJs({ skipScroll: true }))).toMatchObject({ text: 'Read' });
    expect((run(buildFindJs('button')) as FindResult).entries[0].text).toBe('Read');
    expect((run(buildSemanticFindJs({ role: 'button' })) as FindResult).entries[0].text).toBe('Read');
    expect(JSON.stringify(run(resolveTargetJs('button')))).not.toContain('MARKER');
    first.textContent = 'Different';
    const stale = run(resolveTargetJs('1'));
    expect(stale).toMatchObject({ code: 'stale_ref' });
    expect(JSON.stringify(stale)).not.toContain('MARKER');
  });

  it('keeps password and hidden field values out of both find previews', () => {
    const dom = page('<input type="PASSWORD" data-testid="field" value="PASSWORD_MARKER">'
      + '<input type="hidden" data-testid="field" value="HIDDEN_MARKER">');
    for (const js of [buildFindJs('input'), buildSemanticFindJs({ testid: 'field' })]) {
      const result = dom.window.eval(js) as FindResult;
      expect(result.entries).toHaveLength(2);
      expect(JSON.stringify(result)).not.toContain('_MARKER');
    }
  });

  it('checks ancestor visibility when native visibility checks are unavailable', () => {
    const dom = page('<div style="display:none"><button>HIDDEN_MARKER</button></div>'
      + '<svg><text>Graph</text><text style="visibility:hidden">SVG_MARKER</text></svg>');
    for (const selector of ['button', 'svg']) {
      const result = dom.window.eval(buildFindJs(selector)) as FindResult;
      expect(result.entries[0].text).toBe(selector === 'svg' ? 'Graph' : '');
    }
  });

  it('does not fall back to unrendered text on direct targets, empty innerText or SVG', () => {
    const dom = page('<script type="application/json">SCRIPT_MARKER</script><div hidden>HIDDEN_MARKER</div>'
      + '<main>EMPTY_MARKER</main><svg><text>Chart</text><script>SVG_MARKER</script></svg>');
    const run = (js: string) => dom.window.eval(js);
    const doc = dom.window.document;
    Object.defineProperty(doc.querySelector('main')!, 'innerText', { value: '' });
    Object.defineProperty(doc.querySelector('div')!, 'innerText', { value: 'HIDDEN_MARKER' });
    for (const target of ['head script', 'div', 'main', 'svg']) {
      expect(run(resolveTargetJs(target))).toMatchObject({ ok: true });
      expect(run(getTextResolvedJs())).toBe(target === 'svg' ? 'Chart' : '');
    }
  });
});

describe('shared reference identity', () => {
  it.each([
    ['CSS', buildFindJs('button')],
    ['semantic', buildSemanticFindJs({ role: 'button' })],
  ])('%s find gives copied and stale elements distinct actionable refs', (_name, script) => {
    const { window } = page('<button id="save">Save</button><button id="cancel">Cancel</button>');
    window.eval(script);
    const [save, cancel] = window.document.querySelectorAll('button');
    const copy = save.cloneNode(true) as HTMLElement;
    copy.id = 'copy';
    window.document.body.prepend(copy);
    cancel.id = 'confirm';
    const result = window.eval(script) as FindResult;
    const refs = result.entries.map(entry => String(entry.ref));
    expect(new Set(refs).size).toBe(3);
    expect(refs).not.toContain('2');
    for (const [i, node] of [copy, save, cancel].entries()) {
      expect(window.eval(resolveTargetJs(refs[i]))).toMatchObject({ ok: true });
      expect(window.__resolved).toBe(node);
    }
  });

  it.each(['data-opencli-ref', 'data-ref'])('rejects duplicate %s before resolving a target', attr => {
    const { window } = page(`<button ${attr}="1">Delete</button><button ${attr}="1">Delete</button>`);
    window.eval(resolveTargetJs('button', { nth: 1 }));
    expect(window.eval(resolveTargetJs('1'))).toMatchObject({ ok: false, code: 'stale_ref' });
    expect(window.__resolved).toBeFalsy();
  });

  it('reserves legacy annotation numbers when allocating new refs', () => {
    const { window } = page('<button data-ref="1">Existing</button><button id="other">New</button>');
    const result = window.eval(buildFindJs('#other')) as FindResult;
    expect(result.entries[0].ref).not.toBe(1);
    expect(window.eval(resolveTargetJs('1'))).toMatchObject({ ok: true });
    expect(window.__resolved).toBe(window.document.querySelector('[data-ref]'));
  });

  it('refuses ambiguous recovery even for a duplicated DOM id', () => {
    const { window } = page('<button id="save">Save</button>');
    window.eval(buildFindJs('button'));
    window.document.body.innerHTML = '<button id="save">A</button><button id="save">B</button>';
    expect(window.eval(resolveTargetJs('1'))).toMatchObject({ ok: false });
  });

  it('uses rendered visibility for CSS and semantic matches under a hidden ancestor', () => {
    const { window } = page('<div style="opacity:0"><button>Button</button></div>');
    const button = window.document.querySelector('button')!;
    button.getBoundingClientRect = () => new window.DOMRect(10, 10, 100, 30);
    for (const script of [buildFindJs('button'), buildSemanticFindJs({ role: 'button' })]) {
      expect((window.eval(script) as FindResult).entries[0].visible).toBe(false);
    }
  });
});

describe('CSS find and target resolution', () => {
  it('limits results, truncates text, filters attributes and allocates noncolliding refs', () => {
    const dom = page('<button data-opencli-ref="7">Old</button><button class="btn" id="save" style="color:red" onclick="x()">Save now</button><button class="btn">Cancel</button>');
    const result = dom.window.eval(buildFindJs('.btn', { limit: 1, textMax: 4 })) as FindResult;
    expect(result).toMatchObject({ matches_n: 2, entries: [{ ref: 8, nth: 0, tag: 'button', text: 'Save' }] });
    expect(result.entries[0].attrs).toEqual({ id: 'save', class: 'btn' });
    expect(dom.window.eval(resolveTargetJs('8'))).toMatchObject({ ok: true, match_level: 'exact' });
  });

  it.each([
    ['???', {}, 'invalid_selector'], ['.missing', {}, 'selector_not_found'],
    ['button', {}, 'selector_ambiguous'], ['button', { nth: 5 }, 'selector_nth_out_of_range'],
    ['"; window.injected = true; "', {}, 'invalid_selector'],
  ])('returns typed errors for %s (%j)', (selector, options, code) => {
    const dom = page('<button>A</button><button>B</button>');
    expect(dom.window.eval(resolveTargetJs(selector, options))).toMatchObject({ ok: false, code });
    expect((dom.window as any).injected).toBeUndefined();
  });

  it('supports nth, firstOnMulti and selectors outside the old prefix shortlist', () => {
    const dom = page('<button>A</button><button>B</button>');
    for (const [selector, options] of [['button', { nth: 1 }], ['button', { firstOnMulti: true }], [':root', {}]] as const) {
      expect(dom.window.eval(resolveTargetJs(selector, options))).toMatchObject({ ok: true, match_level: 'exact' });
    }
    expect(dom.window.eval(buildFindJs('???'))).toMatchObject({ error: { code: 'invalid_selector' } });
    expect(dom.window.eval(buildFindJs('.missing'))).toMatchObject({ error: { code: 'selector_not_found' } });
  });

  it('keeps strong identities stable and reidentifies a replaced node', () => {
    const dom = page('<button id="save">Save</button>');
    dom.window.eval(buildFindJs('button'));
    dom.window.document.querySelector('button')!.textContent = 'Enregistrer';
    expect(dom.window.eval(resolveTargetJs('1'))).toMatchObject({ ok: true, match_level: 'stable' });
    dom.window.document.body.innerHTML = '<button id="save">Save again</button>';
    expect(dom.window.eval(resolveTargetJs('1'))).toMatchObject({ ok: true, match_level: 'reidentified' });
    expect(dom.window.document.querySelector('[data-opencli-ref]')).toBeNull();
    expect(dom.window.eval(resolveTargetJs('1'))).toMatchObject({ ok: true, match_level: 'exact' });
  });

  it('rejects stale weak identities and ambiguous replacement candidates', () => {
    const dom = page('<button>Save</button><button aria-label="Delete">Delete</button>');
    dom.window.eval(buildFindJs('button'));
    dom.window.document.querySelector('button')!.textContent = 'Unrelated action';
    expect(dom.window.eval(resolveTargetJs('1'))).toMatchObject({ ok: false, code: 'stale_ref' });
    dom.window.document.body.innerHTML = '<button aria-label="Delete">Delete</button><button aria-label="Delete">Delete</button>';
    expect(dom.window.eval(resolveTargetJs('2'))).toMatchObject({ ok: false });
  });

  it('attaches compound control data and safely matches quoted criteria', () => {
    const dom = page('<input type="date" value="2026-10-16"><button aria-label="Save &quot;now&quot;">Save</button>');
    expect((dom.window.eval(buildFindJs('input')) as FindResult).entries[0].compound).toMatchObject({ control: 'date', current: '2026-10-16' });
    expect(dom.window.eval(buildSemanticFindJs({ name: 'Save "now"' }))).toMatchObject({ matches_n: 1 });
  });
});
