import { cli, Strategy } from '@jackwener/opencli/registry';
import { AuthRequiredError, EmptyResultError, LoginWallError } from '@jackwener/opencli/errors';
import {
  classifyPageWall,
  extractBookTitle,
  extractFormats,
  normalizeZlibraryBookUrl,
  probePage,
} from './utils.js';

cli({
  site: 'zlibrary',
  name: 'info',
  access: 'read',
  description: 'Get book details and available download formats from a Z-Library book page',
  domain: 'z-library.sk',
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  args: [
    {
      name: 'url',
      positional: true,
      required: true,
      help: 'Z-Library book page URL (e.g. https://z-library.sk/book/...)',
    },
  ],
  columns: ['title', 'pdf', 'epub', 'url'],
  func: async (page, args) => {
    const url = normalizeZlibraryBookUrl(args.url);

    await page.goto(url, { waitUntil: 'load', settleMs: 3000 });
    await page.wait({ time: 5 });

    const title = await extractBookTitle(page);
    const formats = await extractFormats(page);

    if (!title || (!formats.pdf && !formats.epub)) {
      const probe = await probePage(page);
      const wall = classifyPageWall(probe, url);
      if (wall?.kind === 'auth') {
        throw new AuthRequiredError(
          wall.domain,
          `Z-Library requires login on ${wall.domain}`,
          `Open Chrome and sign in to https://${wall.domain}, then retry.`,
        );
      }
      if (wall?.kind === 'challenge') {
        throw new LoginWallError(
          `Z-Library blocked by challenge/WAF wall: ${wall.summary}`,
          403,
          wall.url,
          wall.preview,
          `Open ${wall.url} in Chrome to complete the challenge, then retry.`,
        );
      }
      throw new EmptyResultError(
        'zlibrary info',
        'Could not extract a book title and download formats. Check the URL, login state, and whether Z-Library changed its page layout.',
      );
    }

    return [
      {
        title,
        pdf: formats.pdf || '',
        epub: formats.epub || '',
        url,
      },
    ];
  },
});
