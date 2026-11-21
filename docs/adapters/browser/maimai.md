# Maimai (脉脉)

**Mode**: 🔐 Browser · **Domain**: `maimai.cn`

## Commands

| Command | Description |
|---------|-------------|
| `opencli maimai search-talents` | Search Maimai talent profiles with keyword and structured filters |
| `opencli maimai search-posts` | Search community 职言 posts by time, comprehensive ranking, or popularity |
| `opencli maimai read-post` | Read detail text and optionally main comments and nested replies |
| `opencli maimai whoami` | Verify the current signed-in browser identity |
| `opencli maimai login` | Open the login flow when the browser session is not authenticated |

## Community quick start

Start Chrome with the Browser Bridge extension connected and sign in to
`https://maimai.cn/`. Verify the session and discover the options:

```bash
opencli maimai whoami
opencli maimai search-posts --help
opencli maimai read-post --help
opencli maimai --help -f json
```

Search first, then pass an item's complete `url` to `read-post`. This PowerShell
example keeps the URL intact, including its `egid` and `gid` query parameters:

```powershell
$searchResult = opencli maimai search-posts "裁员" --max 3 -f json | ConvertFrom-Json
if (-not $searchResult.ok) { throw $searchResult.error.message }
if ($searchResult.data.items.Count -gt 0) {
    $postUrl = $searchResult.data.items[0].url
    opencli maimai read-post $postUrl --comments --max-comments 20 --max-replies 20 -f json
}
```

A successful command does not necessarily mean every search result or reply was
read. Consumers should inspect the pagination and comment states described below.

## Community command arguments

`search-posts <query>` accepts these options. The query must be nonempty; quote
keywords containing spaces or shell characters.

| Argument | Default | Meaning and constraints |
| --- | --- | --- |
| `<query>` | Required | Community **职言** search keyword |
| `--sort time` | `time` | Newest first; omitting `--sort` selects this mode |
| `--sort comprehensive` | — | Website comprehensive ranking |
| `--sort hot` | — | Website popularity ranking |
| `--max N` | `20` | Positive integer; total output limit, independent of the request window size |
| `--offset N` | `0` | Nonnegative source offset, not a page number; progression depends on the sort mode |
| `--since TIMESTAMP` | Unset | Inclusive client-side boundary, **time mode only**; ISO timestamp with timezone, e.g. `2026-11-20T00:00:00+08:00` |
| `-f json` | `json` | Preserves the complete text and nested metadata |

`read-post <url>` accepts these options:

| Argument | Default | Meaning and constraints |
| --- | --- | --- |
| `<url>` | Required | Complete HTTPS `maimai.cn/community/gossip-detail/<id>` URL from a search result, including `egid`; an optional `gid` must match the path ID |
| `--comments` | `false` | Include main comments and full nested reply reads; no comments are fetched unless enabled |
| `--max-comments N` | `20` | Integer 1–200; maximum main comments, not the website's aggregate comment count |
| `--max-replies N` | `20` | Integer 0–100 **per main comment**; `0` keeps previews but skips full reply retrieval |
| `-f json` | `json` | Preserves main comments, reply previews, replies, and completion states |

Both commands accept `--window background` or `--window foreground`. They reuse
the logged-in browser for authenticated requests; no search-bar typing or
per-result navigation is required. A standalone Node HTTP login is not provided.

## Usage Examples

```bash
# Search by keyword
opencli maimai search-talents Java

# Narrow by company and city
opencli maimai search-talents 产品经理 --companies "阿里巴巴,字节跳动" --cities 北京市

# Filter by school, degree, and work years
opencli maimai search-talents 算法 --schools "北京大学,清华大学" --degrees 3 --worktimes 3

# Prioritize recently active candidates
opencli maimai search-talents 运营 --sortby 1 --is_direct_chat 1

# JSON output for downstream processing
opencli maimai search-talents Java --size 10 -f json

# Search community posts (time order is the default)
opencli maimai search-posts "裁员" --max 20

# Website comprehensive ranking and popularity ranking
opencli maimai search-posts "DeepSeek" --sort comprehensive --max 20
opencli maimai search-posts "DeepSeek" --sort hot --max 20

# Client-side inclusive time boundary; always specify a timezone
opencli maimai search-posts "字节跳动" --since "2026-11-20T00:00:00+08:00" --max 200

# Pass the complete URL from search-posts, including egid
opencli maimai read-post "https://maimai.cn/community/gossip-detail/<id>?egid=<egid>&gid=<id>"

# Include comments and nested replies, with explicit bounds
opencli maimai read-post "<post-url>" --comments --max-comments 20 --max-replies 20
```

## Community search and reading

Both commands reuse the signed-in Chrome session and default to JSON. They do
not require clicking, scrolling, exporting cookies, or opening each search result.
The adapter exposes community **职言** with `--sort time` (default),
`--sort comprehensive`, and `--sort hot`. These use the website's own ordering;
comprehensive ranking sends an empty `sortby`, and popularity sends `heat`.
Talent search retains its separate interface and filters. Website ranking is not
verified to reproduce the Android app's community search ordering.

`search-posts` accepts `--max` (default 20), `--offset` (default 0), and `--since`.
Each request asks for a window of 10 source candidates; the visible result list
may be shorter. Time sorting advances by the actual number of returned rows,
including duplicates. Comprehensive and hot sorting advance by 10 candidate
positions, even when fewer posts survive the website's filtering. IDs are
deduplicated, while different IDs with the same text remain separate posts.
`pagination.offset_mode` identifies `returned_rows` or `candidate_window`.
The result includes `items` and `pagination`
with per-batch offsets, counts, `stop_reason`, `exhausted`, and `partial`.
Reaching `--max` does not mean the source is exhausted. Time search has been
observed to clamp deep offsets around 1000. All modes use a bounded offset window
through 1000; a non-time service capacity beyond that window is not established.
Window limits, repeated batches, and later request failures return available
results with an explicit partial status. Dynamic offset search is not an atomic
snapshot or a total-hit count.

For comprehensive and hot sorting, an empty list with `more=1` advances to the
next candidate window. Three consecutive windows without new IDs stop with
`no_progress` and `partial: true`. An empty list with unknown continuation stops
without claiming exhaustion; an explicit `more=0` can establish source end.
Publication dates and search positions need not be monotonic in these modes.

If a short batch makes the next offset exceed 1000 before that exact offset has
been requested, the adapter reads offset 1000 once before stopping at the window
limit. This final batch overlaps earlier rows; IDs are deduplicated and the
overlap does not itself count as a timestamp or search-position ordering error.

`--since` is available only with time sorting; combining it with comprehensive
or hot sorting is rejected. In time mode it filters on the client and can stop
at a valid descending date boundary. Unzoned publication timestamps are interpreted
as Asia/Shanghai (`+08:00`); output retains `published_at_raw` and also provides
UTC `published_at`. Collection times are UTC. Invalid dates or unexpected time
ordering prevent claiming complete date coverage.

When `--since` is set, `pagination.since_satisfied` is true only after a valid
descending boundary or a confirmed source end, with no qualifying unique posts
discarded by `--max`. Reaching `--max` before that point returns
`since_satisfied: false` and `partial: true`, even though the output count was
fulfilled. Without `--since`, `since_satisfied` is `null`.

`pagination.next_offset` is the next source offset after the batches examined,
not a durable continuation token. A request may return more rows than the
remaining `--max` allowance: extra rows are not emitted, while the source offset
still advances. For example, `--max 15` in time mode can examine 20 rows and
return `next_offset: 20`. Resuming there would skip the 5 unreturned rows.
Incremental callers should use overlapping source windows and ID deduplication,
and should not assume a stable snapshot across separate calls.

Search `search_text` and `summary` can be masked or abbreviated. `read-post`
fetches detail HTML and extracts the independent optional `title`, `body_text`,
and combined `content_text`, with `text_source: detail_html`. It preserves topics,
paragraphs, and authored ellipses. It requires an HTTPS `maimai.cn` detail URL
with the actual `egid`; bare post IDs are not supported. Unsupported or ambiguous
HTML structures fail explicitly. Media-only posts have a distinct status;
image OCR and video transcription are not included.

Without `--comments`, the result records `comments.status: not_requested`.
Comment reading uses the website's current read actions, discovered from its
current JavaScript rather than fixed build IDs. This internal protocol is
experimental and can change independently of OpenCLI. Main comments and nested
replies have separate limits and completion metadata. Reply previews and the
website's aggregate comment count must not be interpreted as fully read replies
or as the number of main comments. Missing or failed comment data is never
represented as an exhausted empty list.

`--max-comments` defaults to 20 (range 1–200); `--max-replies` defaults to 20 per
main comment (range 0–100). A value of 0 skips full reply retrieval and retains
previews as previews. All comment lists share a budget of 100 action requests.
Folded comments are not read; `folded_count` and `folded_comments_read` make this
explicit. Short comment dates such as `05-09` remain `published_at_raw` without
an inferred year. An initial comment failure retains the post text with
`comments.status: error` and a safe diagnostic. A failure after some comments
were acquired retains `comments.status: read`, those comments, and
`comments.partial: true`; inspect the main/reply pagination for the stop reason.

JSON preserves text and pagination metadata; use it for downstream processing.
Table/CSV formats show only the configured scalar summary columns and do not
include the complete nested search/comment result.

## JSON output for callers

The **CLI** wraps successful business data in `{"ok":true,"data":...}`. Search
output has this shape (only selected fields are shown):

```json
{
  "ok": true,
  "data": {
    "query": "example-with-no-matches",
    "type": "gossip",
    "sort": "time",
    "since": null,
    "items": [],
    "fetched_at": "2026-11-21T12:00:00.000Z",
    "pagination": {
      "requested_offset": 0,
      "next_offset": 0,
      "offset_mode": "returned_rows",
      "since_satisfied": null,
      "stop_reason": "source_end",
      "exhausted": true,
      "partial": false
    },
    "warnings": [
      "Search text may be masked; read-post retrieves the detail text. Offset pagination is not an atomic snapshot."
    ]
  }
}
```

| Search field | Contract |
| --- | --- |
| `items[].id` | Post ID as a string; use it to deduplicate |
| `items[].egid`, `items[].url` | Detail identifier and ready-to-use detail URL; may be `null` if the source omits `egid`, in which case that search item cannot be read by ID alone |
| `items[].author_display` | Website display identity; not a verified unique author account |
| `items[].search_text`, `items[].summary` | Search-returned text and optional summary; may contain masking or abbreviation |
| `items[].published_at_raw`, `items[].published_at` | Original source date and normalized UTC ISO date; normalized date is `null` if parsing fails |
| `items[].server_search_order` | Source diagnostic position, not a durable cursor or a guarantee of cross-page continuity |
| `pagination.batches[]` | Requested/effective offsets, raw/added/duplicate counts, source continuation signal and fetch time for each batch |
| `pagination.offset_mode`, `pagination.offset_step` | `returned_rows` for time; `candidate_window` with step 10 for comprehensive/hot |
| `pagination.exhausted` | Whether the observed source response established an end; `false` when a client limit or guard stopped reading |
| `pagination.partial` | Whether the attempt stopped without fulfilling its bounded request, or could not establish the requested date coverage |
| `pagination.since_satisfied` | `null` without `--since`; otherwise whether the requested date coverage was reached without omitting qualifying output |
| `warnings` | Display differences, ordering anomalies, and coverage limitations; retain these when reporting results |

Interpret `pagination.stop_reason` before treating a result as complete:

| Stop reason | Meaning / caller action |
| --- | --- |
| `max` | Output limit reached; `exhausted: false`; `partial` remains true if a requested `--since` range was not fully covered |
| `since` | Time mode crossed a valid descending boundary; does not establish the end of the entire source |
| `source_end` | An explicit `more=0/false` established an observed end, including a nonempty final batch when output was not truncated |
| `window_limit` | Client offset window reached; available results are partial |
| `offset_clamped`, `position_mismatch` | Source offset/position did not match the request; inspect diagnostics instead of blindly continuing |
| `no_progress` | Repeated results or filtered empty windows hit the progress guard; partial, not exhausted |
| `unknown_end` | An empty batch did not establish an end; time mode retries an empty `more=1` batch up to once at the same offset within its request-attempt budget, then stops partial if it is still empty |
| `request_limit` | Bounded request budget exhausted; partial |
| `error` | A later batch failed; prior posts remain available with a safe `pagination.error` diagnostic |

The `max` stop takes precedence if the output limit and a source-end signal
coincide in one batch. In that case `exhausted` remains conservatively false;
`since_satisfied` can still be true if a requested date range was fully covered.
Do not interpret `exhausted: false` alone as proof that additional posts exist.

`exhausted: true` is relative to the response and search mode, not a count of all
posts ever published. The website has returned transient empty batches during
testing; a bare empty list is therefore not sufficient to establish exhaustion.
Consumers requiring coverage should retain diagnostics, use overlap and
deduplication, and avoid claiming a complete historical archive from these fields
alone.

For `read-post`, inspect `data.status` before reading text:

| Post state / field | Meaning |
| --- | --- |
| `status: ok` | Text extracted from detail HTML; `title` is optional, `body_text` contains body text, `content_text` combines title and body |
| `status: media_only` | Media exists but there is no extracted title/body text; not a missing post |
| `status: deleted_or_missing` | A recognized unavailable-post page; text fields may be absent |
| `status: access_denied` | A recognized restricted-access page; text fields may be absent |
| `text_source: detail_html` | Text came from fetched detail HTML, rather than search text |
| `contains_media` | Indicates media presence; does not imply media was downloaded or transcribed |

A text-only read without `--comments` returns the following selected fields:

```json
{
  "ok": true,
  "data": {
    "id": "123",
    "egid": "example-egid",
    "url": "https://maimai.cn/community/gossip-detail/123?egid=example-egid&gid=123",
    "status": "ok",
    "title": null,
    "body_text": "Example post body",
    "content_text": "Example post body",
    "contains_media": false,
    "text_source": "detail_html",
    "fetched_at": "2026-11-21T12:00:00.000Z",
    "comments": { "status": "not_requested" }
  }
}
```

The example IDs and URL above are illustrative; use a real search result's URL.

Comment output distinguishes these situations:

| Comment state / field | Meaning / caller action |
| --- | --- |
| `comments.status: not_requested` | `--comments` was not enabled; there is no empty-list claim |
| `comments.status: not_read` | The post was unavailable; `reason: post_unavailable` |
| `comments.status: error` | Comment loading failed before data was acquired; post text remains available; inspect `comments.error` |
| `comments.status: read` | Some comment response was read; **also inspect `comments.partial`** |
| `comments.items[]`, `comments.count` | Acquired main comments and their count |
| `comments.items[].body_text`, `.author_display`, `.reply_to_display`, `.published_at_raw` | Comment text, display identities, and source date; short dates have no inferred year |
| `comments.items[].reply_count` | Source-displayed reply count, which may exceed replies actually retrieved |
| `comments.items[].reply_previews` | Inline previews; these may duplicate full replies and must not be added to a unique reply total |
| `comments.items[].replies.items` | Full replies actually acquired for that main comment |
| `comments.items[].replies.pagination` | Independent reply completion state, limit, budget, or error stop reason |
| `comments.items[].replies.folded_count` | Nested reply fold count when supplied; a known positive count prevents a complete-replies claim; `null` does not prove that no hidden replies exist |
| `comments.replies_read`, `comments.reply_previews_read` | Full reply and preview counters, kept separate |
| `comments.folded_count`, `comments.folded_comments_read` | Main-comment fold count, possibly unknown (`null`); folded comments are not fetched |
| `comments.partial` | True if main/reply lists are incomplete, known folded comments/replies exist, or the main-comment fold coverage is unknown |

Both main-comment and reply pagination include `exhausted`, `partial`,
`stop_reason`, `requests`, and `next_page`. Reasons include `source_end`,
`max_reached`, `not_requested`, `no_progress`, `request_limit`, `request_budget`,
and safe failure reasons such as `auth`, `http_403`, `http_429`, or `timeout`.
`next_page` is diagnostic rather than a supported resume argument. A limit can
truncate a server page, so it is not a lossless continuation token either.

If a reply list would otherwise be complete but contains fewer unique replies
than the source's `reply_count`, it is marked partial with `count_mismatch` and
`expected_count` / `observed_count` diagnostics. The source count may lag or
include removed/filtered entries, so this state signals a coverage discrepancy
without triggering unbounded retries. A reported folded-reply gap also prevents
a complete-replies claim and uses `folded_replies`. Its visible list may still
have `exhausted: true`, but `partial: true` records that folded replies were not
read. Always interpret both fields together.

A CLI exit code of 0 / top-level `ok: true` can accompany
`comments.status: error` or `comments.partial: true`: the post itself was read
successfully. A caller that requires comments must explicitly check the comment
state and per-list pagination before accepting the result.

## Failures and recovery

Before any usable data is acquired, failures use the CLI error envelope
`{"ok":false,"error":{"code":"...","message":"...","exitCode":2}}`:

| Error code | Exit code | Typical cause / action |
| --- | --- | --- |
| `ARGUMENT` | 2 | Invalid sort, URL, bounds, unzoned `--since`, or combining `--since` with a non-time sort; correct the invocation |
| `AUTH_REQUIRED` | 77 | Missing/expired browser login; sign in in the same Chrome profile, then verify `whoami` |
| `BROWSER_CONNECT` | 69 | Chrome or Browser Bridge connection failed; check `opencli doctor` and the selected browser profile |
| `COMMAND_EXEC` | 1 | HTTP failure, unexpected response structure, page parsing, or network problem; inspect the safe diagnostic |
| `TIMEOUT` | 75 | Request timeout; retry the read later, or adjust the global browser command timeout for a long bounded operation |

HTTP 403 is kept distinct from login failure and can indicate access restrictions;
429 indicates a rate limit. Stop repeated requests when these occur. An explicit
valid empty search result is business data, not an argument or parsing failure.
Unsupported HTML/Flight structures fail explicitly instead of returning whole-page
navigation text or a fabricated empty comment list.

Later search errors and comment-only errors are embedded in the successful
business result as described above. No cookies, authentication objects, raw
page scripts, or full internal query strings are part of these command outputs.

For long reads, `OPENCLI_BROWSER_COMMAND_TIMEOUT` (seconds, default 60) controls
the overall browser command timeout; it does not remove per-request timeouts or
the request/offset budgets. Keep total reads bounded and inspect partial states.

## MCP usage

The existing `opencli_run` tool accepts the same arguments as an argv array:

```json
{
  "site": "maimai",
  "command": "search-posts",
  "args": ["DeepSeek", "--sort", "hot", "--max", "20"],
  "format": "json"
}
```

```json
{
  "site": "maimai",
  "command": "read-post",
  "args": ["<complete-url-from-search>", "--comments", "--max-comments", "20", "--max-replies", "20"],
  "format": "json"
}
```

Do not put `opencli maimai ...` into a single `args` string. Use
`opencli_adapter_list` with the keyword `maimai` for discovery, and
`opencli_run` with `args: ["--help"]` for command help. These additions use the
existing MCP tool rather than introducing separate search/read tools.
The connected OpenCLI-MCP exposes the parsed business result as structured
content; consumers of this MCP response should not assume the CLI's outer
`ok/data` wrapper is present. Inspect its search/comment states directly.

## Talent search filters

- `--positions`: filter by role or title
- `--companies`: comma-separated current or historical companies
- `--schools`: comma-separated school names
- `--provinces` / `--cities`: location filters
- `--worktimes`: `1=1-3y`, `2=3-5y`, `3=5-10y`, `4=10+y`
- `--degrees`: `1=大专`, `2=本科`, `3=硕士`, `4=博士`, `5=MBA`
- `--professions`: industry codes such as `01=互联网`, `02=金融`
- `--is_211` / `--is_985`: set to `1` to require those school tiers
- `--sortby`: `0=relevance`, `1=activity`, `2=work_years`, `3=education`
- `--is_direct_chat`: set to `1` to keep only candidates available for direct chat

## Prerequisites

- Chrome running and **logged into** `maimai.cn`
- Community search/reading needs access to `https://maimai.cn/community/home/recommended`
- Talent search additionally needs access to `https://maimai.cn/ent/talents/discover/search_v2`
- [Browser Bridge extension](/guide/browser-bridge) installed

## Notes

- For `search-talents`, `page` is zero-based, so the first page is `--page 0`
- `search-talents` output includes current company plus a deduplicated `historical_companies` field from work experience
- If login fails, verify the same Chrome profile can access the relevant community or talent page listed above
