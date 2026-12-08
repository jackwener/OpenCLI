import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

import { CommandExecutionError } from '@jackwener/opencli/errors';
import { getRegistry } from '@jackwener/opencli/registry';
import './profile-read.js';

const {
  buildProfileExtractionScript,
  buildAboutEditExtractionScript,
  normalizeProfileReadUrl,
  resolveAboutEditUrl,
  normalizeProfile,
} = await import('./profile-read.js').then((m) => m.__test__);

function extractFromHtml(html, url = 'https://www.linkedin.com/in/example-user/', title = 'Example User | LinkedIn') {
  const dom = new JSDOM(html, { url, runScripts: 'outside-only' });
  dom.window.document.title = title;
  try {
    return dom.window.eval(buildProfileExtractionScript());
  } finally {
    dom.window.close();
  }
}

describe('linkedin profile-read adapter', () => {

  it('builds browser extraction scripts that parse as JavaScript', () => {
    expect(() => new Function(buildProfileExtractionScript())).not.toThrow();
    expect(() => new Function(buildAboutEditExtractionScript())).not.toThrow();
  });

  it('normalizes profile url default and explicit /in URL', () => {
    expect(normalizeProfileReadUrl(undefined)).toBe('https://www.linkedin.com/in/me/');
    expect(normalizeProfileReadUrl('https://www.linkedin.com/in/gauravsaxena1997?x=1')).toBe('https://www.linkedin.com/in/gauravsaxena1997?x=1');
  });

  it('rejects non-profile URLs', () => {
    expect(() => normalizeProfileReadUrl('https://www.linkedin.com/jobs/')).toThrow(CommandExecutionError);
  });

  it('validates row.profile_url before building the about editor URL', () => {
    const fallback = 'https://www.linkedin.com/in/me/';
    expect(resolveAboutEditUrl('https://www.linkedin.com/in/janedoe/', fallback)).toBe('https://www.linkedin.com/in/janedoe/edit/forms/summary/new/');
    expect(resolveAboutEditUrl('https://www.linkedin.com//evil.com/', fallback)).toBe('https://www.linkedin.com/in/me/edit/forms/summary/new/');
    expect(resolveAboutEditUrl('https://evil.com/in/janedoe/', fallback)).toBe('https://www.linkedin.com/in/me/edit/forms/summary/new/');
    expect(resolveAboutEditUrl('https://www.linkedin.com/feed/', fallback)).toBe('https://www.linkedin.com/in/me/edit/forms/summary/new/');
  });

  it('normalizes duplicated profile text and rejects malformed or array payloads', () => {
    expect(() => normalizeProfile(null)).toThrow(CommandExecutionError);
    expect(() => normalizeProfile([])).toThrow(CommandExecutionError);
    expect(() => normalizeProfile({ name: '' })).toThrow(CommandExecutionError);
    expect(normalizeProfile({
      name: 'AliceAlice',
      headline: 'EngineerEngineer',
      about: '  Builds AI  ',
      about_character_count: '1,100/2,600',
      about_skills: ['AI', 'TypeScript'],
    })).toMatchObject({
      name: 'Alice',
      headline: 'Engineer',
      about: 'Builds AI',
      about_character_count: '1,100/2,600',
      about_skills: 'AI; TypeScript',
    });
  });

  it('extracts duplicated a11y headings, global location, and short headlines on classic profile DOM', () => {
    const html = `
      <!doctype html><html><body>
        <header>
          <div role="status" aria-live="polite">11 suggestions available, use up and down arrow keys to navigate</div>
        </header>
        <main>
          <section class="artdeco-card pv-top-card">
            <h1>Jane Doe</h1>
            <div class="text-body-medium break-words">Founder</div>
            <div class="mt2">
              <span class="text-body-small inline t-black--light break-words">San Francisco, California, United States</span>
              <span> · </span>
              <a href="/in/janedoe/overlay/contact-info/">Contact info</a>
            </div>
            <div>Alice Smith, Bob Jones and 1 other mutual connection</div>
            <div>500+ connections</div>
          </section>
          <section class="artdeco-card">
            <div id="about" class="pv-profile-card__anchor"></div>
            <h2><span aria-hidden="true">About</span><span class="visually-hidden">About</span></h2>
            <div>
              <span aria-hidden="true">Add resilience to payment pipelines.</span>
              <span class="visually-hidden">Add resilience to payment pipelines.</span>
            </div>
            <div><span>Top skills</span><span>TypeScript • Distributed Systems</span></div>
          </section>
          <section class="artdeco-card">
            <div id="experience" class="pv-profile-card__anchor"></div>
            <header><h2><span aria-hidden="true">Experience</span><span class="visually-hidden">Experience</span></h2></header>
            <ul>
              <li>
                <span aria-hidden="true">Founder</span><span class="visually-hidden">Founder</span>
                <span aria-hidden="true">Acme Corp · Full-time</span><span class="visually-hidden">Acme Corp · Full-time</span>
                <span aria-hidden="true">Jan 2022 - Present</span><span class="visually-hidden">Jan 2022 - Present</span>
              </li>
            </ul>
            <a href="/in/janedoe/details/experience/">Show all 11 experiences</a>
          </section>
          <section class="artdeco-card">
            <div id="education" class="pv-profile-card__anchor"></div>
            <h2><span aria-hidden="true">Education</span><span class="visually-hidden">Education</span></h2>
            <ul>
              <li>
                <span aria-hidden="true">MIT</span><span class="visually-hidden">MIT</span>
                <span aria-hidden="true">B.S. Computer Science</span><span class="visually-hidden">B.S. Computer Science</span>
              </li>
            </ul>
          </section>
          <section class="artdeco-card">
            <div id="services" class="pv-profile-card__anchor"></div>
            <h2><span aria-hidden="true">Providing services</span><span class="visually-hidden">Providing services</span></h2>
            <div>Technical Advisory · Architecture Reviews</div>
          </section>
          <section class="artdeco-card">
            <h2><span aria-hidden="true">Featured</span><span class="visually-hidden">Featured</span></h2>
            <div>Systems Design Talk</div>
          </section>
        </main>
        <aside>
          <section>
            <h2>More profiles for you</h2>
            <div>Other Person</div>
          </section>
        </aside>
      </body></html>
    `;

    const raw = extractFromHtml(html, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn');
    const profile = normalizeProfile(raw);

    expect(profile).toMatchObject({
      profile_url: 'https://www.linkedin.com/in/janedoe/',
      name: 'Jane Doe',
      headline: 'Founder',
      location: 'San Francisco, California, United States',
      about: 'Add resilience to payment pipelines.',
      about_skills: 'TypeScript; Distributed Systems',
      experience: 'Founder Acme Corp · Full-time Jan 2022 - Present',
      education: 'MIT B.S. Computer Science',
      services: 'Technical Advisory · Architecture Reviews',
      featured: 'Systems Design Talk',
    });
  });

  it('extracts SDUI profiles without <section> or <h1> and never leaks ARIA live regions or mutual connections into headline', () => {
    const html = `
      <!doctype html><html><body>
        <header>
          <nav>Home My Network Jobs</nav>
          <div role="status" aria-live="polite">11 suggestions available, use up and down arrow keys to navigate</div>
        </header>
        <main>
          <div componentkey="com.linkedin.sdui.profile.card.topcard">
            <div>
              <h2>Alex Chen</h2>
              <span>(He/Him)</span>
              <span>· 2nd</span>
              <p>Staff Engineer</p>
              <div>
                <span>London, England, United Kingdom</span>
                <span> · </span>
                <a href="/in/alexchen/overlay/contact-info/">Contact info</a>
              </div>
              <p>Alice, Bob and 1 other mutual connection</p>
              <p>500+ connections</p>
              <button>Connect</button>
              <button>Message</button>
            </div>
          </div>
          <div componentkey="com.linkedin.sdui.profile.card.about">
            <h2>About</h2>
            <p>Distributed systems and developer tools. ...see more</p>
          </div>
          <div componentkey="com.linkedin.sdui.profile.card.experience">
            <h2>Experience</h2>
            <div>
              <p>Staff Engineer</p>
              <p>CloudCo · Full-time</p>
              <p>2021 - Present</p>
            </div>
            <a href="/in/alexchen/details/experience/">Show all 5 experiences</a>
          </div>
          <div componentkey="com.linkedin.sdui.profile.card.education">
            <h2>Education</h2>
            <div>
              <p>Imperial College London</p>
              <p>MEng Computing</p>
            </div>
          </div>
        </main>
        <aside>
          <div>
            <h2>People also viewed</h2>
            <p>Someone Else</p>
          </div>
        </aside>
      </body></html>
    `;

    const raw = extractFromHtml(html, 'https://www.linkedin.com/in/alexchen/', '(3) Alex Chen | LinkedIn');
    const profile = normalizeProfile(raw);

    expect(profile).toMatchObject({
      name: 'Alex Chen',
      headline: 'Staff Engineer',
      location: 'London, England, United Kingdom',
      about: 'Distributed systems and developer tools.',
      experience: 'Staff Engineer CloudCo · Full-time 2021 - Present',
      education: 'Imperial College London MEng Computing',
    });
    expect(profile.headline).not.toContain('suggestions available');
    expect(profile.headline).not.toContain('mutual connection');
  });

  it('ignores SVG titles, CSS-hidden dropdown menus, closed dialogs, and preserves aria-live="off"', () => {
    const html = `
      <!doctype html><html><head>
        <style>.hidden-menu{display:none}</style>
      </head><body>
        <main>
          <section>
            <h1>Jane Doe<svg><title>Verified</title></svg></h1>
            <div><svg><title>Badge icon</title></svg></div>
            <div class="hidden-menu"><div>Send profile in a message</div><div>About this profile</div></div>
            <dialog><p>Closed modal text</p></dialog>
            <div aria-live="off">Staff Engineer</div>
            <div><span>Berlin, Germany</span> · <a href="/in/janedoe/overlay/contact-info/">Contact info</a></div>
          </section>
        </main>
      </body></html>
    `;
    const profile = normalizeProfile(extractFromHtml(html, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(profile.name).toBe('Jane Doe');
    expect(profile.headline).toBe('Staff Engineer');
    expect(profile.location).toBe('Berlin, Germany');
  });

  it('does not swap headline and location when Contact info follows a dot separator inside a details sub-wrapper', () => {
    const html = `
      <!doctype html><html><body>
        <main>
          <div componentkey="topcard">
            <div><h2>Jane Doe</h2></div>
            <div class="details">
              <p>Staff Engineer</p>
              <div><span>London, England, United Kingdom</span><span> · </span><a href="/in/janedoe/overlay/contact-info/">Contact info</a></div>
            </div>
          </div>
        </main>
      </body></html>
    `;
    const profile = normalizeProfile(extractFromHtml(html, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(profile.headline).toBe('Staff Engineer');
    expect(profile.location).toBe('London, England, United Kingdom');

    const noLocHtml = `
      <!doctype html><html><body>
        <main>
          <div componentkey="topcard">
            <div><h2>Jane Doe</h2></div>
            <div class="details">
              <p>Staff Engineer</p>
              <p><a href="/in/janedoe/overlay/contact-info/">Contact info</a></p>
            </div>
          </div>
        </main>
      </body></html>
    `;
    const noLoc = normalizeProfile(extractFromHtml(noLocHtml, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(noLoc.headline).toBe('Staff Engineer');
    expect(noLoc.location).toBe('');
  });

  it('handles React comment-split text nodes and CSS flex-column layouts without corrupting text or stats', () => {
    const reactHtml = `
      <!doctype html><html><body>
        <main>
          <section>
            <h1>Jane Doe</h1>
            <p>Co<!-- -->-<!-- -->founder</p>
            <p>Berlin<!-- -->, <!-- -->Germany</p>
            <p>500<!-- -->+ connections</p>
          </section>
        </main>
      </body></html>
    `;
    const reactProfile = normalizeProfile(extractFromHtml(reactHtml, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(reactProfile.headline).toBe('Co-founder');
    expect(reactProfile.location).toBe('Berlin, Germany');

    const noHeadlineStatsHtml = `
      <!doctype html><html><body>
        <main>
          <section>
            <h1>Jane Doe</h1>
            <div><span>Oslo<!-- -->, <!-- -->Norway</span> · <a href="/in/janedoe/overlay/contact-info/">Contact info</a></div>
            <p>500<!-- -->+ connections</p>
            <p>12K followers</p>
          </section>
        </main>
      </body></html>
    `;
    const noHeadlineStats = normalizeProfile(extractFromHtml(noHeadlineStatsHtml, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(noHeadlineStats.location).toBe('Oslo, Norway');
    expect(noHeadlineStats.headline).toBe('');

    const flexColHtml = `
      <!doctype html><html><head>
        <style>.col{display:flex;flex-direction:column}</style>
      </head><body>
        <main>
          <div componentkey="topcard" class="col">
            <span>Jane Doe</span>
            <span>Staff Engineer</span>
            <span>Berlin, Germany</span>
          </div>
        </main>
      </body></html>
    `;
    const flexCol = normalizeProfile(extractFromHtml(flexColHtml, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(flexCol.name).toBe('Jane Doe');
    expect(flexCol.headline).toBe('Staff Engineer');
    expect(flexCol.location).toBe('Berlin, Germany');
  });

  it('filters inline pronouns, right-panel company links, and handles international locations and multi-line headlines', () => {
    const classicPronounsHtml = `
      <!doctype html><html><body>
        <main>
          <section class="pv-top-card">
            <div class="pv-text-details__left-panel">
              <h1>Jane Doe</h1>
              <span class="text-body-small v-align-middle t-black--light">(She/Her/Hers)</span>
              <div class="text-body-medium break-words"><p>Founder, CEO</p><p>Building AI</p></div>
              <p>Kuala Lumpur, Federal Territory of Kuala Lumpur, Malaysia</p>
            </div>
            <ul class="pv-text-details__right-panel"><li>Acme, Inc.</li></ul>
          </section>
        </main>
      </body></html>
    `;
    const classicPronouns = normalizeProfile(extractFromHtml(classicPronounsHtml, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(classicPronouns.headline).toBe('Founder, CEO Building AI');
    expect(classicPronouns.location).toBe('Kuala Lumpur, Federal Territory of Kuala Lumpur, Malaysia');

    const companyLinkAndGreaterHtml = `
      <!doctype html><html><body>
        <main>
          <div componentkey="topcard">
            <div><span>Alex Chen</span><span>(He/Him)</span><span>· 2nd</span></div>
            <p>Staff Engineer</p>
            <a href="/company/acme/">Acme, Inc.</a>
            <div><span>Greater London</span><button><span>Contact info</span><span class="visually-hidden">Contact info</span></button></div>
          </div>
        </main>
      </body></html>
    `;
    const greaterLondon = normalizeProfile(extractFromHtml(companyLinkAndGreaterHtml, 'https://www.linkedin.com/in/alexchen/', 'Alex Chen | LinkedIn'));
    expect(greaterLondon.name).toBe('Alex Chen');
    expect(greaterLondon.headline).toBe('Staff Engineer');
    expect(greaterLondon.location).toBe('Greater London');

    const internationalCases = [
      ['Copenhagen, Capital Region of Denmark, Denmark', ''],
      ['Singapore', ''],
      ['São Paulo, Brazil', ''],
      ['Zürich, Switzerland', ''],
    ];
    for (const [place, expectedHeadline] of internationalCases) {
      const html = `<main><section><h1>Lukas Weber</h1><p>${place}</p><p>500+ connections</p></section></main>`;
      const result = normalizeProfile(extractFromHtml(html, 'https://www.linkedin.com/in/lukasweber/', 'Lukas Weber | LinkedIn'));
      expect(result.headline).toBe(expectedHeadline);
      expect(result.location).toBe(place);
    }

    const luxembourgHtml = `<main><section><h1>Lukas Weber</h1><p>Staff Engineer</p><p>Luxembourg</p></section></main>`;
    const lux = normalizeProfile(extractFromHtml(luxembourgHtml, 'https://www.linkedin.com/in/lukasweber/', 'Lukas Weber | LinkedIn'));
    expect(lux.headline).toBe('Staff Engineer');
    expect(lux.location).toBe('Luxembourg');

    const blockContactNoHeadlineHtml = `<main><section><h1>Olav Berg</h1><div>Oslo, Norway</div><div><a href="/in/olavberg/overlay/contact-info/">Contact info</a></div></section></main>`;
    const olav = normalizeProfile(extractFromHtml(blockContactNoHeadlineHtml, 'https://www.linkedin.com/in/olavberg/', 'Olav Berg | LinkedIn'));
    expect(olav.headline).toBe('');
    expect(olav.location).toBe('Oslo, Norway');

    const roleWithCountryHtml = `<main><section><h1>Morgan Reed</h1><p>VP of Sales, United States</p><p>500+ connections</p></section></main>`;
    const roleWithCountry = normalizeProfile(extractFromHtml(roleWithCountryHtml, 'https://www.linkedin.com/in/morganreed/', 'Morgan Reed | LinkedIn'));
    expect(roleWithCountry.headline).toBe('VP of Sales, United States');
    expect(roleWithCountry.location).toBe('');
  });

  it('distinguishes comma-separated headlines from non-Indian locations when Contact info is absent', () => {
    const html = `
      <!doctype html><html><body>
        <main>
          <div data-view-name="profile-card">
            <h2>Kenji Sato</h2>
            <p>Founder, Investor</p>
            <p>Tokyo, Japan</p>
            <p>842 followers</p>
          </div>
          <div data-view-name="profile-card">
            <h2>Experience</h2>
            <p>Managing Partner</p>
            <p>Kanto Ventures</p>
          </div>
        </main>
      </body></html>
    `;

    const raw = extractFromHtml(html, 'https://www.linkedin.com/in/kenjisato/', 'Kenji Sato | LinkedIn');
    const profile = normalizeProfile(raw);

    expect(profile.name).toBe('Kenji Sato');
    expect(profile.headline).toBe('Founder, Investor');
    expect(profile.location).toBe('Tokyo, Japan');
    expect(profile.experience).toBe('Managing Partner Kanto Ventures');
  });

  it('does not leak location or mutual connections into headline when headline is missing', () => {
    const html = `
      <!doctype html><html><body>
        <main>
          <section>
            <h1>Sam Taylor</h1>
            <div>
              <span>Berlin, Germany</span>
              <a href="/in/samtaylor/overlay/contact-info/">Contact info</a>
            </div>
            <div>Chris Lee and 4 other mutual connections</div>
          </section>
        </main>
      </body></html>
    `;

    const raw = extractFromHtml(html, 'https://www.linkedin.com/in/samtaylor/', 'Sam Taylor | LinkedIn');
    const profile = normalizeProfile(raw);

    expect(profile.name).toBe('Sam Taylor');
    expect(profile.location).toBe('Berlin, Germany');
    expect(profile.headline).toBe('');
  });

  it('handles nested componentkey section wrappers, unrecognized sibling h2s, mixed h2/h3, role="main", and About Show-all text', () => {
    const nestedSduiHtml = `
      <!doctype html><html><body>
        <div role="main">
          <div componentkey="shell">
            <div componentkey="topcard">
              <p>Priya Nair, PhD</p>
              <p>Research Scientist</p>
              <p>Austin, Texas, United States</p>
              <button>DeepLab</button>
            </div>
            <div componentkey="sections">
              <div componentkey="exp"><p>Experience</p><p>Designer at Acme</p></div>
              <div componentkey="edu"><p>Education</p><p>UT Austin</p></div>
            </div>
          </div>
        </div>
      </body></html>
    `;
    const nested = normalizeProfile(extractFromHtml(nestedSduiHtml, 'https://www.linkedin.com/in/priyanair/', 'Priya Nair | LinkedIn'));
    expect(nested).toMatchObject({
      name: 'Priya Nair, PhD',
      headline: 'Research Scientist',
      location: 'Austin, Texas, United States',
      experience: 'Designer at Acme',
      education: 'UT Austin',
    });

    const siblingH2Html = `
      <!doctype html><html><body>
        <div role="main">
          <div componentkey="top">
            <h1>Dana Park</h1>
            <p>VP Engineering</p>
            <div id="services"></div>
            <div><span>Toronto, Ontario, Canada</span> · <a href="/in/danapark/overlay/contact-info/">Contact info</a></div>
          </div>
          <div componentkey="about-card">
            <header><h2>About</h2></header>
            <p>Show all teams how to scale distributed systems.</p>
            <div><span>Top skills</span><span>TypeScript</span></div>
          </div>
          <div class="wrapper">
            <div>
              <h2>Experience</h2>
              <h3>Services</h3>
              <p>Platform Engineering Lead</p>
            </div>
            <div>
              <h2>Organizations</h2>
              <p>ACM Member</p>
            </div>
          </div>
        </div>
      </body></html>
    `;
    const siblingH2 = normalizeProfile(extractFromHtml(siblingH2Html, 'https://www.linkedin.com/in/danapark/', 'Dana Park | LinkedIn'));
    expect(siblingH2.about).toBe('Show all teams how to scale distributed systems.');
    expect(siblingH2.about_skills).toBe('TypeScript');
    expect(siblingH2.experience).toBe('Services Platform Engineering Lead');
    expect(siblingH2.services).toBe('');

    const mixedHeadingHtml = `
      <!doctype html><html><body>
        <main>
          <div componentkey="topcard"><p>Jane Doe, PhD</p><p>Research Scientist</p></div>
          <div componentkey="exp-h3"><h3>Experience</h3><p>Staff Scientist at DeepLab</p></div>
          <div componentkey="more"><h2>More profiles for you</h2><p>Other Person</p></div>
        </main>
      </body></html>
    `;
    const mixed = normalizeProfile(extractFromHtml(mixedHeadingHtml, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(mixed.name).toBe('Jane Doe, PhD');
    expect(mixed.headline).toBe('Research Scientist');
    expect(mixed.experience).toBe('Staff Scientist at DeepLab');
  });

  it('handles keyed SDUI headers with Edit/Add buttons, pure-SDUI items named Services, shared h3 wrappers, and Chrome flex-row blockification', () => {
    const keyedHeaderH2Html = `
      <!doctype html><html><body>
        <main>
          <div componentkey="topcard"><h1>Jane Doe</h1><p>Engineer</p></div>
          <div componentkey="com.linkedin.sdui.profile.card.about">
            <div componentkey="com.linkedin.sdui.profile.card.about.header"><h2>About</h2><button>Edit</button></div>
            <div componentkey="com.linkedin.sdui.profile.card.about.body">
              <p>Top skills in distributed systems and cloud infrastructure.</p>
              <div><span>Top skills</span><span>TypeScript • Go</span></div>
            </div>
          </div>
          <div componentkey="com.linkedin.sdui.profile.card.experience">
            <div componentkey="com.linkedin.sdui.profile.card.experience.header"><h2>Experience</h2><button>Add experience</button></div>
            <div componentkey="com.linkedin.sdui.profile.card.experience.list"><p>Staff Engineer</p><p>Acme Corp · Full-time</p></div>
          </div>
        </main>
      </body></html>
    `;
    const keyedH2 = normalizeProfile(extractFromHtml(keyedHeaderH2Html, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(keyedH2.about).toBe('Top skills in distributed systems and cloud infrastructure.');
    expect(keyedH2.about_skills).toBe('TypeScript; Go');
    expect(keyedH2.experience).toBe('Staff Engineer Acme Corp · Full-time');

    const keyedHeaderParagraphHtml = `
      <!doctype html><html><body>
        <main>
          <div componentkey="topcard"><p>Dana Park</p><p>VP Engineering</p></div>
          <div componentkey="experience-card">
            <div componentkey="experience-header"><p>Experience</p><button>Edit</button></div>
            <div componentkey="experience-item-1"><p>Services</p><p>Platform Engineering Lead</p></div>
            <div componentkey="experience-item-2"><p>Staff Engineer</p><p>Acme Corp</p></div>
          </div>
        </main>
      </body></html>
    `;
    const keyedPara = normalizeProfile(extractFromHtml(keyedHeaderParagraphHtml, 'https://www.linkedin.com/in/danapark/', 'Dana Park | LinkedIn'));
    expect(keyedPara.experience).toBe('Services Platform Engineering Lead Staff Engineer Acme Corp');
    expect(keyedPara.services).toBe('');

    const sharedH3Html = `
      <!doctype html><html><body>
        <main>
          <div><h1>Jane Doe</h1><p>Engineer</p></div>
          <div class="sections">
            <div><h3>Experience</h3><p>Engineer at Acme</p></div>
            <div><h3>Education</h3><p>MIT</p></div>
          </div>
          <div><h2>More profiles for you</h2><p>Other Person</p></div>
        </main>
      </body></html>
    `;
    const sharedH3 = normalizeProfile(extractFromHtml(sharedH3Html, 'https://www.linkedin.com/in/janedoe/', 'Jane Doe | LinkedIn'));
    expect(sharedH3.experience).toBe('Engineer at Acme');
    expect(sharedH3.education).toBe('MIT');

    const flexRowBlockifiedHtml = `
      <!doctype html><html><head>
        <style>.row { display: flex; flex-direction: row; } .row > * { display: block; }</style>
      </head><body>
        <main>
          <section>
            <h1>Carlos Ruiz</h1>
            <div class="row"><span>(Él/Lo)</span><span>· 2nd</span></div>
            <div class="row"><span>Founder</span><span> · </span><span>Acme Corp</span></div>
            <div class="row"><span>Antwerp</span><span> · </span><span><a href="/in/carlosruiz/overlay/contact-info/">Contact info</a></span></div>
            <div class="row"><span>500</span><span>+ connections</span></div>
          </section>
        </main>
      </body></html>
    `;
    const flexRow = normalizeProfile(extractFromHtml(flexRowBlockifiedHtml, 'https://www.linkedin.com/in/carlosruiz/', 'Carlos Ruiz | LinkedIn'));
    expect(flexRow.headline).toBe('Founder · Acme Corp');
    expect(flexRow.location).toBe('Antwerp');

    const flexRowNoHeadlineHtml = `
      <!doctype html><html><head>
        <style>.row { display: flex; flex-direction: row; } .row > * { display: block; }</style>
      </head><body>
        <main>
          <section>
            <h1>Carlos Ruiz</h1>
            <div class="row"><span>Antwerp</span><span> · </span><span><a href="/in/carlosruiz/overlay/contact-info/">Contact info</a></span></div>
            <div class="row"><span>500</span><span>+ connections</span></div>
          </section>
        </main>
      </body></html>
    `;
    const flexRowNoHeadline = normalizeProfile(extractFromHtml(flexRowNoHeadlineHtml, 'https://www.linkedin.com/in/carlosruiz/', 'Carlos Ruiz | LinkedIn'));
    expect(flexRowNoHeadline.headline).toBe('');
    expect(flexRowNoHeadline.location).toBe('Antwerp');
  });

  it('extracts About editor dialog content with buildAboutEditExtractionScript', () => {
    const html = `
      <!doctype html><html><body>
        <dialog open>
          <div contenteditable="true">
            <p>First paragraph.</p>
            <p>Second paragraph.</p>
          </div>
          <div role="listitem" aria-label="TypeScript">TypeScript</div>
          <div role="listitem" aria-label="Distributed Systems">Distributed Systems</div>
          <span>34/2,600</span>
        </dialog>
      </body></html>
    `;
    const dom = new JSDOM(html, { url: 'https://www.linkedin.com/in/janedoe/edit/forms/summary/new/', runScripts: 'outside-only' });
    try {
      const result = dom.window.eval(buildAboutEditExtractionScript());
      expect(result).toEqual({
        about: 'First paragraph.\nSecond paragraph.',
        about_skills: ['TypeScript', 'Distributed Systems'],
        about_character_count: '34/2,600',
      });
    } finally {
      dom.window.close();
    }
  });

  it('reads editor on /in/me/ (default or explicit), preserves visible About on empty editor, and skips editor for other profiles', async () => {
    const command = getRegistry().get('linkedin/profile-read');
    const makePage = (aboutEditPayload) => {
      let evalCount = 0;
      return {
        goto: vi.fn().mockResolvedValue(undefined),
        wait: vi.fn().mockResolvedValue(undefined),
        autoScroll: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockImplementation(async () => {
          evalCount += 1;
          if (evalCount === 1) return false; // auth probe on profile
          if (evalCount === 2) {
            return {
              profile_url: 'https://www.linkedin.com/in/janedoe/',
              name: 'Jane Doe',
              headline: 'Founder',
              location: 'San Francisco, California, United States',
              about: 'Visible about bio.',
              about_skills: ['TypeScript'],
              experience: 'Founder Acme Corp',
              education: 'MIT',
              services: '',
              featured: '',
            };
          }
          if (evalCount === 3) return false; // auth probe on editor
          return aboutEditPayload;
        }),
      };
    };

    const emptyEditPage = makePage({ about: '', about_skills: [], about_character_count: '' });
    const [preserved] = await command.func(emptyEditPage, {});
    expect(preserved.about).toBe('Visible about bio.');
    expect(preserved.about_skills).toBe('TypeScript');
    expect(emptyEditPage.goto).toHaveBeenCalledWith('https://www.linkedin.com/in/janedoe/edit/forms/summary/new/');

    const populatedEditPage = makePage({
      about: 'Full editor bio.',
      about_skills: ['TypeScript', 'Rust'],
      about_character_count: '16/2,600',
    });
    const [enriched] = await command.func(populatedEditPage, { 'profile-url': 'https://www.linkedin.com/in/me/' });
    expect(enriched.about).toBe('Full editor bio.');
    expect(enriched.about_skills).toBe('TypeScript; Rust');
    expect(enriched.about_character_count).toBe('16/2,600');

    const otherProfilePage = makePage({});
    const [otherProfile] = await command.func(otherProfilePage, { 'profile-url': 'https://www.linkedin.com/in/janedoe/' });
    expect(otherProfilePage.goto).toHaveBeenCalledTimes(1);
    expect(otherProfile.about).toBe('Visible about bio.');
    expect(otherProfile.about_skills).toBe('TypeScript');
  });

  it('throws CommandExecutionError when profile extraction returns malformed payload', async () => {
    const command = getRegistry().get('linkedin/profile-read');
    let evalCount = 0;
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      wait: vi.fn().mockResolvedValue(undefined),
      autoScroll: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockImplementation(async () => {
        evalCount += 1;
        return evalCount === 1 ? false : null;
      }),
    };
    await expect(command.func(page, {})).rejects.toThrow(CommandExecutionError);
    expect(page.goto).toHaveBeenCalledTimes(1);
  });

});
