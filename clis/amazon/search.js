import { CommandExecutionError } from '@jackwener/opencli/errors';
import { cli, Strategy } from '@jackwener/opencli/registry';
import { RATING_SELECTOR, buildProductUrlForSource, buildProvenance, buildSearchUrl, cleanText, extractAsin, normalizeProductUrl, parsePriceText, parseRatingValue, parseReviewCount, assertUsableState, gotoAndReadState, } from './shared.js';
const SPONSORED_LABEL_PATTERN = /sponsored|スポンサー|gesponsert|sponsorisé|patrocinado|sponsorizzato/i;
function normalizeSearchCandidate(candidate, rank, sourceUrl) {
    const productUrl = normalizeProductUrl(candidate.href);
    const asin = extractAsin(candidate.asin ?? '') ?? extractAsin(productUrl ?? '') ?? null;
    // Sponsored cards link through /sspa/click redirects that hide the ASIN, so keep a
    // canonical product URL only when the href itself identifies a product.
    const canonicalProductUrl = productUrl && extractAsin(productUrl)
        ? productUrl
        : buildProductUrlForSource(asin, sourceUrl);
    const price = parsePriceText(candidate.price_text);
    const ratingText = cleanText(candidate.rating_text) || null;
    const reviewCountText = cleanText(candidate.review_count_text) || null;
    const provenance = buildProvenance(sourceUrl);
    return {
        rank,
        asin,
        title: cleanText(candidate.title) || null,
        product_url: canonicalProductUrl,
        ...provenance,
        price_text: price.price_text,
        price_value: price.price_value,
        currency: price.currency,
        rating_text: ratingText,
        rating_value: parseRatingValue(ratingText),
        review_count_text: reviewCountText,
        review_count: parseReviewCount(reviewCountText),
        is_sponsored: candidate.sponsored === true,
        badges: (candidate.badge_texts ?? []).map((value) => cleanText(value)).filter(Boolean),
    };
}
async function readSearchPayload(page, query) {
    const url = buildSearchUrl(query);
    const state = await gotoAndReadState(page, url, 2500, 'search');
    assertUsableState(state, 'search');
    return await page.evaluate(`
    (() => ({
      href: window.location.href,
      cards: Array.from(document.querySelectorAll('[data-component-type="s-search-result"]'))
        .map((card) => ({
          asin: card.getAttribute('data-asin') || '',
          title: card.querySelector('h2')?.textContent || '',
          href: card.querySelector('a[href*="/dp/"]')?.href
            || card.querySelector('h2 a[href]')?.href
            || card.querySelector('a[href*="/sspa/click"]')?.href
            || '',
          price_text: card.querySelector('.a-price .a-offscreen')?.textContent || '',
          rating_text: (() => {
            const node = card.querySelector(${JSON.stringify(RATING_SELECTOR)});
            return node ? (node.getAttribute('aria-label') || node.textContent || '') : '';
          })(),
          review_count_text: card.querySelector('a[href*="#customerReviews"]')?.textContent || '',
          sponsored: new RegExp(${JSON.stringify(SPONSORED_LABEL_PATTERN.source)}, ${JSON.stringify(SPONSORED_LABEL_PATTERN.flags)}).test(card.innerText || ''),
          badge_texts: Array.from(card.querySelectorAll('.a-badge-text')).map((node) => node.textContent || ''),
        })),
    }))()
  `);
}
cli({
    site: 'amazon',
    name: 'search',
    access: 'read',
    description: 'Amazon search results for product discovery and coarse filtering',
    domain: 'amazon.com',
    strategy: Strategy.COOKIE,
    navigateBefore: false,
    args: [
        {
            name: 'query',
            required: true,
            positional: true,
            help: 'Search query, for example "desk shelf organizer"',
        },
        {
            name: 'limit',
            type: 'int',
            default: 20,
            help: 'Maximum number of results to return (default 20)',
        },
    ],
    columns: ['rank', 'asin', 'title', 'price_text', 'rating_value', 'review_count'],
    func: async (page, kwargs) => {
        const query = String(kwargs.query ?? '');
        const limit = Math.max(1, Number(kwargs.limit) || 20);
        const payload = await readSearchPayload(page, query);
        const sourceUrl = cleanText(payload.href) || buildSearchUrl(query);
        const cards = (payload.cards ?? [])
            .filter((card) => cleanText(card.asin) && cleanText(card.title))
            .slice(0, limit);
        if (cards.length === 0) {
            throw new CommandExecutionError('amazon search did not expose any product cards', 'The search page may have changed or hit a robot check. Open the same query in Chrome, verify the page is visible, and retry.');
        }
        return cards.map((card, index) => normalizeSearchCandidate(card, index + 1, sourceUrl));
    },
});
export const __test__ = {
    normalizeSearchCandidate,
};
