import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { getRegistry } from '@jackwener/opencli/registry';
import { ArgumentError, AuthRequiredError, CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';
import { __test__ } from './marketplace-search.js';

const {
  buildExtractScript,
  buildScrollScript,
  buildSearchUrl,
  normalizeRows,
  optionalDays,
  optionalLocation,
  parseListingLabel,
  parseListingSpans,
  parsePrice,
  requireLimit,
  requireSort,
} = __test__;

function makePage(overrides = {}) {
  return {
    goto: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue({ status: 'no_rows', href: '', rows: [], diagnostics: {} }),
    sleep: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function okPayload(rows, href = 'https://www.facebook.com/marketplace/category/search/?query=bike') {
  return { status: 'ok', href, rows, diagnostics: { anchorCount: rows.length } };
}

function makeCards(n) {
  return Array.from({ length: n }, (_, i) => ({
    ...CARD_BIKE,
    itemId: String(i + 1),
    ariaLabel: `Item ${i + 1}, $${i + 1}, Holt, MI, listing ${i + 1}`,
  }));
}

const CARD_BIKE = {
  itemId: '1727594701690671',
  ariaLabel: 'Bike. 20” mongoose, $50, Holt, MI, listing 1727594701690671',
  spanTexts: ['$50', '$50', 'Bike. 20” mongoose', 'Bike. 20” mongoose', 'Holt, MI', 'Holt, MI'],
  imgSrc: 'https://scontent.xx.fbcdn.net/v/t39.84726-6/bike.jpg',
};
const CARD_JUST_LISTED = {
  itemId: '1441153484591442',
  ariaLabel: 'Guardian Balance Bike, $100, Dewitt, MI, listing 1441153484591442',
  spanTexts: ['Just listed', 'Just listed', '$100', '$100', 'Guardian Balance Bike', 'Dewitt, MI'],
  imgSrc: '',
};
const CARD_REDUCED = {
  itemId: '1567958064993284',
  ariaLabel: 'Schwinn steel bike vintage, $60, reduced from $100, Chicago, IL, listing 1567958064993284',
  spanTexts: ['$60', '$100', 'Schwinn steel bike vintage', 'Chicago, IL'],
  imgSrc: '',
};
const CARD_SHIPPED = {
  itemId: '1060564333042157',
  ariaLabel: 'North Face Borealis Black Backpack, $40, , listing 1060564333042157',
  spanTexts: ['$40', 'North Face Borealis Black Backpack'],
  imgSrc: '',
};

describe('facebook marketplace-search helpers', () => {
  it('parses plain, currency-prefixed, thousands-separated and free prices', () => {
    expect(parsePrice('$50')).toEqual({ price: 50, currency: '$' });
    expect(parsePrice('CA$80')).toEqual({ price: 80, currency: 'CA$' });
    expect(parsePrice('$1,234,567')).toEqual({ price: 1234567, currency: '$' });
    expect(parsePrice('£9.99')).toEqual({ price: 9.99, currency: '£' });
    expect(parsePrice('Free')).toEqual({ price: 0, currency: null });
    expect(parsePrice('Holt, MI')).toBeNull();
    expect(parsePrice('')).toBeNull();
  });

  it('rejects bare currency symbols and non-numeric price fragments instead of parsing as 0', () => {
    expect(parsePrice('$')).toBeNull();
    expect(parsePrice('CA$')).toBeNull();
    expect(parsePrice('€.')).toBeNull();
    expect(parsePrice('£,')).toBeNull();
    expect(parsePrice('Free 10')).toBeNull();
  });

  it('parses the standard aria-label shape', () => {
    expect(parseListingLabel(CARD_BIKE.ariaLabel)).toEqual({
      id: '1727594701690671',
      title: 'Bike. 20” mongoose',
      price: 50,
      currency: '$',
      original_price: null,
      location: 'Holt, MI',
    });
  });

  it('keeps commas inside the title and reads reduced-from prices', () => {
    expect(parseListingLabel('Trek, 21 speed, mint, $250, reduced from $300, Troy, MI, listing 42')).toEqual({
      id: '42',
      title: 'Trek, 21 speed, mint',
      price: 250,
      currency: '$',
      original_price: 300,
      location: 'Troy, MI',
    });
  });

  it('returns null location for shipped-only items with an empty location segment', () => {
    expect(parseListingLabel(CARD_SHIPPED.ariaLabel)).toMatchObject({
      id: '1060564333042157',
      title: 'North Face Borealis Black Backpack',
      price: 40,
      location: null,
    });
  });

  it('rejects labels without a listing id or price', () => {
    expect(parseListingLabel('Just some text')).toBeNull();
    expect(parseListingLabel('No price here, Holt, MI, listing 1')).toBeNull();
    expect(parseListingLabel('$50, listing 1')).toBeNull(); // price with no title
  });

  it('falls back to span order when the label is unusable', () => {
    expect(parseListingSpans(CARD_JUST_LISTED.spanTexts)).toEqual({
      title: 'Guardian Balance Bike',
      price: 100,
      currency: '$',
      original_price: null,
      location: 'Dewitt, MI',
    });
    expect(parseListingSpans(['no', 'price'])).toBeNull();
  });

  it('normalizes rows with badge, image, absolute url and 1-based index', () => {
    const rows = normalizeRows([CARD_BIKE, CARD_JUST_LISTED, CARD_REDUCED, CARD_SHIPPED], 10);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toEqual({
      index: 1,
      id: '1727594701690671',
      title: 'Bike. 20” mongoose',
      price: 50,
      currency: '$',
      original_price: null,
      location: 'Holt, MI',
      badge: null,
      image: 'https://scontent.xx.fbcdn.net/v/t39.84726-6/bike.jpg',
      url: 'https://www.facebook.com/marketplace/item/1727594701690671/',
    });
    expect(rows[1].badge).toBe('Just listed');
    expect(rows[1].image).toBeNull();
    expect(rows[2].original_price).toBe(100);
    expect(rows[3].location).toBeNull();
  });

  it('uses the span fallback when a card has no aria-label', () => {
    const rows = normalizeRows([{ ...CARD_BIKE, ariaLabel: '' }], 10);
    expect(rows[0]).toMatchObject({ title: 'Bike. 20” mongoose', price: 50, location: 'Holt, MI' });
  });

  it('honours limit in normalizeRows', () => {
    expect(normalizeRows([CARD_BIKE, CARD_JUST_LISTED], 1)).toHaveLength(1);
  });

  it('builds the search url with every supported filter', () => {
    expect(buildSearchUrl({ query: 'road bike' })).toBe(
      'https://www.facebook.com/marketplace/category/search/?query=road+bike',
    );
    expect(buildSearchUrl({
      query: 'bike', location: 'chicago', minPrice: 100, maxPrice: 300, sort: 'newest', days: 7, exact: true,
    })).toBe(
      'https://www.facebook.com/marketplace/chicago/search?query=bike&minPrice=100&maxPrice=300&sortBy=creation_time_descend&daysSinceListed=7&exact=true',
    );
    expect(buildSearchUrl({ query: 'bike', sort: 'price-asc' })).toContain('sortBy=price_ascend');
    expect(buildSearchUrl({ query: 'bike', sort: 'price-desc' })).toContain('sortBy=price_descend');
    expect(buildSearchUrl({ query: 'bike', sort: 'distance' })).toContain('sortBy=distance_ascend');
    expect(buildSearchUrl({ query: 'bike', sort: 'best' })).not.toContain('sortBy');
  });

  it('validates limit, sort, days and location upfront', () => {
    expect(requireLimit(undefined)).toBe(20);
    expect(() => requireLimit(0)).toThrow(ArgumentError);
    expect(() => requireLimit(101)).toThrow(ArgumentError);
    expect(() => requireLimit('abc')).toThrow(ArgumentError);
    expect(requireSort(undefined)).toBe('best');
    expect(requireSort('Newest')).toBe('newest');
    expect(() => requireSort('cheapest')).toThrow(ArgumentError);
    expect(optionalDays(undefined)).toBeNull();
    expect(optionalDays(7)).toBe(7);
    expect(() => optionalDays(3)).toThrow(ArgumentError);
    expect(optionalLocation(' Chicago ')).toBe('chicago');
    expect(optionalLocation('')).toBeNull();
    expect(() => optionalLocation('east lansing')).toThrow(ArgumentError);
  });

  it('deduplicates listing IDs inside buildScrollScript so duplicate card anchors do not inflate count', async () => {
    expect(typeof buildScrollScript).toBe('function');
    const dom = new JSDOM(`
      <div>
        <a href="/marketplace/item/101/?ref=search">Photo</a>
        <a href="/marketplace/item/101/?ref=title">Title</a>
        <a href="/marketplace/item/202/">Photo</a>
        <a href="/marketplace/item/202/?ref=badge">Badge</a>
        <a href="/marketplace/item/not-an-id/">Invalid</a>
      </div>
    `, { url: 'https://www.facebook.com/marketplace/category/search/?query=bike' });
    dom.window.scrollTo = vi.fn();
    const count = await Function('window', 'document', `return ${buildScrollScript(0)};`)(dom.window, dom.window.document);
    expect(dom.window.scrollTo).toHaveBeenCalled();
    expect(count).toBe(2);
  });

  it('extracts deduplicated cards from DOM via buildExtractScript', () => {
    const dom = new JSDOM(`
      <div role="main">
        <a href="/marketplace/item/1727594701690671/" aria-label="Bike. 20” mongoose, $50, Holt, MI, listing 1727594701690671">
          <img src="https://scontent.xx.fbcdn.net/v/t39.84726-6/bike.jpg" />
          <span>$50</span><span>Bike. 20” mongoose</span><span>Holt, MI</span>
        </a>
        <a href="/marketplace/item/1727594701690671/?ref=dup" aria-label="Duplicate"></a>
      </div>
    `, { url: 'https://www.facebook.com/marketplace/chicago/search?query=bike' });
    const payload = Function('window', 'document', 'location', `return ${buildExtractScript(10)};`)(
      dom.window,
      dom.window.document,
      dom.window.location,
    );
    expect(payload.status).toBe('ok');
    expect(payload.rows).toHaveLength(1);
    const normalized = normalizeRows(payload.rows, 10);
    expect(normalized[0]).toMatchObject({
      id: '1727594701690671',
      title: 'Bike. 20” mongoose',
      price: 50,
      currency: '$',
      original_price: null,
      location: 'Holt, MI',
    });
  });
});

describe('facebook marketplace-search command', () => {
  it('is registered with the expected args and snake_case columns', () => {
    const command = getRegistry().get('facebook/marketplace-search');
    expect(command).toBeDefined();
    expect(command.access).toBe('read');
    expect(command.args.map((a) => a.name)).toEqual([
      'query', 'location', 'limit', 'min-price', 'max-price', 'sort', 'days', 'exact',
    ]);
    expect(command.columns).toEqual([
      'index', 'id', 'title', 'price', 'currency', 'original_price', 'location', 'badge', 'image', 'url',
    ]);
  });

  it('navigates to the filtered search url and returns normalized rows', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const page = makePage({
      evaluate: vi.fn().mockResolvedValue(okPayload([CARD_BIKE, CARD_JUST_LISTED], 'https://www.facebook.com/marketplace/chicago/search?query=bike')),
    });

    const rows = await command.func(page, { query: 'bike', location: 'chicago', limit: 2, 'min-price': 10, 'max-price': 500, sort: 'newest', exact: 'true' });

    expect(page.goto).toHaveBeenCalledWith(
      'https://www.facebook.com/marketplace/chicago/search?query=bike&minPrice=10&maxPrice=500&sortBy=creation_time_descend&exact=true',
      { settleMs: 4000 },
    );
    // limit met on first poll: extract only, no scroll round or sleep
    expect(page.evaluate).toHaveBeenCalledTimes(1);
    expect(page.sleep).not.toHaveBeenCalled();
    expect(rows.map((r) => r.title)).toEqual(['Bike. 20” mongoose', 'Guardian Balance Bike']);
    expect(rows[1].badge).toBe('Just listed');
  });

  it('treats exact="false" as false rather than truthy', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const page = makePage({
      evaluate: vi.fn().mockResolvedValue(okPayload([CARD_BIKE])),
    });

    await command.func(page, { query: 'bike', limit: 1, exact: 'false' });

    expect(page.goto).toHaveBeenCalledWith(
      'https://www.facebook.com/marketplace/category/search/?query=bike',
      { settleMs: 4000 },
    );
  });

  it('polls while Marketplace cards are still hydrating and returns once limit is visible', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const evaluate = vi.fn()
      .mockResolvedValueOnce({ status: 'no_rows', href: 'https://www.facebook.com/marketplace/category/search/?query=bike', rows: [], diagnostics: { anchorCount: 0 } })
      .mockResolvedValueOnce(okPayload([CARD_BIKE]))
      .mockResolvedValueOnce(okPayload([CARD_BIKE, CARD_JUST_LISTED]));
    const page = makePage({ evaluate });

    const rows = await command.func(page, { query: 'bike', limit: 2 });

    expect(evaluate).toHaveBeenCalledTimes(3);
    expect(page.sleep).toHaveBeenCalledTimes(2);
    expect(page.sleep).toHaveBeenCalledWith(2);
    expect(rows).toHaveLength(2);
  });

  it('waits until row count stabilizes before returning a partial result', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const evaluate = vi.fn()
      .mockResolvedValueOnce(okPayload([CARD_BIKE]))
      .mockResolvedValueOnce(okPayload([CARD_BIKE, CARD_JUST_LISTED]))
      .mockResolvedValue(okPayload([CARD_BIKE, CARD_JUST_LISTED]));
    const page = makePage({ evaluate });

    const rows = await command.func(page, { query: 'bike', limit: 5 });

    // 1 -> 2 -> 2 (stable 1) -> 2 (stable 2) => stop
    expect(evaluate).toHaveBeenCalledTimes(4);
    expect(rows).toHaveLength(2);
  });

  it('scrolls for more cards when limit exceeds one batch and stops once enough unique listings are loaded', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const evaluate = vi.fn()
      .mockResolvedValueOnce(okPayload(makeCards(24))) // initial hydration check (>= PAGE_SIZE)
      .mockResolvedValueOnce(32) // scroll round 1
      .mockResolvedValueOnce(42) // scroll round 2 -> >= limit, stop
      .mockResolvedValueOnce(okPayload(makeCards(40))); // final extract
    const page = makePage({ evaluate });

    const rows = await command.func(page, { query: 'bike', limit: 40 });

    expect(evaluate).toHaveBeenCalledTimes(4);
    expect(rows).toHaveLength(40);
    expect(rows[39].id).toBe('40');
  });

  it('stops scrolling after two stalled rounds', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const evaluate = vi.fn()
      .mockResolvedValueOnce(okPayload(makeCards(24))) // initial hydration check
      .mockResolvedValueOnce(24) // stalled 1
      .mockResolvedValueOnce(24) // stalled 2 -> stop
      .mockResolvedValueOnce(okPayload(makeCards(24))); // final extract
    const page = makePage({ evaluate });

    const rows = await command.func(page, { query: 'bike', limit: 60 });

    expect(evaluate).toHaveBeenCalledTimes(4);
    expect(rows).toHaveLength(24);
  });

  it('does not retry navigation at the adapter level; rejected navigation is a typed failure', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const goto = vi.fn().mockRejectedValueOnce(new Error('Navigation rejected.'));
    const newTab = vi.fn();
    const page = makePage({ goto, newTab, evaluate: vi.fn().mockResolvedValue(okPayload([CARD_BIKE])) });

    await expect(command.func(page, { query: 'bike', limit: 1 })).rejects.toThrow(CommandExecutionError);
    expect(goto).toHaveBeenCalledTimes(1);
    expect(newTab).not.toHaveBeenCalled();
    expect(page.evaluate).not.toHaveBeenCalled();
  });

  it('checks auth wall BEFORE scrolling when limit exceeds one batch', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const evaluate = vi.fn().mockResolvedValue({ status: 'auth', href: 'https://www.facebook.com/login/', rows: [], diagnostics: {} });
    const page = makePage({ evaluate });

    await expect(command.func(page, { query: 'bike', limit: 60 })).rejects.toThrow(AuthRequiredError);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(page.sleep).not.toHaveBeenCalled();
  });

  it('checks --location redirect BEFORE scrolling when limit exceeds one batch', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const evaluate = vi.fn().mockResolvedValue(okPayload(makeCards(24), 'https://www.facebook.com/marketplace/category/search/?query=bike'));
    const page = makePage({ evaluate });

    await expect(command.func(page, { query: 'bike', location: 'eastlansing', limit: 60 })).rejects.toThrow(/did not recognize --location/);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(page.sleep).not.toHaveBeenCalled();
  });

  it('stops polling at bounded deadline and raises EmptyResultError when no cards rendered at all', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const page = makePage({ evaluate: vi.fn().mockResolvedValue({ status: 'no_rows', href: '', rows: [], diagnostics: { anchorCount: 0 } }) });

    await expect(command.func(page, { query: 'zzzz', limit: 5 })).rejects.toThrow(EmptyResultError);
    expect(page.evaluate).toHaveBeenCalledTimes(15);
    expect(page.sleep).toHaveBeenCalledTimes(14);
  });

  it('raises CommandExecutionError when cards rendered but none parsed', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const page = makePage({
      evaluate: vi.fn().mockResolvedValue({ status: 'ok', href: '', rows: [{ itemId: '1', ariaLabel: 'garbage', spanTexts: ['garbage'], imgSrc: '' }], diagnostics: { anchorCount: 1 } }),
    });

    await expect(command.func(page, { query: 'bike', limit: 1 })).rejects.toThrow(CommandExecutionError);
  });

  it('rejects bad arguments before touching the browser', async () => {
    const command = getRegistry().get('facebook/marketplace-search');
    const page = makePage();

    await expect(command.func(page, { query: '' })).rejects.toThrow(ArgumentError);
    await expect(command.func(page, { query: 'bike', limit: 0 })).rejects.toThrow(ArgumentError);
    await expect(command.func(page, { query: 'bike', 'min-price': 500, 'max-price': 100 })).rejects.toThrow(ArgumentError);
    await expect(command.func(page, { query: 'bike', days: 5 })).rejects.toThrow(ArgumentError);
    expect(page.goto).not.toHaveBeenCalled();
  });
});
