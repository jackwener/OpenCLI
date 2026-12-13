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
  it.each(['data-opencli-ref', 'data-ref'])('scrolls the selected %s element and reports missing refs', (attribute) => {
    const dom = page(`<button ${attribute}="7">Target</button>`);
    const scroll = vi.fn();
    dom.window.document.querySelector('button')!.scrollIntoView = scroll;
    expect(dom.window.eval(scrollToRefJs('7'))).toEqual({ scrolled: true, tag: 'button', text: 'Target' });
    expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    expect(() => dom.window.eval(scrollToRefJs('missing'))).toThrow('Element not found');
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

  it('emits search controls and compound information in a snapshot', () => {
    const dom = page('<label><input type="search" placeholder="Search"></label><input type="date" value="2026-10-16"><script>private_script</script>');
    const snapshot = dom.window.eval(generateSnapshotJs());
    expect(snapshot).toContain('Search');
    expect(snapshot).toContain('compounds (');
    expect(snapshot).toContain('YYYY-MM-DD');
    expect(snapshot).not.toContain('private_script');
    expect(dom.window.document.querySelector('input[type="search"]')!.hasAttribute('data-opencli-ref')).toBe(true);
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
    for (const node of window.document.querySelectorAll('td > :nth-child(-n+5)')) {
      const ref = node.getAttribute('data-opencli-ref');
      expect(ref).toBeTruthy();
      expect(output).toContain('[' + ref + ']');
      expect(identities[ref!].tag).toBe(node.localName);
    }
    expect(output).toContain('Details');
    expect(output).toContain('YYYY-MM-DD');
    expect(output).not.toMatch(/private-id|Private action/);
    expect(window.document.querySelector('fieldset input[data-opencli-ref], :disabled[data-opencli-ref], [aria-disabled][data-opencli-ref], [hidden] [data-opencli-ref]')).toBeNull();
  });

  it('keeps static tables compact and single-row controls addressable', () => {
    const dom = page(`<table><tr><th>Name</th></tr><tr><td>Alice</td></tr></table>
      <table><tr><td><button>Details</button></td></tr></table>`);
    const output = dom.window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    expect(output).toContain('|table|');
    expect(output).toContain('Alice');
    expect(dom.window.document.querySelector('button')!.getAttribute('data-opencli-ref')).toBe('1');
    expect(output).toContain('interactive: 1');
  });

  it('omits invisible data even without layout boxes', () => {
    const dom = page('<input type="hidden" value="private-id"><div style="display:none"><button>Private action</button></div>');
    const output = dom.window.eval(generateSnapshotJs({ paintOrderCheck: false }));
    expect(output).not.toMatch(/private-id|Private action/);
    expect(dom.window.document.querySelector('[data-opencli-ref]')).toBeNull();
  });
});
