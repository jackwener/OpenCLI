# Xiaohongshu (小红书)

**Mode**: 🔐 Browser · **Domain**: `xiaohongshu.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli xiaohongshu search` | Search notes by keyword (returns title, author, likes, URL) |
| `opencli xiaohongshu ask` | Ask 点点 and return its answer with citation sources (`sources[]` in JSON) |
| `opencli xiaohongshu note` | Read full note content (title, author, description, likes, collects, comments, tags) |
| `opencli xiaohongshu comments` | Read comments from a note (`--with-replies` for nested 楼中楼 replies) |
| `opencli xiaohongshu feed` | Home feed recommendations (reads the hydrated Pinia store; URLs carry `xsec_token` for drill-down) |
| `opencli xiaohongshu live-comments` | Capture a live room's comment stream (in-page MutationObserver watcher survives across calls; `--duration 0` drains since last call) |
| `opencli xiaohongshu live-comment-send` | Post a comment into a live room (verified by input clearing + the comment appearing in the stream) |
| `opencli xiaohongshu notifications` | User notifications (mentions, likes, connections) |
| `opencli xiaohongshu user` | Get public notes from a user profile |
| `opencli xiaohongshu saved` | List saved/collected notes (`/user/profile/<id>?tab=fav&subTab=note`) |
| `opencli xiaohongshu liked` | List liked notes (`/user/profile/<id>?tab=liked&subTab=note`) |
| `opencli xiaohongshu download` | Download the ordered images and one highest-resolution video from a note without forwarding browser cookies |
| `opencli xiaohongshu publish` | Publish image-text notes (creator center UI automation) |
| `opencli xiaohongshu publish-video` | Publish video notes with exact topics, optional custom cover and AI-content declaration |
| `opencli xiaohongshu delete-note` | Verify or delete a published creator-center note by exact note ID |
| `opencli xiaohongshu comment` | Post a top-level comment on a note through the page's own signed request layer (requires `--execute`) |
| `opencli xiaohongshu comment-delete` | Delete one of your own comments on a note (requires `--execute`) |
| `opencli xiaohongshu follow` | Follow a user through the page's own `user` store action and verify the relation after reload |
| `opencli xiaohongshu unfollow` | Unfollow a user from the profile UI, confirm the modal, and verify the button state flips |
| `opencli xiaohongshu creator-notes` | Creator's note list with per-note metrics (`views`, `likes`, `collects`, `comments`, `shares`, `impressions`, `followers_gained`, `avg_watch_sec`, `cover_ctr`, `cover_url`) |
| `opencli xiaohongshu creator-note-detail` | Detailed analytics by note ID or Creator Center detail URL from `creator-notes` (core/interaction metrics, completion/retention rates, `cover_url`, `note_type`, audience, trends) |
| `opencli xiaohongshu creator-notes-summary` | Combined note list + detail analytics summary |
| `opencli xiaohongshu creator-profile` | Creator account info (name, `Account ID` / `red_num`, followers, following, likes & collects, growth level, bio) |
| `opencli xiaohongshu creator-stats` | Creator 7/30-day data overview (views, impressions, cover CTR, avg watch time, completion rate, home views, likes, collects, comments, shares, danmaku, new/net/lost followers, published notes + trends) |

Creator Center links use IDs from the analytics response or the same note card. Text-only rows leave `id` and `url` empty. `creator-notes` exposes `shares`, `impressions`, `followers_gained`, `avg_watch_sec`, `cover_ctr`, and `cover_url` from the analyze list (leaving unavailable metrics as `null` on card/text fallbacks). The summary skips detail requests for text-only rows and keeps their list metrics, including `published_at`, `top_source_pct` and `top_interest_pct` when available. `creator-profile` includes `Account ID` (`red_num`) and reports missing fields as `null` instead of `0`. `creator-note-detail` appends `完播率`, `2秒退出率`, `5秒留存率`, `播放60秒人数`, `互动率`, `cover_url`, and `note_type` from `noteBase` and rejects responses whose `note_info.id` is missing or mismatches the requested note. `creator-stats` captures `/api/galaxy/v2/creator/datacenter/account/base` on `/new/home` for `--period seven|thirty`.

## Usage Examples

```bash
# Search for notes
opencli xiaohongshu search 美食 --limit 10

# Combine visible search-panel filters
opencli xiaohongshu search 美食 --sort latest --note-type video --publish-time week

# Ask 点点 and keep the citation audit trail
opencli xiaohongshu ask "上海露营需要注意什么？" -f json

# Read a note's full content (pass URL from search results to preserve xsec_token)
opencli xiaohongshu note "https://www.xiaohongshu.com/search_result/<id>?xsec_token=..."

# Read comments with nested replies (楼中楼)
opencli xiaohongshu comments "https://www.xiaohongshu.com/search_result/<id>?xsec_token=..." --with-replies --limit 20

# JSON output
opencli xiaohongshu search 旅行 -f json

# Other commands
opencli xiaohongshu feed
opencli xiaohongshu saved --limit 20
opencli xiaohongshu liked --limit 20
opencli xiaohongshu saved "https://www.xiaohongshu.com/user/profile/<id>?tab=fav&subTab=note"
opencli xiaohongshu liked "https://www.xiaohongshu.com/user/profile/<id>?tab=liked&subTab=note"
opencli xiaohongshu notifications
opencli xiaohongshu download "https://www.xiaohongshu.com/search_result/<id>?xsec_token=..."
opencli xiaohongshu download "https://xhslink.com/..."

# Publish an ordinary image-text note
opencli xiaohongshu publish "正文内容" --title "标题" --images ./a.jpg,./b.png

# Publish a video note (topics must match exactly or the publish aborts; add --draft to save it without publishing)
opencli xiaohongshu publish-video "正文内容" --title "标题" \
  --video ./note.mp4 \
  --topics 梦核,怀旧 \
  --cover ./cover-3x4.png \
  --declaration ai

# Publish a text-image note; split multiple cards with ||| and use \n for card line breaks
opencli xiaohongshu publish "正文内容" --title "标题" --card-text "第一张\\n第二行|||第二张" --card-style 边框

# Post a comment on a note (nothing is sent without --execute)
opencli xiaohongshu comment "https://www.xiaohongshu.com/explore/<id>?xsec_token=..." "写得很好，学到了" --execute

# Delete one of your own comments, by the comment_id the post above printed
opencli xiaohongshu comment-delete "https://www.xiaohongshu.com/explore/<id>?xsec_token=..." 6aa6bdb0000000000b0074cb --execute

# Follow / unfollow a profile
opencli xiaohongshu follow 5d8f88dc0000000001005d3a
opencli xiaohongshu unfollow https://www.xiaohongshu.com/user/profile/5d8f88dc0000000001005d3a

# Verify a published creator note without deleting it (default dry-run)
opencli xiaohongshu delete-note 6a08ba0b000000000702a893

# Actually delete after the target row and delete action are verified
opencli xiaohongshu delete-note 6a08ba0b000000000702a893 --execute
```

`search` supports the same visible filter-panel choices as the website: `--sort comprehensive|latest|most-liked|most-commented|most-collected`, `--note-type all|video|image`, `--publish-time anytime|day|week|half-year`, `--scope all|seen|unseen|following`, and `--location all|same-city|nearby`. Account-scoped and location filters fail explicitly when the logged-in browser session lacks the required account or geolocation capability. The query is submitted through whichever search control the homepage renders: the classic `#search-input` box, or the AI-search homepage's textarea (submitted with Enter, landing on `/search_result_ai`). If the homepage renders neither control, the command opens `/search_result?keyword=` directly as a fallback; that page is accepted only when it shows results for the same keyword, and a captcha redirect still fails as `SECURITY_BLOCK`.

`note` preserves the original field/value rows and appends available metadata in the same page read. `images` is an ordered array. `has_video` can be true even when there is no playable `video` URL. `date` and `location` come from the detail panel.

Search preserves the website order. `likes`, `collects` and `comments` use named counts from the current search results or identified card labels. An empty string means unavailable and `"0"` means a reported zero. A generic sort counter is ignored.

> Note: `note` and `comments` now require a full signed note URL with `xsec_token`. `download` accepts either a signed note URL or an `xhslink` short link. Bare note IDs are no longer reliable on xiaohongshu.

Signed note links must use HTTPS on the selected site's main host or its `www` host with a single nonempty `xsec_token`. A download verifies the final 24-character note ID before naming the files. Each media redirect must remain on a supported media host.

Creator Center commands observe only the requested analytics endpoints while the command runs. List rows retain missing counts as `null` and explicit zeros as `0`. The summary leaves missing values blank. A changed note or incomplete capture with a known total stops the read.
> With `comments --with-replies`, `reply_to` is the direct reply target displayed by the page. Replies without an explicit `回复 <name>` marker target the enclosing top-level comment.
> `search` rechecks the active query during filtering and scrolling. `ask` sends each question once. If its acknowledgement is lost (`command_result_unknown`), check the chat before trying again.
>
> `ask` returns the answer and ordered citations. An ID alone does not establish a usable web link. When a link is unavailable or belongs to another note, `url` stays empty, `warning` reports the count, and the original note ID, title and rank remain available. Each source also carries the engagement and identity metadata 点点 returns: `like_count`, `note_type` (`normal`/`video`), `user_id`, and `published_at` (each omitted when 点点 does not provide it), so citation analysis can read likes and note format without a follow-up `search`/`note` round-trip.
> `delete-note` operates in creator center and accepts a 24-character note ID or exact Xiaohongshu note URL; it defaults to dry-run verification and only deletes with `--execute`.
> `comment` posts a top-level comment on a note and refuses to send anything without `--execute` (without it you get an `ArgumentError` before any navigation or request). It does not click the UI — the send button is intercepted by overlays here, and a click that quietly does nothing looks exactly like one that posted. There is no Pinia action for posting a comment either (the note store holds only comment *view* state), so the command reaches the note page's own bundled API module through webpack's runtime and calls the wrapper that posts to `/api/sns/web/v1/comment/post`, which is how the signed `X-s`/`X-t`/`X-S-Common` headers get produced. That wrapper is located by matching the endpoint in its source, not by its minified export name, which changes on every xiaohongshu build. The target should be a full signed note URL with `xsec_token`; a bare 24-character hex note ID is accepted but often fails to open. Navigation is paced by the shared risk-control helper, and the command posts **exactly once** — it never retries, because a retried comment is a duplicate comment.
> On success the row is `status: "success"` with `comment_id`, `verified: true`, and `url` pointing at the comment (`<note url>#comment-<id>`). When xiaohongshu accepts the write but returns no comment id, the command **still reports success** (`status: "posted-unverified"`, `verified: false`, `url` = the note URL) and prints `COMMENT_UNVERIFIED` on stderr. Treat that as "sent, go check the note", never as a failure to retry.
> `comment-delete` removes one of your own comments and takes the `comment_id` that `comment` printed (the `comments` read command does not expose ids). It goes through the same bundled API module, calling the wrapper for `/api/sns/web/v1/comment/delete` — on the web the "…" affordance only appears while the pointer is over the comment and the menu then opens on *click*, not on hover — reading it as a hover-expanded menu is the natural mistake and wastes a lot of time, and long-pressing your own comment in the mobile app opens the note share sheet rather than a delete option. Its error handling is deliberately the **opposite** of `comment`'s: posting is not idempotent, so an accepted-but-unconfirmed post is reported as success to stop callers double-posting, whereas deleting is idempotent, so an unconfirmed delete **fails loudly** — re-running it is harmless, while a false success would leave the comment up. `--execute` is required for both.
> `follow` and `unfollow` are write commands on the public profile page. Both verify the browser stayed on the requested `/user/profile/<id>` target first. `follow` no longer clicks the button (the click was intercepted by a modal in practice); it calls the Pinia `user` store's `toFollow` action — the same code path the site's own button uses, so the signed `X-s`/`X-t`/`X-S-Common` headers are produced by the page. An account you already follow returns `{ ok: true, already_following: true }` without issuing a write. `unfollow` still drives the UI and confirms the modal.
> `follow` reads the resulting relation from the follow API's own response. When that response carries no `fstatus`, it re-reads the profile — bouncing through `/explore` first, because `goto` to the same URL is a soft navigation here and leaves the pre-follow `userPageData` in place. If the read-back is still inconclusive the command **still reports success** (`ok: true`, `status: "followed-unverified"`, `verified: false`) and prints `FOLLOW_UNVERIFIED` on stderr: the write was accepted, and since the command is not idempotent, reporting a landed follow as a failure would make callers retry and follow twice. Check the profile in the browser when you see that marker.
> `publish --card-text` uses creator-center 文字配图. It requires generated card images to appear in the current composer before filling title/body or submitting. If you request `--card-style`, that exact live page style must be selected; unavailable styles fail instead of silently falling back.

## Prerequisites

- Chrome running and **logged into** xiaohongshu.com
- [Browser Bridge extension](/guide/browser-bridge) installed


### User profile pagination

`saved --limit` and `liked --limit` each accept 1–500 notes (default 20).
When the profile store is available, these commands page until they reach the
requested count or the list ends. If Xiaohongshu blocks a later request, they
return the notes collected so far.

`user --limit` accepts 1–1000 notes and `--timeout` accepts 1–1800 seconds
(default 300). The timeout covers navigation and hydration as well as scrolling.
Pagination keeps notes by ID across store replacements, waits two seconds after
each scroll, and tolerates two consecutive reads without new IDs. It stops after
three stagnant scrolls, the time budget, or a limit-scaled scroll cap (6–100).
If fewer notes are collected than requested, a warning identifies the stopping
condition. Login walls and malformed snapshots remain errors even after some
notes were collected. These changes were validated only with offline fixtures.
