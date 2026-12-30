import { afterEach, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { buildLocatorEvaluateJs, type LocatorEvaluateOptions } from './locator-engine.js';
import { parsePlaywrightSelector, type LocatorSpec } from './target-syntax.js';

const pages: JSDOM[] = [];
afterEach(() => {
  for (const dom of pages.splice(0)) dom.window.close();
});

function createPage(html: string, withBoxes = true) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  pages.push(dom);
  if (withBoxes) {
    dom.window.Element.prototype.getBoundingClientRect = function (this: Element) {
      const style = (this as HTMLElement).style;
      if (
        this.hasAttribute('hidden')
        || style?.display === 'none'
        || style?.visibility === 'hidden'
        || this.closest('[hidden], [style*="display:none"], [style*="display: none"]')
      ) {
        return new dom.window.DOMRect(0, 0, 0, 0);
      }
      return new dom.window.DOMRect(10, 20, 100, 30);
    };
  }
  return dom;
}

function evalLocator(dom: JSDOM, spec: LocatorSpec, opts?: LocatorEvaluateOptions) {
  const result = dom.window.eval(buildLocatorEvaluateJs(spec, opts)) as Record<string, any>;
  return { result, resolved: (dom.window as any).__resolved as Element | null };
}

describe('locator-engine: W3C ACCNAME precedence', () => {
  it('enforces aria-labelledby > aria-label > <label> > alt > placeholder/value > content > title', () => {
    const dom = createPage(`
      <span id="lbl-ref" hidden>From LabelledBy</span>
      <label for="f1">Overridden Label 1</label>
      <input id="f1" aria-labelledby="lbl-ref" aria-label="Overridden Aria 1" placeholder="Overridden Ph 1" title="Overridden Title 1" />

      <label for="f2">Overridden Label 2</label>
      <input id="f2" aria-label="Winning Aria 2" placeholder="Overridden Ph 2" title="Overridden Title 2" />

      <label for="f3">Winning Label 3</label>
      <input id="f3" placeholder="Overridden Ph 3" title="Overridden Title 3" />

      <label>Team <select id="f4"><option>Sales</option><option>Engineering</option></select></label>

      <img id="img1" alt="Brand Logo" title="Ignored Img Title" />
      <input id="btn1" type="submit" value="Pay Now" title="Ignored Submit Title" />
      <input id="f5" placeholder="Search items" title="Ignored Input Title" />
      <button id="btn2" title="Tooltip Fallback">Save Changes</button>
      <button id="btn3" title="Icon Button Title"></button>
      <button id="btn4"><img alt="Settings Gear" /></button>
    `);

    // 1. aria-labelledby beats aria-label / label / placeholder (even when referenced node is hidden)
    expect(evalLocator(dom, { role: 'textbox', name: 'From LabelledBy', exact: true }).resolved?.id).toBe('f1');
    expect(evalLocator(dom, { role: 'textbox', name: 'Overridden Aria 1' }).result.error?.code).toBe('semantic_not_found');

    // 2. aria-label beats <label for> / placeholder
    expect(evalLocator(dom, { role: 'textbox', name: 'Winning Aria 2', exact: true }).resolved?.id).toBe('f2');
    expect(evalLocator(dom, { role: 'textbox', name: 'Overridden Label 2' }).result.error?.code).toBe('semantic_not_found');

    // 3. <label for> beats placeholder
    expect(evalLocator(dom, { role: 'textbox', name: 'Winning Label 3', exact: true }).resolved?.id).toBe('f3');
    expect(evalLocator(dom, { role: 'textbox', name: 'Overridden Ph 3' }).result.error?.code).toBe('semantic_not_found');

    // Wrapping <label> around <select> excludes child <option> text from ACCNAME
    expect(evalLocator(dom, { role: 'combobox', name: 'Team', exact: true }).resolved?.id).toBe('f4');

    // 4. alt beats title
    expect(evalLocator(dom, { role: 'img', name: 'Brand Logo', exact: true }).resolved?.id).toBe('img1');

    // 5. input[type=submit] value & input placeholder beat title
    expect(evalLocator(dom, { role: 'button', name: 'Pay Now', exact: true }).resolved?.id).toBe('btn1');
    expect(evalLocator(dom, { role: 'textbox', name: 'Search items', exact: true }).resolved?.id).toBe('f5');

    // 6. visible content beats title (including child <img alt>)
    expect(evalLocator(dom, { role: 'button', name: 'Save Changes', exact: true }).resolved?.id).toBe('btn2');
    expect(evalLocator(dom, { role: 'button', name: 'Settings Gear', exact: true }).resolved?.id).toBe('btn4');

    // 7. title fallback when content is empty
    expect(evalLocator(dom, { role: 'button', name: 'Icon Button Title', exact: true }).resolved?.id).toBe('btn3');
  });
});

describe('locator-engine: complete implicit ARIA role map', () => {
  it('maps standard HTML elements and attributes to their W3C HTML-AAM implicit roles', () => {
    const dom = createPage(`
      <header id="r-banner">Top</header>
      <nav id="r-nav"><a id="r-link" href="/docs">Docs</a><a id="no-link">Anchor</a></nav>
      <main id="r-main">
        <h2 id="r-h2">Overview</h2>
        <input id="r-search" type="search" aria-label="Query" />
        <input id="r-range" type="range" aria-label="Volume" />
        <input id="r-num" type="number" aria-label="Amount" />
        <input id="r-chk" type="checkbox" aria-label="Active" />
        <input id="r-rad" type="radio" aria-label="Tier" />
        <div id="r-ce" contenteditable="true" aria-label="Rich body"></div>
        <select id="r-listbox" multiple aria-label="Tags"><option id="r-opt">Bug</option></select>
        <details><summary id="r-summary">More info</summary></details>
        <ul id="r-list"><li id="r-item">First</li></ul>
        <table id="r-table">
          <tr id="r-row">
            <th id="r-colh">Metric</th>
            <th id="r-rowh" scope="row">CPU</th>
            <td id="r-cell">42%</td>
          </tr>
        </table>
        <progress id="r-prog" value="50" max="100" aria-label="Upload"></progress>
      </main>
      <aside id="r-aside">Side</aside>
      <footer id="r-footer">Bottom</footer>
    `);

    const cases: Array<[LocatorSpec, string]> = [
      [{ role: 'banner' }, 'r-banner'],
      [{ role: 'navigation' }, 'r-nav'],
      [{ role: 'link', name: 'Docs' }, 'r-link'],
      [{ role: 'main' }, 'r-main'],
      [{ role: 'heading', name: 'Overview', level: 2 }, 'r-h2'],
      [{ role: 'searchbox', name: 'Query' }, 'r-search'],
      [{ role: 'slider', name: 'Volume' }, 'r-range'],
      [{ role: 'spinbutton', name: 'Amount' }, 'r-num'],
      [{ role: 'checkbox', name: 'Active' }, 'r-chk'],
      [{ role: 'radio', name: 'Tier' }, 'r-rad'],
      [{ role: 'textbox', name: 'Rich body' }, 'r-ce'],
      [{ role: 'listbox', name: 'Tags' }, 'r-listbox'],
      [{ role: 'option', name: 'Bug' }, 'r-opt'],
      [{ role: 'button', name: 'More info' }, 'r-summary'],
      [{ role: 'list' }, 'r-list'],
      [{ role: 'listitem' }, 'r-item'],
      [{ role: 'table' }, 'r-table'],
      [{ role: 'row' }, 'r-row'],
      [{ role: 'columnheader', name: 'Metric' }, 'r-colh'],
      [{ role: 'rowheader', name: 'CPU' }, 'r-rowh'],
      [{ role: 'cell', name: '42%' }, 'r-cell'],
      [{ role: 'progressbar', name: 'Upload' }, 'r-prog'],
      [{ role: 'complementary' }, 'r-aside'],
      [{ role: 'contentinfo' }, 'r-footer'],
    ];

    for (const [spec, expectedId] of cases) {
      const { result, resolved } = evalLocator(dom, spec, { requireUnique: true });
      expect(result.error, `role spec ${JSON.stringify(spec)}`).toBeUndefined();
      expect(resolved?.id).toBe(expectedId);
    }

    // <a> without href must NOT match role=link
    expect(evalLocator(dom, { role: 'link', name: 'Anchor' }).result.error?.code).toBe('semantic_not_found');
  });

  it('matches across all elements for text/title/testid without role and prefers innermost element for text', () => {
    const dom = createPage(`
      <div id="outer">
        <div id="middle">
          <span id="leaf">Continue</span>
        </div>
      </div>
      <div id="split">Hello <b>world</b></div>
      <div id="custom-card" title="Card details" data-testid="metric-card">99.9%</div>
    `);

    // Innermost leaf wins over ancestor containers
    const cont = evalLocator(dom, { text: 'Continue' }, { requireUnique: true });
    expect(cont.result.matches_n).toBe(1);
    expect(cont.resolved?.id).toBe('leaf');

    // Text spanning parent + child matches parent uniquely when child alone does not match
    const split = evalLocator(dom, { text: 'Hello world', exact: true }, { requireUnique: true });
    expect(split.result.matches_n).toBe(1);
    expect(split.resolved?.id).toBe('split');

    // Non-interactive <div> matched by title and testid
    expect(evalLocator(dom, { title: 'Card details' }, { requireUnique: true }).resolved?.id).toBe('custom-card');
    expect(evalLocator(dom, { testid: 'metric-card', exact: true }, { requireUnique: true }).resolved?.id).toBe('custom-card');
  });
});

describe('locator-engine: exact, regex, chain, nth, and visible-first disambiguation', () => {
  it('disambiguates "Save" vs "Save draft" with exact: true and surfaces actionable candidates when ambiguous', () => {
    const dom = createPage(`
      <button id="save-main">Save</button>
      <button id="save-draft">Save draft</button>
    `);

    const ambig = evalLocator(dom, { role: 'button', name: 'Save' }, { requireUnique: true });
    expect(ambig.result.error?.code).toBe('semantic_ambiguous');
    expect(ambig.result.error?.hint).toContain('button "Save"');
    expect(ambig.result.error?.hint).toContain('button "Save draft"');
    expect(ambig.result.error?.hint).toContain('--exact');
    expect(ambig.result.error?.hint).toContain('--nth');

    const exact = evalLocator(dom, { role: 'button', name: 'Save', exact: true }, { requireUnique: true });
    expect(exact.result.error).toBeUndefined();
    expect(exact.resolved?.id).toBe('save-main');

    const regexExact = evalLocator(
      dom,
      { role: 'button', nameRegex: { source: 'save', flags: 'i' }, exact: true },
      { requireUnique: true },
    );
    expect(regexExact.resolved?.id).toBe('save-main');
  });

  it('filters hidden responsive duplicates and inert background controls behind <dialog open> before uniqueness check', () => {
    const dom = createPage(`
      <button id="mobile-dup" style="display:none">Checkout</button>
      <button id="desktop-live">Checkout</button>
    `);
    const unique = evalLocator(dom, { role: 'button', name: 'Checkout' }, { requireUnique: true });
    expect(unique.result.error).toBeUndefined();
    expect(unique.resolved?.id).toBe('desktop-live');

    const modalDom = createPage(`
      <main><button id="bg-confirm">Confirm</button></main>
      <dialog open><button id="modal-confirm">Confirm</button></dialog>
    `);
    const modalMatch = evalLocator(modalDom, { role: 'button', name: 'Confirm' }, { requireUnique: true });
    expect(modalMatch.result.error).toBeUndefined();
    expect(modalMatch.resolved?.id).toBe('modal-confirm');
  });

  it('supports parent-to-child chain scoping, hasText / hasNotText, and negative nth=-1', () => {
    const dom = createPage(`
      <section class="row"><h3>Alpha</h3><button id="b1">Delete</button></section>
      <section class="row"><h3>Beta (Archived)</h3><button id="b2">Delete</button></section>
      <section class="row"><h3>Beta</h3><button id="b3">Delete</button></section>
    `);

    const scoped = evalLocator(dom, {
      chain: [
        { css: 'section.row', hasText: 'Beta', hasNotText: 'Archived' },
        { role: 'button', name: 'Delete' },
      ],
    }, { requireUnique: true });
    expect(scoped.resolved?.id).toBe('b3');

    const lastBtn = evalLocator(dom, { role: 'button', name: 'Delete', nth: -1 }, { requireUnique: true });
    expect(lastBtn.resolved?.id).toBe('b3');
  });

  it('applies each :has-text() to its own element when resolving a selector', () => {
    const dom = createPage(`
      <table>
        <tr><td>Order 1001</td><td><button id="cancel-1001">Cancel</button></td></tr>
        <tr><td>Order 1002</td><td>Shipped</td></tr>
      </table>
    `);
    const resolve = (selector: string) => {
      const { result, resolved } = evalLocator(dom, parsePlaywrightSelector(selector)!);
      return result.error?.code ?? resolved?.id;
    };

    // The shipped order has no Cancel button: never fall back to another row's button.
    expect(resolve('tr:has-text("Order 1002") button:has-text("Cancel")')).toBe('semantic_not_found');
    expect(resolve('tr:has-text("Order 1001") button:has-text("Cancel")')).toBe('cancel-1001');
    expect(resolve(':nth-match(tr:has-text("Order") button, 1)')).toBe('cancel-1001');
  });

  it('pierces open Shadow DOM roots across CSS, semantic role, and chained queries', () => {
    const dom = createPage('<div id="app"><x-card id="card-host"></x-card></div>');
    const host = dom.window.document.getElementById('card-host')!;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <span id="s-lbl">Shadow Label</span>
      <input id="s-input" aria-labelledby="s-lbl" />
      <x-inner id="inner-host"></x-inner>
    `;
    const innerHost = shadow.getElementById('inner-host')!;
    const innerShadow = innerHost.attachShadow({ mode: 'open' });
    innerShadow.innerHTML = '<button id="deep-btn" class="action">Launch</button>';

    expect(evalLocator(dom, { role: 'textbox', name: 'Shadow Label', exact: true }, { requireUnique: true }).resolved?.id).toBe('s-input');
    expect(evalLocator(dom, { role: 'button', name: 'Launch' }, { requireUnique: true }).resolved?.id).toBe('deep-btn');
    expect(evalLocator(dom, { css: 'button.action' }, { requireUnique: true }).resolved?.id).toBe('deep-btn');
    expect(evalLocator(dom, {
      chain: [{ css: '#app' }, { role: 'button', name: 'Launch' }],
    }, { requireUnique: true }).resolved?.id).toBe('deep-btn');
  });
});
