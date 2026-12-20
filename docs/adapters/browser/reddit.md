# Reddit

**Mode**: 🔐 Browser · **Domain**: `reddit.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli reddit hot` | Hot posts from a subreddit (or frontpage if none) |
| `opencli reddit frontpage` | Frontpage / r/all listing |
| `opencli reddit home` | **Personalized Best feed (requires login)** |
| `opencli reddit popular` | Trending posts on /r/popular |
| `opencli reddit search` | Search posts |
| `opencli reddit subreddit` | Posts from a specific subreddit, with sort and time filters |
| `opencli reddit subreddit-info` | **Subreddit metadata (subscribers, active, NSFW, created, description)** |
| `opencli reddit read` | Read a post thread with comments |
| `opencli reddit user` | View a user profile |
| `opencli reddit user-posts` | A user's submitted posts |
| `opencli reddit user-comments` | A user's comments |
| `opencli reddit whoami` | **Show the currently logged-in Reddit identity** |
| `opencli reddit upvote` | Vote on a post or comment |
| `opencli reddit save` | Save / unsave a post or comment |
| `opencli reddit comment` | Comment on a post |
| `opencli reddit reply` | Reply to a comment |
| `opencli reddit subscribe` | Join / leave a subreddit |
| `opencli reddit subscribed` | List subreddits you are subscribed to |
| `opencli reddit saved` | List your saved items |
| `opencli reddit upvoted` | List your upvoted posts |

## Usage Examples

```bash
# Quick start
opencli reddit hot --limit 5

# Read one subreddit
opencli reddit subreddit python --limit 10

# Subreddit metadata (subscribers / active / NSFW / created / description)
opencli reddit subreddit-info AskReddit

# Personalized Best feed (requires login)
opencli reddit home --limit 10

# Who am I logged in as?
opencli reddit whoami

# Subscribed subreddits (requires login)
opencli reddit subscribed --limit 50

# Read a post thread
opencli reddit read 1abc123 --depth 2

# Read with "more comments" expansion via /api/morechildren.json
opencli reddit read 1abc123 --depth 3 --expand-more --expand-rounds 3

# Keep the loaded thread if expansion is denied (appends a NOTICE row)
opencli reddit read 1abc123 --depth 3 --expand-more --allow-partial

# Comment on a post
opencli reddit comment 1abc123 "Great post"

# Reply to a comment
opencli reddit reply okf3s7u "Thanks for the context"

# JSON output
opencli reddit hot -f json

# Verbose mode
opencli reddit hot -v
```

## Ranked feeds

`hot` without a subreddit reads your frontpage. `hot --subreddit <name>`,
`frontpage` (r/all) and `popular` (r/popular) select distinct feeds.
These single-page commands accept `--limit` from 1 to 100. An empty feed
returns `EMPTY_RESULT` (exit 66). Choose a different feed explicitly if needed.

## Auth-required commands

`whoami`, `home`, `subscribed`, `saved`, `upvoted`, `subscribe`, `upvote`,
`save`, `comment`, and `reply` all require a logged-in `reddit.com` cookie session. When the
session is missing or expired they raise `AuthRequiredError` (exit code 5)
instead of silently returning empty rows.

For `subreddit-info`, missing / banned / private / quarantined subreddits raise
`EmptyResultError` (exit code 6) so the output table never contains a silent
sentinel row.

For `read`, deleted / quarantined / private posts (HTTP 401/403/404 on
`/comments/<id>.json`) also raise `EmptyResultError`. `--expand-more` follows
Reddit's "more comments" stubs by calling `/api/morechildren.json` up to
`--expand-rounds` times (default 2, max 5). If the morechildren endpoint
itself rejects the request with 401/403, that's surfaced as
`AuthRequiredError` because writeable/expand endpoints often require a logged-
in session even though the post listing is public. Pass `--allow-partial` to
keep the post and the comments already loaded instead when morechildren is
denied (401/403, Reddit's network-security block, or a rate limit): expansion
stops, the unexpanded stubs still show as `[+N more replies]`, and a final
`NOTICE` row names the refusal and how many comments were not retrieved. Other
failures (including any failure on the post itself) still raise errors.

## Network-security blocks

Reddit sometimes answers `.json` requests from a logged-in browser with its
"You've been blocked by network security" page (HTTP 403, HTML). Which
endpoints are affected varies by network and over time (`/search.json` and
`/by_id` first, then subreddit listings). Every Reddit read command reports this
page as a `SECURITY_BLOCK` error rather than `LOGIN_WALL` or a JSON parse
error: logging in again does not clear it. opencli does not retry the request or
route it through another Reddit host. HTTP 429 is reported as `RATE_LIMITED`.

## Prerequisites

- Chrome running and **logged into** reddit.com
- [Browser Bridge extension](/guide/browser-bridge) installed

## Search ranking

`search` uses Reddit's web-search order and hydrates the ranked post IDs through
`/by_id`, preserving the existing output columns and media fields. Subreddit, sort
and time filters are passed to web search. `--limit` accepts 1–1000; pagination
stops after ten web pages, with a warning if that cap prevents reaching the limit.

Ranked listings and search check post IDs against the returned permalinks.
Missing counts are `null`. A zero count stays zero. Search stops on a changed
query, sort order, time filter or unrecognized pagination response.

Unsupported initial web markup falls back to legacy search ranking with a warning.
Login/challenge responses, HTTP failures (including 429), pagination errors and
hydration failures do not trigger that fallback. Posts omitted by hydration are
skipped with a warning while retaining the order of available posts.

If Reddit denies the optional post details request with `SECURITY_BLOCK`,
`search` stops making requests. It can still return the ranked cards already
received, with a warning that body and media may be absent. Each result must
have either full details or a matching card with a title, community, permalink,
timestamp and both counts. Otherwise the command reports the original error.
A blocked search page or a rate limit always stops the command with an error.
