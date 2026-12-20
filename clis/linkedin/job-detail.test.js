import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError } from '@jackwener/opencli/errors';
import './job-detail.js';

const { normalizeJobUrl, decodeLinkedinRedirect, normalizeDetail } = await import('./job-detail.js').then((m) => m.__test__);

const windows = [];
afterEach(() => { for (const w of windows.splice(0)) w.close(); });

describe('linkedin job-detail adapter', () => {
  const command = getRegistry().get('linkedin/job-detail');

  it('normalizes exact LinkedIn job urls', () => {
    expect(normalizeJobUrl('https://www.linkedin.com/jobs/view/123456?x=1')).toBe('https://www.linkedin.com/jobs/view/123456/');
  });

  it('rejects non-job URLs', () => {
    expect(() => normalizeJobUrl('https://www.linkedin.com/feed/')).toThrow(ArgumentError);
    expect(() => normalizeJobUrl('https://example.com/jobs/view/1')).toThrow(ArgumentError);
  });

  it('decodes LinkedIn redirect apply urls', () => {
    expect(decodeLinkedinRedirect('https://www.linkedin.com/redir/redirect/?url=https%3A%2F%2Fexample.com%2Fapply')).toBe('https://example.com/apply');
    expect(decodeLinkedinRedirect('https://www.linkedin.com/redir/redirect/?url=javascript%3Aalert(1)')).toBe('');
    expect(decodeLinkedinRedirect('javascript:alert(1)')).toBe('');
  });

  it('requires stable title in extracted detail', () => {
    expect(() => normalizeDetail({ title: '' })).toThrow(CommandExecutionError);
    expect(normalizeDetail({ title: 'Senior Engineer', company: 'Acme', description: 'Build things' }))
      .toMatchObject({ title: 'Senior Engineer', company: 'Acme', description: 'Build things' });
  });

  function jobPage(html, landedUrl) {
    const dom = new JSDOM(html, { url: 'https://www.linkedin.com/jobs/view/123/', runScripts: 'outside-only' });
    windows.push(dom.window);
    const unrelated = vi.fn();
    dom.window.document.querySelector('aside button')?.addEventListener('click', unrelated);
    const page = {
      goto: vi.fn(async url => dom.reconfigure({ url: landedUrl || url })),
      wait: vi.fn(), sleep: vi.fn(),
      evaluate: vi.fn(async script => dom.window.eval(script)),
    };
    return { page, unrelated, window: dom.window };
  }

  it('reads only the requested public JobPosting, without clicking unrelated controls', async () => {
    const { page, unrelated } = jobPage(`
      <aside><button>More</button></aside>
      <script type="application/ld+json">{"@type":"WebSite","description":"Other"}</script>
      <script type="application/ld+json">{"@graph":[
        {"@type":"JobPosting","url":"https://www.linkedin.com/jobs/view/89/","title":"Incorrect"},
        {"@type":"JobPosting","url":"https://www.linkedin.com/jobs/view/123/","title":"Engineer",
          "description":"<p>Design &amp; code</p><p>Build systems</p>","hiringOrganization":{"name":"Acme"}}
      ]}</script>`);
    const [row] = await command.func(page, { 'job-url': 'https://www.linkedin.com/jobs/view/engineer-at-acme-123/' });
    expect(row).toMatchObject({ title: 'Engineer', description: 'Design & code Build systems', company: 'Acme' });
    expect(unrelated).not.toHaveBeenCalled();
    expect(page.goto).toHaveBeenCalledTimes(1);
  });

  it('does not combine the current job with an unrelated recommendation or heading', async () => {
    const { page, unrelated } = jobPage(`<aside><button>Show more</button><h1>Global nav</h1></aside>
      <main><h1>Analyst</h1><div id="job-details">Analyse trends.</div>
      <script type="application/ld+json">{"@type":"JobPosting","title":"Unrelated",
        "url":"https://www.linkedin.com/jobs/view/999/","description":"Not this job"}</script></main>`);
    const [row] = await command.func(page, { 'job-url': 'https://www.linkedin.com/jobs/search/?currentJobId=123' });
    expect(row).toMatchObject({ title: 'Analyst', description: 'Analyse trends.' });
    expect(unrelated).not.toHaveBeenCalled();
  });

  it('keeps a public JobPosting readable with a sign-in link in the navigation', async () => {
    const { page } = jobPage('<title>Sign in | LinkedIn</title><main><h1>Engineer</h1><div id="job-details">Build.</div></main>');
    const [row] = await command.func(page, { 'job-url': 'https://www.linkedin.com/jobs/view/123/' });
    expect(row).toMatchObject({ title: 'Engineer', description: 'Build.' });
  });

  it('does not replace the rendered job with an unlinked recommendation', async () => {
    const { page } = jobPage(`<main><h1>Analyst</h1><div id="job-details">Forecast trends.</div>
      <script type="application/ld+json">{"@type":"JobPosting","title":"Other role","description":"Other company"}</script></main>`);
    await expect(command.func(page, { 'job-url': '123' })).resolves.toMatchObject([
      { title: 'Analyst', description: 'Forecast trends.' },
    ]);
  });

  it('prefers a linked posting to an unlinked recommendation or an unrelated Apply button', async () => {
    const { page } = jobPage(`<main><h1>Analyst</h1><div id="job-details">Clipped</div>
      <aside><a href="/company/side/">Side</a><a href="https://example.org/other">Apply</a></aside>
      <script type="application/ld+json">[
        {"@type":"JobPosting","title":"Analyst","url":"/jobs/view/123/","description":"Full description"},
        {"@type":"JobPosting","title":"Other"}
      ]</script></main>`);
    await expect(command.func(page, { 'job-url': '123' })).resolves.toMatchObject([
      { title: 'Analyst', description: 'Full description', company: '', apply_url: '', company_url: '' },
    ]);
  });

  it('does not infer counts, dates or work mode from the description or sidebar', async () => {
    const { page } = jobPage(`<main><h1>Analyst</h1><div id="job-details">Support Hybrid projects.</div>
      <aside>Over 800 applicants · Posted 9 days ago</aside></main>`);
    await expect(command.func(page, { 'job-url': '123' })).resolves.toMatchObject([
      { title: 'Analyst', applicants: '', workplace_type: '', listed: '' },
    ]);
  });

  it('refuses a different landed job', async () => {
    const { page } = jobPage('<main><h1>Other job</h1></main>', 'https://www.linkedin.com/jobs/view/999/');
    await expect(command.func(page, { 'job-url': 'https://www.linkedin.com/jobs/view/123/' }))
      .rejects.toMatchObject({ code: 'COMMAND_EXEC' });
  });

  it.each(['view/123abc', 'search/?currentJobId=123abc', 'search/?currentJobId=1&currentJobId=2'])('rejects ambiguous job ids in %s', path => {
    expect(() => normalizeJobUrl('https://www.linkedin.com/jobs/' + path)).toThrow(ArgumentError);
  });

  function sduiPage(payload, status = 200) {
    const { page, window } = jobPage('<main><div class="top-card-layout">Over 100 people clicked apply</div></main>');
    page.getCookies = vi.fn(async () => [{ name: 'JSESSIONID', value: '"fixture"' }]);
    window.fetch = vi.fn(async () => Response.json(payload, { status }));
    return { page, fetch: window.fetch, document: window.document };
  }

  it('uses the requested ID for a titleless page, preserving the displayed applicant count', async () => {
    const { page, fetch } = sduiPage({
      title: 'Senior Backend Engineer', description: { text: 'Build   the\nplatform.' },
      formattedLocation: 'Berlin, Germany', listedAt: Date.UTC(2026, 10, 3), applies: 0,
      companyDetails: { companyInfo: { companyResolutionResult: { name: 'Acme' } } },
      applyMethod: { offsite: { companyApplyUrl: 'https://careers.example.com/jobs/42' } },
      workplaceTypes: ['urn:li:fs_workplaceType:3'],
    });
    const [row] = await command.func(page, { 'job-url': '123' });
    expect(row).toMatchObject({
      title: 'Senior Backend Engineer', description: 'Build the platform.', company: 'Acme',
      location: 'Berlin, Germany', listed: '2026-11-03', applicants: 'Over 100 people clicked apply',
      url: 'https://www.linkedin.com/jobs/view/123/', apply_url: 'https://careers.example.com/jobs/42',
      workplace_type: 'Hybrid',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, opts] = fetch.mock.calls[0];
    expect(new URL(url).pathname).toBe('/voyager/api/jobs/jobPostings/123');
    expect(opts).toMatchObject({ mode: 'same-origin', redirect: 'error' });
  });

  it('resolves only the posting references and leaves unavailable counts blank', async () => {
    const { page, document } = sduiPage({
      data: {
        title: 'Analyst', entityUrn: 'urn:li:fs_jobPosting:123', workplaceTypes: ['urn:li:fs_workplaceType:2'],
        companyDetails: { details: { company: 'urn:li:fs_normalized_company:1001' } },
        applyMethod: { offsite: { companyApplyUrl: 'javascript:alert(1)' } },
      },
      included: [
        { entityUrn: 'urn:li:fs_normalized_company:999', name: 'Wrong' },
        { entityUrn: 'urn:li:fs_normalized_company:1001', name: 'North' },
        { entityUrn: 'urn:li:fs_workplaceType:2', localizedName: 'Home' },
      ],
    });
    document.body.innerHTML = '<main></main>';
    const [row] = await command.func(page, { 'job-url': 'https://www.linkedin.com/jobs/view/123/' });
    expect(row).toMatchObject({ title: 'Analyst', company: 'North', workplace_type: 'Home', applicants: '', apply_url: '' });
  });

  it.each([
    [401, {}, 'AUTH_REQUIRED', /LinkedIn/i],
    [429, { title: 'Not a posting' }, 'COMMAND_EXEC', /429/],
    [200, { title: 'Other', entityUrn: 'urn:li:fs_jobPosting:999' }, 'COMMAND_EXEC', /different job/],
    [200, { title: 'Ambiguous', entityUrn: 'urn:li:fs_jobPosting:123', jobPostingId: 444 }, 'COMMAND_EXEC', /different job/],
    [200, { data: {} }, 'COMMAND_EXEC', /title/],
  ])('classifies failed or mismatched posting responses (%i, %j)', async (status, body, code, reason) => {
    const { page } = sduiPage(body, status);
    await expect(command.func(page, { 'job-url': 'https://www.linkedin.com/jobs/view/123/' }))
      .rejects.toMatchObject({ code, message: expect.stringMatching(reason) });
  });
});
