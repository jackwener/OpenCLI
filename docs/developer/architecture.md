# Architecture

OpenCLI is a command surface that sits on top of four major subsystems:

1. command discovery and registry
2. execution and formatting
3. browser / daemon / CDP connectivity
4. adapter and plugin integration

## Runtime Shape

```text
opencli CLI
  ├─ command discovery / registry
  ├─ execution / output
  ├─ browser runtime
  │   ├─ Browser Bridge extension
  │   ├─ local daemon
  │   ├─ direct CDP path
  │   └─ explicit external provider (experimental)
  ├─ adapter loading
  │   ├─ built-in site adapters
  │   ├─ generated adapters
  │   └─ pipeline-backed adapters
  └─ plugin loading
```

## Experimental external browser providers

`src/runtime.ts` resolves a factory for ephemeral adapters and named browser
page commands. With no trimmed `OPENCLI_BACKEND_MODULE`, built-in routing
is unchanged. A configured module and `OPENCLI_CDP_ENDPOINT` are mutually
exclusive. Native Chrome operations, tab binding, daemon session listing and
pooled or persistent adapter sessions require Browser Bridge.

`src/browser/backend.ts` accepts a trusted absolute path to a regular file.
There is no automatic discovery. Import executes arbitrary code with the
caller's privileges before export validation. Control both the file and its
parent directories. The file check prevents accidentally opening devices or
FIFOs and provides no sandbox. Doctor only checks configuration and metadata.
Its external report uses `check: "file-only"`, omits connectivity and marks
the unused daemon and extension flags false.

The default export is a zero-argument class declaring `static apiVersion = 1`.
OpenCLI checks this value before construction. A version mismatch fails without
fallback. Each client implements async `connect(options)` and `close()`.
Preserve named sessions across disconnects. Release owned pages via
`page.closeWindow()` on explicit close or ephemeral cleanup. Reject unsupported
options before navigation. The evolving factory options and page interface
remain internal. Pin providers to a tested OpenCLI revision and increment the
contract version for incompatible changes.

## Core Modules

### CLI Surface

- `src/main.ts` — process entrypoint
- `src/cli.ts` — top-level command tree and built-in command groups
- `src/completion.ts` / `src/completion-fast.ts` — shell completion

### Discovery, Registry, Execution

- `src/build-manifest.ts` — each import uses the same private registration scope as local adapters. Explicit command exports identify the owning module, including when another import has already populated the ESM cache. Keep shared clients free of command registration.
- `src/discovery.ts` — discovers built-in adapters, generated adapters, plugins, and manifests
- `src/registry.ts` — central command registry
- `src/registry-api.ts` — adapter-facing registration helpers
- `src/adapter-loader.ts` — resolves manifest entries for CLI, direct execution and auth before validation or browser dispatch. A local user module registers into a private map per file revision. Failed imports leave the catalog untouched. The canonical name, access and browser mode must agree with the manifest.
- `src/execution.ts` — argument validation and command execution. Numeric arguments require a nonblank value. `int` must fit the safe integer range. Use strings for opaque or 64-bit IDs.
- `src/commanderAdapter.ts` — registers site namespaces after discovery. Commander builds the selected site's leaf parsers at `preSubcommand`. Catalogs and site help read the same metadata without loading the executor. Auth loads the executor once per batch. The registry validates named argument aliases once. Help, Commander and leading-dash positional handling share the registered definitions for built-ins, overrides and plugins. The `--` separator preserves all remaining literal arguments. Only a top-level `--get-completions` invokes shell completion.
- `src/output.ts` — `table`, `plain`, `json`, `jsonl`, `yaml`, `md` and `csv` formatting. Explicit `jsonl` emits one value per result line with no success envelope. An empty list or absent result emits zero lines. Errors retain the standard JSON envelope and nonzero exit status. Human and CSV output encode nested values as JSON. Tables preserve explicit row projections, infer sparse columns across rows and use the keys of a single result object when it shares no fields with the declared row schema.
- `src/serialization.ts` — registry and manifest serialization helpers
- `src/node-network.ts` — installs routing before plugin discovery and evaluates proxy settings per request. Direct fetches use the native client. The separate HTTP library loads on demand.

### Browser and Runtime

`IPage.wait` accepts seconds. Use a selector or text to define the condition
bounded by `timeout`. For example, `page.wait({ selector, timeout: 15 })`
waits up to 15 seconds. Navigation `settleMs` uses milliseconds.

- `src/runtime.ts` — shared command runtime and target resolution
- `src/daemon.ts` — lifecycle and bridge behavior for the local daemon
- `src/doctor.ts` — browser bridge diagnostics
- `src/observation/` — trace artifacts, redaction, and structured runtime evidence
- `src/interceptor.ts` — interception helpers for browser-backed strategies
- `src/browser/` — Browser Bridge connection and browser-side primitives

Browser Bridge and direct CDP evaluate the same rendered-text helper for
`browser get text`, find previews, ambiguous target suggestions and scroll receipts.
`browser get text --raw` explicitly requests DOM `textContent`, which may include
sensitive data in scripts and hidden nodes. Rendered text can still contain
personal information visible on the page. Default previews omit hidden field values
and mask or omit passwords. Each fresh DOM snapshot replaces the page's reference
table. Snapshot and find bind numbers to weak element references and fingerprints
without adding attributes to page controls. Forms, scroll, semantic waits and
screenshot labels use the same bindings. Only the temporary screenshot overlay
writes labels. Older DOM annotations must be unique and cannot reclaim a detached
binding. Actions can recover a unique matching replacement by ID, test ID or
accessible label. Otherwise they report a stale reference. Interactive tables
follow the same walk as other controls.

### Pipeline Engine

- `src/pipeline/executor.ts` — pipeline execution
- `src/pipeline/expression.ts` analyzes delimiters and lexical bindings. `src/pipeline/template.ts` prepares a single set of expressions for rendering and implicit batch detection. Delimiters inside strings, regexes, comments or nested objects belong to the expression. A single expression retains its native type.
- `src/pipeline/steps/transform.ts` — map prepares templates once per column. Only evaluated values are row-specific. Sort keeps numeric keys separate from natural string ordering.
- `src/pipeline/steps/` — concrete steps such as:
  - `fetch` — each request has a deadline through body consumption (30 seconds in Node, 15 in the browser). An explicit step `timeout` in seconds overrides that request deadline within the outer command budget. Implicit batches use free row references in the URL, including dotted array indices such as `item.0`. Locally bound variables and literal property names do not trigger additional requests. Use `forEach` for explicit cardinality. Both transports check all URL template values and JSON bodies before dispatch and keep HTTP failures separate from successful JSON payloads.
  - `download` — HTTP timeouts apply while waiting for headers and between chunks. The pipeline accepts seconds and passes milliseconds to `httpDownload`. Each redirect starts a new request. Direct HTTP media downloads can supply `allowHttpUrl` to check every destination before dispatch, including redirect targets.
    Browser cookies stay structured until the transport filters them by host, path, HTTPS and expiry. Origin changes permanently drop credentials for that redirect chain. Each yt-dlp process gets only its target's cookies in a private temporary directory, with no automatic browser profile import.
  - `browser`
  - `intercept`
  - `tap` — one timeout in seconds covers the store action and capture. A timeout restores the page hooks but cannot cancel a dispatched action. Check the page before retrying. Missing stores, actions, responses and selection paths fail the step. A captured JSON `null` is still a response.
  - `transform`

### Adapter and Extension Surfaces

- `clis/` — built-in site adapters
- `src/plugin.ts` / `src/plugin-manifest.ts` / `src/plugin-scaffold.ts` — plugin install, metadata and ESM scaffolding. The host links its own registry. Only TypeScript commands missing a JavaScript sibling need the optional compiler.

## Command Sources

OpenCLI merges commands from multiple places into one registry:

| Source | Location | Examples |
|---|---|---|
| Built-in adapters | `clis/` | `twitter`, `bilibili`, `reddit`, `chatgpt` |
| Generated / local adapters | `~/.opencli/clis/` | user-authored adapters |
| Plugins | `~/.opencli/plugins/` | community-contributed commands |

The user sees one unified command tree through `opencli list`.
`OPENCLI_CONFIG_DIR` selects the config root (default `~/.opencli`).
`config.json` can omit all built-in adapters (`disableBuiltins`) or named
sites (`disabledSites`). Filtering happens on the built-in source before
registration or filesystem import. User and plugin sources remain eligible.
Each manifest is validated as a batch before it can replace a command or
retire aliases. An invalid manifest falls back to filesystem discovery without
leaving partially registered entries. Only the built-in catalog alone can use
manifest-only completion. Local sources use the resolved registry so completion
honors overrides, aliases and the same site exclusions as execution. The maintainer convention audit always sees the
entire built-in catalog.

## Connectivity Modes

### Browser Bridge mode

Primary path for browser-backed commands:

```text
opencli process
  ↔ local daemon
  ↔ Browser Bridge extension
  ↔ logged-in Chrome / Chromium
```

This path is used for:

- cookie-backed websites
- browser automation primitives
- interactive browser verification

The command executor owns one-shot page cleanup across both pre-navigation and adapter execution. It releases the page once after a settled outcome. Persistent sessions, `--keep-tab`, busy sessions, pending dialogs, interrupted navigation and in-flight work retain their page. Closing the transport only drops its local reference.

After a confirmed navigation, `Page.goto` marks only its internal idempotent
setup with `navigationSettle`. The bridge can repeat that setup once on
`detached_mid_command`. It checks the live debugger target, lease, URL,
deadline and user cancellation before and after recovery. The daemon forwards
the optional flag unchanged. Older bridges ignore it and return the original
failure. Navigation, user scripts and write operations keep their existing
retry policies.

A discarded or unloaded target returns `tab_discarded` before attachment.
The bridge leaves Chrome's discard policy alone and never reloads a sleeping
page on attach. Restricted targets return `attach_restricted`. Both conditions
preserve the page for inspection and require an explicit next action.

The extension observes native JavaScript dialogs per debugger attachment. A known dialog blocks new page input and evaluation with `javascript_dialog_open`. A dialog that interrupts a dispatched command returns `command_result_unknown`, so the caller must check the page before retrying. Explicit dialog commands stay available. The bridge never accepts a dialog on its own.

Interactive grouping is optional. The profile preference `opencli_browser_tab_groups_enabled` defaults to true. An active owned lease or a verified idle marker anchors an ungrouped window. The browser-session group ledger or a verified idle marker establishes group ownership. An owned tab dragged into another group cannot authorize renaming or adopting it. Recovery restores leases without regrouping individual pages. First and additional tabs share a serialized lease acquisition path. A window or group can place a new tab. Only a newly created window's initial tab or a verified, unreserved idle marker may be reused by a new lease. Marker consumption rechecks the live URL, window membership and group placement after focus. Cleanup leaves shared, moved and navigating pages untouched. Failure to park a tab never authorizes deletion.

`browser open --fresh` requests `tabs/new-fresh` and pins capture and navigation
to the returned page. A stale fresh target never falls back to another tab.
Older bridges reject the distinct operation before creation. A new window's
first blank tab qualifies. A recovered idle marker can place a fresh tab,
but can only be retired after checking both tabs again.

Browser Bridge creates new owned background windows minimized on macOS. Chromium ignores minimization when `focused: false` is present, so that creation path omits focus and bounds. Reused containers and user-bound windows keep their state on background requests.

Each adapter invocation has its own asynchronous scope for lease identity and
transport timeout. Expiry prevents later dispatch and transport retries on that
run. It cannot cancel a request already sent. A runtime timeout during an active
browser action retains `TIMEOUT` and adds `outcome: unknown`. Cleanup waits for
settlement and leaves uncertain leases to the daemon TTL. Optional visibility,
geometry and URL probes must propagate page-lifetime errors before any fallback.

Browser commands use one absolute deadline across queueing and attachment.
The bridge bounds Chrome window creation, tab creation and navigation calls
to 30 seconds or the remaining command budget, whichever is shorter. A late
Chrome reply cannot resume a lease acquisition. `chrome_call_timeout` means
the operation might have taken effect. Keep the page for inspection and
report `outcome: unknown` without replaying the command.
Only typed pre-dispatch failures authorize a new transport attempt. Page exceptions
carry `evaluation_failed` even if the message resembles a debugger error. Pipeline
step retries apply only to `wait` and `snapshot`. Scripts, store actions and
non-GET/HEAD browser fetches use `evaluateOnce`. Interrupted actions and open
dialogs preserve the page for verification. Native input may fall back to DOM
events only before dispatch, when the capability is absent or an older bridge
explicitly rejects the action. Geometry lookup and input dispatch are separate.
A verified empty field can be filled again, but a changed value is preserved.
A locator click requires a positive `clicked` acknowledgement for one match,
with a recognized match level and dispatch method. The extension rechecks the
borrowed page after waiting and hit-tests after hover. It checks the remaining
time before each mouse event, text insertion and file selection. A partial
gesture or a missing page identity after dispatch is uncertain. An incomplete response
means `command_result_unknown`. Never repeat the click through another path.
Text insertion requires `inserted: true` and file selection must acknowledge the exact requested count.
Successful key and click dispatch cannot establish an application outcome
such as a submitted form. Verify that separately on the page.

The Twitter adapter keeps post identity in `shared.js`. An embedded card
cannot supply either the status ID or the controls for its parent.
`tweet-state.js` checks the inverse control on the live post for reversible
actions. `tweet-menu.js` checks for a new menu item and a new acknowledgement
for hide and delete. Only a missing hide option before submission permits
one lookup of the same reply in its parent conversation.

### Direct CDP mode

Site adapters use `OPENCLI_CDP_ENDPOINT` to talk directly to a Chrome debugging endpoint. Direct CDP timeouts and connection closure during a pending command also report an unknown outcome.

The `browser` group requires Browser Bridge session and tab identities. With a CDP endpoint set, it exits with `cdp_endpoint_unsupported` before connecting to the extension browser.

Typical uses:

- remote Chrome
- headless Chrome

Both transports require a domain or URL for `getCookies`. Domain queries include child domains. URL queries honor host, path, HTTPS and expiry. Construct outbound cookie headers for the exact destination using `cookieHeaderForUrl` and recheck scope on every redirect, or disable redirects. Cookie lookup errors retain page and lease lifetime signals without copying raw transport diagnostics into command output.

## Authentication / Access Strategies

OpenCLI currently uses these access strategies:

| Strategy | Purpose |
|---|---|
| `public` | direct fetch with no login |
| `cookie` | reuse browser session cookies |
| `intercept` | observe app responses after a same-document action |
| `ui` | DOM / accessibility driven interaction |

`installInterceptor` belongs to one document. Each installation starts an empty buffer. Late responses stay with the installation that started them. Incremental reads drain the buffer without discarding pending responses from that installation. The pipeline `intercept` step validates the trigger before installation and waits for a new match there, optionally after `click:`, `scroll` or `evaluate:`. A full navigation replaces the document, so `navigate:` is rejected before the action. For initial content, navigate first and read the rendered result. Missing responses raise `EMPTY_RESULT` and never return the previous step's data.

The key distinction is operational:

- `public` favors direct network access
- `cookie`, `intercept`, `ui` depend on a live browser surface

## High-Risk Change Zones

Changes in these files usually affect broad command behavior:

- `src/cli.ts`
- `src/commanderAdapter.ts`
- `src/discovery.ts`
- `src/execution.ts`
- `src/runtime.ts`
- `src/daemon.ts`
- `src/plugin.ts`
- `src/pipeline/**`

These areas deserve targeted tests first, then broader validation when the change crosses module boundaries.

## Mental Model

The simplest accurate model is:

1. OpenCLI discovers command definitions.
2. It registers them into one command registry.
3. It resolves each invocation through execution + runtime.
4. It reaches the target through one of:
   - network fetch
   - Browser Bridge
   - direct CDP
5. It formats the result into a stable output surface.

That is the architecture to preserve when refactoring.
