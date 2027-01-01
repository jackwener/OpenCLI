# Rednote (国际版小红书)

**Mode**: 🔐 Browser · **Domain**: `www.rednote.com` (cookie root `.rednote.com`)

Rednote is the international mirror of Xiaohongshu. Logged-in users outside mainland China are redirected from `www.xiaohongshu.com` to `www.rednote.com`, where the codebase is largely the same but hostnames and cookie root differ. This adapter exists so those users have working CLI commands without juggling the mainland-domain `xiaohongshu` adapter. See issue #1136 for the host-by-host comparison.

## Commands

| Command | Description |
|---------|-------------|
| `opencli rednote search` | Search notes by keyword (returns title, author, likes, URL, author URL) |
| `opencli rednote note` | Read full note content (title, author, description, likes, collects, comments, tags) |
| `opencli rednote comments` | Read comments from a note (`--with-replies` for nested 楼中楼 replies) |
| `opencli rednote user` | Get public notes from a user profile |
| `opencli rednote feed` | Home feed (reads the hydrated Pinia store) |
| `opencli rednote notifications` | Notifications (`--type mentions|likes|connections`) |
| `opencli rednote download` | Download the ordered images and one highest-resolution video from a note without forwarding browser cookies |

## Usage Examples

```bash
# Search for notes
opencli rednote search travel --limit 10
opencli rednote search travel --sort latest

# Read a note's full content (pass URL from search results to preserve xsec_token)
opencli rednote note "https://www.rednote.com/search_result/<id>?xsec_token=..."

# Read comments with nested replies (楼中楼)
opencli rednote comments "https://www.rednote.com/search_result/<id>?xsec_token=..." --with-replies --limit 20

# JSON output
opencli rednote search travel -f json

# User profile notes
opencli rednote user 5b21f6564eacab3b38f05c39 --limit 10

# Download
opencli rednote download "https://www.rednote.com/search_result/<id>?xsec_token=..."
```

`note` preserves the original field/value rows and appends available metadata in the same page read. `images` is an ordered array. `has_video` can be true even when there is no playable `video` URL. `date` and `location` come from the detail panel.

> Note: `note`, `comments`, and `download` require a full signed rednote.com note URL with `xsec_token`. Bare note IDs and xhslink.com short links are not accepted because they cannot prove the rednote host/cookie identity before navigation.

Signed note links must use HTTPS on the selected site's main host or its `www` host with a single nonempty `xsec_token`. A download verifies the final 24-character note ID before naming the files. Each media redirect must remain on a supported media host.
> With `comments --with-replies`, `reply_to` is the direct reply target displayed by the page. Replies without an explicit `回复 <name>` marker target the enclosing top-level comment.

When a video note exposes an unfamiliar MP4 stream group, download checks its bounded container metadata before downloading. If the video cannot be identified, download reports a failure rather than saving only the cover image.

## Prerequisites

- Chrome running and **logged into** rednote.com
- [Browser Bridge extension](/guide/browser-bridge) installed

## Implementation

The rednote command files are thin shims that import the DOM-extraction IIFEs and URL helpers from their `clis/xiaohongshu/*` counterparts and call `cli()` with the rednote host triple. There is no duplicate copy of selectors, regexes, or extraction logic.

| Layer | xiaohongshu | rednote |
|---|---|---|
| Web host | `www.xiaohongshu.com` | `www.rednote.com` |
| API host | `edith.xiaohongshu.com` | `webapi.rednote.com` |
| Security/signing host | `fe-static.xhscdn.com` | `as.rednote.com` |
| Cookie root | `.xiaohongshu.com` | `.rednote.com` |
| Search login gate | Inline `登录后查看搜索结果` text | Full-screen login modal (plus the inline text as a fallback) |

`rednote feed` reuses xiaohongshu's `runFeed` directly (it just pins the host to `www.rednote.com`): both sites hydrate a Pinia `feed` store whose entries are camelCase (`noteCard.displayTitle`, `interactInfo.likedCount`) and carry a top-level `xsecToken`, so a single `func`-mode store read serves both. `rednote notifications` stays rednote-specific because `notification.notificationMap[<type>].messageList` is filled by the in-page `getNotification()` action without firing a network request a tap could match. Creator-center commands (`publish`, `creator-*`) have no rednote counterpart and stay xiaohongshu-only.

## Search order

Changing the active search page or query during filtering or scrolling stops the command with `target_navigated`.

`--sort latest` requests the newest notes. `--sort popular` selects the site's comprehensive order, which can include other ranking signals besides likes. Omit `--sort` to keep the order shown on the page. An explicit sort fails if the page does not expose the control or confirm the chosen option.
