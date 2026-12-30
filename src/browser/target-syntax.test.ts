import { describe, expect, it } from 'vitest';
import {
  normalizeRefId,
  parsePlaywrightSelector,
  parseTargetInput,
} from './target-syntax.js';

describe('normalizeRefId', () => {
  it.each([
    ['12', { ref: '12', source: 'any' }],
    ['  12  ', { ref: '12', source: 'any' }],
    ['[12]', { ref: '12', source: 'any' }],
    ['@12', { ref: '12', source: 'any' }],
    ['[@12]', { ref: '12', source: 'any' }],
    ['e12', { ref: '12', source: 'any' }],
    ['@e12', { ref: '12', source: 'any' }],
    ['[e12]', { ref: '12', source: 'any' }],
    ['[@e12]', { ref: '12', source: 'any' }],
    ['ax12', { ref: '12', source: 'ax' }],
    ['@ax12', { ref: '12', source: 'ax' }],
    ['[ax12]', { ref: '12', source: 'ax' }],
    ['[@ax12]', { ref: '12', source: 'ax' }],
    ['ref=12', { ref: '12', source: 'any' }],
    ['ref=e12', { ref: '12', source: 'any' }],
    ['ref=ax12', { ref: '12', source: 'ax' }],
    ['[ref=12]', { ref: '12', source: 'any' }],
    ['[ref=e12]', { ref: '12', source: 'any' }],
    ['[ref=ax12]', { ref: '12', source: 'ax' }],
    ['[ref="e12"]', { ref: '12', source: 'any' }],
    ['aria-ref=12', { ref: '12', source: 'any' }],
    ['aria-ref=e12', { ref: '12', source: 'any' }],
    ['aria-ref=ax12', { ref: '12', source: 'ax' }],
    ['[aria-ref=e12]', { ref: '12', source: 'any' }],
  ] as const)('normalizes %s -> %j', (raw, expected) => {
    expect(normalizeRefId(raw)).toEqual(expected);
  });

  it.each([
    '.e12',
    '#e12',
    '#12',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'div',
    'span',
    'button',
    '[data-ref=12]',
    '[data-ref="12"]',
    '[data-opencli-ref="12"]',
    '[href="/e12"]',
    '[href=12]',
    'e12 > span',
    'e12.active',
    'div e12',
    '12px',
    'e12a',
    'e',
    'ax',
    '@',
    '[]',
    'ref=',
    '',
    '   ',
  ])('never misclassifies real CSS selector or non-ref token %s', (raw) => {
    expect(normalizeRefId(raw)).toBeNull();
  });
});

describe('parsePlaywrightSelector', () => {
  it('parses role selectors with case-insensitive strings, regexes, exact, level, and states', () => {
    expect(parsePlaywrightSelector('role=button[name="Save"i]')).toEqual({
      role: 'button',
      name: 'Save',
      caseSensitive: false,
    });

    expect(parsePlaywrightSelector('role=button[name=/save/i][exact]')).toEqual({
      role: 'button',
      nameRegex: { source: 'save', flags: 'i' },
      exact: true,
    });

    expect(parsePlaywrightSelector('role=button[name="Save"s]')).toEqual({
      role: 'button',
      name: 'Save',
      exact: true,
      caseSensitive: true,
    });

    expect(parsePlaywrightSelector('role=heading[name="Settings"][level=2]')).toEqual({
      role: 'heading',
      name: 'Settings',
      level: 2,
    });

    expect(parsePlaywrightSelector('role=checkbox[name="Agree"][checked]')).toEqual({
      role: 'checkbox',
      name: 'Agree',
      checked: true,
    });
  });

  it('parses text selectors (unquoted substring, quoted exact, regex)', () => {
    expect(parsePlaywrightSelector('text=Sign in')).toEqual({ text: 'Sign in' });
    expect(parsePlaywrightSelector('text="Sign in"')).toEqual({ text: 'Sign in', exact: true });
    expect(parsePlaywrightSelector('text="Sign in"i')).toEqual({
      text: 'Sign in',
      exact: true,
      caseSensitive: false,
    });
    expect(parsePlaywrightSelector('text=/sign\\s+in/i')).toEqual({
      textRegex: { source: 'sign\\s+in', flags: 'i' },
    });
  });

  it('parses label, placeholder, alt, title, testid, data-testid, css, aria-ref, and nth', () => {
    expect(parsePlaywrightSelector('label=Email address')).toEqual({ label: 'Email address' });
    expect(parsePlaywrightSelector('placeholder="Search docs"')).toEqual({ placeholder: 'Search docs' });
    expect(parsePlaywrightSelector('alt="Company logo"')).toEqual({ alt: 'Company logo' });
    expect(parsePlaywrightSelector('title="Close dialog"')).toEqual({ title: 'Close dialog' });
    expect(parsePlaywrightSelector('testid=submit-btn')).toEqual({ testid: 'submit-btn', exact: true });
    expect(parsePlaywrightSelector('data-testid="submit-btn"')).toEqual({ testid: 'submit-btn', exact: true });
    expect(parsePlaywrightSelector('css=.primary > button')).toEqual({ css: '.primary > button' });
    expect(parsePlaywrightSelector('aria-ref=e12')).toEqual({ ref: '12' });
    expect(parsePlaywrightSelector('aria-ref=ax7')).toEqual({ ref: '7', refSource: 'ax' });
    expect(parsePlaywrightSelector('nth=0')).toEqual({ nth: 0 });
    expect(parsePlaywrightSelector('nth=-1')).toEqual({ nth: -1 });
  });

  it('parses Playwright CSS pseudo-classes (:has-text, :has-not-text, :text, :text-is, :nth-match)', () => {
    expect(parsePlaywrightSelector('button:has-text("Save")')).toEqual({
      css: 'button',
      hasText: 'Save',
    });
    expect(parsePlaywrightSelector('div.card:has-text(/\\$\\d+/i)')).toEqual({
      css: 'div.card',
      hasTextRegex: { source: '\\$\\d+', flags: 'i' },
    });
    expect(parsePlaywrightSelector('li:has-not-text("Archived")')).toEqual({
      css: 'li',
      hasNotText: 'Archived',
    });
    expect(parsePlaywrightSelector(':text("Continue")')).toEqual({
      text: 'Continue',
    });
    expect(parsePlaywrightSelector('button:text-is("Save")')).toEqual({
      css: 'button',
      text: 'Save',
      exact: true,
    });
    expect(parsePlaywrightSelector(':nth-match(button.save, 2)')).toEqual({
      css: 'button.save',
      nth: 1,
    });
  });

  it('keeps a text condition on the element it is written on', () => {
    for (const [css, chained] of [
      ['tr:has-text("A") button:has-text("B")', 'tr:has-text("A") >> button:has-text("B")'],
      ['ul.list > li:has-text(/a > b, c/) .menu a', 'ul.list > li:has-text(/a > b, c/) >> .menu >> a'],
      ['main :text("A")', 'main >> :text("A")'],
      ['tr:has-text("A"):has-text("B")', 'tr:has-text("A") >> :has-text("B")'],
    ]) {
      expect(parsePlaywrightSelector(css), css).toEqual(parsePlaywrightSelector(chained));
    }
    // One condition shared by the whole list is still a single step.
    expect(parsePlaywrightSelector('a:has-text("OK"), button:has-text("OK")')).toEqual({ css: 'a, button', hasText: 'OK' });
  });

  it.each([
    'li:has-text("A") > a',
    'li:has-text("A") + li',
    'h2:has-text("A") ~ p',
    'li:not(:has-text("A"))',
    'tr:has(td:has-text("A")) button',
    'a:has-text("A"), button:has-text("B")',
    'button:text("A"):text("B")',
  ])('rejects %s instead of matching something else', (selector) => {
    expect(() => parsePlaywrightSelector(selector)).toThrow(expect.objectContaining({ code: 'invalid_selector' }));
  });

  it('parses >> chained steps without splitting >> inside quotes, brackets, or regexes', () => {
    expect(parsePlaywrightSelector('dialog >> role=button[name="Save"]')).toEqual({
      chain: [
        { css: 'dialog' },
        { role: 'button', name: 'Save' },
      ],
    });

    // Trailing pure nth step folds cleanly onto single step
    expect(parsePlaywrightSelector('role=button[name="Delete"] >> nth=-1')).toEqual({
      role: 'button',
      name: 'Delete',
      nth: -1,
    });

    // Multi-step chain with intermediate nth folds onto that intermediate step
    expect(parsePlaywrightSelector('.card >> nth=1 >> role=button[name="Edit"]')).toEqual({
      chain: [
        { css: '.card', nth: 1 },
        { role: 'button', name: 'Edit' },
      ],
    });

    // `>>` inside attribute brackets and quoted strings must NOT split chain
    expect(parsePlaywrightSelector('div[data-path="a >> b"] >> text="Next >>"')).toEqual({
      chain: [
        { css: 'div[data-path="a >> b"]' },
        { text: 'Next >>', exact: true },
      ],
    });
  });

  it('returns null for plain CSS selectors and malformed expressions', () => {
    expect(parsePlaywrightSelector('.btn.primary')).toBeNull();
    expect(parsePlaywrightSelector('#submit')).toBeNull();
    expect(parsePlaywrightSelector('div > span')).toBeNull();
    expect(parsePlaywrightSelector('a[href="https://example.com/?role=admin"]')).toBeNull();
    expect(parsePlaywrightSelector('[data-testid="save"]')).toBeNull();
    expect(parsePlaywrightSelector('???')).toBeNull();
  });
});

describe('parseTargetInput', () => {
  it('routes refs, Playwright selectors, and plain CSS into distinct kinds', () => {
    expect(parseTargetInput('[ref=e12]')).toEqual({
      kind: 'ref',
      ref: '12',
      source: 'any',
      raw: '[ref=e12]',
    });
    expect(parseTargetInput('aria-ref=e12')).toEqual({
      kind: 'ref',
      ref: '12',
      source: 'any',
      raw: 'aria-ref=e12',
    });
    expect(parseTargetInput('ax9')).toEqual({
      kind: 'ref',
      ref: '9',
      source: 'ax',
      raw: 'ax9',
    });
    expect(parseTargetInput('role=button[name="Save"]')).toEqual({
      kind: 'locator',
      locator: { role: 'button', name: 'Save' },
      raw: 'role=button[name="Save"]',
    });
    expect(parseTargetInput('.e12')).toEqual({
      kind: 'css',
      selector: '.e12',
      raw: '.e12',
    });
    expect(parseTargetInput('h2')).toEqual({
      kind: 'css',
      selector: 'h2',
      raw: 'h2',
    });
  });
});
