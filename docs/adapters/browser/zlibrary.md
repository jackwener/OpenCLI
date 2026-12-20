# Z-Library

**Mode**: 🔐 Browser · **Domain**: `z-library.sk` (official mirrors; see below)

## Commands

| Command | Description |
|---------|-------------|
| `opencli zlibrary search <query>` | Search Z-Library books by title, author, ISBN, or keyword |
| `opencli zlibrary info <url>` | Read a Z-Library book page and list available PDF/EPUB download links |

## Mirrors

`search` walks an allowlist of verified official Z-Library mirrors in order and
stops at the first one that returns results:

`z-library.sk` → `1lib.sk`

Override the list for a single call with `--mirror`, or globally with a
comma-separated environment variable (bare hosts or full `http(s)` origins):

```bash
# Try one specific mirror
opencli zlibrary search "asimov" --mirror z-library.sk

# Try several, in order
OPENCLI_ZLIBRARY_MIRROR=https://z-library.sk,https://1lib.sk opencli zlibrary search "asimov"
```

Unreachable mirrors are skipped as soon as the browser reports `chrome-error`
or a host-level network error (DNS failure, refused connection, TLS error),
moving straight to the next mirror without retrying alternate URL shapes on the
same dead host. Browser transport, disconnect, and page-lifetime errors
propagate immediately rather than being hidden as empty results, and login or
WAF/challenge walls surface as `AuthRequiredError` / `LoginWallError`.

`--mirror` and the environment variable take a host or an origin, not a book
URL: values with a path, query string, or `#fragment` are rejected instead of
building a broken search URL. Credentials in a mirror are stripped from request
URLs and error hints.

`search` only returns links on allowlisted Z-Library hosts and applies `--limit`
after filtering, so off-host ad links are dropped without crowding out valid book
results and every returned URL can be passed straight to `info`. The alternate
`/s/<query>` shape is retried only when the canonical request fails with a
path-level navigation error, so a search that finds nothing costs one request
per mirror instead of two.

`info` accepts a book URL ONLY on verified official mirrors (`z-library.sk`,
`1lib.sk`, including their subdomains such as `www.z-library.sk`) or on a mirror
explicitly configured by the user via `OPENCLI_ZLIBRARY_MIRROR`. Unverified
lookalike or clone domains are rejected by default. Credentials in a pasted URL
are stripped from the returned `url`.

## Usage Examples

```bash
# Search books
opencli zlibrary search "machine learning" --limit 5

# Get book download formats from a result URL
opencli zlibrary info "https://z-library.sk/book/..."

# JSON output
opencli zlibrary search "9780131103627" -f json
```

## Prerequisites

- Chrome running and logged in to the official mirror you use if the page
  requires authentication (`info` needs a session to expose download links).
- [Browser Bridge extension](/guide/browser-bridge) installed.
