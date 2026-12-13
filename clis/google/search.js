/**
 * Google Web Search via browser DOM extraction.
 * Uses browser mode to navigate google.com and extract results from the DOM.
 *
 * Extraction strategy (2026-03): Google no longer uses `.g` class containers.
 * Instead, we find all `a` tags containing `h3` within `#rso`, then walk up
 * to the result container (`div.tF2Cxc` or closest `div[data-hveid]`) to find
 * snippets. This approach is resilient to class name changes.
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CliError } from '@jackwener/opencli/errors';

const TBS_RE = /^(?:qdr:)?([dwmy])$/;

function parseTbs(rawTbs) {
    if (rawTbs === undefined || rawTbs === null) return '';
    const normalized = String(rawTbs).trim().toLowerCase();
    const match = TBS_RE.exec(normalized);
    if (!match) {
        throw new ArgumentError(
            `--tbs must be one of: d, w, m, y. Received: "${rawTbs}"`,
            'Use d (past day), w (past week), m (past month), or y (past year)'
        );
    }
    return `qdr:${match[1]}`;
}

function buildSearchUrl(args, tbs) {
    const limit = Math.max(1, Math.min(Number(args.limit), 100));
    const keyword = encodeURIComponent(args.keyword);
    const lang = encodeURIComponent(args.lang);
    let url = `https://www.google.com/search?q=${keyword}&hl=${lang}&num=${limit}`;
    if (tbs) {
        url += `&tbs=${tbs}`;
    }
    return url;
}

const command = cli({
    site: 'google',
    name: 'search',
    access: 'read',
    description: 'Search Google',
    domain: 'google.com',
    strategy: Strategy.PUBLIC,
    browser: true,
    args: [
        { name: 'keyword', positional: true, required: true, help: 'Search query' },
        { name: 'limit', type: 'int', default: 10, help: 'Number of results (1-100)' },
        { name: 'lang', default: 'en', help: 'Language short code (e.g. en, zh)' },
        { name: 'tbs', choices: ['d', 'w', 'm', 'y'], help: 'Time range filter: d (past day), w (past week), m (past month), y (past year)' },
    ],
    columns: ['type', 'title', 'url', 'date', 'snippet'],
    func: async (page, args) => {
        const tbs = parseTbs(args.tbs);
        const url = buildSearchUrl(args, tbs);
        await page.goto(url);
        // Wait until at least one SERP title link is present. On Chrome 148 /
        // Linux Wayland, DOM stability can be reached before #rso anchors are
        // populated, making browser execution look visually correct while the
        // adapter extracts an empty array.
        try {
            await page.wait({ selector: '#rso a h3', timeout: 5 });
        }
        catch {
            await page.wait(2);
        }
        const wrapper = await page.evaluate(`(function() {
        var results = [];
        var seenUrls = {};
        var rso = document.querySelector('#rso');
        if (!rso) return {items: results};

        // -- Featured snippet (scoped to #rso to avoid matching unrelated elements) --
        var featuredEl = rso.querySelector('.xpdopen .hgKElc')
                      || rso.querySelector('.IZ6rdc');
        if (featuredEl) {
          var parentBlock = featuredEl.closest('[data-hveid]') || featuredEl.parentElement;
          var fLink = parentBlock ? parentBlock.querySelector('a[href]') : null;
          var fUrl = fLink ? fLink.href : '';
          if (fUrl) seenUrls[fUrl] = true;
          results.push({
            type: 'snippet',
            title: featuredEl.textContent.trim().slice(0, 200),
            url: fUrl,
            date: '',
            snippet: '',
          });
        }

        var MONTH_RE = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
        var DATE_CORE = '(?:'
          + '\\\\d+\\\\s+(?:sec(?:ond)?|min(?:ute)?|hour|hr|day|week|wk|month|mo|year|yr)s?\\\\s+ago'
          + '|yesterday|today'
          + '|' + MONTH_RE + '\\\\.?\\\\s+\\\\d{1,2}(?:,?\\\\s*\\\\d{4})?'
          + '|\\\\d{1,2}\\\\s+' + MONTH_RE + '\\\\.?\\\\s+\\\\d{4}'
          + '|\\\\d{4}[-/.]\\\\d{1,2}[-/.]\\\\d{1,2}'
          + '|\\\\d+\\\\s*(?:\\u79d2|\\u5206\\u949f|\\u5c0f\\u6642|\\u5c0f\\u65f6|\\u5929|\\u5468|\\u661f\\u671f|\\u500b\\u6708|\\u4e2a\\u6708|\\u5e74)\\u524d'
          + '|\\\\d{4}\\u5e74\\\\d{1,2}\\u6708\\\\d{1,2}\\u65e5|\\\\d{1,2}\\u6708\\\\d{1,2}\\u65e5'
          + ')';
        var EXACT_DATE_RE = new RegExp('^' + DATE_CORE + '$', 'i');
        var LEADING_DATE_RE = new RegExp('^(' + DATE_CORE + ')\\\\s*(?:\\u2014|\\u2013|-|\\u00b7)\\\\s+(.+)$', 'i');

        function extractContainerDate(elRoot) {
          var nodes = elRoot.querySelectorAll('time, .LEwnzc, .YrbPuc, .r0bn4c.rQMQod, span');
          for (var n = 0; n < nodes.length; n++) {
            var node = nodes[n];
            if (node.querySelector('h3') || node.querySelector('a[href]')) continue;
            var raw = (node.textContent || '').replace(/\\s+/g, ' ').trim();
            if (!raw && node.tagName === 'TIME') {
              raw = (node.getAttribute('datetime') || '').trim();
            }
            var cleaned = raw.replace(/\\s*[\\u2014\\u2013\\-\\u00b7]+\\s*$/, '').trim();
            if (cleaned && cleaned.length <= 40 && EXACT_DATE_RE.test(cleaned)) {
              return cleaned;
            }
          }
          return '';
        }

        // -- Standard search results --
        // Strategy: find all links containing h3 within #rso
        var allLinks = rso.querySelectorAll('a');
        for (var i = 0; i < allLinks.length; i++) {
          var link = allLinks[i];
          var h3 = link.querySelector('h3');
          if (!h3) continue;

          var href = link.href || '';
          // Skip non-http, Google internal links, and duplicates
          if (!(href.startsWith('http://') || href.startsWith('https://'))) continue;
          if (href.indexOf('google.com/search') !== -1) continue;
          if (seenUrls[href]) continue;
          seenUrls[href] = true;

          // Walk up to find result container for snippet extraction
          var container = link;
          for (var j = 0; j < 6; j++) {
            if (container.parentElement && container.parentElement !== rso) {
              container = container.parentElement;
            }
            // Stop at a known result boundary
            if (container.getAttribute && container.getAttribute('data-hveid')) break;
          }

          // Find snippet: look for descriptive text, skip breadcrumbs and metadata
          var dateText = extractContainerDate(container);
          var snippetText = '';
          var titleText = h3.textContent.trim();
          var candidates = container.querySelectorAll('span, div');
          for (var k = 0; k < candidates.length; k++) {
            var el = candidates[k];
            if (el.querySelector('h3') || el.querySelector('a[href]')) continue;
            var text = el.textContent.replace(/\\s+/g, ' ').trim();
            if (text.length < 40 || text.length > 500) continue;
            if (text === titleText) continue;
            // Skip URL breadcrumbs (e.g. "https://example.com › path..." or "Site Namehttps://...")
            if (text.indexOf('\u203A') !== -1) continue;
            if (new RegExp('https?://').test(text.slice(0, 60))) continue;
            snippetText = text;
            break;
          }

          var leadingDateMatch = snippetText ? LEADING_DATE_RE.exec(snippetText) : null;
          if (leadingDateMatch) {
            if (!dateText) dateText = leadingDateMatch[1].trim();
            snippetText = leadingDateMatch[2].trim();
          }

          results.push({
            type: 'result',
            title: h3.textContent.trim(),
            url: href,
            date: dateText,
            snippet: snippetText.slice(0, 300),
          });
        }

        // -- People Also Ask --
        var paaContainers = document.querySelectorAll('[data-sgrd="true"]');
        for (var i = 0; i < paaContainers.length; i++) {
          var questionEl = paaContainers[i].querySelector('span.CSkcDe');
          if (questionEl) {
            results.push({
              type: 'paa',
              title: questionEl.textContent.trim(),
              url: '',
              date: '',
              snippet: '',
            });
          }
        }

        return {items: results};
      })()
    `);
        const results = (wrapper && wrapper.items) || [];
        if (results.length === 0) {
            throw new CliError('NOT_FOUND', 'No search results found', 'Try a different keyword or check for CAPTCHA');
        }
        return results;
    },
});

export const __test__ = { command, parseTbs, buildSearchUrl };
