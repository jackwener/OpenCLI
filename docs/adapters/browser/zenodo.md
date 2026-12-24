# Zenodo

**Mode**: 🌐 Public · **Domain**: `zenodo.org`

## Commands

| Command | Description |
|---------|-------------|
| `opencli zenodo search <query>` | Search public Zenodo research records (datasets, software, publications) |
| `opencli zenodo record <id>` | Get metadata for a Zenodo record by ID, DOI, or URL |
| `opencli zenodo files <id>` | List downloadable files attached to a Zenodo record |

## Usage Examples

```bash
# Search public records
opencli zenodo search "gravitational waves" --limit 10

# Filter by resource type and sort by newest
opencli zenodo search "LIGO" --type dataset --sort mostrecent --limit 5

# Inspect a record by numeric ID or Zenodo DOI
opencli zenodo record 3901855
opencli zenodo record 10.5281/zenodo.3901855

# List downloadable files for a record
opencli zenodo files 3901855

# JSON output
opencli zenodo record 3901855 -f json
```

### `search` Options

| Option | Description |
|--------|-------------|
| `query` (positional) | Full-text search query |
| `--limit` | Max records to return (1-50, default 10) |
| `--type` | Resource type filter: `publication`, `poster`, `presentation`, `dataset`, `image`, `video`, `software`, `lesson`, `physicalobject`, `other` |
| `--sort` | Sort order: `bestmatch` (default) or `mostrecent` |

Returns rows with `rank, id, doi, title, authors, published, type, access, url`. Each `id` or `doi` round-trips into `zenodo record` and `zenodo files`.

### `record` Options

| Option | Description |
|--------|-------------|
| `id` (positional) | Numeric Zenodo record ID (e.g. `3901855`), Zenodo DOI (`10.5281/zenodo.3901855`), or `https://zenodo.org/records/<id>` URL |

Returns one row with `id, doi, title, authors, published, type, access, license, downloads, views, files_count, keywords, description, url`. Missing numeric counts stay `null`.

### `files` Options

| Option | Description |
|--------|-------------|
| `id` (positional) | Same ID / DOI / URL forms as `record` |

Returns rows with `index, filename, size, size_bytes, checksum, url`.

## Prerequisites

- No browser or external binary required; uses Zenodo's public InvenioRDM REST API (`https://zenodo.org/api`).
- Optional: set `ZENODO_TOKEN` to pass a Bearer token and raise the anonymous Zenodo API rate limit.
