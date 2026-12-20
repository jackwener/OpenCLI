# Threads

**Mode**: 🔐 Browser · **Domain**: `threads.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli threads search` | Search posts (top or most recent) |
| `opencli threads post` | Read a post and its direct replies |
| `opencli threads user` | A user's recent public posts |

## Usage Examples

```bash
# Search posts
opencli threads search "coffee" --limit 10

# Most recent posts instead of top posts
opencli threads search "Meta Connect" --sort recent --limit 10

# Read a post and its direct replies (URL or shortcode; threads.net URLs work too)
opencli threads post "https://www.threads.com/@tasteatlas/post/Dd8ZIkwiNKQ" --limit 20
opencli threads post Dd8ZIkwiNKQ

# A user's recent posts, optionally including their replies
opencli threads user zuck --limit 10
opencli threads user @mosseri --replies --limit 10

# JSON output
opencli threads search "coffee" -f json
```

## Prerequisites

- Chrome or Chromium running with the Browser Bridge extension
- Logged in to [threads.com](https://www.threads.com) (via your Instagram account). Logged out, Threads only renders a handful of posts and the commands report `AUTH_REQUIRED` when nothing is visible.

## Notes

- All commands are read-only.
- Data comes from the Relay payload Threads embeds in the page plus the GraphQL pages it loads while scrolling; recommended "related posts" on a post page are excluded.
- Scrolling is deliberately gentle (small steps with pauses), so large `--limit` values take longer. Repeated rapid runs can trigger Threads rate limiting.

## Result boundaries

- Search keeps the site's top or recent order. If Threads drops the recent filter or redirects away from the requested replies tab, the command fails explicitly. Sign in if the logged-out preview does not support the requested view. A profile requires an exact author match (case-insensitive). `--replies` selects the profile's replies tab.
- For a permalink, both the author and shortcode must match. The post is always first. `--limit` counts direct replies only and accepts zero for the post alone. Each direct-reply conversation contributes at most its first post. Nested responses and recommendations are excluded.
- Results are deduplicated within their source connection. If scrolling stalls, hits the time budget, or encounters a challenge or HTTP 429 after some rows arrived, the command returns those rows and warns on stderr. A short preview is not proof of complete history.
- With no matching rows, a login wall produces `AUTH_REQUIRED`, a challenge or HTTP 429 produces `COMMAND_EXEC` with an explanation, and an empty feed produces `EMPTY_RESULT`.
