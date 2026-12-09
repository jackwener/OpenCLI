import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError } from '@jackwener/opencli/errors';
import {
  assertLinkedInAuthenticated,
  assertSafeLinkedinUrl,
  compactRepeatedText,
  normalizeWhitespace,
  unwrapEvaluateResult,
} from './shared.js';

function normalizeProfileReadUrl(value) {
  const url = assertSafeLinkedinUrl(value || 'https://www.linkedin.com/in/me/', 'profile-url', '/in/me/');
  const parsed = new URL(url);
  if (!/^\/in\/[^/?#]+\/?$/.test(parsed.pathname)) {
    throw new CommandExecutionError('LinkedIn profile-read requires a /in/<handle>/ profile URL');
  }
  return parsed.toString();
}

function resolveAboutEditUrl(currentProfileUrl, fallbackProfileUrl) {
  let safeUrl = fallbackProfileUrl;
  const candidate = normalizeWhitespace(currentProfileUrl);
  if (candidate) {
    try {
      const checked = assertSafeLinkedinUrl(candidate, 'profile-url');
      const parsed = new URL(checked);
      if (/^\/in\/[^/?#]+\/?$/.test(parsed.pathname)) {
        safeUrl = checked;
      }
    } catch {}
  }
  const profilePath = new URL(safeUrl).pathname.replace(/\/?$/, '/');
  return new URL(`${profilePath}edit/forms/summary/new/`, 'https://www.linkedin.com').toString();
}

function buildProfileExtractionScript() {
  return String.raw`(() => {
    const clean = (s) => String(s || '').replace(/[\u00a0\u202f]+/g, ' ').replace(/\s+/g, ' ').trim();
    const compact = (s) => {
      const text = clean(s);
      if (!text) return '';
      if (text.length % 2 === 0 && text.slice(0, text.length / 2) === text.slice(text.length / 2)) {
        return text.slice(0, text.length / 2);
      }
      const words = text.split(' ');
      if (words.length % 2 === 0) {
        const half = words.length / 2;
        const left = words.slice(0, half).join(' ');
        if (left === words.slice(half).join(' ')) return left;
      }
      return text;
    };
    const tagOf = (el) => String(el?.tagName || '').toUpperCase();
    const IGNORED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
    const BLOCK_TAGS = new Set([
      'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT',
      'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4',
      'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION',
      'TABLE', 'TBODY', 'TD', 'TH', 'THEAD', 'TR', 'UL',
    ]);
    const CSS_BLOCK_DISPLAYS = new Set([
      'block', 'flex', 'grid', 'list-item', 'table', 'table-row', 'table-caption', 'flow-root',
    ]);
    const CARD_SELECTOR = 'section, [data-view-name="profile-card"], [componentkey], .artdeco-card';
    const KNOWN_SECTION_HEADING_RE = /^(?:about|experience|education|featured|services|providing services|activity|skills|licenses\s*&\s*certifications|projects|publications|honors\s*&\s*awards|recommendations|courses|languages|interests|volunteering|highlights|analytics|resources|organizations|patents|test scores|causes|who your viewers also viewed|more profiles for you|people also viewed|people you may know)$/i;
    const styleCache = new WeakMap();
    const getStyle = (el) => {
      if (!el || el.nodeType !== 1) return null;
      if (styleCache.has(el)) return styleCache.get(el);
      let cs = null;
      try {
        cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      } catch {}
      styleCache.set(el, cs);
      return cs;
    };
    const isIgnoredElement = (el, skipLandmarks = true) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = tagOf(el);
      if (IGNORED_TAGS.has(tag)) return true;
      if (tag === 'DIALOG' && !el.hasAttribute('open')) return true;
      if (el.hasAttribute('hidden')) return true;
      if (el.classList?.contains('visually-hidden') || el.classList?.contains('sr-only') || el.classList?.contains('a11y-text')) return true;
      const ariaLive = (el.getAttribute('aria-live') || '').trim().toLowerCase();
      if (ariaLive && ariaLive !== 'off') return true;
      const role = (el.getAttribute('role') || '').trim().toLowerCase();
      if (role === 'status' || role === 'alert') return true;
      if (skipLandmarks) {
        if (tag === 'ASIDE' || tag === 'NAV') return true;
        if ((tag === 'HEADER' || tag === 'FOOTER') && !el.closest('main, [role="main"]')) return true;
      }
      const inlineStyle = (el.getAttribute('style') || '').toLowerCase();
      if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(inlineStyle)) return true;
      const cs = getStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      return false;
    };
    const isInsideIgnored = (el, stopAt) => {
      let cur = el;
      while (cur && cur !== stopAt && cur.nodeType === 1) {
        if (isIgnoredElement(cur, true)) return true;
        cur = cur.parentElement;
      }
      return false;
    };
    const isVisualBlock = (node) => {
      if (!node || node.nodeType !== 1) return false;
      const tag = tagOf(node);
      if (BLOCK_TAGS.has(tag)) return true;
      const parent = node.parentElement;
      if (parent) {
        const pcs = getStyle(parent);
        if (pcs && (pcs.display === 'flex' || pcs.display === 'inline-flex')) {
          if (pcs.flexDirection === 'column' || pcs.flexDirection === 'column-reverse') {
            return true;
          }
          return false;
        }
      }
      const cs = getStyle(node);
      if (cs && CSS_BLOCK_DISPLAYS.has(cs.display)) return true;
      return false;
    };
    const collectVisibleLines = (root, opts = {}) => {
      if (!root) return [];
      const skipLandmarks = opts.skipLandmarks !== false;
      const skipIntroNoise = opts.skipIntroNoise === true;
      const lines = [];
      let buf = '';
      let lastTextParent = null;
      const flush = () => {
        const line = compact(buf);
        buf = '';
        lastTextParent = null;
        if (!line) return;
        if (lines.length === 0 || lines[lines.length - 1] !== line) {
          lines.push(line);
        }
      };
      const needsSyntheticSpace = (prev, next) => {
        if (!prev || !next) return false;
        if (/\s$/.test(prev) || /^\s/.test(next)) return false;
        if (/^[,.;:!?)\]%+'’\-]/.test(next)) return false;
        if (/[(\['’]$/.test(prev)) return false;
        if (/\p{L}-$/u.test(prev)) return false;
        return true;
      };
      const walk = (node) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const val = node.nodeValue || '';
          if (val) {
            const sameParent = lastTextParent !== null && lastTextParent === node.parentNode;
            buf += (!sameParent && needsSyntheticSpace(buf, val) ? ' ' : '') + val;
            lastTextParent = node.parentNode;
          }
          return;
        }
        if (node.nodeType !== 1) return;
        if (node !== root && isIgnoredElement(node, skipLandmarks)) return;
        const tag = tagOf(node);
        if (skipIntroNoise && node !== root) {
          if (node.classList?.contains('pv-text-details__right-panel')) return;
          const role = (node.getAttribute('role') || '').trim().toLowerCase();
          if (tag === 'BUTTON' || role === 'button') {
            if (!/^contact info$/i.test(visibleText(node))) return;
          }
          if (tag === 'A' && /\/(?:company|school)\//i.test(node.getAttribute('href') || '')) return;
        }
        const isBlock = node !== root && isVisualBlock(node);
        if (isBlock) flush();
        else lastTextParent = null;
        if (tag === 'BR') return;
        for (let child = node.firstChild; child; child = child.nextSibling) {
          walk(child);
        }
        if (isBlock) flush();
        else lastTextParent = null;
      };
      walk(root);
      flush();
      return lines;
    };
    const visibleText = (el) => compact(collectVisibleLines(el, { skipLandmarks: false }).join(' '));
    const main = document.querySelector('main, [role="main"]') || document.body;
    const rawTitleName = compact(clean((document.title || '')
      .replace(/^\(\d+\+?\)\s*/, '')
      .replace(/\s*[|｜]\s*LinkedIn\s*$/i, '')));
    const titleName = /^linkedin$/i.test(rawTitleName) ? '' : rawTitleName;
    const matchesTitleName = (text) => {
      if (!titleName || !text || KNOWN_SECTION_HEADING_RE.test(text)) return false;
      const a = text.toLowerCase();
      const b = titleName.toLowerCase();
      if (a === b) return true;
      if (a.startsWith(b) && /^[\s,(-]/.test(a.slice(b.length))) return true;
      if (b.startsWith(a) && /^[\s,(-]/.test(b.slice(a.length))) return true;
      return false;
    };
    const isTopLevelHeading = (el) => {
      if (!el || isInsideIgnored(el, main)) return false;
      const text = visibleText(el);
      return Boolean(text) && KNOWN_SECTION_HEADING_RE.test(text);
    };
    const primaryHeadingNodes = Array.from(main.querySelectorAll('h2, [role="heading"][aria-level="2"]')).filter((el) => !isInsideIgnored(el, main));
    const fallbackHeadingNodes = Array.from(main.querySelectorAll('h3, [role="heading"]')).filter((el) => !isInsideIgnored(el, main));
    const allMainHeadings = Array.from(main.querySelectorAll('h2, h3, [role="heading"]')).filter((el) => !isInsideIgnored(el, main));
    const primarySectionHeadings = primaryHeadingNodes.filter(isTopLevelHeading);
    const fallbackSectionHeadings = primarySectionHeadings.length > 0 ? [] : fallbackHeadingNodes.filter(isTopLevelHeading);
    let sectionHeadings = primarySectionHeadings.length > 0 ? primarySectionHeadings : fallbackSectionHeadings;
    const SHOW_ALL_NOUNS = 'experiences?|educations?|positions?|roles?|schools?|skills?|projects?|services?|featured|posts?|activity|licenses?|certifications?|honors?|awards?|recommendations?|courses?|languages?|publications?|volunteering|details?|items?';
    const STANDALONE_SHOW_ALL_RE = new RegExp('^show all(?:\\s+\\d+)?(?:\\s+(?:' + SHOW_ALL_NOUNS + ')(?:\\b.*)?)?$', 'i');
    const INLINE_SHOW_ALL_RE = new RegExp('\\s*show all(?:\\s+\\d+)?\\s+(?:' + SHOW_ALL_NOUNS + ')\\b.*$', 'i');
    const isSectionChromeLine = (line) => !line
      || STANDALONE_SHOW_ALL_RE.test(line)
      || /^(?:(?:…|\.\.\.)?\s*(?:see more|more|see less|show less)|edit|add (?:experience|education|position|about|services|featured|profile section|section))$/i.test(line);
    const buildParagraphSectionCards = (excludedNode) => {
      const cards = Array.from(main.querySelectorAll(CARD_SELECTOR)).filter((el) => !isInsideIgnored(el, main));
      const matched = [];
      for (const card of cards) {
        if (excludedNode && (card === excludedNode || card.contains(excludedNode))) continue;
        const cardLines = collectVisibleLines(card);
        const bodyLines = cardLines.slice(1).filter((line) => !isSectionChromeLine(line));
        if (cardLines.length > 1 && KNOWN_SECTION_HEADING_RE.test(cardLines[0]) && bodyLines.length > 0) {
          matched.push({ card, label: cardLines[0].toLowerCase() });
        }
      }
      const dedupedSameLabel = matched.filter(({ card, label }) => !matched.some(
        (other) => other.card !== card && other.label === label && card.contains(other.card),
      ));
      const topLevelCards = dedupedSameLabel.filter(({ card, label }) => !dedupedSameLabel.some(
        (other) => other.card !== card && other.label !== label && other.card.contains(card),
      ));
      return new Map(topLevelCards.map(({ card, label }) => [card, label]));
    };
    let cardHeadMap = new Map();
    if (sectionHeadings.length === 0) {
      cardHeadMap = buildParagraphSectionCards(null);
      sectionHeadings = Array.from(cardHeadMap.keys());
    }
    const countDistinctSectionHeadings = (container) => {
      const seen = new Set();
      for (const h of sectionHeadings) {
        if (container.contains(h)) {
          const label = cardHeadMap.has(h) ? cardHeadMap.get(h) : visibleText(h).toLowerCase();
          if (label) seen.add(label);
        }
      }
      return seen.size;
    };
    const firstSectionHeading = sectionHeadings[0] || null;
    const precedesFirstSection = (el) => {
      if (!firstSectionHeading) return true;
      if (el === firstSectionHeading || firstSectionHeading.contains(el)) return false;
      return Boolean(el.compareDocumentPosition(firstSectionHeading) & 4);
    };
    let nameHeading = Array.from(main.querySelectorAll('h1, .text-heading-xlarge, [class*="heading-xlarge"]'))
      .find((el) => !isInsideIgnored(el, main) && Boolean(visibleText(el))) || null;
    if (!nameHeading && titleName) {
      nameHeading = allMainHeadings.find((el) => matchesTitleName(visibleText(el))) || null;
    }
    if (!nameHeading && titleName) {
      nameHeading = Array.from(main.querySelectorAll('p, span')).find((el) => {
        if (isInsideIgnored(el, main) || el.querySelector('p, div, li, section')) return false;
        return matchesTitleName(visibleText(el));
      }) || null;
    }
    if (!nameHeading) {
      nameHeading = allMainHeadings.find((el) => {
        if (!precedesFirstSection(el)) return false;
        const t = visibleText(el);
        return Boolean(t) && !KNOWN_SECTION_HEADING_RE.test(t);
      }) || null;
    }
    const resolveIntroContainer = () => {
      if (nameHeading) {
        const explicit = nameHeading.closest('section, [data-view-name="profile-card"], .pv-top-card, [class*="top-card"], .artdeco-card');
        if (explicit && explicit !== main && explicit !== document.body && main.contains(explicit) && countDistinctSectionHeadings(explicit) === 0) {
          return explicit;
        }
        let best = nameHeading.parentElement;
        let node = nameHeading.parentElement;
        while (node && node !== main && node !== document.body) {
          if (countDistinctSectionHeadings(node) > 0) break;
          best = node;
          node = node.parentElement;
        }
        if (best && best !== document.body) return best;
      }
      const firstCard = Array.from(main.querySelectorAll(CARD_SELECTOR))
        .find((el) => !isInsideIgnored(el, main) && countDistinctSectionHeadings(el) === 0 && collectVisibleLines(el, { skipIntroNoise: true }).length > 0);
      return firstCard || main;
    };
    const intro = resolveIntroContainer();
    const lines = collectVisibleLines(intro, { skipIntroNoise: true });
    const name = compact(visibleText(nameHeading) || titleName || lines[0] || '');
    const isAriaAnnouncement = (line) => /\bsuggestions?\s+available\b/i.test(line)
      || /use up and down arrow keys/i.test(line);
    const isMutualLine = (line) => /\bmutual connections?\b/i.test(line)
      || /\band\s+\d+\s+others?\s+mutual\b/i.test(line);
    const isSingleBadgeToken = (tok) => {
      const t = clean(tok);
      if (!t) return true;
      if (/^(?:1st|2nd|3rd\+?|out of network)(?:\s+degree connection)?$/i.test(t)) return true;
      if (/^\(?(?:he\/him(?:\/his)?|she\/her(?:\/hers)?|they\/them(?:\/theirs)?|he\/they|she\/they|ze\/hir|xe\/xem|any pronouns)\)?$/i.test(t)) return true;
      if (/^\([\p{L}\p{M}]{1,6}\/[\p{L}\p{M}]{1,6}(?:\/[\p{L}\p{M}]{1,6})?\)$/u.test(t)) return true;
      if (/^(?:verified|premium)$/i.test(t)) return true;
      return false;
    };
    const isStatsOrBadgeLine = (line) => {
      const t = clean(line);
      if (!t) return false;
      if (/^\d[\d,.]*\s*[kmb]?\+?\s+(?:followers?|connections?)\b/i.test(t)) return true;
      const parts = t
        .split(/\s*[·•]\s*/)
        .flatMap((part) => part.split(/(?=\()|(?<=\))/))
        .map(clean)
        .filter(Boolean);
      return parts.length > 0 && parts.every(isSingleBadgeToken);
    };
    const isNameWithBadge = (line) => {
      if (!name) return false;
      const lowerLine = line.toLowerCase();
      const lowerName = name.toLowerCase();
      if (lowerLine === lowerName) return true;
      if (!lowerLine.startsWith(lowerName)) return false;
      const tail = clean(line.slice(name.length));
      return Boolean(tail) && isStatsOrBadgeLine(tail);
    };
    const isIntroChrome = (line) => !line
      || isNameWithBadge(line)
      || line === '·'
      || line === '•'
      || isAriaAnnouncement(line)
      || isMutualLine(line)
      || isStatsOrBadgeLine(line)
      || /^(?:contact info|message|send message|more|more actions|follow|following|unfollow|connect|pending|withdraw|open to|open to work|hiring|add profile section|add section|enhance profile|resources|self employed|show verification badge|verified|highlights|website|visit my website|subscribe|join|sign in|save to pdf|build a resume)$/i.test(line)
      || /^(?:talks about|followed by)\b/i.test(line);
    const isPlausibleLocation = (text) => {
      const value = clean(text).replace(/^[·•\s]+|[·•\s]+$/g, '');
      if (!value || value.length < 2 || value.length >= 120) return false;
      if (value === name || isIntroChrome(value)) return false;
      return true;
    };
    const GEO_HINT_RE = /(?:\bmetropolitan\s+(?:area|region)\b|\bbay\s+area\b|\bmetroplex\b|\bgreater\b|\barea\b|\bregion\b|\bprovince\b|\bprefecture\b|\bterritory\b|\bcounty\b|\bunited states\b|\bunited kingdom\b|\bcanada\b|\baustralia\b|\bgermany\b|\bfrance\b|\bindia\b|\bchina\b|\bjapan\b|\bsingapore\b|\bnetherlands\b|\bswitzerland\b|\bsweden\b|\bnorway\b|\bdenmark\b|\bfinland\b|\bbelgium\b|\baustria\b|\bpoland\b|\bportugal\b|\bgreece\b|\bspain\b|\bitaly\b|\bbrazil\b|\bmexico\b|\bargentina\b|\bchile\b|\bcolombia\b|\bireland\b|\bisrael\b|\bsouth korea\b|\bhong kong\b|\btaiwan\b|\bmalaysia\b|\bindonesia\b|\bthailand\b|\bvietnam\b|\bphilippines\b|\bnew zealand\b|\bsouth africa\b|\bunited arab emirates\b|\buae\b|\bsaudi arabia\b|\bturkey\b|\btürkiye\b|\bluxembourg\b|\bmonaco\b|\biceland\b|\bscotland\b|\bengland\b|\bwales\b|\bcalifornia\b|\btexas\b|\bnew york\b|\bflorida\b|\bwashington\b|\bontario\b|\bquebec\b|\bbritish columbia\b|\blondon\b|\bparis\b|\bberlin\b|\bmunich\b|\bamsterdam\b|\bzürich\b|\bzurich\b|\btokyo\b|\bseoul\b|\bsydney\b|\bmelbourne\b|\btoronto\b|\bvancouver\b|\bdubai\b|\bsão paulo\b|\bsao paulo\b|\bjaipur\b|\bbangalore\b|\bbengaluru\b|\bdelhi\b|\bmumbai\b|\bhyderabad\b|\bpune\b)/iu;
    const STANDALONE_GEO_RE = /^(?:greater\s+[\p{L}\p{M}.'-]+(?:\s+[\p{L}\p{M}.'-]+){0,4}|[\p{L}\p{M}.'-]+(?:\s+[\p{L}\p{M}.'-]+){0,4}\s+(?:metropolitan\s+(?:area|region)|bay\s+area|metroplex)|singapore|hong kong|luxembourg|monaco|taiwan|israel|ireland|switzerland|japan|germany|france|canada|australia|india|china|united states|united kingdom|netherlands|sweden|norway|denmark|finland|belgium|austria|spain|italy|brazil|mexico|south korea|new zealand|united arab emirates|malaysia|indonesia|thailand|vietnam|philippines|portugal|poland|greece|iceland)$/iu;
    const COMMA_PLACE_RE = /^[\p{L}\p{M}.'-]+(?:\s+[\p{L}\p{M}.'-]+){0,5},\s*[\p{L}\p{M}.'-]+(?:\s+[\p{L}\p{M}.'-]+){0,5}(?:,\s*[\p{L}\p{M}.'-]+(?:\s+[\p{L}\p{M}.'-]+){0,5})?$/u;
    const ROLE_WORD_RE = /\b(?:founder|co-founder|ceo|cto|cfo|coo|cio|cmo|cpo|vp|svp|evp|avp|director|manager|engineer|engineering|developer|programmer|designer|lead|head|chief|architect|consultant|analyst|scientist|researcher|professor|student|intern|partner|advisor|investor|specialist|coordinator|executive|officer|president|writer|author|editor|recruiter|recruiting|marketer|marketing|sales|operations|product|technology|strategy|growth|finance|legal|attorney|lawyer|doctor|physician|nurse|teacher|educator|entrepreneur|owner|freelancer|contractor)\b/i;
    const looksLikeLocation = (line) => isPlausibleLocation(line)
      && !/[|@/]|\bat\b/i.test(line)
      && !ROLE_WORD_RE.test(line)
      && (GEO_HINT_RE.test(line) || COMMA_PLACE_RE.test(line));
    const isStandalonePureLocation = (line) => looksLikeLocation(line)
      && (COMMA_PLACE_RE.test(line) || STANDALONE_GEO_RE.test(line));
    const extractDomLocation = () => {
      const classicEl = Array.from(intro.querySelectorAll('.text-body-small.inline.t-black--light, .pv-text-details__left-panel .text-body-small.t-black--light'))
        .find((el) => !isInsideIgnored(el, intro) && isPlausibleLocation(visibleText(el)));
      if (classicEl) return visibleText(classicEl);
      const contactControl = intro.querySelector('a[href*="/overlay/contact-info"]')
        || Array.from(intro.querySelectorAll('a, button, [role="button"]'))
          .find((el) => !isInsideIgnored(el, intro) && /^contact info$/i.test(visibleText(el)))
        || null;
      if (contactControl && !isInsideIgnored(contactControl, intro)) {
        let childInContainer = contactControl;
        let container = contactControl.parentElement;
        let crossedBlockBoundary = false;
        for (let depth = 0; depth < 3 && container && container !== intro; depth++) {
          if (nameHeading && container.contains(nameHeading)) break;
          if (container.querySelector('.text-body-medium')) break;
          if (depth > 0 && isVisualBlock(childInContainer)) crossedBlockBoundary = true;
          const linesBefore = [];
          for (let child = container.firstChild; child; child = child.nextSibling) {
            if (child === childInContainer || (child.nodeType === 1 && child.contains(contactControl))) break;
            if (child.nodeType === 3) {
              const part = clean(child.nodeValue || '');
              if (part) linesBefore.push(part);
            } else if (child.nodeType === 1 && !isIgnoredElement(child, true)) {
              linesBefore.push(...collectVisibleLines(child, { skipIntroNoise: true }));
            }
          }
          for (let j = linesBefore.length - 1; j >= 0; j--) {
            const candidate = clean(linesBefore[j]).replace(/^[·•\s]+|[·•\s]+$/g, '').trim();
            if (!candidate) continue;
            if (!isPlausibleLocation(candidate)) continue;
            if (crossedBlockBoundary) {
              if (looksLikeLocation(candidate)) return candidate;
              const nonChromeCount = linesBefore.filter((l) => !isIntroChrome(clean(l).replace(/^[·•\s]+|[·•\s]+$/g, '').trim())).length;
              if (nonChromeCount >= 2 && !ROLE_WORD_RE.test(candidate)) return candidate;
              break;
            }
            return candidate;
          }
          if (linesBefore.some((l) => Boolean(clean(l).replace(/^[·•\s]+|[·•\s]+$/g, '').trim()))) break;
          childInContainer = container;
          container = container.parentElement;
        }
      }
      for (let i = 0; i < lines.length; i++) {
        const inlineMatch = lines[i].match(/^(.+?)\s*[·•]\s*contact info$/i);
        if (inlineMatch && isPlausibleLocation(inlineMatch[1])) {
          return clean(inlineMatch[1]);
        }
        const looseInlineMatch = lines[i].match(/^(.+?)\s+contact info$/i);
        if (looseInlineMatch && looksLikeLocation(looseInlineMatch[1])) {
          return clean(looseInlineMatch[1]);
        }
        if (/^contact info$/i.test(lines[i]) && i > 0) {
          const prev = lines[i - 1].replace(/\s*[·•]\s*$/g, '').trim();
          if (isPlausibleLocation(prev)) {
            const nonChromeBefore = lines.slice(0, i).filter((l) => !isIntroChrome(l));
            if (looksLikeLocation(prev) || (nonChromeBefore.length >= 2 && !ROLE_WORD_RE.test(prev))) return prev;
          }
        }
      }
      return '';
    };
    const domLocation = extractDomLocation();
    const findHeadlineEl = (selector) => Array.from(intro.querySelectorAll(selector))
      .find((el) => {
        if (isInsideIgnored(el, intro)) return false;
        const text = visibleText(el);
        return text && !isIntroChrome(text) && text !== domLocation;
      }) || null;
    const domHeadlineEl = findHeadlineEl('.text-body-medium.break-words') || findHeadlineEl('.text-body-medium');
    const domHeadlineLines = new Set(domHeadlineEl ? collectVisibleLines(domHeadlineEl, { skipIntroNoise: true }) : []);
    const nameIdx = lines.findIndex((line) => isNameWithBadge(line));
    const introCandidates = (nameIdx >= 0 ? lines.slice(nameIdx + 1) : lines)
      .map((line) => line.replace(/\s*(?:[·•]\s*)?contact info$/i, '').replace(/\s*[·•]\s*$/g, '').trim())
      .filter((line) => !isIntroChrome(line));
    const inferredLocationOnly = !domLocation && !domHeadlineEl && introCandidates.length === 1 && isStandalonePureLocation(introCandidates[0])
      ? introCandidates[0]
      : '';
    const knownLocation = domLocation || inferredLocationOnly;
    const headline = compact(
      (domHeadlineEl ? visibleText(domHeadlineEl) : '')
      || introCandidates.find((line) => line !== knownLocation && line.length >= 2 && line.length < 300)
      || '',
    );
    let headlineEndIdx = headline ? introCandidates.indexOf(headline) : -1;
    if (headlineEndIdx < 0 && domHeadlineLines.size > 0) {
      for (let i = 0; i < introCandidates.length; i++) {
        if (domHeadlineLines.has(introCandidates[i])) headlineEndIdx = i;
      }
    }
    const locationPool = headlineEndIdx >= 0 ? introCandidates.slice(headlineEndIdx + 1) : introCandidates;
    const locationText = knownLocation || locationPool.find((line) => {
      if (line === headline || domHeadlineLines.has(line)) return false;
      return looksLikeLocation(line);
    }) || '';
    const countPeerH2Headings = (container) => {
      const seen = new Set();
      for (const h of primaryHeadingNodes) {
        if (h === nameHeading) continue;
        if (container.contains(h)) {
          const text = visibleText(h).toLowerCase();
          if (text) seen.add(text);
        }
      }
      return seen.size;
    };
    const knownFallbackSectionHeadings = fallbackHeadingNodes.filter(isTopLevelHeading);
    const countPeerFallbackHeadings = (container) => {
      const seen = new Set();
      for (const h of knownFallbackSectionHeadings) {
        if (h === nameHeading) continue;
        if (container.contains(h)) {
          const text = visibleText(h).toLowerCase();
          if (text) seen.add(text);
        }
      }
      return seen.size;
    };
    const resolveHeadingContainer = (heading, headingPattern, peerCounter) => {
      const explicit = heading.closest('section, [data-view-name="profile-card"], .artdeco-card');
      if (explicit && explicit !== main && explicit !== document.body && explicit !== intro && main.contains(explicit)
        && !(nameHeading && explicit.contains(nameHeading))
        && countDistinctSectionHeadings(explicit) <= 1
        && (!peerCounter || peerCounter(explicit) <= 1)) {
        return explicit;
      }
      let best = null;
      let node = heading.parentElement;
      while (node && node !== main && node !== document.body) {
        if (node === intro) break;
        if (countDistinctSectionHeadings(node) > 1) break;
        if (peerCounter && peerCounter(node) > 1) break;
        if (nameHeading && node.contains(nameHeading)) break;
        const nodeLines = collectVisibleLines(node);
        const bodyLines = nodeLines.filter((line) => !headingPattern.test(line) && !isSectionChromeLine(line));
        if (bodyLines.length > 0) {
          best = node;
          if (node.hasAttribute('componentkey')) break;
        }
        node = node.parentElement;
      }
      return best;
    };
    const primarySectionContainers = new Map();
    for (const h of primarySectionHeadings) {
      const text = visibleText(h);
      const pattern = new RegExp('^' + text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') + '$', 'i');
      const container = resolveHeadingContainer(h, pattern, countPeerH2Headings);
      if (container) primarySectionContainers.set(h, container);
    }
    const isInsideOtherPrimarySection = (el, headingPattern) => {
      for (const [h, container] of primarySectionContainers.entries()) {
        if (container.contains(el) && !headingPattern.test(visibleText(h))) return true;
      }
      return false;
    };
    const findSectionContainer = (headingPattern, anchorId) => {
      if (anchorId) {
        const anchor = document.getElementById(anchorId);
        if (anchor && main.contains(anchor) && !isInsideIgnored(anchor, main)) {
          const card = anchor.closest(CARD_SELECTOR);
          if (card && card !== main && card !== document.body && card !== intro && main.contains(card)
            && !(nameHeading && card.contains(nameHeading))
            && countDistinctSectionHeadings(card) <= 1
            && countPeerH2Headings(card) <= 1) {
            return card;
          }
        }
      }
      const primaryMatch = primarySectionHeadings.find((el) => headingPattern.test(visibleText(el))) || null;
      if (primaryMatch) {
        return primarySectionContainers.get(primaryMatch) || resolveHeadingContainer(primaryMatch, headingPattern, countPeerH2Headings);
      }
      const fallbackMatch = fallbackHeadingNodes.find((el) => headingPattern.test(visibleText(el)) && !isInsideOtherPrimarySection(el, headingPattern)) || null;
      if (fallbackMatch) {
        return resolveHeadingContainer(fallbackMatch, headingPattern, countPeerFallbackHeadings);
      }
      if (cardHeadMap.size > 0) {
        for (const [card, label] of cardHeadMap.entries()) {
          if (card !== intro && !(nameHeading && card.contains(nameHeading)) && headingPattern.test(label)) {
            return card;
          }
        }
      }
      const dynamicCards = buildParagraphSectionCards(intro);
      for (const [card, label] of dynamicCards.entries()) {
        if (countDistinctSectionHeadings(card) === 0 && countPeerH2Headings(card) === 0 && headingPattern.test(label)) {
          return card;
        }
      }
      return null;
    };
    const readSectionWithContainer = (headingPattern, anchorId) => {
      const container = findSectionContainer(headingPattern, anchorId);
      if (!container) return { container: null, lines: [] };
      const rawLines = collectVisibleLines(container);
      const filtered = [];
      for (const line of rawLines) {
        if (filtered.length === 0 && headingPattern.test(line)) continue;
        if (isSectionChromeLine(line)) continue;
        const trimmed = clean(line
          .replace(/\s*(?:…|\.\.\.)\s*(?:see\s+)?more$/i, '')
          .replace(INLINE_SHOW_ALL_RE, ''));
        if (trimmed) filtered.push(trimmed);
      }
      return { container, lines: filtered };
    };
    const readSection = (headingPattern, anchorId) => clean(readSectionWithContainer(headingPattern, anchorId).lines.join(' '));
    const { container: aboutContainer, lines: aboutLines } = readSectionWithContainer(/^About$/i, 'about');
    const hasTopSkillsDomLabel = Boolean(aboutContainer && Array.from(aboutContainer.querySelectorAll('h3, h4, strong, span, p, div'))
      .find((el) => !isInsideIgnored(el, aboutContainer) && !el.querySelector('p, div, li, section') && /^top skills\s*:?$/i.test(visibleText(el))));
    let topSkillsIdx = -1;
    for (let i = aboutLines.length - 1; i >= 0; i--) {
      if (/^top skills\s*:?$/i.test(aboutLines[i]) || /^top skills\s*(?::\s*|\s+)(?=.*[•·])/i.test(aboutLines[i])) {
        topSkillsIdx = i;
        break;
      }
    }
    if (topSkillsIdx < 0 && hasTopSkillsDomLabel) {
      for (let i = aboutLines.length - 1; i >= 0; i--) {
        if (/^top skills\s+/i.test(aboutLines[i])) {
          topSkillsIdx = i;
          break;
        }
      }
    }
    const about = clean((topSkillsIdx >= 0 ? aboutLines.slice(0, topSkillsIdx) : aboutLines).join(' '));
    const about_skills = topSkillsIdx >= 0
      ? aboutLines.slice(topSkillsIdx)
        .map((line, idx) => (idx === 0 ? clean(line.replace(/^top skills\s*:?\s*/i, '')) : line))
        .filter(Boolean)
        .flatMap((line) => line.split(/\s*[•·]\s*/))
        .map(clean)
        .filter(Boolean)
      : [];
    const experience = readSection(/^Experience$/i, 'experience');
    const education = readSection(/^Education$/i, 'education');
    const featured = readSection(/^Featured$/i, 'featured');
    const services = readSection(/^(?:Services|Providing services)$/i, 'services');
    return {
      profile_url: window.location.href,
      name,
      headline,
      location: locationText,
      about,
      about_skills,
      experience,
      education,
      services,
      featured,
    };
  })()`;
}

function buildAboutEditExtractionScript() {
  return String.raw`(() => {
    const clean = (s) => String(s || '').replace(/[\u00a0\u202f]+/g, ' ').replace(/\s+/g, ' ').trim();
    const dialog = document.querySelector('dialog') || document;
    const editor = dialog.querySelector('[contenteditable="true"]');
    const about = Array.from(editor?.querySelectorAll('p') || [])
      .map((p) => clean(p.innerText || p.textContent || ''))
      .join('\n')
      .trim();
    const about_skills = Array.from(dialog.querySelectorAll('[role="listitem"][aria-label]'))
      .map((el) => clean(el.getAttribute('aria-label') || ''))
      .filter(Boolean);
    const about_character_count = Array.from(dialog.querySelectorAll('span, p'))
      .map((el) => clean(el.innerText || el.textContent || ''))
      .find((text) => /^\d[\d,]*\/2,600$/.test(text)) || '';
    return { about, about_skills, about_character_count };
  })()`;
}

function normalizeProfile(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new CommandExecutionError('LinkedIn profile-read returned malformed extraction payload');
  }
  const name = compactRepeatedText(row.name);
  if (!name) throw new CommandExecutionError('LinkedIn profile-read could not find a profile name');
  return {
    profile_url: normalizeWhitespace(row.profile_url),
    name,
    headline: compactRepeatedText(row.headline),
    location: normalizeWhitespace(row.location),
    about: normalizeWhitespace(row.about),
    about_character_count: normalizeWhitespace(row.about_character_count),
    about_skills: Array.isArray(row.about_skills) ? row.about_skills.map(normalizeWhitespace).filter(Boolean).join('; ') : '',
    experience: normalizeWhitespace(row.experience),
    education: normalizeWhitespace(row.education),
    services: normalizeWhitespace(row.services),
    featured: normalizeWhitespace(row.featured),
  };
}

cli({
  site: 'linkedin',
  name: 'profile-read',
  access: 'read',
  description: 'Read visible LinkedIn profile sections: headline, About, experience, education, services, and featured sections',
  domain: 'www.linkedin.com',
  strategy: Strategy.COOKIE,
  browser: true,
  args: [
    { name: 'profile-url', type: 'string', required: false, help: 'LinkedIn /in/<handle>/ profile URL. Defaults to /in/me/.' },
  ],
  columns: ['profile_url', 'name', 'headline', 'location', 'about', 'about_character_count', 'about_skills', 'experience', 'education', 'services', 'featured'],
  func: async (page, args) => {
    if (!page) throw new CommandExecutionError('Browser session required for linkedin profile-read');
    const profileUrl = normalizeProfileReadUrl(args['profile-url']);
    const shouldReadEditor = !normalizeWhitespace(args['profile-url']) || new URL(profileUrl).pathname === '/in/me/';
    await page.goto(profileUrl);
    await page.wait(5);
    await assertLinkedInAuthenticated(page, 'LinkedIn profile-read');
    await page.autoScroll({ times: 4, delayMs: 700 });
    await page.wait(1);
    const row = unwrapEvaluateResult(await page.evaluate(buildProfileExtractionScript()));
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new CommandExecutionError('LinkedIn profile-read returned malformed extraction payload');
    }
    let aboutEdit = {};
    if (shouldReadEditor) {
      const aboutEditUrl = resolveAboutEditUrl(row.profile_url, profileUrl);
      await page.goto(aboutEditUrl);
      await page.wait(4);
      await assertLinkedInAuthenticated(page, 'LinkedIn profile-read about editor');
      aboutEdit = unwrapEvaluateResult(await page.evaluate(buildAboutEditExtractionScript()));
    }
    const merged = { ...row };
    if (normalizeWhitespace(aboutEdit?.about)) merged.about = aboutEdit.about;
    if (normalizeWhitespace(aboutEdit?.about_character_count)) merged.about_character_count = aboutEdit.about_character_count;
    if (Array.isArray(aboutEdit?.about_skills) && aboutEdit.about_skills.length > 0) merged.about_skills = aboutEdit.about_skills;
    return [normalizeProfile(merged)];
  },
});

export const __test__ = {
  buildProfileExtractionScript,
  buildAboutEditExtractionScript,
  normalizeProfileReadUrl,
  resolveAboutEditUrl,
  normalizeProfile,
};
