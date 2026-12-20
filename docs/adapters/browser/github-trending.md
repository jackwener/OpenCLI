# GitHub Trending

**Mode**: 🌐 Public · **Domain**: `github.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli github-trending repos` | List repositories from GitHub Trending |
| `opencli github-trending developers` | List developers from GitHub Trending |

## Usage Examples

```bash
# Daily trending repositories
opencli github-trending repos --limit 10

# Weekly Rust trending repositories
opencli github-trending repos --language rust --since weekly --limit 10

# Language slugs are URL-encoded before calling github.com/trending
opencli github-trending repos --language "c++" --since monthly -f json

# Weekly trending Rust developers and their popular repositories
opencli github-trending developers --language rust --since weekly --limit 10
```

## Arguments

| Argument | Description |
|----------|-------------|
| `--since` | Time range: `daily`, `weekly`, or `monthly` (default: `daily`) |
| `--language` | Optional GitHub Trending language slug, for example `python`, `rust`, or `c++` |
| `--limit` | Number of rows to return, 1-25 |

## Output Columns

`repos`: `rank`, `repo`, `description`, `language`, `stars`, `forks`, `starsSince`, `url`

`developers`: `rank`, `username`, `name`, `popular_repo`, `popular_repo_description`, `url`. `name` is empty when the account has no display name, and both popular-repo columns are empty when GitHub shows no popular repository for that developer.

## Notes

- These commands read the public server-rendered `https://github.com/trending` and `https://github.com/trending/developers` pages. GitHub does not expose an official REST endpoint for Trending.
- It does not use the logged-in GitHub browser session and does not call `gh`.
- Parser drift is treated as a command execution error. A true empty result requires GitHub's explicit empty-state page.
