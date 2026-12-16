# Taobao

**Mode**: 🔐 Browser · **Domain**: `taobao.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli taobao search <query>` | Search Taobao products |
| `opencli taobao detail <id>` | Fetch product details |
| `opencli taobao sku <id>` | List variants with prices, availability and stock |
| `opencli taobao reviews <id>` | Fetch product reviews |
| `opencli taobao cart` | View cart items |
| `opencli taobao add-cart <id>` | Add a product to cart |

## Usage Examples

```bash
# Search products
opencli taobao search "机械键盘" --limit 5

# Fetch product details
opencli taobao detail 827563850178

# Compare variants using the item_id from search
opencli taobao sku 827563850178 -f json

# Dry-run add to cart
opencli taobao add-cart 827563850178 --spec "红色 XL" --dry-run
```

## Prerequisites

- Chrome running and logged into taobao.com
- [Browser Bridge extension](/guide/browser-bridge) installed

## Prices and variants

`detail` keeps its `field` and `value` columns. `价格` is the listing price,
`预估到手价` is the page's promotional estimate and `起` marks a starting
price. A listing may cover different products. Use `sku` to identify the
variant you want before comparing prices.

`sku` reads the page's variant table without selecting options. Each row
has `item_id`, `sku_id`, `spec`, `price` and `sub_price` (decimal strings
in yuan for the variant and its promotional estimate), `stock` and `saleable`.
Missing values are `null`. An explicit zero stock or `false` availability
is preserved. Estimates can change at checkout.

Some Tmall pages show only an unreliable reference price. When the page
lacks a separate estimate, `detail` reports `价格状态` as unverified
and `sku` leaves both prices null. This can also hide genuine prices on
items without a promotion. The commands never select the smallest currency
amount from page text, which may be a coupon.

`detail` can read visible options when structured variants are missing.
`sku` returns `EMPTY_RESULT` for a confirmed absence of separate variants
and `COMMAND_EXEC` for missing or inconsistent tables.

## Add-to-cart confirmation

`--spec` prefers an exact label over a unique partial match. Use one option per
dimension. If a dimension is unspecified, an existing selection or its sole
enabled option is used. Run `--dry-run` to check the choices without clicking.
If the product lists more dimensions than the page has rendered, the command
stops before clicking. Prices are blank when the selected price cannot be verified.

`add-cart` recognizes text, accessible labels and compact cart icons. It
never substitutes a purchase or checkout control. It clicks only one
visible, enabled match and requires a new success message before reporting success.
Missing or ambiguous buttons, additional required specifications, and unconfirmed
outcomes return errors. For an unconfirmed outcome, check the cart before retrying
to avoid adding the item twice.

Product, search, review, and add-to-cart commands stop on detected login or security
verification pages. Resolve those in the browser before running another command.
