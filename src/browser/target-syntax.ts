/**
 * Unified target syntax parser: normalizes snapshot ref tokens and parses
 * Playwright selector strings into a canonical `LocatorSpec` AST.
 */

import { TargetError } from './target-errors.js';

export interface SerializedRegex {
  source: string;
  flags: string;
}

export interface NormalizedRef {
  ref: string;
  source: 'any' | 'ax';
}

export interface LocatorSpec {
  css?: string;
  role?: string;
  name?: string;
  nameRegex?: SerializedRegex;
  label?: string;
  labelRegex?: SerializedRegex;
  text?: string;
  textRegex?: SerializedRegex;
  placeholder?: string;
  placeholderRegex?: SerializedRegex;
  alt?: string;
  altRegex?: SerializedRegex;
  title?: string;
  titleRegex?: SerializedRegex;
  testid?: string;
  testidRegex?: SerializedRegex;
  exact?: boolean;
  caseSensitive?: boolean;
  level?: number;
  checked?: boolean;
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean;
  nth?: number;
  ref?: string;
  refSource?: 'any' | 'ax';
  hasText?: string;
  hasTextRegex?: SerializedRegex;
  hasNotText?: string;
  hasNotTextRegex?: SerializedRegex;
  chain?: LocatorSpec[];
}

export type ParsedTarget =
  | { kind: 'ref'; ref: string; source: 'any' | 'ax'; raw: string }
  | { kind: 'locator'; locator: LocatorSpec; raw: string }
  | { kind: 'css'; selector: string; raw: string };

const BARE_REF_RE = /^@?(?:(ax)|e)?(\d+)$/;
const KV_REF_RE = /^(?:aria-)?ref=(?:(["'])@?(?:(ax)|e)?(\d+)\1|@?(?:(ax)|e)?(\d+))$/i;

function matchRefBody(body: string): NormalizedRef | null {
  const bare = BARE_REF_RE.exec(body);
  if (bare) {
    return {
      ref: bare[2],
      source: bare[1] ? 'ax' : 'any',
    };
  }
  const kv = KV_REF_RE.exec(body);
  if (kv) {
    const isAx = Boolean(kv[2] || kv[4]);
    const digits = kv[3] ?? kv[5];
    return {
      ref: digits,
      source: isAx ? 'ax' : 'any',
    };
  }
  return null;
}

/**
 * Normalize any supported snapshot ref notation to `{ ref: "<digits>", source: 'any' | 'ax' }`.
 *
 * Accepted forms:
 *   "12", "[12]", "@12", "[@12]", "e12", "@e12", "[e12]", "[@e12]",
 *   "ax12", "@ax12", "[ax12]", "[@ax12]",
 *   "ref=12", "ref=e12", "ref=ax12", "[ref=12]", "[ref=e12]", "[ref=ax12]",
 *   "aria-ref=12", "aria-ref=e12", "aria-ref=ax12", "[aria-ref=e12]"
 *
 * Real CSS selectors (`.e12`, `#e12`, `h1`-`h6`, `div`, `[data-ref=12]`, `[href=...]`)
 * always return `null`.
 */
export function normalizeRefId(raw: string): NormalizedRef | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner || inner.includes('[') || inner.includes(']')) return null;
    return matchRefBody(inner);
  }

  return matchRefBody(trimmed);
}

/** Unescape string contents inside `"..."` or `'...'`. */
function unescapeQuoted(inner: string): string {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[++i];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next;
    } else {
      out += ch;
    }
  }
  return out;
}

interface ParsedMatcherValue {
  text?: string;
  regex?: SerializedRegex;
  quoted?: boolean;
  flag?: 'i' | 's';
}

/**
 * Parse a Playwright matcher value:
 *   `/pattern/flags`
 *   `"value"`, `"value"i`, `"value"s`, `'value'`, `'value'i`, `'value's`
 *   unquoted string
 */
function parseMatcherValue(raw: string): ParsedMatcherValue | null {
  const s = raw.trim();
  if (!s) return { text: '' };

  if (s.startsWith('/')) {
    let i = 1;
    let inCharClass = false;
    let endSlash = -1;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '[') inCharClass = true;
      else if (ch === ']') inCharClass = false;
      else if (ch === '/' && !inCharClass) {
        endSlash = i;
        break;
      }
      i++;
    }
    if (endSlash > 0) {
      const source = s.slice(1, endSlash);
      const flags = s.slice(endSlash + 1);
      if (/^[dgimsuvy]*$/.test(flags)) {
        try {
          new RegExp(source, flags);
        } catch {
          return null;
        }
        return { regex: { source, flags } };
      }
      return null;
    }
  }

  const quote = s[0];
  if (quote === '"' || quote === "'") {
    let i = 1;
    let endQuote = -1;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        endQuote = i;
        break;
      }
      i++;
    }
    if (endQuote === -1) return null;
    const tail = s.slice(endQuote + 1).trim();
    if (tail !== '' && tail !== 'i' && tail !== 's') return null;
    return {
      text: unescapeQuoted(s.slice(1, endQuote)),
      quoted: true,
      ...(tail === 'i' || tail === 's' ? { flag: tail } : {}),
    };
  }

  return { text: s, quoted: false };
}

/** Split a selector string on top-level `>>` combinators. */
function splitSelectorChain(input: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let inRegex = false;
  let inRegexClass = false;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (inRegex) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '[') inRegexClass = true;
      else if (ch === ']') inRegexClass = false;
      else if (ch === '/' && !inRegexClass) inRegex = false;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '/') {
      // Heuristic: `/` after `=` or `(` (with optional whitespace) starts a regex literal
      let j = i - 1;
      while (j >= start && /\s/.test(input[j])) j--;
      const prev = j >= start ? input[j] : '';
      if (prev === '=' || prev === '(' || prev === ',') {
        inRegex = true;
        inRegexClass = false;
        continue;
      }
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (ch === '[') {
      bracketDepth++;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      continue;
    }

    if (
      ch === '>'
      && input[i + 1] === '>'
      && parenDepth === 0
      && bracketDepth === 0
    ) {
      const segment = input.slice(start, i).trim();
      if (!segment) return null;
      parts.push(segment);
      i++; // consume second `>`
      start = i + 1;
    }
  }

  if (quote || inRegex || parenDepth !== 0 || bracketDepth !== 0) {
    return null;
  }

  const last = input.slice(start).trim();
  if (!last) return null;
  parts.push(last);
  return parts;
}

function parseRoleSelector(body: string): LocatorSpec | null {
  const trimmed = body.trim();
  const roleMatch = /^([a-zA-Z][a-zA-Z0-9_-]*)\s*([\s\S]*)$/.exec(trimmed);
  if (!roleMatch) return null;

  const spec: LocatorSpec = { role: roleMatch[1].toLowerCase() };
  const rest = roleMatch[2].trim();
  if (!rest) return spec;

  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (i >= rest.length) break;
    if (rest[i] !== '[') return null;

    // Scan matching `]` respecting quotes and `/regex/`
    let j = i + 1;
    let quote: '"' | "'" | null = null;
    let inRegex = false;
    let inRegexClass = false;
    while (j < rest.length) {
      const ch = rest[j];
      if (quote) {
        if (ch === '\\') { j += 2; continue; }
        if (ch === quote) quote = null;
        j++;
        continue;
      }
      if (inRegex) {
        if (ch === '\\') { j += 2; continue; }
        if (ch === '[') inRegexClass = true;
        else if (ch === ']') inRegexClass = false;
        else if (ch === '/' && !inRegexClass) inRegex = false;
        j++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        j++;
        continue;
      }
      if (ch === '/') {
        let k = j - 1;
        while (k > i && /\s/.test(rest[k])) k--;
        if (rest[k] === '=') {
          inRegex = true;
          inRegexClass = false;
          j++;
          continue;
        }
      }
      if (ch === ']') break;
      j++;
    }
    if (j >= rest.length || rest[j] !== ']') return null;

    const attrRaw = rest.slice(i + 1, j).trim();
    if (!attrRaw) return null;
    const eqIdx = attrRaw.indexOf('=');
    const attrName = (eqIdx === -1 ? attrRaw : attrRaw.slice(0, eqIdx)).trim().toLowerCase();
    const attrVal = eqIdx === -1 ? null : attrRaw.slice(eqIdx + 1).trim();

    if (attrName === 'exact') {
      if (attrVal === null || attrVal.toLowerCase() === 'true') spec.exact = true;
      else if (attrVal.toLowerCase() === 'false') spec.exact = false;
      else return null;
    } else if (attrName === 'include-hidden') {
      // Playwright role option; accepted without error
    } else if (attrName === 'level') {
      if (!attrVal || !/^\d+$/.test(attrVal)) return null;
      spec.level = Number.parseInt(attrVal, 10);
    } else if (
      attrName === 'checked'
      || attrName === 'disabled'
      || attrName === 'expanded'
      || attrName === 'selected'
      || attrName === 'pressed'
    ) {
      const boolKey = attrName as 'checked' | 'disabled' | 'expanded' | 'selected' | 'pressed';
      if (attrVal === null || attrVal.toLowerCase() === 'true') spec[boolKey] = true;
      else if (attrVal.toLowerCase() === 'false') spec[boolKey] = false;
      else return null;
    } else if (attrName === 'name') {
      if (attrVal === null) return null;
      const parsed = parseMatcherValue(attrVal);
      if (!parsed) return null;
      if (parsed.regex) {
        spec.nameRegex = parsed.regex;
      } else {
        spec.name = parsed.text ?? '';
        if (parsed.flag === 's') {
          spec.exact = true;
          spec.caseSensitive = true;
        } else if (parsed.flag === 'i') {
          spec.caseSensitive = false;
        }
      }
    } else {
      return null;
    }

    i = j + 1;
  }

  return spec;
}

const KNOWN_ENGINES = new Set([
  'role',
  'text',
  'label',
  'placeholder',
  'alt',
  'title',
  'testid',
  'data-testid',
  'data-test-id',
  'data-test',
  'css',
  'css:light',
  'aria-ref',
  'ref',
  'nth',
]);

function extractEnginePrefix(step: string): { engine: string; isInternal: boolean; body: string } | null {
  const m = /^(internal:)?([a-zA-Z][a-zA-Z0-9:_-]*)=([\s\S]*)$/.exec(step);
  if (!m) return null;
  const isInternal = Boolean(m[1]);
  const engine = m[2].toLowerCase();
  if (!KNOWN_ENGINES.has(engine)) return null;
  return { engine, isInternal, body: m[3] };
}

function stepsOf(spec: LocatorSpec): LocatorSpec[] {
  return spec.chain ?? [spec];
}

function unsupportedTextSelector(selector: string, reason: string): TargetError {
  return new TargetError({
    code: 'invalid_selector',
    message: `Unsupported selector ${selector}: ${reason}`,
    hint: 'Put the text condition on the element that has the text and continue with a space or ">>", e.g. tr:has-text("Order 1") button.',
  });
}

/**
 * Parse Playwright CSS pseudo-classes:
 *   `button:has-text("Save")`, `div:has-text(/save/i)`, `div:has-not-text("Draft")`,
 *   `:text("Save")`, `button:text("Save")`, `:text-is("Save")`,
 *   `:text-matches("save", "i")`, `:nth-match(button, 1)`
 *
 * A text condition describes the element it is written on, so what follows that
 * element becomes a further step: `tr:has-text("A") button` is parsed exactly
 * like `tr:has-text("A") >> button`.
 */
function parsePlaywrightPseudoCss(step: string): LocatorSpec | null {
  const trimmed = step.trim();

  // `:nth-match(<selector>, <1-based-index>)`
  if (trimmed.toLowerCase().startsWith(':nth-match(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(':nth-match('.length, -1);
    // Split on last top-level comma
    let commaIdx = -1;
    let quote: '"' | "'" | null = null;
    let paren = 0;
    let bracket = 0;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; continue; }
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      else if (ch === '[') bracket++;
      else if (ch === ']') bracket--;
      else if (ch === ',' && paren === 0 && bracket === 0) commaIdx = i;
    }
    if (commaIdx === -1) return null;
    const subSel = inner.slice(0, commaIdx).trim();
    const idxRaw = inner.slice(commaIdx + 1).trim();
    if (!subSel || !/^\d+$/.test(idxRaw)) return null;
    const oneBased = Number.parseInt(idxRaw, 10);
    if (oneBased < 1) return null;
    const base = parseChainStep(subSel);
    if (!base) return null;
    const baseSteps = [...stepsOf(base)];
    baseSteps.push({ ...baseSteps.pop(), nth: oneBased - 1 });
    return baseSteps.length === 1 ? baseSteps[0] : { chain: baseSteps };
  }

  // Scan top-level for `:has-text(`, `:has-not-text(`, `:text-is(`, `:text-matches(`, `:text(`
  const PSEUDOS = [':has-text(', ':has-not-text(', ':text-is(', ':text-matches(', ':text('] as const;
  let rest = trimmed;
  let cssParts = '';
  let matchedAny = false;
  let spec: LocatorSpec = {};
  const steps: LocatorSpec[] = [];
  const filters: LocatorSpec[] = []; // more conditions on the current element, e.g. `tr:has-text("a"):has-text("b")`
  const listParts: LocatorSpec[] = []; // finished parts of a comma list
  let paren = 0;

  const endStep = () => {
    // Without a query a step would filter the previous matches instead of searching inside them.
    const css = cssParts.trim() || (spec.text === undefined && !spec.textRegex ? '*' : '');
    steps.push(css ? { ...spec, css } : spec, ...filters.splice(0));
    spec = {};
    cssParts = '';
  };
  const endListPart = () => {
    endStep();
    listParts.push(steps.length === 1 ? steps[0] : { chain: [...steps] });
    steps.length = 0;
  };

  let cursor = 0;
  let quote: '"' | "'" | null = null;
  let bracket = 0;
  while (cursor < rest.length) {
    const ch = rest[cursor];
    if (ch === '\\' && !quote) {
      cssParts += rest.slice(cursor, cursor + 2);
      cursor += 2;
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        cssParts += rest.slice(cursor, cursor + 2);
        cursor += 2;
        continue;
      }
      if (ch === quote) quote = null;
      cssParts += ch;
      cursor++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cssParts += ch;
      cursor++;
      continue;
    }
    if (ch === '[') { bracket++; cssParts += ch; cursor++; continue; }
    if (ch === ']') { if (bracket > 0) bracket--; cssParts += ch; cursor++; continue; }
    if (bracket === 0) {
      if (ch === '(') paren++;
      else if (ch === ')') paren--;
      else if (ch === ',' && paren === 0) {
        endListPart();
        cursor += /^,\s*/.exec(rest.slice(cursor))![0].length;
        continue;
      }
    }

    // Combinator after an element that has a text condition: the rest is a new step.
    const scoped = steps.length > 0 || filters.length > 0 || Object.keys(spec).length > 0;
    const combinator = scoped && bracket === 0 && paren === 0
      ? /^\s*([>+~]?)\s*/.exec(rest.slice(cursor))!
      : null;
    if (combinator?.[0] && rest[cursor + combinator[0].length] !== ',') {
      if (combinator[1]) throw unsupportedTextSelector(trimmed, `"${combinator[1]}" cannot follow a text condition.`);
      endStep();
      cursor += combinator[0].length;
      continue;
    }

    if (ch === ':' && bracket === 0) {
      const lowerSlice = rest.slice(cursor).toLowerCase();
      const pseudo = PSEUDOS.find(p => lowerSlice.startsWith(p));
      if (pseudo) {
        if (paren > 0) {
          throw unsupportedTextSelector(trimmed, `${pseudo.slice(0, -1)} cannot be used inside :has(), :not() or :is().`);
        }
        const argStart = cursor + pseudo.length;
        let j = argStart;
        let pQuote: '"' | "'" | null = null;
        let pInRegex = false;
        let pInRegexClass = false;
        let depth = 1;
        while (j < rest.length && depth > 0) {
          const c = rest[j];
          if (pQuote) {
            if (c === '\\') { j += 2; continue; }
            if (c === pQuote) pQuote = null;
            j++;
            continue;
          }
          if (pInRegex) {
            if (c === '\\') { j += 2; continue; }
            if (c === '[') pInRegexClass = true;
            else if (c === ']') pInRegexClass = false;
            else if (c === '/' && !pInRegexClass) pInRegex = false;
            j++;
            continue;
          }
          if (c === '"' || c === "'") { pQuote = c; j++; continue; }
          if (c === '/' && j === argStart) { pInRegex = true; j++; continue; }
          if (c === '(') depth++;
          else if (c === ')') depth--;
          if (depth > 0) j++;
        }
        if (depth !== 0) return null;
        const argContent = rest.slice(argStart, j).trim();
        matchedAny = true;
        if (/[\s>+~,]$/.test(cssParts)) {
          // `main :text("x")`, `ul > :has-text("x")`: this element is written without a tag.
          if (/[>+~,]\s*$/.test(cssParts)) cssParts += '*';
          else endStep();
        }
        const elementSpec = spec;
        const taken = pseudo === ':has-text('
          ? spec.hasText !== undefined || spec.hasTextRegex
          : pseudo === ':has-not-text('
            ? spec.hasNotText !== undefined || spec.hasNotTextRegex
            : spec.text !== undefined || spec.textRegex;
        if (taken && pseudo.startsWith(':has-')) {
          filters.push(spec = {});
        } else if (taken) {
          throw unsupportedTextSelector(trimmed, 'only one of :text(), :text-is() and :text-matches() can be used on an element.');
        }

        if (pseudo === ':text-matches(') {
          // `:text-matches("pattern", "i")` or `:text-matches("pattern")`
          let comma = -1;
          let q: '"' | "'" | null = null;
          for (let k = 0; k < argContent.length; k++) {
            const c = argContent[k];
            if (q) {
              if (c === '\\') { k++; continue; }
              if (c === q) q = null;
              continue;
            }
            if (c === '"' || c === "'") { q = c; continue; }
            if (c === ',') { comma = k; break; }
          }
          const patPart = comma === -1 ? argContent : argContent.slice(0, comma).trim();
          const flagPart = comma === -1 ? '' : argContent.slice(comma + 1).trim();
          const parsedPat = parseMatcherValue(patPart);
          if (!parsedPat || parsedPat.text === undefined) return null;
          let flags = '';
          if (flagPart) {
            const parsedFlags = parseMatcherValue(flagPart);
            if (!parsedFlags || parsedFlags.text === undefined) return null;
            flags = parsedFlags.text;
          }
          try {
            new RegExp(parsedPat.text, flags);
          } catch {
            return null;
          }
          spec.textRegex = { source: parsedPat.text, flags };
        } else {
          const parsed = parseMatcherValue(argContent);
          if (!parsed) return null;
          if (pseudo === ':has-text(') {
            if (parsed.regex) spec.hasTextRegex = parsed.regex;
            else spec.hasText = parsed.text ?? '';
          } else if (pseudo === ':has-not-text(') {
            if (parsed.regex) spec.hasNotTextRegex = parsed.regex;
            else spec.hasNotText = parsed.text ?? '';
          } else if (pseudo === ':text-is(') {
            if (parsed.regex) return null;
            spec.text = parsed.text ?? '';
            spec.exact = true;
            if (parsed.flag === 'i') spec.caseSensitive = false;
          } else if (pseudo === ':text(') {
            if (parsed.regex) spec.textRegex = parsed.regex;
            else {
              spec.text = parsed.text ?? '';
              if (parsed.flag === 's') {
                spec.exact = true;
                spec.caseSensitive = true;
              }
            }
          }
        }
        spec = elementSpec;

        cursor = j + 1;
        continue;
      }
    }

    cssParts += ch;
    cursor++;
  }

  if (!matchedAny) return null;
  if (listParts.length > 0) {
    endListPart();
    // `a:has-text("x"), b:has-text("x")` is one query with one condition.
    const conditions = new Set(listParts.map(part => JSON.stringify({ ...part, css: '' })));
    if (conditions.size > 1 || listParts.some(part => !part.css)) {
      throw unsupportedTextSelector(trimmed, 'the parts of a comma list must have the same text condition.');
    }
    return { ...listParts[0], css: listParts.map(part => part.css).join(', ') };
  }
  if (steps.length > 0 || filters.length > 0) {
    endStep();
    return { chain: steps };
  }
  const cleanCss = cssParts.trim();
  if (cleanCss) spec.css = cleanCss;
  return spec;
}

function parsePlaywrightStep(step: string): LocatorSpec | null {
  const prefixed = extractEnginePrefix(step);
  if (prefixed) {
    const { engine, isInternal, body } = prefixed;
    if (engine === 'role') {
      return parseRoleSelector(body);
    }
    if (engine === 'aria-ref' || engine === 'ref') {
      const norm = normalizeRefId(step);
      if (!norm) return null;
      return {
        ref: norm.ref,
        ...(norm.source === 'ax' ? { refSource: 'ax' } : {}),
      };
    }
    if (engine === 'nth') {
      const t = body.trim();
      if (!/^-?\d+$/.test(t)) return null;
      return { nth: Number.parseInt(t, 10) };
    }
    if (engine === 'css' || engine === 'css:light') {
      const inner = body.trim();
      if (!inner) return null;
      return parsePlaywrightPseudoCss(inner) ?? { css: inner };
    }
    if (engine === 'text') {
      const parsed = parseMatcherValue(body);
      if (!parsed) return null;
      if (parsed.regex) return { textRegex: parsed.regex };
      const text = parsed.text ?? '';
      if (parsed.quoted) {
        if (parsed.flag === 's') return { text, exact: true, caseSensitive: true };
        if (parsed.flag === 'i') {
          return isInternal ? { text } : { text, exact: true, caseSensitive: false };
        }
        return { text, exact: true };
      }
      return { text };
    }
    if (engine === 'label' || engine === 'placeholder' || engine === 'alt' || engine === 'title') {
      const parsed = parseMatcherValue(body);
      if (!parsed) return null;
      const regexKey = `${engine}Regex` as 'labelRegex' | 'placeholderRegex' | 'altRegex' | 'titleRegex';
      if (parsed.regex) return { [regexKey]: parsed.regex };
      return {
        [engine]: parsed.text ?? '',
        ...(parsed.flag === 's' ? { exact: true, caseSensitive: true } : {}),
      };
    }
    if (engine === 'testid' || engine === 'data-testid' || engine === 'data-test-id' || engine === 'data-test') {
      const parsed = parseMatcherValue(body);
      if (!parsed) return null;
      if (parsed.regex) return { testidRegex: parsed.regex };
      if (parsed.flag === 'i') return { testid: parsed.text ?? '', exact: false };
      return { testid: parsed.text ?? '', exact: true };
    }
  }

  return parsePlaywrightPseudoCss(step);
}

function parseChainStep(step: string): LocatorSpec | null {
  const trimmed = step.trim();
  if (!trimmed) return null;
  const pw = parsePlaywrightStep(trimmed);
  if (pw) return pw;
  const ref = normalizeRefId(trimmed);
  if (ref) {
    return {
      ref: ref.ref,
      ...(ref.source === 'ax' ? { refSource: 'ax' } : {}),
    };
  }
  return { css: trimmed };
}

function isPureNthStep(spec: LocatorSpec): boolean {
  const keys = Object.keys(spec);
  return keys.length === 1 && keys[0] === 'nth' && typeof spec.nth === 'number';
}

/**
 * Parse a Playwright selector string into a `LocatorSpec`.
 *
 * Returns `null` if `raw` is plain CSS (or invalid syntax that is not a
 * Playwright selector engine expression).
 */
export function parsePlaywrightSelector(raw: string): LocatorSpec | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const steps = splitSelectorChain(trimmed);
  if (!steps) return null;

  if (steps.length === 1) {
    return parsePlaywrightStep(steps[0]);
  }

  const parsedSteps: LocatorSpec[] = [];
  for (const step of steps) {
    const parsed = parseChainStep(step);
    if (!parsed) return null;
    if (
      isPureNthStep(parsed)
      && parsedSteps.length > 0
      && parsedSteps[parsedSteps.length - 1].nth === undefined
    ) {
      parsedSteps[parsedSteps.length - 1] = {
        ...parsedSteps[parsedSteps.length - 1],
        nth: parsed.nth,
      };
    } else {
      parsedSteps.push(...stepsOf(parsed));
    }
  }

  if (parsedSteps.length === 1) return parsedSteps[0];
  return { chain: parsedSteps };
}

/**
 * Classify any user / LLM target string into:
 *   1. Normalized ref (`12`, `e12`, `[12]`, `@12`, `[ref=e12]`, `aria-ref=e12`, `ax12`, ...)
 *   2. Playwright selector (`role=...`, `text=...`, `label=...`, `button:has-text(...)`, `a >> b`, ...)
 *   3. Plain CSS selector (`.btn`, `#save`, `[data-testid="x"]`, `h1`, ...)
 */
export function parseTargetInput(raw: string): ParsedTarget {
  const ref = normalizeRefId(raw);
  if (ref) {
    return {
      kind: 'ref',
      ref: ref.ref,
      source: ref.source,
      raw,
    };
  }

  const locator = parsePlaywrightSelector(raw);
  if (locator) {
    return {
      kind: 'locator',
      locator,
      raw,
    };
  }

  return {
    kind: 'css',
    selector: raw,
    raw,
  };
}
