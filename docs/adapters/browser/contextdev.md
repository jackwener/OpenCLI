# Context.dev

**Mode**: 🔑 API key · **Domain**: `api.context.dev`

## Commands

| Command | Description |
| --- | --- |
| `opencli contextdev search <query>` | Search public pages by publisher, language and publication date without a browser. |

## Prerequisites

Set `CONTEXT_DEV_API_KEY` in your environment using
an existing [API key](https://www.context.dev/dashboard/api-keys). Do not
include secrets in your query.

```bash
opencli contextdev search "Python 3.13" --domains www.python.org,blog.python.org --language en --from 2024-10-01 --to 2024-10-31 --limit 5 -f json
```

| Argument | Meaning |
| --- | --- |
| `query` | Required search terms, up to 500 characters. |
| `--domains` | Include only these domains (up to 100, comma-separated, no URLs). |
| `--language` | One supported page language code, such as `en` or `de`. |
| `--from`, `--to` | Inclusive publication dates in `YYYY-MM-DD` format. Either bound may be omitted. Undated pages are excluded when filtering by date. |
| `--limit` | Maximum results, 1–100 (default 10). Returns the first page only, even when more results exist. |

Rows preserve the service's order: `rank`, `title`, `url`, `published_at`
(ISO timestamp or `null`), and `snippet` (page description). No matches
produce `EMPTY_RESULT`; the command does not broaden your filters.

Running the command sends your query and filters to
[Context.dev web search](https://docs.context.dev/search/web) in one
authenticated request. [Usage charges](https://docs.context.dev/account/credits#search-by-index)
may apply. It does not request highlights, follow redirects, retry, fetch
result pages or change another adapter's settings.
