import { cli, Strategy } from '@jackwener/opencli/registry';
import { ArgumentError, CommandExecutionError, EmptyResultError, TimeoutError } from '@jackwener/opencli/errors';

const ENDPOINT = 'https://gql.tokopedia.com/graphql/SearchProductQueryV4';
const MAX_LIMIT = 200; // The API silently returns 200 rows when asked for more.
const TIMEOUT_SECONDS = 15;
const SORT_CODES = { relevance: '23', 'price-asc': '3', 'price-desc': '4', rating: '5', newest: '9' };
const CONDITION_CODES = { new: '1', used: '2' };
const SEARCH_QUERY = `query SearchProductQueryV4($params: String!) {
  ace_search_product_v4(params: $params) {
    data { products {
      id name price originalPrice ratingAverage url
      labelGroups { position title }
      shop { name city }
    } }
  }
}`;

function readInteger(value, name, min, max) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min || number > max) {
        const range = max === Number.MAX_SAFE_INTEGER ? `${min} or more` : `from ${min} to ${max}`;
        throw new ArgumentError(`--${name} must be an integer, ${range}`);
    }
    return number;
}

function readOptionalPrice(value, name) {
    return value === undefined || value === null ? null : readInteger(value, name, 0, Number.MAX_SAFE_INTEGER);
}

/** "Rp14.720.000" -> 14720000. Anything else is null, so a new price format is never misread. */
function parseRupiah(text) {
    return /^Rp\d{1,3}(\.\d{3})*$/.test(text ?? '') ? Number(text.replace(/\D/g, '')) : null;
}

function buildParams(kwargs) {
    const query = String(kwargs.query ?? '').trim();
    if (!query) throw new ArgumentError('Search query cannot be empty');
    const limit = readInteger(kwargs.limit, 'limit', 1, MAX_LIMIT);
    const page = readInteger(kwargs.page, 'page', 1, 1000);
    const minPrice = readOptionalPrice(kwargs['min-price'], 'min-price');
    const maxPrice = readOptionalPrice(kwargs['max-price'], 'max-price');
    if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
        throw new ArgumentError('--min-price cannot be higher than --max-price');
    }
    const params = new URLSearchParams({
        device: 'desktop',
        source: 'search',
        st: 'product',
        q: query,
        ob: SORT_CODES[kwargs.sort],
        page: String(page),
        rows: String(limit),
        start: String((page - 1) * limit),
    });
    if (minPrice !== null) params.set('pmin', String(minPrice));
    if (maxPrice !== null) params.set('pmax', String(maxPrice));
    if (kwargs.condition) params.set('condition', CONDITION_CODES[kwargs.condition]);
    return { params: params.toString(), offset: (page - 1) * limit };
}

async function fetchProducts(params) {
    let response;
    let payload;
    try {
        response = await fetch(ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Source': 'tokopedia-lite',
                Origin: 'https://www.tokopedia.com',
                Referer: 'https://www.tokopedia.com/',
            },
            body: JSON.stringify({ operationName: 'SearchProductQueryV4', variables: { params }, query: SEARCH_QUERY }),
            signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000),
        });
        if (response.ok) payload = await response.json();
    } catch (error) {
        if (error?.name === 'TimeoutError') {
            throw new TimeoutError('Tokopedia search', TIMEOUT_SECONDS, 'Tokopedia can stall requests it does not accept. Wait a while before trying again.');
        }
        if (error instanceof SyntaxError) throw new CommandExecutionError('Tokopedia returned a response that is not JSON');
        throw new CommandExecutionError(`Could not reach Tokopedia: ${error?.cause?.code ?? error?.message}`);
    }
    if (!response.ok) throw new CommandExecutionError(`Tokopedia returned HTTP ${response.status}`);
    if (payload?.errors?.length) {
        throw new CommandExecutionError(`Tokopedia rejected the search: ${payload.errors[0]?.message ?? 'no error message'}`);
    }
    const products = payload?.data?.ace_search_product_v4?.data?.products;
    if (!Array.isArray(products)) throw new CommandExecutionError('Tokopedia search response has no product list');
    return products;
}

function toRow(product, rank) {
    const price = parseRupiah(product?.price);
    if (!product?.id || !product.name || !product.url || price === null) {
        throw new CommandExecutionError(`Tokopedia search result ${rank} has no valid id, name, url or price`);
    }
    const sold = product.labelGroups?.find((label) => label.position === 'ri_product_credibility' && label.title?.endsWith(' terjual'));
    return {
        rank,
        id: String(product.id),
        title: product.name,
        price,
        original_price: parseRupiah(product.originalPrice),
        rating: Number(product.ratingAverage) || null,
        sold: sold ? sold.title.replace(' terjual', '') : null,
        shop: product.shop?.name || null,
        city: product.shop?.city || null,
        url: product.url.split('?')[0],
    };
}

cli({
    site: 'tokopedia',
    name: 'search',
    access: 'read',
    description: 'Search Tokopedia products with price and condition filters',
    domain: 'www.tokopedia.com',
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'query', positional: true, required: true, help: 'Search keyword' },
        { name: 'min-price', type: 'int', help: 'Lowest price in rupiah, e.g. 9000000' },
        { name: 'max-price', type: 'int', help: 'Highest price in rupiah, e.g. 15000000' },
        { name: 'condition', choices: Object.keys(CONDITION_CODES), help: 'Item condition, as set by the seller' },
        { name: 'sort', default: 'relevance', choices: Object.keys(SORT_CODES), help: 'Sort order' },
        { name: 'page', type: 'int', default: 1, help: 'Result page' },
        { name: 'limit', type: 'int', default: 20, help: `Results per page (1-${MAX_LIMIT})` },
    ],
    columns: ['rank', 'id', 'title', 'price', 'original_price', 'rating', 'sold', 'shop', 'city', 'url'],
    func: async (kwargs) => {
        const { params, offset } = buildParams(kwargs);
        const products = await fetchProducts(params);
        if (products.length === 0) {
            throw new EmptyResultError('tokopedia search', 'No products match. Try other keywords or a wider price range.');
        }
        return products.map((product, index) => toRow(product, offset + index + 1));
    },
});
