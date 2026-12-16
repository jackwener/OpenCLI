import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CommandExecutionError } from '@jackwener/opencli/errors';

const { normalizeProfileReadUrl, normalizeProfile } = await import('./profile-read.js').then((m) => m.__test__);

const windows = [];
afterEach(() => { for (const w of windows.splice(0)) w.close(); });

describe('linkedin profile-read adapter', () => {

  it('normalizes profile url default and explicit /in URL', () => {
    expect(normalizeProfileReadUrl(undefined)).toBe('https://www.linkedin.com/in/me/');
    expect(normalizeProfileReadUrl('https://www.linkedin.com/in/gauravsaxena1997?x=1')).toBe('https://www.linkedin.com/in/gauravsaxena1997?x=1');
  });

  it('rejects non-profile URLs', () => {
    expect(() => normalizeProfileReadUrl('https://www.linkedin.com/jobs/')).toThrow(CommandExecutionError);
  });

  it('normalizes duplicated profile text and requires a name', () => {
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

  function fixture(html, { landed = 'https://www.linkedin.com/in/ada/', editor = '' } = {}) {
    const dom = new JSDOM(html, { url: landed, runScripts: 'outside-only' });
    windows.push(dom.window);
    const page = {
      goto: vi.fn(async url => {
        if (!url.includes('/edit/')) return;
        dom.reconfigure({ url });
        dom.window.document.body.innerHTML = editor;
      }),
      wait: vi.fn(), autoScroll: vi.fn(),
      evaluate: vi.fn(async script => dom.window.eval(script)),
    };
    return { page, read: async (args = { 'profile-url': 'https://www.linkedin.com/in/ada/' }) =>
      (await getRegistry().get('linkedin/profile-read').func(page, args))[0] };
  }

  it('uses the classic profile card and ignores duplicated labels and sidebars', async () => {
    const { page, read } = fixture(`
      <header><div role="status">11 suggestions available</div></header>
      <main>
        <section class="pv-top-card">
          <h1>Ada Test<svg><title>Verified</title></svg></h1>
          <div class="text-body-medium break-words">Founder</div>
          <span class="text-body-small inline t-black--light">Montevideo, Uruguay</span>
          <a href="/in/ada/overlay/contact-info/">Contact info</a>
        </section>
        <section><h2><span aria-hidden="true">Experience</span><span class="visually-hidden">Experience</span></h2>
          <ul><li>Engineer<span class="visually-hidden">Engineer</span></li><li>Acme</li></ul>
          <a href="/in/ada/details/experience/">Show all 11 experiences</a></section>
        <section><div id="education"></div><h2>教育经历</h2><p>University A</p></section>
        <aside><section><h2>Featured</h2><p>Other Person</p></section></aside>
      </main>`);
    expect(await read()).toMatchObject({
      name: 'Ada Test', headline: 'Founder', location: 'Montevideo, Uruguay',
      experience: 'Engineer Acme', education: 'University A', featured: '', about_character_count: '',
    });
    expect(page.goto).toHaveBeenCalledTimes(1);
  });

  it('keeps nested section headers, skills and titles in their own cards', async () => {
    const { read } = fixture(`
      <div role="main">
        <div componentkey="profile.card.topcard">
          <h2>Ada Test</h2><span>· 2nd</span><div aria-live="polite">Suggestions</div>
          <p>Co<!-- -->-founder</p><div><span>新竹</span> · <a href="/in/ada/overlay/contact-info/">联系方式</a></div>
        </div>
        <div componentkey="profile.card.about">
          <div componentkey="about.header"><h2>About</h2><button>Edit</button></div>
          <p>Show all teams how to build.</p><div><span>Top skills</span><span>TypeScript • Go</span></div>
        </div>
        <div componentkey="experience-card">
          <div componentkey="experience-header"><p>Experience</p><button>Edit</button></div>
          <div componentkey="experience-item-1"><p>Services</p><p>Engineering Lead</p></div>
        </div>
        <div data-view-name="profile-card"><h2>Education</h2><p>Institute B</p></div>
        <div componentkey="profile.card.featured"><p>精选</p><p>Paper</p></div>
      </div>`);
    expect(await read()).toMatchObject({
      name: 'Ada Test', headline: 'Co-founder', location: '新竹',
      about: 'Show all teams how to build.', about_skills: 'TypeScript; Go',
      experience: 'Services Engineering Lead', services: '', education: 'Institute B', featured: 'Paper',
    });
  });

  it('leaves missing headline blank and excludes unrelated cards', async () => {
    const { read } = fixture(`<main>
      <div componentkey="topcard"><p>Ada Test</p>
        <div><span>Oslo, Norway</span> · <a href="/in/ada/overlay/contact-info/">Contact info</a></div>
        <p>Chris and 4 other mutual connections</p><p>500+ connections</p></div>
      <div><h3>Experience</h3><p>Design</p></div><div><h3>Education</h3><p>School</p></div>
    </main>`);
    expect(await read()).toMatchObject({ name: 'Ada Test', headline: '', location: 'Oslo, Norway', experience: 'Design', education: 'School' });
  });

  it.each([{}, { 'profile-url': 'https://www.linkedin.com/in/me/' }])('does not erase public About when the self editor is empty (%j)', async args => {
    const { page, read } = fixture('<main><section><h1>Ada Test</h1></section><section><h2>About</h2><p>Visible.</p></section></main>',
      { editor: '<dialog open><div contenteditable="true"></div></dialog><div contenteditable="true"><p>Chat</p></div>' });
    expect(await read(args)).toMatchObject({ about: 'Visible.' });
    expect(page.goto).toHaveBeenLastCalledWith('https://www.linkedin.com/in/ada/edit/forms/summary/new/');
  });

  it('keeps a flex row intact and excludes the contact link when no location is shown', async () => {
    const { read } = fixture(`<main><section>
      <div role="status"><span>Suggestions</span></div>
      <h1>Ada Test</h1>
      <div style="display: flex"><span>Founder</span><span> · </span><span>Acme</span></div>
      <p><a href="/in/ada/overlay/contact-info/">Contact info</a></p>
    </section></main>`);
    expect(await read()).toMatchObject({ name: 'Ada Test', headline: 'Founder · Acme', location: '' });
  });

  it('does not guess an unlabelled single field is a headline or location', async () => {
    const { read } = fixture('<main><section><h1>Ada Test</h1><p>Copenhagen, Denmark</p><p>500+ connections</p></section></main>');
    expect(await read()).toMatchObject({ headline: '', location: '' });
  });

  it('merges an editor only when it is showing the requested About form', async () => {
    const { read } = fixture('<main><section><h1>Ada Test</h1></section><section><h2>About</h2><p>Visible.</p></section></main>',
      { editor: '<dialog open><div contenteditable="true"><p>Longer summary</p></div><span>14/2,600</span></dialog>' });
    expect(await read({})).toMatchObject({ about: 'Longer summary', about_character_count: '14/2,600' });
  });

  it('does not promote the first section title to a missing name', async () => {
    const { read } = fixture('<main><section><h2>Experience</h2><p>Analyst</p></section></main>');
    await expect(read()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
  });

  it('does not read a different profile after navigation', async () => {
    const { read, page } = fixture('<main><section><h1>Wrong profile</h1></section></main>',
      { landed: 'https://www.linkedin.com/in/other/' });
    await expect(read()).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(page.goto).toHaveBeenCalledTimes(1);
  });

  it('never opens the About editor on a non-profile landing', async () => {
    const { read, page } = fixture('<main><section><h1>Feed</h1></section></main>',
      { landed: 'https://www.linkedin.com/feed/' });
    await expect(read({})).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
    expect(page.goto).toHaveBeenCalledTimes(1);
  });
});
