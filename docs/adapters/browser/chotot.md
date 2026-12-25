# Chợ Tốt

**Mode**: 🌐 Public · **Domain**: `www.chotot.com`

Chợ Tốt is a Vietnamese classifieds marketplace (electronics, vehicles, property, jobs and more). All commands read the public JSON gateway behind the website, so they need no login and no browser.

## Commands

| Command | Description |
|---------|-------------|
| `opencli chotot search [query]` | Search listings by keyword, region, category, price, seller and category filters |
| `opencli chotot item <id>` | Read one listing by ID or URL |
| `opencli chotot regions [region]` | List provinces and cities, or the districts of one of them |
| `opencli chotot categories` | List categories and subcategories |
| `opencli chotot filters <category>` | List the extra filters of a category for `search --param` |

## Usage Examples

```bash
# Phones in District 1 of Ho Chi Minh City, private sellers, cheapest first
opencli chotot search iphone --region "Hồ Chí Minh" --area "Quận 1" --category "Điện thoại" \
  --min-price 5000000 --max-price 10000000 --seller personal --sort price-asc

# Newest listings of a category, without a keyword
opencli chotot search --category 5010 --limit 50 --page 2

# Property for rent
opencli chotot search --category 1010 --ad-type rent --region 13000

# Category filters: find the keys and option IDs, then use them
opencli chotot filters 5010
opencli chotot search --category 5010 --param "mobile_brand=1&mobile_capacity=5,6"

# Read one listing
opencli chotot item 135388561
opencli chotot item https://www.chotot.com/135388561.htm

# JSON output
opencli chotot search "xe máy" -f json
```

## Output Columns

| Command | Columns |
|---------|---------|
| `search` | `rank, id, ad_type, title, price, price_text, area, region, seller, seller_type, posted_at, details, url` |
| `item` | the `search` columns without `rank`, plus `category, ward, address, status, description, images` |
| `regions` | `id, name` |
| `categories` | `id, name, parent_id` |
| `filters` | `key, label, type, options` |

The `id` from `search` goes directly into `item`. `price` is a number in VND. `details` holds the category fields with their Vietnamese labels, for example `{"Dung lượng": "64 GB"}`. A value that the site does not give is `null`.

## Notes

- `--region`, `--area` and `--category` accept an ID or a name, with or without diacritics. An unknown or ambiguous name is an error that lists the matches.
- `--ad-type` is `sale` (default), `rent`, `wanted` or `all`. The website mixes "wanted" ads into its sale results; here they are separate, and `ad_type` labels each row `sale`, `rent`, `wanted_buy` or `wanted_rent`.
- `--sort` is `relevance` (default with a keyword), `newest` (default without), `price-asc` or `price-desc`.
- The site returns at most 50 rows per request, so `--limit` stops at 50. Use `--page` for more. The site also refuses very deep pages.
- Relevance order can change between requests, so two pages can share a few listings.
- `posted_at` is the time in the listing feed. It moves forward when a seller renews a listing.
- `filters` omits the price and seller filters, because `search` has named options for them. It also omits filters that depend on another one, such as the phone model of a brand.
