import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import {
  assertLinkedInAuthenticated, assertSafeLinkedinUrl, decodeLinkedInSafetyUrl, normalizeHttpUrl, unwrapEvaluateResult,
} from './shared.js';

// Serialized into the page too. The search link and the canonical posting
// must name a single job even when LinkedIn redirects between layouts.
function jobIdFromUrl(url) {
  if (url.origin !== 'https://www.linkedin.com' && url.origin !== 'https://linkedin.com') return '';
  const viewId = url.pathname.match(/^\/jobs\/view\/(?:[^/]+-)?(\d+)\/?$/)?.[1];
  const ids = url.searchParams.getAll('currentJobId');
  if (ids.length > 1 || (ids.length && !/^\d+$/.test(ids[0]))) return '';
  if (viewId) return ids.length && ids[0] !== viewId ? '' : viewId;
  return /^\/jobs\/search\/?$/.test(url.pathname) ? ids[0] || '' : '';
}

export function normalizeJobUrl(value) {
  const id = jobIdFromUrl(new URL(assertSafeLinkedinUrl(value, 'job-url')));
  if (!id) throw new ArgumentError('job-url must identify one LinkedIn job, e.g. https://www.linkedin.com/jobs/view/123/');
  return 'https://www.linkedin.com/jobs/view/' + id + '/';
}

export function decodeLinkedinRedirect(url) {
  const safe = normalizeHttpUrl(url);
  if (!safe) return '';
  const parsed = new URL(safe);
  if (parsed.origin === 'https://www.linkedin.com' && parsed.pathname === '/redir/redirect/') {
    return normalizeHttpUrl(parsed.searchParams.get('url'));
  }
  return decodeLinkedInSafetyUrl(safe);
}

export function findJobDescriptionRoot(doc) {
  const norm = (v) => (v || '').replace(/\s+/g, ' ').trim();
  const heading = [...doc.querySelectorAll('h1,h2,h3,h4')]
    .find(el => norm(el.textContent).toLowerCase() === 'about the job');
  // Nearest (most specific) container led by that heading, avoiding outer
  // wrappers that include unrelated text.
  for (let el = heading?.parentElement; el && el !== doc.parentElement; el = el.parentElement) {
    if (el.matches('div, section, article') && el.querySelector('h1,h2,h3,h4') === heading
        && norm(el.innerText || el.textContent).length > 'About the job'.length)
      return el;
  }
  return [...doc.querySelectorAll('#job-details, .jobs-description-content__text, .jobs-box__html-content, .jobs-description__content')]
    .find(el => norm(el.innerText || el.textContent)) || null;
}

// Read a single posting without expanding arbitrary "More" buttons or
// fetching the same document a second time outside the browser.
function readPosting(id, jobId, findDescription) {
  if (jobId(new URL(location.href)) !== id) return { changed: true };
  const clean = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  const text = el => clean(el?.innerText || el?.textContent);
  if (document.querySelector('.authwall, form[action*="/login"] input[type="password"]')) return { changed: true };
  const main = document.querySelector('main, [role="main"]') || document.body;
  if (!main) return {};
  const root = main.querySelector('.jobs-search__job-details--container, .jobs-details, .job-view-layout') || main;
  const postings = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try { data = JSON.parse(script.textContent); } catch { continue; }
    for (const item of [data].flat().flatMap(x => x?.['@graph'] || x)) {
      if (item?.['@type'] !== 'JobPosting') continue;
      if (item.url) {
        try { if (jobId(new URL(item.url, location.href)) !== id) continue; } catch { continue; }
      }
      postings.push(item);
    }
  }
  const posting = postings.length === 1 ? postings[0] : null;
  const description = document.createElement('template');
  if (posting?.description) description.innerHTML = clean(posting.description);
  for (const el of description.content.querySelectorAll('script,style')) el.remove();
  for (const el of description.content.querySelectorAll('p,br,li,div')) el.after(' ');

  let card;
  for (const block of document.querySelectorAll('code[id^="bpr-guid-"]')) {
    let data;
    try { data = JSON.parse(block.textContent); } catch { continue; }
    if (!Array.isArray(data?.included)) continue;
    card = data.included.find(x => x?.jobPostingTitle &&
      (x.jobPostingUrn || x.entityUrn || '').toString().split(':').pop() === id);
    if (card) break;
  }
  const company = root.querySelector('a[href*="/company/"]');
  const apply = root.querySelector('a.jobs-apply-button[href], a[data-tracking-control-name*="apply"][href]')
    || [...root.querySelectorAll('a[href]')].find(el => /^(?:apply(?: now)?|easy apply|申请|申请职位)$/i.test(text(el)));
  const header = root.querySelector('.job-details-jobs-unified-top-card, .top-card-layout, .jobs-unified-top-card');
  const summary = clean(card?.tertiaryDescription?.text) || text(header || root);
  const title = root.querySelector('.job-details-jobs-unified-top-card__job-title, .top-card-layout__title')
    || (location.pathname.startsWith('/jobs/view/') && root.querySelector('h1'));
  return {
    url: location.href,
    title: clean(posting?.title) || clean(card?.jobPostingTitle) || text(title),
    company: clean(posting?.hiringOrganization?.name) || clean(card?.primaryDescription?.text) || text(company),
    company_url: company?.href || card?.primaryDescription?.attributesV2?.[0]?.detailData?.hyperlink || '',
    location: clean(card?.navigationBarSubtitle || card?.secondaryDescription?.text) ||
      text(root.querySelector('.topcard__flavor--bullet, .job-details-jobs-unified-top-card__primary-description-container .tvm__text')),
    workplace_type: summary.match(/\b(?:Remote|Hybrid|On-site|Onsite)\b/i)?.[0] || '',
    job_type: clean(posting?.employmentType) || summary.match(/\b(?:Full-time|Part-time|Contract|Temporary|Internship|Volunteer)\b/i)?.[0] || '',
    applicants: summary.match(/(?:Over\s+)?\d[\d,]*\s+(?:applicants?|people clicked apply)/i)?.[0] || '',
    listed: clean(posting?.datePosted) || summary.match(/\d+\s+(?:hours?|days?|weeks?|months?)\s+ago/i)?.[0] || '',
    apply_url: apply?.href || '',
    description: clean(description.content.textContent) || text(findDescription(root)).replace(/^About the job\s*/i, ''),
  };
}

export async function readJobPage(page, value) {
  const url = normalizeJobUrl(value);
  const id = jobIdFromUrl(new URL(url));
  await page.goto(url);
  const script = `(${readPosting.toString()})(${JSON.stringify(id)}, ${jobIdFromUrl.toString()}, ${findJobDescriptionRoot.toString()})`;
  let row;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) await page.sleep(0.5);
    row = unwrapEvaluateResult(await page.evaluate(script));
    if (row?.changed || (!attempt && !row?.description)) await assertLinkedInAuthenticated(page, 'LinkedIn job detail');
    if (row?.changed) throw new CommandExecutionError('LinkedIn navigated away from the requested job', 'Check the posting link and try again.');
    if (row?.title && row.description) break;
  }
  if (!row || typeof row !== 'object') throw new CommandExecutionError('LinkedIn job page returned no data');
  return { ...row, url, apply_url: decodeLinkedinRedirect(row.apply_url) };
}
