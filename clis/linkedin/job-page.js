import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import {
  assertLinkedInAuthenticated, assertSafeLinkedinUrl, decodeLinkedInSafetyUrl, getVoyagerJson, normalizeHttpUrl,
  normalizeWhitespace, requireLinkedInCookie, unwrapEvaluateResult,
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
  const raw = normalizeWhitespace(value);
  const id = /^\d+$/.test(raw) ? raw : jobIdFromUrl(new URL(assertSafeLinkedinUrl(raw, 'job-url')));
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
  const local = el => !el.closest('aside,nav,[role="complementary"],[role="navigation"]');
  const heading = [...doc.querySelectorAll('h1,h2,h3,h4')].filter(local)
    .find(el => norm(el.textContent).toLowerCase() === 'about the job');
  // Nearest (most specific) container led by that heading, avoiding outer
  // wrappers that include unrelated text.
  for (let el = heading?.parentElement; el && el !== doc.parentElement; el = el.parentElement) {
    if (el.matches('div, section, article') && el.querySelector('h1,h2,h3,h4') === heading
        && norm(el.innerText || el.textContent).length > 'About the job'.length)
      return el;
  }
  return [...doc.querySelectorAll('#job-details, .jobs-description-content__text, .jobs-box__html-content, .jobs-description__content')]
    .find(el => local(el) && norm(el.innerText || el.textContent)) || null;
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
  const local = selector => [...root.querySelectorAll(selector)]
    .filter(el => !el.closest('aside,nav,[role="complementary"],[role="navigation"]'));
  const title = local('.job-details-jobs-unified-top-card__job-title, .top-card-layout__title')[0]
    || (location.pathname.startsWith('/jobs/view/') && local('h1')[0]);
  const postings = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let data;
    try { data = JSON.parse(script.textContent); } catch { continue; }
    for (const item of [data].flat().flatMap(x => x?.['@graph'] || x)) {
      if (item?.['@type'] !== 'JobPosting') continue;
      if (item.url) {
        try { if (jobId(new URL(item.url, location.href)) !== id) continue; } catch { continue; }
      } else if (script.closest('aside,nav,[role="complementary"]') || (text(title) && clean(item.title) !== text(title))) {
        continue;
      }
      postings.push(item);
    }
  }
  const linked = postings.filter(item => item.url);
  const candidates = linked.length ? linked : postings;
  const posting = candidates.length === 1 ? candidates[0] : null;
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
  const company = local('a[href*="/company/"]')[0];
  const apply = local('a.jobs-apply-button[href], a[data-tracking-control-name*="apply"][href]')[0]
    || local('a[href]').find(el => /^(?:apply(?: now)?|easy apply|申请|申请职位)$/i.test(text(el)));
  const header = local('.job-details-jobs-unified-top-card, .top-card-layout, .jobs-unified-top-card')[0];
  const summary = clean(card?.tertiaryDescription?.text) || text(header);
  return {
    url: location.href,
    title: clean(posting?.title) || clean(card?.jobPostingTitle) || text(title),
    company: clean(posting?.hiringOrganization?.name) || clean(card?.primaryDescription?.text) || text(company),
    company_url: company?.href || card?.primaryDescription?.attributesV2?.[0]?.detailData?.hyperlink || '',
    location: clean(card?.navigationBarSubtitle || card?.secondaryDescription?.text) ||
      text(local('.topcard__flavor--bullet, .job-details-jobs-unified-top-card__primary-description-container .tvm__text')[0]),
    workplace_type: summary.match(/\b(?:Remote|Hybrid|On-site|Onsite)\b/i)?.[0] || '',
    job_type: clean(posting?.employmentType) || summary.match(/\b(?:Full-time|Part-time|Contract|Temporary|Internship|Volunteer)\b/i)?.[0] || '',
    applicants: summary.match(/(?:Over\s+)?\d[\d,]*\s+(?:applicants?|people clicked apply)/i)?.[0] || '',
    listed: clean(posting?.datePosted) || summary.match(/\d+\s+(?:hours?|days?|weeks?|months?)\s+ago/i)?.[0] || '',
    apply_url: apply?.href || '',
    description: clean(description.content.textContent) || text(findDescription(root)).replace(/^About the job\s*/i, ''),
  };
}

// LinkedIn rotates Voyager decoration ids; keep the one we depend on in one place.
// -76 and -80 answer HTTP 400 for jobPostings (#2788).
const JOB_POSTING_DECORATION_ID = 'com.linkedin.voyager.deco.jobs.web.shared.WebFullJobPosting-65';

// f_WT codes LinkedIn uses for urn:li:fs_workplaceType:<code>.
const WORKPLACE_TYPE_BY_CODE = { 1: 'On-site', 2: 'Remote', 3: 'Hybrid' };

function buildJobPostingPath(jobId) {
  return `/voyager/api/jobs/jobPostings/${encodeURIComponent(jobId)}?decorationId=${encodeURIComponent(JOB_POSTING_DECORATION_ID)}`;
}

function firstUnionMember(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return Object.values(value).find((member) => member && typeof member === 'object' && !Array.isArray(member)) || null;
}

function formatListedAt(value) {
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
}

// Maps a Voyager jobPostings payload to a job-detail row. Accepts both the plain
// JSON shape and the normalized `{ data, included }` shape. Returns null when the
// payload carries no title.
function mapJobPosting(json, jobId) {
  if (!json || typeof json !== 'object') return null;
  const root = typeof json.title === 'string' ? json : (json.data && typeof json.data === 'object' ? json.data : null);
  if (!root) return null;
  const title = normalizeWhitespace(typeof root.title === 'string' ? root.title : '');
  if (!title) return null;
  const ids = [root.entityUrn, root.jobPostingId].filter(value => value != null);
  if (ids.some(value => String(value).split(':').pop() !== jobId)) {
    throw new CommandExecutionError('LinkedIn returned a different job', 'Check the requested job ID.');
  }
  const included = Array.isArray(json.included) ? json.included : [];
  const byUrn = (urn) => (typeof urn === 'string' && urn ? included.find((item) => item && item.entityUrn === urn) : null) || null;

  const companyDetails = firstUnionMember(root.companyDetails);
  const companyEntity = companyDetails?.companyResolutionResult
    || byUrn(companyDetails?.company)
    || byUrn(companyDetails?.['*companyResolutionResult'])
    || null;
  const company = normalizeWhitespace(companyEntity?.name || companyDetails?.companyName || '');
  const companyUrl = typeof companyEntity?.url === 'string' ? companyEntity.url : '';

  const workplaceUrns = Array.isArray(root.workplaceTypes) ? root.workplaceTypes.filter((urn) => typeof urn === 'string') : [];
  const workplaceType = workplaceUrns.map((urn) => normalizeWhitespace(
    root.workplaceTypesResolutionResults?.[urn]?.localizedName
      || byUrn(urn)?.localizedName
      || WORKPLACE_TYPE_BY_CODE[urn.match(/^urn:li:fs_workplaceType:([123])$/)?.[1]]
      || '',
  )).filter(Boolean).join(', ');

  const applyMethod = firstUnionMember(root.applyMethod);
  const applyUrl = typeof applyMethod?.companyApplyUrl === 'string' ? applyMethod.companyApplyUrl
    : (typeof applyMethod?.easyApplyUrl === 'string' ? applyMethod.easyApplyUrl : '');

  return {
    title,
    company,
    company_url: companyUrl,
    location: normalizeWhitespace(typeof root.formattedLocation === 'string' ? root.formattedLocation : ''),
    workplace_type: workplaceType,
    job_type: normalizeWhitespace(typeof root.formattedEmploymentStatus === 'string' ? root.formattedEmploymentStatus : ''),
    // Leave applicants to the rendered page. Clicking Apply and applying differ.
    listed: formatListedAt(root.listedAt),
    apply_url: applyUrl,
    description: normalizeWhitespace(typeof root.description?.text === 'string' ? root.description.text : ''),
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
  // Server-driven pages may expose neither a job title nor a JobPosting.
  // A complete rendered posting needs no additional request.
  if (!row.title) {
    const csrf = await requireLinkedInCookie(page, 'LinkedIn job detail');
    const posting = mapJobPosting(await getVoyagerJson(page, buildJobPostingPath(id), csrf, 'jobPostings'), id);
    if (!posting) throw new CommandExecutionError('LinkedIn jobPostings response had no job title',
      'Check that the job ID corresponds to a visible posting.');
    for (const [key, field] of Object.entries(posting)) {
      if (field) row[key] = field;
    }
  }
  return { ...row, url, apply_url: decodeLinkedinRedirect(row.apply_url) };
}
