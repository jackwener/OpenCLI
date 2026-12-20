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

// Runs in the profile tab. Read each card independently. In particular,
// a job titled "Services" inside Experience is not a second profile section.
function readProfile() {
  const main = document.querySelector('main, [role="main"]');
  if (!main) return null;
  const ignore = 'script,style,svg,template,nav,aside,dialog,[hidden],[inert],.visually-hidden,.sr-only,' +
    '[role="status"],[role="alert"],[aria-live]:not([aria-live="off"]),.pv-text-details__right-panel';
  const styles = new WeakMap();
  const styleOf = node => {
    if (!styles.has(node)) styles.set(node, getComputedStyle(node));
    return styles.get(node);
  };
  const visible = el => {
    if (el.closest(ignore)) return false;
    for (let node = el; node && node !== main; node = node.parentElement) {
      const style = styleOf(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  };
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const text = el => {
    if (!el || !visible(el)) return '';
    const parts = [];
    const walk = node => {
      if (node.nodeType === Node.TEXT_NODE) parts.push(node.data);
      if (node.nodeType !== Node.ELEMENT_NODE || node.matches(ignore + ',button,[role="button"],a[href*="/details/"]')) return;
      if (node !== el && (styleOf(node).display === 'none' || styleOf(node).visibility === 'hidden')) return;
      parts.push(' ');
      for (const child of node.childNodes) walk(child);
      parts.push(' ');
    };
    walk(el);
    return clean(parts.join(''));
  };

  const labels = {
    about: /^(about|个人简介|关于)$/i, experience: /^(experience|工作经历|工作经验)$/i,
    education: /^(education|教育经历|教育背景)$/i, services: /^((providing )?services|服务)$/i,
    featured: /^(featured|精选)$/i,
  };

  const headings = 'h2,h3,[role="heading"]';
  const cards = 'section,.artdeco-card,[data-view-name="profile-card"],[componentkey]';
  const intro = main.querySelector('.pv-top-card, [componentkey$="topcard" i]')
    || main.querySelector('h1')?.closest(cards) || main.querySelector(cards) || main.querySelector('h1')?.parentElement;
  if (!intro) return null;
  const first = selector => [...intro.querySelectorAll(selector)].find(el => visible(el) && text(el));
  const nameNode = first('h1,.text-heading-xlarge,h2,[role="heading"]') || first('p,span');
  if (!nameNode) return null;
  const name = text(nameNode);
  if (!nameNode.matches('h1') && Object.values(labels).some(label => label.test(name))) return null;
  const contact = intro.querySelector('a[href*="/overlay/contact-info"]')
    || [...intro.querySelectorAll('button')].find(el => /^(?:Contact info|联系方式)$/i.test(clean(el.innerText || el.textContent)));
  const locationNode = intro.querySelector('.text-body-small.inline.t-black--light, [data-view-name="profile-location"]');
  const headlineNode = intro.querySelector('.text-body-medium.break-words, .text-body-medium');
  const fields = [...intro.querySelectorAll('p,div,span')].filter(el =>
    !el.contains(nameNode) && !nameNode?.contains(el) && !el.querySelector('p,div,span') &&
    !el.closest('a, button, [role="button"]') && !headlineNode?.contains(el) && visible(el));
  let contactRow = contact?.parentElement;
  if (contactRow?.matches('span') && contactRow.childElementCount === 1) contactRow = contactRow.parentElement;
  const byContact = fields.filter(el => contactRow?.contains(el) && !el.contains(contact) && !contactRow.contains(nameNode)
    && (el.compareDocumentPosition(contact) & Node.DOCUMENT_POSITION_FOLLOWING) && /[\p{L}]/u.test(text(el))).at(-1);
  const rows = new Set();
  for (const field of fields) {
    if (field === byContact || locationNode?.contains(field) || field.contains(contact)) continue;
    const parent = field.parentElement;
    const style = styleOf(parent);
    const flexRow = style.display.includes('flex') && !style.flexDirection.startsWith('column');
    const row = flexRow && !parent.contains(nameNode) ? parent : field;
    if (!row.contains(contact)) rows.add(row);
  }
  const candidates = [...rows].map(text).filter(s => s && s !== name
    && !/^(?:\([^()]*\/[^()]*\))?[·•\s]*(?:[123](?:st|nd|rd)\+?)?$/i.test(s)
    && !/mutual connections?|^\d[\d.,]*\s*[KMB+]?\s*(?:connections?|followers?)\b/i.test(s));
  // A single line of free text can be either field. Do not guess from a
  // dictionary of cities, countries or job titles.
  const paired = candidates.length === 2;
  const headline = text(headlineNode) || ((contact || locationNode || paired) ? candidates[0] || '' : '');
  const location = text(locationNode || byContact) || (headlineNode && candidates.length === 1
    ? candidates[0] : paired && !headlineNode ? candidates[1] : '');

  const result = { profile_url: window.location.href, name, headline, location, about_skills: [] };
  const seen = [];
  for (const heading of main.querySelectorAll(headings + ',[componentkey] > p:first-child')) {
    if (intro.contains(heading) || !visible(heading) || seen.some(card => card.contains(heading))) continue;
    const label = text(heading);
    const single = label.replace(/^(.+?)\s*\1$/, '$1');
    const key = Object.keys(labels).find(k => labels[k].test(single) || heading.closest(cards)?.querySelector('#' + k));
    if (!key || result[key]) continue;
    let card = heading.parentElement;
    while (card && card !== main && text(card) === label) card = card.parentElement;
    if (!card || card === main || card.contains(intro)) continue;
    if (heading.matches('p') && !card.matches(cards)) continue;
    if (card.querySelector('h2') && !heading.matches('h2')) continue;
    const contents = text(card);
    if (!contents.startsWith(label)) continue;
    seen.push(card);
    let body = clean(contents.slice(label.length)).replace(/\s*(?:…|\.{3})\s*(?:see more|展开)$/i, '');
    if (key === 'about') {
      const skills = [...card.querySelectorAll('span,h3,strong,p')].find(el => /^(top skills|热门技能)$/i.test(text(el)));
      if (skills) {
        const block = text(skills.parentElement);
        if (body.endsWith(block)) {
          body = body.slice(0, -block.length).trim();
          result.about_skills = block.slice(text(skills).length).split(/[•·]/).map(clean).filter(Boolean);
        }
      }
    }
    result[key] = body;
  }
  return result;
}

function buildAboutEditExtractionScript(expectedUrl) {
  return String.raw`(() => {
    if (location.origin + location.pathname !== ${JSON.stringify(expectedUrl)}) return {};
    const clean = (s) => String(s || '').replace(/[\u00a0\u202f]+/g, ' ').replace(/\s+/g, ' ').trim();
    const dialog = document.querySelector('dialog[open], [role="dialog"]:not([aria-hidden="true"])');
    if (!dialog) return {};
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
  navigateBefore: false,
  args: [
    { name: 'profile-url', type: 'string', required: false, help: 'LinkedIn /in/<handle>/ profile URL. Defaults to /in/me/.' },
  ],
  columns: ['profile_url', 'name', 'headline', 'location', 'about', 'about_character_count', 'about_skills', 'experience', 'education', 'services', 'featured'],
  func: async (page, args) => {
    if (!page) throw new CommandExecutionError('Browser session required for linkedin profile-read');
    const profileUrl = normalizeProfileReadUrl(args['profile-url']);
    const shouldReadEditor = /^\/in\/me\/?$/.test(new URL(profileUrl).pathname);
    await page.goto(profileUrl);
    await page.wait(5);
    await assertLinkedInAuthenticated(page, 'LinkedIn profile-read');
    await page.autoScroll({ times: 4, delayMs: 700 });
    await page.wait(1);
    const row = normalizeProfile(unwrapEvaluateResult(await page.evaluate(`(${readProfile.toString()})()`)));
    if (!URL.canParse(row.profile_url)) throw new CommandExecutionError('LinkedIn returned an invalid profile URL');
    const landed = new URL(row.profile_url);
    const path = landed.pathname.replace(/\/?$/, '/');
    if (landed.origin !== 'https://www.linkedin.com' || !/^\/in\/[^/]+\/$/.test(path)
        || (!shouldReadEditor && path !== new URL(profileUrl).pathname.replace(/\/?$/, '/'))) {
      throw new CommandExecutionError('LinkedIn did not open the requested profile', 'Check the profile URL and try again.');
    }
    if (shouldReadEditor) {
      const editorUrl = `https://www.linkedin.com${path}edit/forms/summary/new/`;
      await page.goto(editorUrl);
      await page.wait(4);
      await assertLinkedInAuthenticated(page, 'LinkedIn profile-read about editor');
      const edit = unwrapEvaluateResult(await page.evaluate(buildAboutEditExtractionScript(editorUrl)));
      if (normalizeWhitespace(edit?.about)) row.about = normalizeWhitespace(edit.about);
      if (normalizeWhitespace(edit?.about_character_count)) row.about_character_count = normalizeWhitespace(edit.about_character_count);
      if (Array.isArray(edit?.about_skills)) row.about_skills = edit.about_skills.map(normalizeWhitespace).filter(Boolean).join('; ') || row.about_skills;
    }
    return [row];
  },
});

export const __test__ = { normalizeProfileReadUrl, normalizeProfile };
