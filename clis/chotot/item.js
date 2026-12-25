import { cli, Strategy } from '@jackwener/opencli/registry';
import { CHOTOT_DOMAIN, adToRow, chototFetch, parseListingId } from './utils.js';

cli({
    site: 'chotot',
    name: 'item',
    access: 'read',
    description: 'Read one Chợ Tốt listing: price, description, seller, location, details and images',
    domain: CHOTOT_DOMAIN,
    strategy: Strategy.PUBLIC,
    browser: false,
    args: [
        { name: 'id', positional: true, required: true, help: 'Listing ID (from chotot search) or listing URL' },
    ],
    columns: [
        'id', 'ad_type', 'title', 'price', 'price_text', 'area', 'region', 'seller', 'seller_type', 'posted_at', 'details', 'url',
        'category', 'ward', 'address', 'status', 'description', 'images',
    ],
    func: async (args) => {
        const id = parseListingId(args.id);
        const data = await chototFetch(`/v1/public/ad-listing/${id}`, 'chotot item', `Listing ${id} does not exist or was removed.`);
        return {
            ...adToRow(data.ad, data.parameters),
            category: data.ad.category_name || null,
            ward: data.ad.ward_name || null,
            address: data.ad_params?.address?.value || null,
            status: data.ad.status || null,
            description: data.ad.body || null,
            images: data.ad.images ?? [],
        };
    },
});
