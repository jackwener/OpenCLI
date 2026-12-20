# JD.com

**Mode**: 🔐 Browser · **Domains**: `search.jd.com`, `item.jd.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli jd search <query> [--limit 10]` | Search products and return their SKUs. The limit must be an integer from 1 to 30. |
| `opencli jd item <sku>` | Fetch product details (price, shop, specs, AVIF images) |

Use the `sku` from search as the argument to `jd item`. Search returns `EMPTY_RESULT`
only when JD explicitly reports no matches. A page that still has no readable
cards after one retry returns `COMMAND_EXEC`. Login, verification and rate
limits stop both commands with `AUTH_REQUIRED`, `SECURITY_BLOCK` or `RATE_LIMITED`.

`jd item --images 0` skips image scrolling and detail requests. The existing
`totalImages` and `pageState` fields are also available in table output. The
reported page URL excludes the query string and fragment. Missing shop and
price values stay blank. Image fallback requests use the requested SKU for
the JD graphics API and omit credentials on public detail data files.

## Usage Examples

```bash
# Get product details by SKU
opencli jd item 100291143898

# Limit returned AVIF images
opencli jd item 100291143898 --images 5

# JSON output
opencli jd item 100291143898 -f json
```

## Prerequisites

- Chrome running and **logged into** jd.com
- [Browser Bridge extension](/guide/browser-bridge) installed
