/**
 * Tests for dom-snapshot.ts: DOM snapshot engine.
 *
 * Since the engine generates JavaScript strings for in-page evaluation,
 * these tests validate:
 * 1. The generated code is syntactically valid JS
 * 2. Options are correctly embedded
 * 3. The output structure matches expected format
 * 4. All features are present (Shadow DOM, iframe, table, diff, etc.)
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { generateSnapshotJs, scrollToRefJs, getFormStateJs } from './dom-snapshot.js';

import { buildFindJs, buildSemanticLocatorWaitJs } from './find.js';
import { resolveTargetJs } from './target-resolver.js';
import { installVisualRefOverlayJs, removeVisualRefOverlayJs } from './visual-refs.js';

describe('generateSnapshotJs', () => {

  it('clamps maxDepth between 1 and 200', () => {
    expect(generateSnapshotJs({ maxDepth: -5 })).toContain('MAX_DEPTH = 1');
    expect(generateSnapshotJs({ maxDepth: 999 })).toContain('MAX_DEPTH = 200');
    expect(generateSnapshotJs({ maxDepth: 75 })).toContain('MAX_DEPTH = 75');
  });

});

const pages: JSDOM[] = [];
afterEach(() => { for (const dom of pages.splice(0)) dom.window.close(); });
function page(html: string) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  pages.push(dom);
  return dom;
}

describe('scroll and form scripts', () => {
  it('shares live refs across snapshot, find, wait, form, scroll and overlay without annotating the page', async () => {
    const { window } = page('<input aria-label="Title"><button>Save</button><div data-opencli-ref="9"></div>');
    const doc = window.document;
    window.Element.prototype.getBoundingClientRect = () => new window.DOMRect(10, 10, 100, 30);
    window.Element.prototype.scrollIntoView = vi.fn();
    const changes: MutationRecord[] = [];
    const observer = new window.MutationObserver(records => changes.push(...records));
    observer.observe(doc, { subtree: true, attributes: true });
    const snapshot = window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    expect(snapshot).toContain('interactive: 2');
    expect(window.eval(getFormStateJs())).toMatchObject({ orphanFields: expect.arrayContaining([expect.objectContaining({ ref: '1' })]) });
    expect(window.eval(buildFindJs('input'))).toMatchObject({ entries: [{ ref: 1 }] });
    const wait = await window.eval(buildSemanticLocatorWaitJs({ name: 'Save', role: 'button' }));
    expect(wait).toMatchObject({ ref: 2, rect: { x: 60, y: 25 } });
    expect(window.eval(scrollToRefJs('2'))).toMatchObject({ scrolled: true, tag: 'button' });
    expect(window.eval(installVisualRefOverlayJs({ maxRefs: 2 }))).toEqual({ annotated: 2, truncated: false });
    window.eval(removeVisualRefOverlayJs());
    expect(doc.querySelector('[data-opencli-ref="9"]')).toBeTruthy();
    expect(doc.querySelectorAll('[data-opencli-ref]')).toHaveLength(1);
    expect([...changes, ...observer.takeRecords()]).toHaveLength(0);
    observer.disconnect();
  });

  it('never lets an unrelated legacy annotation claim a detached live ref', () => {
    const { window } = page('<button>Save</button>');
    window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    window.document.body.innerHTML = '<button data-opencli-ref="1">Save</button>';
    expect(window.eval(resolveTargetJs('1'))).toMatchObject({ ok: false, code: 'stale_ref' });
    expect(window.__resolved).toBeFalsy();
  });

  it('supports explicit legacy DOM annotations', () => {
    const { window } = page('<input>');
    window.eval(generateSnapshotJs({ annotateRefs: true, paintOrderCheck: false }));
    expect(window.document.querySelector('input')!.getAttribute('data-opencli-ref')).toBe('1');
  });

  it.each(['data-opencli-ref', 'data-ref'])('scrolls the selected %s element and reports missing refs', (attribute) => {
    const dom = page(`<button ${attribute}="7">Target</button>`);
    const scroll = vi.fn();
    dom.window.document.querySelector('button')!.scrollIntoView = scroll;
    expect(dom.window.eval(scrollToRefJs('7'))).toEqual({ scrolled: true, tag: 'button', text: 'Target' });
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    expect(() => dom.window.eval(scrollToRefJs('missing'))).toThrow('Element not found');
  });

  it('never scrolls the first element of a copied ref', () => {
    const { window } = page('<button data-opencli-ref="7">A</button><button data-opencli-ref="7">B</button>');
    const scroll = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = scroll;
    expect(() => window.eval(scrollToRefJs('7'))).toThrow();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('extracts labeled form and orphan fields while masking passwords', () => {
    const dom = page(`<form id="login">
      <label for="user">User</label><input id="user" value="Alice" data-opencli-ref="3" required>
      <input type="password" value="secret"><input type="checkbox" checked aria-label="Remember">
      <input type="hidden" value="private"><select><option selected>Travel</option></select>
    </form><textarea placeholder="Notes">Hello</textarea>`);
    const state = dom.window.eval(getFormStateJs()) as { forms: unknown[]; orphanFields: unknown[] };
    expect(state.forms[0]).toMatchObject({ id: 'login', fields: [
      { label: 'User', value: 'Alice', ref: '3', required: true },
      { type: 'password', value: '••••' }, { label: 'Remember', value: true },
      { tag: 'select', value: 'Travel' },
    ] });
    expect(state.orphanFields).toMatchObject([{ label: 'Notes', value: 'Hello' }]);
    expect(JSON.stringify(state)).not.toMatch(/secret|private/);
  });

  it('masks passwords regardless of source casing and ignores hidden form subtrees', () => {
    const dom = page(`<form><input type="PassWord" value="PASSWORD_MARKER">
      <div style="display:none"><input value="PRIVATE_MARKER"></div></form>`);
    for (const script of [getFormStateJs(), generateSnapshotJs({ paintOrderCheck: false })]) {
      const output = JSON.stringify(dom.window.eval(script));
      expect(output).toContain('••••');
      expect(output).not.toContain('_MARKER');
    }
  });

  it('resolves native labels for IDs containing selector punctuation', () => {
    const dom = page(`<label for='name"1'>Name</label><input id='name"1'>`);
    expect(dom.window.eval(getFormStateJs())).toMatchObject({ orphanFields: [{ label: 'Name' }] });
  });

  it('emits search controls and compound information in a snapshot', () => {
    const dom = page('<label><input type="search" placeholder="Search"></label><input type="date" value="2026-10-16"><script>private_script</script>');
    const snapshot = dom.window.eval(generateSnapshotJs());
    expect(snapshot).toContain('Search');
    expect(snapshot).toContain('compounds (');
    expect(snapshot).toContain('YYYY-MM-DD');
    expect(snapshot).not.toContain('private_script');
    expect(dom.window.eval(getFormStateJs())).toMatchObject({ orphanFields: expect.arrayContaining([expect.objectContaining({ ref: '1' })]) });
  });
});

describe('interactive tables', () => {
  it.each([false, true])('retains actionable controls, names and compound refs (interactiveOnly=%s)', interactiveOnly => {
    const dom = page(`<div><table><tr><th>Actions</th></tr><tr><td>
      <button><span>Details</span></button><input type="date">
      <select aria-label="Team"><option>Sales</option></select>
      <textarea aria-label="Comment"></textarea><span role="button">Follow up</span>
      <fieldset disabled><input></fieldset><select disabled></select><button aria-disabled="true">Unavailable</button>
      <input type="hidden" value="private-id"><div hidden><button>Private action</button></div>
    </td></tr></table></div>`);
    const { window } = dom;
    const output = window.eval(generateSnapshotJs({ interactiveOnly, paintOrderCheck: false }));
    const identities = window.__opencli_ref_identity;
    const targets = Object.keys(identities).map(ref => {
      expect(window.eval(resolveTargetJs(ref))).toMatchObject({ ok: true });
      return window.__resolved;
    });
    for (const disabled of window.document.querySelectorAll('fieldset input, :disabled, [aria-disabled], [hidden] button')) {
      expect(targets.includes(disabled)).toBe(false);
    }
    for (const node of window.document.querySelectorAll('td > :nth-child(-n+5)')) {
      expect(targets.includes(node)).toBe(true);
      const ref = String(targets.indexOf(node) + 1);
      expect(output).toContain('[' + ref + ']');
      expect(identities[ref].tag).toBe(node.localName);
    }
    expect(output).toContain('Details');
    expect(output).toContain('YYYY-MM-DD');
    expect(output).not.toMatch(/private-id|Private action/);
  });

  it('preserves links and framework controls rather than flattening them into a markdown table', () => {
    const dom = page(`<table><tr><th>Report</th></tr><tr><td><a href="/file">Open</a></td></tr></table>
      <table><tr><th>Other</th></tr><tr><td id="action">Edit</td></tr></table>`);
    const { window } = dom;
    const action = window.document.getElementById('action')!;
    Object.assign(action, { _vei: { onClick() {} } });
    const output = window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    for (const [i, el] of [window.document.querySelector('a')!, action].entries()) {
      const ref = String(i + 1);
      expect(window.eval(resolveTargetJs(ref))).toMatchObject({ ok: true });
      expect(window.__resolved).toBe(el);
      expect(output).toContain('[' + ref + ']');
    }
  });

  it('does not leak CSS-hidden table rows or split text on a literal pipe', () => {
    const dom = page(`<table><tr><th>Name</th></tr><tr><td>Alpha|Beta</td></tr>
      <tr style="display:none"><td>HIDDEN_MARKER</td></tr></table>`);
    const output = dom.window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    expect(output).not.toContain('HIDDEN_MARKER');
    expect(output).toContain('Alpha\\|Beta');
  });

  it('does not leave a hidden ref shadowing a visible control after a fresh snapshot', () => {
    const dom = page('<button id="old">Before</button><button id="live">After</button>');
    const { window } = dom;
    const snapshot = () => window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    snapshot();
    window.document.getElementById('old')!.hidden = true;
    snapshot();
    expect(window.eval(resolveTargetJs('1'))).toMatchObject({ ok: true });
    expect(window.__resolved).toBe(window.document.getElementById('live'));
    expect(window.eval(resolveTargetJs('2'))).toMatchObject({ ok: false });
  });

  it('records the same identity for a collapsed interactive SVG as other controls', () => {
    const { window } = page('<svg role="button" id="chart" aria-label="Expand chart"><title>Chart</title></svg>');
    window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    expect(window.eval(resolveTargetJs('1'))).toMatchObject({ ok: true });
    expect(window.__resolved).toBe(window.document.querySelector('svg'));
    expect(window.__opencli_ref_identity['1']).toMatchObject({ tag: 'svg', id: 'chart', ariaLabel: 'Expand chart' });
  });

  it('keeps static tables compact and single-row controls addressable', () => {
    const dom = page(`<table><tr><th>Name</th></tr><tr><td>Alice</td></tr></table>
      <table><tr><td><button>Details</button></td></tr></table>`);
    const output = dom.window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    expect(output).toContain('|table|');
    expect(output).toContain('Alice');
    expect(dom.window.eval(resolveTargetJs('1'))).toMatchObject({ ok: true });
    expect(dom.window.__resolved).toBe(dom.window.document.querySelector('button'));
    expect(output).toContain('interactive: 1');
  });

  it('omits invisible data even without layout boxes', () => {
    const dom = page('<input type="hidden" value="private-id"><div style="display:none"><button>Private action</button></div>');
    const output = dom.window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    expect(output).not.toMatch(/private-id|Private action/);
    expect(dom.window.document.querySelector('[data-opencli-ref]')).toBeNull();
  });

  it('resolves same-origin |iframe| refs via WeakRef frameChain without DOM attributes and computes cumulative top-frame offsets', async () => {
    const { boundingRectResolvedJs, typeResolvedJs, prepareNativeTypeResolvedJs, verifyFilledResolvedJs } = await import('./target-resolver.js');
    const dom = page('<button id="top-btn">Top</button><iframe id="embed"></iframe>');
    const { window } = dom;
    const iframe = window.document.getElementById('embed') as HTMLIFrameElement;
    const iframeDoc = iframe.contentDocument!;
    iframeDoc.body.innerHTML = '<input id="frame-input" type="number" value="10" /><button id="frame-save">Frame Save</button>';

    Object.defineProperty(iframe, 'clientLeft', { value: 3 });
    Object.defineProperty(iframe, 'clientTop', { value: 4 });
    iframe.getBoundingClientRect = () => new window.DOMRect(120, 80, 300, 200);

    const frameBtn = iframeDoc.getElementById('frame-save')!;
    const frameInput = iframeDoc.getElementById('frame-input')!;
    frameBtn.getBoundingClientRect = () => new window.DOMRect(15, 25, 60, 20);
    frameInput.getBoundingClientRect = () => new window.DOMRect(15, 0, 100, 20);
    (iframeDoc as any).elementFromPoint = () => frameBtn;
    (window.document as any).elementFromPoint = () => iframe;

    const output = window.eval(generateSnapshotJs({ paintOrderCheck: false })) as string;
    expect(output).toContain('|iframe|');
    expect(output).toContain('Frame Save');
    expect(output).toContain('interactive: 3 | iframes: 1');

    // #2295 invariant: ZERO persistent data-opencli-ref attributes written in either document
    expect(window.document.querySelector('[data-opencli-ref]')).toBeNull();
    expect(iframeDoc.querySelector('[data-opencli-ref]')).toBeNull();

    // Ref 2 (iframe <input type="number">) & Ref 3 (iframe <button>) resolve cleanly across all ref notations
    expect(window.eval(resolveTargetJs('e2'))).toMatchObject({ ok: true, match_level: 'exact' });
    expect(window.__resolved).toBe(frameInput);
    expect(window.eval(prepareNativeTypeResolvedJs({ skipScroll: true }))).toMatchObject({ ok: true, mode: 'input' });
    expect(window.eval(typeResolvedJs('99'))).toBe('typed');
    expect(window.eval(verifyFilledResolvedJs('99'))).toMatchObject({ ok: true, actual: '99' });

    expect(window.eval(resolveTargetJs('[ref=e3]'))).toMatchObject({ ok: true, match_level: 'exact' });
    expect(window.__resolved).toBe(frameBtn);
    const rect = window.eval(boundingRectResolvedJs({ skipScroll: true, forClick: true })) as { x: number; y: number; hit: string };
    // Local center = (15 + 30, 25 + 10) = (45, 35); iframe offset = (120 + 3, 80 + 4) = (123, 84) -> (168, 119)
    expect(rect).toMatchObject({ x: 168, y: 119, hit: 'target' });

    // Removing the iframe invalidates its descendants' refs immediately
    iframe.remove();
    expect(window.eval(resolveTargetJs('3'))).toMatchObject({ ok: false, code: 'stale_ref' });
  });

  it('supports target subtree scoping and maxChars truncation budgeting', () => {
    const dom = page(`
      <nav id="nav"><a href="/a">Nav A</a></nav>
      <main id="content">
        <button id="b1">Primary Action</button>
        <button id="b2">Secondary Action</button>
      </main>
    `);
    const { window } = dom;

    const scoped = window.eval(generateSnapshotJs({ target: 'role=main', paintOrderCheck: false })) as string;
    expect(scoped).toContain('target: role=main');
    expect(scoped).toContain('Primary Action');
    expect(scoped).not.toContain('Nav A');

    // Can also scope to a ref from the prior snapshot
    const scopedToFirstBtn = window.eval(generateSnapshotJs({ target: 'e1', paintOrderCheck: false })) as string;
    expect(scopedToFirstBtn).toContain('Primary Action');
    expect(scopedToFirstBtn).not.toContain('Secondary Action');

    // Capped maxChars returns { text, truncated: true, totalChars } metadata with text.length <= maxChars
    const full = window.eval(generateSnapshotJs({ paintOrderCheck: false })) as string;
    const capped = window.eval(generateSnapshotJs({ maxChars: 120, paintOrderCheck: false })) as {
      text: string;
      truncated: boolean;
      totalChars: number;
    };
    expect(capped.truncated).toBe(true);
    expect(capped.totalChars).toBe(full.length);
    expect(capped.text.length).toBeLessThanOrEqual(120);
    expect(capped.text).toContain('truncated');
  });
});
