# Tokopedia

**Mode**: 🌐 Public · **Domain**: `www.tokopedia.com`

Indonesian marketplace. No login or browser is needed.

## Commands

| Command | Description |
|---------|-------------|
| `opencli tokopedia search <query>` | Search products with price and condition filters |

## Usage Examples

```bash
# New phones between Rp9 million and Rp15 million
opencli tokopedia search "iphone 15" --min-price 9000000 --max-price 15000000 --condition new

# Cheapest first, second page of 50
opencli tokopedia search "mechanical keyboard" --min-price 300000 --sort price-asc --limit 50 --page 2

# JSON output
opencli tokopedia search "air fryer 4 liter" -f json
```

## Options

| Option | Description |
|--------|-------------|
| `--min-price`, `--max-price` | Price range in rupiah |
| `--condition` | `new` or `used` |
| `--sort` | `relevance` (default), `price-asc`, `price-desc`, `rating` or `newest` |
| `--page` | Result page (default 1) |
| `--limit` | Results per page, 1 to 200 (default 20) |

## Output

| Column | Meaning |
|--------|---------|
| `id` | Product ID |
| `price` | Price shown in the search results, in rupiah |
| `original_price` | Price before discount, in rupiah; empty when none |
| `sold` | Tokopedia's rounded sold count, e.g. `250+` or `2rb+` (`rb` = thousand); empty when none |

## Limits

- Broad queries such as `iphone 15` rank accessories first. Use `--min-price` to leave them out.
- Sellers set the condition themselves, so `--condition` can return mislabelled items.
- A listing can cover several variants. Its price may be for a different size or storage option.
- The command uses the private API behind the website. Tokopedia can stall requests it does not accept, which returns `TIMEOUT`. No results returns `EMPTY_RESULT`; other failures return `COMMAND_EXEC`.
