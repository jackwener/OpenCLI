# Instagram

**Mode**: 🔐 Browser · **Domain**: `instagram.com`

## Commands

| Command | Description |
|---------|-------------|
| `opencli instagram profile` | Read the requested profile. Missing counts stay null. |
| `opencli instagram search` | Search accounts using the web search box |
| `opencli instagram user` | Read up to five pages in profile grid order, including pinned posts. Use `url` with `instagram download`. |
| `opencli instagram download` | Download a post, reel, TV video or visible story to `--path`. |
| `opencli instagram explore` | Discover trending posts |
| `opencli instagram followers` | List user's followers, as far as Instagram shows them to this viewer |
| `opencli instagram following` | List user's following |
| `opencli instagram saved` | Get your saved posts (or one collection) |
| `opencli instagram collection-create` | Create a new saved-posts collection |
| `opencli instagram collection-delete` | Delete a saved-posts collection by name or id |

Profile, user and search use the Instagram web page. If Instagram asks for login or verification, complete it in your browser. A rate limit stops the read. A failed web request does not establish that the username is missing. Grid rows include the media `id` and the post `url` when available. Hidden counts stay null. An ambiguous multi-part response, invalid account name or imprecise media ID stops the read. A stalled grid or page cap raises an error if the requested limit is still unmet.

`followers`, `following`, `explore` and `saved` page until `--limit`. If Instagram reports more rows but stops advancing, the command returns what it read and warns on stderr that the list is incomplete.

For stories, give `instagram download` the account link `https://www.instagram.com/stories/<username>/` or append `<story_id>/` for one item. Files use the exact story ID under `<path>/stories/<username>/`. The command reads media included in the requested page. If the page provides only an account ID, the command reports missing metadata. Highlights are unsupported.

## Usage Examples

```bash
# View a user's profile
opencli instagram profile nasa

# Search accounts using the web search box
opencli instagram search nasa --limit 5

# View a user's recent posts
opencli instagram user nasa --limit 10

# Discover trending posts
opencli instagram explore --limit 20

# List followers/following
opencli instagram followers nasa --limit 20
opencli instagram following nasa --limit 20

# Get your saved posts (default "All posts" feed)
opencli instagram saved --limit 10

# Get posts from a specific collection (case-insensitive name match)
opencli instagram saved --collection inspiration --limit 10

# Create a new saved-posts collection
opencli instagram collection-create "design refs"

# Delete a collection by name (or by numeric id, e.g. 17853899493659567)
opencli instagram collection-delete "design refs"

# JSON output
opencli instagram profile nasa -f json
```

### Profile photos

`instagram profile` and `instagram search` include an `avatar_url` column with the account's profile photo (`profile` prefers the HD version). It is empty when Instagram sends none. These are signed `cdninstagram.com` / `fbcdn.net` URLs: they expire, and Instagram's CDN often refuses to load them on other sites. Download the image when you need it; don't store the URL for later hotlinking.

### Notes on collections

- `instagram saved` without `--collection` returns the unsegmented "All posts" bucket (same as the original behaviour).
- With `--collection <name>` it resolves the name to an id via `/api/v1/collections/list/`, then fetches `/api/v1/feed/collection/{id}/posts/`. Match is case-insensitive after trimming. An unknown name throws an error that lists the available names.
- `instagram collection-create <name>` calls `POST /api/v1/collections/create/` with a multipart `name` field. Instagram silently accepts duplicate names — the API just returns a new `collection_id` each time, so dedupe client-side if you care.
- `instagram collection-delete <name-or-id>` calls `POST /api/v1/collections/{id}/delete/`. Pass either a case-insensitive collection name or a numeric `collection_id`. If the name resolves to multiple collections (e.g. duplicates from `collection-create`), the adapter throws and lists the candidate ids so you can disambiguate by passing the id explicitly. Unknown names list the available collections in the error message.
- Saving an existing post directly into a named collection in one shot is not exposed by the web app's documented endpoints (`/api/v1/web/save/{pk}/save/` only writes to "All posts"). Use `instagram save` first, then move the post in the UI, or extend with the `/api/v1/collections/{id}/edit/` mutation.

## Prerequisites

- Chrome running and **logged into** instagram.com
- [Browser Bridge extension](/guide/browser-bridge) installed
