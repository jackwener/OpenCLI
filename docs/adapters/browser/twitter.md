# Twitter / X

**Mode**: 🔐 Browser · **Domain**: `twitter.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli twitter trending` | |
| `opencli twitter bookmarks` | |
| `opencli twitter profile` | |
| `opencli twitter search` | |
| `opencli twitter timeline` | |
| `opencli twitter thread` | Read the conversation in recency order or use `--sort relevance` to request a different feed. |
| `opencli twitter tweets` | Read a user's chronological timeline, excluding pinned posts. |
| `opencli twitter following` | |
| `opencli twitter followers` | |
| `opencli twitter notifications` | |
| `opencli twitter device-follow` | Read the /i/timeline device-follow notification stream (tweets aggregated under a bell-icon "new posts from @userA and N others" notification) |
| `opencli twitter post` | Publish one post. Paragraph breaks stay inside the post. |
| `opencli twitter post-thread` | Chain posts using each verified parent. Review splits with `--dry-run`. |
| `opencli twitter reply` | Reply to one status. Supply `--image`, `--images` (one to four comma-separated local paths), or `--image-url`. Remote image output uses `image_url` for replies and quotes. |
| `opencli twitter delete` | Delete only the identified post. If X does not confirm the result, check it manually before trying again. |
| `opencli twitter like` | Like one post. |
| `opencli twitter likes` | |
| `opencli twitter lists` | |
| `opencli twitter list-tweets` | |
| `opencli twitter list-members` | List the member accounts of a Twitter/X list (cursor-paginated, `--limit` default 100) |
| `opencli twitter list-create` | Create a Twitter/X list via GraphQL and return the created list id |
| `opencli twitter list-delete` | Delete a Twitter/X list you own after explicit confirmation |
| `opencli twitter list-add` | |
| `opencli twitter list-add-batch` | Add multiple users to a Twitter/X list you own from a comma-separated username list |
| `opencli twitter list-remove` | |
| `opencli twitter list-remove-batch` | Remove multiple users from a Twitter/X list you own from a comma-separated username list |
| `opencli twitter article` | Export by tweet ID, status URL or `https://x.com/i/article/<id>`. For ambiguous article links, use the parent status URL. |
| `opencli twitter follow` | |
| `opencli twitter unfollow` | |
| `opencli twitter bookmark` | Save one post. |
| `opencli twitter unbookmark` | Remove the saved post from bookmarks. |
| `opencli twitter block` | |
| `opencli twitter unblock` | |
| `opencli twitter hide-reply` | Hide a reply to your post and check for a new confirmation. |
| `opencli twitter download` | Download media from a profile via GraphQL UserMedia pagination, or from one tweet URL |
| `opencli twitter accept` | |
| `opencli twitter reply-dm` | |
| `opencli twitter unlike` | Remove your like. |
| `opencli twitter retweet` | Repost without adding a quote. |
| `opencli twitter unretweet` | Undo a repost. |
| `opencli twitter quote` | Quote a specific post after its card appears in the composer. |

## Confirming a change

Give the full status URL to `like`, `bookmark`, `retweet` and their undo commands.
If the post already shows the requested state the command succeeds without
clicking. A change requires the inverse control on that same post. This
checks the state displayed by X. After a timeout or a missing confirmation
check the post manually before trying again, including for `hide-reply` and `delete`.

## Pagination coverage

`thread`, `tweets`, `timeline`, `list-tweets` and `search` return rows by default.
Add `--coverage -f json` for `{posts, receipt}`. For example, `opencli twitter thread 20 --sort relevance --coverage -f json` reports the requested ID, observation time, pages fetched, unique rows seen, rows returned and whether a cursor remained. The cursor itself stays private.

`completed` requires `cursor_exhausted` with no discarded rows. It only describes the feed X returned for that ranking and viewer. X can omit replies. `--limit` bounds candidates before `--top-by-engagement` selects from them.
Subscriber-only posts the account cannot open are skipped; coverage counts them in `locked_posts` and leaves `completed` false. Without coverage the skip is not reported, and a feed with only such posts fails instead of returning an empty list. A cropped result, repeated cursor, empty-page guard, unexplored branch or page cap (50 for threads, 100 otherwise) leaves `completed` false. If a later response fails, coverage reports `upstream_error` with unknown cursor state. A usable response with GraphQL errors or unreadable entries reports `upstream_partial`. Its `has_remaining_cursor` is `null` unless a continuation is visible. Without coverage these errors surface as command failures. Access failures and unusable first responses still fail.

## Usage Examples

```bash
# Quick start
opencli twitter trending --limit 5

# Search top tweets (default)
opencli twitter search "react 19"

# Search latest/live tweets
opencli twitter search "react 19" --filter live

# Get following/followers list (supports large limits)
# Rows carry `verified` (X Premium or legacy verification); search/timeline/thread rows carry `author_verified`
opencli twitter following @elonmusk --limit 200
opencli twitter followers @elonmusk --limit 100
opencli twitter followers @elonmusk --limit 100 -f json | jq '.[] | select(.verified)'
# Verified Followers tab only (X Premium or legacy verification)
opencli twitter followers @elonmusk --verified --limit 100

# User timeline: resolve reposts (`retweeted_tweet`) and expand t.co links
opencli twitter tweets @jack --limit 200 --expand-urls --page-delay 4 -f json

# Download profile media with cursor pagination
opencli twitter download @elonmusk --limit 50 --output ./twitter-media

# Download media from a single tweet
opencli twitter download --tweet-url https://x.com/jack/status/20 --output ./twitter-media

# Create a list and then manage members (requires login)
opencli twitter list-create "AI research" --description "Papers and labs" --mode private
opencli twitter list-delete 123456789 --confirm true
opencli twitter list-members 123456789 --limit 500
opencli twitter list-add 123456789 alice
opencli twitter list-add-batch 123456789 "@alice,@bob" --interval 5
opencli twitter list-remove 123456789 alice
opencli twitter list-remove-batch 123456789 "@alice,@bob" --interval 5

# Write actions require login. Check unconfirmed results before retrying.
opencli twitter like https://x.com/jack/status/20
opencli twitter unlike https://x.com/jack/status/20
opencli twitter retweet https://x.com/jack/status/20
opencli twitter unretweet https://x.com/jack/status/20
opencli twitter quote https://x.com/jack/status/20 "great take"

# JSON output
opencli twitter trending -f json

# Verbose mode
opencli twitter trending -v
```

## Posting a thread

Use a line containing only `---` between posts. Blank lines stay in the same post. Pass either the text argument or a UTF-8 file.

```bash
opencli twitter post-thread --file thread.txt --dry-run
```

Omitting `--dry-run` publishes the posts in order. The delay defaults to 3,000 ms and `--timeout` sets the whole thread budget in seconds (default 600). Each post requires a new, matching creation receipt. A failure stops the chain and identifies the last verified parent if one exists. Published posts remain live. Check the account before continuing from the last verified post.

## Prerequisites

- Chrome running and **logged into** twitter.com
- [Browser Bridge extension](/guide/browser-bridge) installed

## Notes

- `post`, `reply` and `quote` check the active editor, requested target, full draft and attachment count before one submission. They leave existing drafts untouched.
- A fresh success notification can confirm a single-line submission. Multiline text requires browser network capture so the returned post can be checked for truncation. When X supplies a verified permalink, the result includes `id` and `url` together.
- If the outcome is `command_result_unknown`, check the account and the complete text before attempting another post. A closed editor alone cannot confirm publication.

- Timeline-shaped commands emit `media_durations`, index-aligned 1:1 with `media_urls`: video length in milliseconds, `0` for photos
- Video `media_urls` point at the highest-bitrate mp4 variant X offers (previously the lowest, 480x270)
- `followers --verified` reads the Verified Followers tab (GraphQL `BlueVerifiedFollowers`) instead of the Followers tab: same columns, only followers with a blue check
- On another account, X lists mutual follows first on both the Followers and Following tabs, so the first rows of `followers` and `following` often match; the lists diverge after those
- X serves only the first page of another account's followers (about 70 rows, 20 with `--verified`) and marks the timeline as ended, as on x.com itself, so a higher `--limit` returns no more rows there
- `tweets` surfaces the original post behind reposts as `retweeted_tweet` (`null` for non-reposts or tombstoned originals) and supports `--expand-urls` to replace `t.co` links in `text`, `quoted_tweet.text`, and `retweeted_tweet.text`
- `list-tweets`, `thread` and `search` emit `author_avatar` (the `_400x400` profile image) and `views` (numeric string, `'0'` when X omits it)
- `search --type people` reads X's People tab (GraphQL product `People`) and returns account rows — `user_id`, `screen_name`, `name`, `bio`, `followers`, `verified`, `url`, `avatar` — instead of tweets; tweet-only flags (`--product`, `--filter`, `--from`, `--has`, `--exclude`, `--top-by-engagement`) are rejected in that mode
- `profile` emits `avatar` (400x400) and `user_id` alongside the existing bio / count columns
