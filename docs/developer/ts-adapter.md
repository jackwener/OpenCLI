# TypeScript Adapter Guide

Use TypeScript adapters when you need browser-side logic, multi-step flows, DOM manipulation, or complex data extraction that goes beyond simple API fetching.

## Basic Structure

```typescript
import { cli, Strategy } from '@jackwener/opencli/registry';
import { CommandExecutionError, EmptyResultError } from '@jackwener/opencli/errors';

cli({
  site: 'mysite',
  name: 'search',
  description: 'Search MySite',
  access: 'read', // 'read' | 'write'
  example: 'opencli mysite search <query> -f yaml',
  domain: 'www.mysite.com',
  strategy: Strategy.COOKIE,      // PUBLIC | COOKIE | INTERCEPT | UI
  args: [
    { name: 'query', required: true, help: 'Search query' },
    { name: 'limit', type: 'int', default: 10, help: 'Max results' },
  ],
  columns: ['title', 'url', 'date'],

  func: async (page, kwargs) => {
    const { query, limit = 10 } = kwargs;

    // Navigate and extract data
    await page.goto('https://www.mysite.com');

    const data = await page.evaluate(async (q: string) => {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, {
        credentials: 'include',
      });
      return (await res.json()).results;
    }, String(query));

    if (!Array.isArray(data)) throw new CommandExecutionError('MySite returned an unexpected response');
    if (!data.length) throw new EmptyResultError('mysite search', 'Try a different keyword');

    return data.slice(0, Number(limit)).map((item: any) => ({
      title: item.title,
      url: item.url,
      date: item.created_at,
    }));
  },
});
```

## Pipeline JSON Requests

The `fetch` pipeline step can send JSON request bodies from Node or the browser
session. Define a `body` alongside an explicit HTTP method:

```typescript
pipeline: [
  {
    fetch: {
      url: 'https://example.com/graphql',
      method: 'POST',
      body: {
        query: 'query Search($term: String!, $limit: Int!) { search(term: $term, limit: $limit) { id title } }',
        variables: {
          term: '${{ args.query }}',
          limit: '${{ args.limit }}',
        },
      },
    },
  },
  { select: 'data.search' },
]
```

Body templates support nested objects and arrays. A full expression keeps its
value type, so numbers, booleans, arrays, objects and `null` remain JSON values.
Use `body: '${{ data }}'` to send the previous step's complete result. Strings
inside values returned by expressions are treated as data, without another
template evaluation pass.

Bodies are JSON-encoded exactly once, including scalar strings. The step adds
`Content-Type: application/json` unless a content-type header is already present
(case-insensitive). It preserves explicit headers. GET and HEAD requests cannot
have a body; an omitted body sends no payload. A body that resolves to `undefined`
or cannot be JSON-serialized fails before any request is sent. Raw text, form data
and file uploads are not supported by this JSON request option.

### Per-item Requests

Set `forEach: true` to issue one request per element of the preceding step's
array, including when every request uses the same URL:

```typescript
pipeline: [
  { fetch: 'https://example.com/catalog' },
  { select: 'entries' },
  {
    fetch: {
      url: 'https://example.com/graphql',
      method: 'POST',
      forEach: true,
      concurrency: 3,
      params: { language: '${{ args.language }}' },
      headers: { 'X-Request-Index': '${{ index }}' },
      body: {
        query: 'query Detail($id: ID!) { entry(id: $id) { id title } }',
        variables: { id: '${{ item.id }}' },
      },
    },
  },
]
```

URLs, query parameters, headers and bodies all receive the same per-item context:
`item` is the current element, `index` is zero-based, `data` is the complete input
array, and `args` contains command arguments. `forEach: true` requires an array;
an empty array produces `[]` without making requests. Use `forEach: false` to
force a single request, for example to send an entire array as one JSON body.
When omitted, OpenCLI infers batching from `item` or `index` references in URL
template expressions. A literal `/items` path, `args.item`, object keys and local callback parameters make one request.

Set `timeout` in seconds for each request, including reading the body. Defaults are
30 seconds in Node and 15 seconds in the browser. The command deadline still applies.

Concurrency defaults to 5 and must be a positive integer. Results retain input
order even if requests finish out of order. Batch HTTP or network failures occupy
their result slot as `{ error: '...' }`; successful requests are not repeated.
OpenCLI serializes all bodies before dispatch. Undefined fields, nonfinite numbers and other values that cannot be represented as JSON fail the whole batch. Use an explicit `null` for a known empty value.
Browser batches run in one evaluation and include the browser's credentials.

## Access Metadata

Every adapter must declare `access: 'read' | 'write'`.

- Use `read` when the command only retrieves data from the target product or account.
- Use `write` when the command changes remote product/account state, such as sending messages, publishing, liking, following, buying, deleting, creating remote assets, or starting paid/credit-consuming generation.
- `download` and `export` commands are `read` when they only read remote data and write local files; local filesystem writes are a separate permission dimension.

Adapters may also declare `example` to override the canonical invocation shown in agent-facing help. Prefer YAML examples, e.g. `opencli mysite search <query> -f yaml`.

## Listing↔Detail ID Pairing (advisory)

If your site exposes both a listing-class command (`search` / `hot` / `top` /
`recent` / ...) and a detail-class command (`read` / `paper` / `article` /
`post` / `view` / ...), it's usually nicer for agents if listing rows surface
an id-shaped column that round-trips into the detail command's positional
arg. Without that, an agent can't follow up on a row without re-searching by
title or scraping a URL out of band.

This is a **soft convention**, not a CI gate. Many legitimate listings
genuinely don't pair (topic-string trending, profile-attribute rows,
UI-only sessions). Use judgment per command, not a checklist.

Run `npm run advise:listing-id-pairing` to see candidate listings without an
id column. See [Listing↔Detail ID Pairing](../conventions/listing-detail-id-pairing.md)
for context, the full pattern table, and how to add an id to a listing.

## Strategy Types

| Strategy | Constant | Use Case |
|----------|----------|----------|
| Public | `Strategy.PUBLIC` | No auth needed |
| Cookie | `Strategy.COOKIE` | Browser session cookies |
| Intercept | `Strategy.INTERCEPT` | Observe new responses in the current document |
| UI | `Strategy.UI` | Drive authenticated browser UI |

## Browser Session Reuse

Browser-backed commands are one-shot by default: each execution gets a fresh
tab lease and releases it when the command returns. For interactive sites where
successive commands should continue in the same page, opt into a persistent site
session:

```typescript
cli({
  site: 'mysite',
  name: 'ask',
  strategy: Strategy.COOKIE,
  siteSession: 'persistent',
  // ...
});
```

`siteSession: 'persistent'` makes commands for the same site share a stable
adapter site tab and keeps that tab open until it is explicitly closed. Users
can override the adapter default with `--site-session ephemeral` or force
persistence with `--site-session persistent`.

A persistent site tab is shared, so concurrent persistent commands for one site
can navigate each other's page. Users who batch a site can instead pool it with
`OPENCLI_SITE_SLOTS` (for example `xiaohongshu:1:1500-3000`): each command run
borrows one of `poolSize` persistent slot sessions (`site:<site>#<n>`, one warm
tab each) for its whole duration, reads included, and waits in a daemon-side
queue when every slot is busy. A command's `--timeout` covers the queue wait and
the run together; without one, the wait alone is capped at 60s. The optional interval spaces slot grants start-to-start, so the
pace applies per command run rather than per navigation. A waiting command that
exits leaves the queue. When a holder stops sending commands for longer than the
session-lease TTL, its slot can go to the next waiting run. Commands from expired
or released runs are rejected until they acquire a slot again. Adapters need no changes to be pooled.

All adapter tabs share one automation window, and only its active tab renders.
A pooled run brings its slot tab to the front when it starts, but another
command opening a tab during the run (or a second slot of the same site) puts it
in the background, where rAF and IntersectionObserver-driven lazy loading stall.
Keep `poolSize` at `1` for render-dependent commands.
Slot pools require [Browser Bridge](/guide/browser-bridge); [direct CDP](/advanced/cdp) callers can opt out with
`--site-session ephemeral`. Pool sizes are limited to 1–32 and intervals/wait
budgets to 2,147,483,647 ms. Concurrent callers must use the same policy while a
pool has active runs or waiters. A policy can change after the pool is idle.
Manual slot-session commands are rejected while a run holds that slot; runs
must acquire their own slot and cannot reuse a run identity in another pool.

## The `page` Object & Playwright `Locator` API

For `Strategy.UI` flows, stateful composers, and DOM interactions, `page` exposes [Playwright-aligned `Locator` chains](/guide/codex-browser-lessons) and page methods backed by atomic Browser Bridge / Direct CDP actionability checks (auto-piercing open Shadow DOM and inline frames):

```typescript
// Semantic & structural locators (prefer structural or multi-locale regex over single-locale labels)
await page.getByPlaceholder(/Search|搜索/i).fill(String(query));
await page.getByRole('button', { name: /Save|保存/i, exact: true }).click();
await page.locator('[data-testid="composer-input"]').press('Enter');

// Chaining, filtering, and reading
const rows = page.locator('[data-testid="result-card"]').filter({ hasText: 'Published' });
await rows.first().waitFor({ state: 'visible', timeout: 8000 });
const titles = await rows.locator('h3').allInnerTexts();
const treeYaml = await page.ariaSnapshot({ maxDepth: 6, maxChars: 20000 });
```

### Locator Factories, Chaining, and Actions

- **Factories on `page` (and chainable on `Locator`)**:
  - `page.locator(selector, { hasText?, hasNotText?, has? })` — CSS or Playwright selector string (`'role=button[name="Save"]'`, `'dialog >> text="Confirm"'`)
  - `page.getByRole(role, { name?, exact?, level?, checked?, disabled?, expanded?, pressed?, selected? })`
  - `page.getByText(text, { exact? })`, `page.getByLabel(text, { exact? })`, `page.getByPlaceholder(text, { exact? })`
  - `page.getByAltText(text, { exact? })`, `page.getByTitle(text, { exact? })`, `page.getByTestId(testId)`
  - `page.getByRef('e12')` — target a snapshot `[ref=e12]` handle directly
  - `page.frameLocator(selectorOrIndex)` — scope locators into an iframe
- **Refinement**: `.filter({ hasText?, hasNotText?, has? })`, `.first()`, `.last()`, `.nth(index)`
- **Terminal actions** (default auto-wait `timeout: 8000` ms, trusted CDP input): `.click()`, `.dblclick()`, `.hover()`, `.focus()`, `.fill(value)`, `.clear()`, `.press(key)`, `.pressSequentially(text, { delay? })`, `.check()`, `.uncheck()`, `.selectOption(values)`, `.setInputFiles(files)`, `.scrollIntoViewIfNeeded()`
- **Reads & state queries**: `.textContent()`, `.innerText()`, `.innerHTML()`, `.inputValue()`, `.getAttribute(name)`, `.all()`, `.allTextContents()`, `.allInnerTexts()`, `.isVisible()`, `.isHidden()`, `.isEnabled()`, `.isDisabled()`, `.isChecked()`, `.count()`, `.boundingBox()`, `.waitFor({ state?, timeout? })`, `.ariaSnapshot(opts?)`

### Page-Level Primitives

- `page.goto(url)` — Navigate to a URL
- `page.evaluate(fn, ...args)` — Execute a serializable function in the page context with JSON-serializable arguments (prefer over raw JS strings; functions cannot close over Node variables)
- `page.fill(selector, value)` / `page.clear(selector)` / `page.type(selector, text)` / `page.press(selector, key)` (or 1-arg `page.press('Enter')`)
- `page.click(selector)` / `page.dblclick(selector)` / `page.check(selector)` / `page.uncheck(selector)` / `page.selectOption(selector, values)` / `page.setInputFiles(selector, files)` / `page.pasteFiles(files, opts?)`
- `page.ariaSnapshot(opts?)`, `page.title()`, `page.url()`, `page.content()`, `page.keyboard`, `page.mouse`

### Timeout Unit Boundary: Milliseconds vs. Legacy Seconds

> **⚠️ Critical Unit Contract**: Playwright-named `Locator` and `waitFor*` methods always take **milliseconds**, whereas legacy `page.wait(...)` and `page.sleep(...)` take **seconds (`<= 30`)**.

- **Milliseconds (`ms`) — Canonical Playwright Waits & Locators**:
  - `await page.waitForSelector('[data-testid="card"]', { state: 'visible', timeout: 8000 })` (`visible` | `hidden` | `attached` | `detached`)
  - `await page.waitForURL(/\/dashboard/, { timeout: 10000 })`
  - `await page.waitForFunction((min) => document.querySelectorAll('.item').length >= min, 5, { timeout: 8000 })`
  - `await page.waitForLoadState('domcontentloaded', { timeout: 10000 })`
  - `await page.getByRole('button', { name: 'Submit' }).click({ timeout: 8000 })`
- **Seconds (`s`, `0..30`) — Legacy `page.wait` / `page.sleep`**:
  - `await page.wait({ selector: '.ready', timeout: 15 })` or `await page.wait(2)` / `await page.sleep(2)`
  - Passing bare strings (`page.wait('networkidle')`), multi-arg selector calls, conditionless `{ timeout }` objects, or numeric literals `> 30` throws `ArgumentError` at runtime and fails the CI AST gate in `src/package-exports.test.ts`.

## Cross-origin Signed APIs (Uploads)

Some sites give the page short-lived cloud credentials (STS) and then talk to a
separate cloud OpenAPI host directly, typically for image, video or object
uploads. Calling that host from the page with
`page.evaluate(fetch(url, { credentials: 'include' }))` does not work: the host
is another origin, cookies are not what authorizes the request, and the request
is unsigned. The browser reports only an opaque `TypeError: Failed to fetch`.

- Fetch the credentials in the page (same origin), then make the OpenAPI call
  from Node and sign it there. `clis/douyin/_shared/vod-upload.js` exports
  `computeAws4Headers`, which takes the signing `service`.
- Take service or space identifiers from the site's own uploader config instead
  of hard-coding a value seen once. They change when the site's frontend does;
  name the constant and say where it came from.
- Check the response body as well as the HTTP status: upload hosts often answer
  200 with an error code in the JSON.

## Short options

A named argument such as `{ name: 'limit', short: 'l', type: 'int', valueRequired: true }` accepts both `-l 10` and `--limit 10`. Both populate `kwargs.limit`. Use one unique ASCII letter per command. The CLI reserves `-f`, `-v` and `-h`. Digits remain available for negative positional values.

## Flags

Declare `type: 'boolean'` for an option that works without a value. A text option written without one, such as `--text` or `--text $EMPTY`, fails with an `ARGUMENT` error before the adapter runs.

## The `kwargs` Object

Contains parsed CLI arguments as key-value pairs. Always destructure with defaults:

```typescript
const { query, limit = 10, format = 'json' } = kwargs;
```

For most search/read/detail commands, the main subject should be positional (`opencli mysite search "rust"`, `opencli mysite article 123`) instead of a named flag such as `--query` or `--id`. Keep named flags for optional modifiers.

## Error Handling

Prefer throwing `CliError` subclasses from `src/errors.ts` for expected adapter failures:

- `AuthRequiredError` for missing login / cookies
- `EmptyResultError` for empty but valid responses
- `CommandExecutionError` for unexpected API or browser failures
- `TimeoutError` for site timeouts
- `ArgumentError` for invalid user input

Avoid raw `Error` for normal adapter control flow. This keeps top-level CLI output consistent and preserves hints for users.

## AI-Assisted Development

Use the `opencli-adapter-author` skill plus the `opencli browser *` primitives to scaffold and verify adapters end-to-end:

```bash
# Recon on the target site
opencli browser --session research open https://example.com
opencli browser --session research network --static
opencli browser --session research snapshot -i

# Prototype multi-step UI logic with Playwright locators
opencli browser --session research run-code 'async (page) => await page.title()'

# Scaffold + verify
opencli adapter init mysite/trending
opencli adapter test mysite/trending
```

See [AI Workflow](/developer/ai-workflow) for the full loop and the adapter-author skill for the step-by-step runbook.
