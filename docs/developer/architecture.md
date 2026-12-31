# Architecture

OpenCLI is a local-first AI-native command surface built across five major subsystems:

1. command discovery, registry, and manifest generation (`src/`)
2. execution, pipeline runtime, and structured formatting (`src/`, `src/pipeline/`)
3. [browser](/guide/browser-bridge) / daemon / [CDP](/advanced/cdp) connectivity (`src/browser/`, `src/daemon.ts`, `extension/`)
4. [site adapters](/developer/ts-adapter), [local user overrides](/guide/extending-opencli), and agent skills (`clis/`, `~/.opencli/clis/`, `skills/opencli-*`)
5. desktop companion and managed runtime (`app/` — OpenCLIApp)

Pin this map and vocabulary to prevent duplicate concepts, parallel abstractions, or contract drift across sessions.

## Canonical Monorepo Map

| Surface | Location | Role (Single Source of Truth) |
|---|---|---|
| **Core CLI & Daemon** | `src/` | Process entrypoint (`main.ts`), command tree (`cli.ts`), discovery & registry, argument validation, output envelope (`{ ok, data \| error }`), pipeline engine, Playwright-aligned `Locator` / `run-code` browser runtime (`src/browser/`), and local Browser Bridge daemon (`daemon.ts`). |
| **Browser Bridge Extension** | `extension/` | Chrome / Chromium MV3 extension (`chrome.debugger` 1.3). Owns fail-closed tab binding (`{ tabId, origin }`), full atomic locator wait-and-interact (`extension/src/locator.ts`), dialog & console tracking, multi-tab `ownedTabIds` leases, and `finish --handoff` / idle container lifecycle (`idle-container.ts`). |
| **Desktop Companion** | `app/` (`OpenCLIApp`) | Tauri v2 + React 19 + Tailwind v4 + shadcn/ui (`base-nova`) + `@base-ui/react` tray & settings app. Bundles a verified Node runtime + workspace `@jackwener/opencli`, supervises daemon lifecycle, and exposes multi-Chromium selection & Quiet Browser Mode. |
| **Built-in Adapters** | `clis/<site>/<cmd>.js` | Declarative `pipeline` or `func(page, kwargs)` site commands compiled into `cli-manifest.json`. |
| **Agent Skills & Gates** | `skills/`, `scripts/` | End-user skills (`skills/opencli-*`, shipped in npm tarball), repo maintenance skills (`skills/review`, `skills/lessons`), and offline CI/convention gates (`npm run check`). |

## Runtime Shape

```text
opencli CLI / OpenCLIApp (app/)
  ├─ command discovery / registry ◄── cli-manifest.json + ~/.opencli/clis
  ├─ execution / output ({ ok, data | error }, stderr logs, sysexits.h codes)
  ├─ pipeline engine (fetch / map / limit / transform / intercept / tap / download)
  └─ browser runtime
       ├─ Browser Bridge mode: CLI ↔ local daemon ↔ MV3 extension ↔ logged-in Chromium
       ├─ Direct CDP mode:     CLI ↔ OPENCLI_CDP_ENDPOINT (remote / headless Chrome)
       └─ Experimental external provider: CLI ↔ OPENCLI_BACKEND_MODULE (trusted local file)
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

### CLI Surface, Discovery & Execution

- `src/main.ts` / `src/cli.ts` — process entrypoint and top-level built-in command groups (`list`, `browser`, `adapter`, `auth`, `skills`, `profile`, `daemon`, `convention-audit`, `doctor`, `completion`)
- `src/completion.ts` / `src/completion-fast.ts` — shell completion
- `src/constants.ts` / `src/config-paths.ts` / `src/browser/config.ts` — single source for loopback endpoint, `OPENCLI_CONFIG_DIR`, and `OPENCLI_BROWSER_COMMAND_TIMEOUT`
- `src/build-manifest.ts` — regenerates committed `cli-manifest.json` during `npm run build`. Each import uses the same private registration scope as local adapters. Explicit command exports identify the owning module, including when another import has already populated the ESM cache. Keep shared clients free of command registration.
- `src/discovery.ts` / `src/registry.ts` / `src/registry-api.ts` / `src/user-runtime.ts` / `src/linked-adapter-hooks.ts` — discovers built-in adapters (`clis/`), user adapters and overrides (`~/.opencli/clis/`, including symlinked external roots), and manifests into the central command registry
- `src/adapter-loader.ts` — resolves manifest entries for CLI, direct execution and auth before validation or browser dispatch. A local user module registers into a private map per file revision. Failed imports leave the catalog untouched. The canonical name, access and browser mode must agree with the manifest.
- `src/execution.ts` — argument validation and command execution. Numeric arguments require a nonblank value. `int` must fit the safe integer range. Use strings for opaque or 64-bit IDs.
- `src/commanderAdapter.ts` — registers site namespaces after discovery. Commander builds the selected site's leaf parsers at `preSubcommand`. Catalogs and site help read the same metadata without loading the executor. Auth loads the executor once per batch. The registry validates named argument aliases once. Help, Commander and leading-dash positional handling share the registered definitions for built-in and local user adapters. The `--` separator preserves all remaining literal arguments. Only a top-level `--get-completions` invokes shell completion.
- `src/errors.ts` / `src/output.ts` — typed `CliError` hierarchy and `table`, `plain`, `json`, `jsonl`, `yaml`, `md` and `csv` formatting. Explicit `jsonl` emits one value per result line with no success envelope. An empty list or absent result emits zero lines. Errors retain the standard JSON envelope and nonzero exit status. Human and CSV output encode nested values as JSON. Tables preserve explicit row projections, infer sparse columns across rows and use the keys of a single result object when it shares no fields with the declared row schema.
- `src/serialization.ts` — registry and manifest serialization helpers
- `src/node-network.ts` — installs routing before command discovery and evaluates proxy settings per request. Direct fetches use the native client. The separate HTTP library loads on demand.

### Browser, Daemon & Extension

`IPage.wait` and `IPage.sleep` accept seconds (`0..30`, throwing `ArgumentError` on bare strings or conditionless objects). Use a selector or text to define the condition
bounded by `timeout`. For example, `page.wait({ selector, timeout: 15 })`
waits up to 15 seconds. Navigation `settleMs` and Playwright-named `Locator` / `IPage.waitFor*` methods (`waitForSelector`, `waitForURL`, `waitForFunction`, `waitForLoadState`) use milliseconds.

- `src/runtime.ts` — shared command runtime and target resolution
- `src/daemon.ts` / `src/browser/daemon-version.ts` / `src/browser/daemon-lifecycle.ts` — local bridge daemon and SemVer-monotonic takeover (never downgrades a newer running daemon)
- `src/doctor.ts` — browser bridge diagnostics
- `src/session-lease.ts` / `src/site-slots.ts` — session leases and concurrent tab slot scheduling
- `src/browser/` (`page.ts`, `base-page.ts`, `cdp.ts`, `target-syntax.ts`, `locator-engine.ts`, `locator.ts`, `run-code.ts`, `dom-snapshot.ts`, `ax-snapshot.ts`, `find.ts`, `ref-identity.ts`, `rendered-text.ts`) — Browser Bridge & Direct CDP connections, unified `[ref=e12]`/`e12`/`12` + Playwright selector parser, single-source W3C ACCNAME 1.2 + Shadow-DOM-piercing locator engine, zero-dependency lazy `Locator` / `FrameLocator` chains, multi-step `runBrowserCode` runner, and scoped/budgeted DOM & AX snapshots
- `src/interceptor.ts` — interception helpers for browser-backed strategies
- `src/observation/` — trace artifacts, redaction, and structured runtime evidence
- `extension/src/background.ts` / `locator.ts` / `cdp.ts` / `idle-container.ts` / `protocol.ts` — extension service worker, full atomic wait-and-interact (`click`, `dblclick`, `hover`, `focus`, `fill`, `type`, `press`, `check`, `uncheck`, `select-option`, `wait`, `resolve`) with post-action `pageMeta`, CDP 200-entry `console` ring buffer & OOPIF-aware `dialog` (`status`/`accept`/`dismiss`), fail-closed bound tab checks (`bindTabId`/`bindUrl`), multi-tab `ownedTabIds` leases, non-destructive `finish` (`handoff` vs `close`/`keepPages`), and idle placeholder tab cleanup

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
follow the same walk as other controls. Same-origin iframe nodes record a
`WeakRef<HTMLIFrameElement>[]` `frameChain` for top-viewport coordinate offset
translation, open Shadow DOM roots are pierced automatically, and AX snapshots
persist ref metadata (`__opencli_ax_refs`) in-page without DOM mutation so
`[ref=e12]` / `e12` / `12` handles resolve across separate CLI invocations and
all read/write actions.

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

### Adapter & Desktop Surfaces

- `clis/` — built-in site adapters
- `~/.opencli/clis/` (`src/user-runtime.ts`, `src/linked-adapter-hooks.ts`) — user-authored JS adapters and local overrides; the host links `@jackwener/opencli` into the user runtime directory and resolves symlinked external adapter roots via ESM loader hooks.
- `app/src/` — `SettingsApp.tsx`, `WizardApp.tsx`, and tray UI on Base UI + shadcn/ui
- `app/src-tauri/src/` — `lib.rs` (daemon supervision, shim management, `frontend_ready` window reveal), `browsers.rs` (multi-Chromium discovery), `path_lookup.rs` (zero-subprocess `PATH`/`PATHEXT` resolution)

## Command Sources

OpenCLI merges commands from multiple places into one registry:

| Source | Location | Examples |
|---|---|---|
| Built-in adapters | `clis/` | `twitter`, `bilibili`, `reddit`, `chatgpt` |
| Local & override adapters | `~/.opencli/clis/` | user-authored adapters and ejected overrides |

The user sees one unified command tree through `opencli list`.
`OPENCLI_CONFIG_DIR` selects the config root (default `~/.opencli`).
`config.json` can omit all built-in adapters (`disableBuiltins`) or named
sites (`disabledSites`), and can optionally pin the Browser Bridge daemon to
explicit 32-character Chromium extension IDs (`allowedExtensionIds` /
`OPENCLI_ALLOWED_EXTENSION_IDS`). Filtering happens on the built-in source before
registration or filesystem import. Local user adapters remain eligible.
Each manifest is validated as a batch before it can replace a command or
retire aliases. An invalid manifest falls back to filesystem discovery without
leaving partially registered entries. Only the built-in catalog alone can use
manifest-only completion. Local sources use the resolved registry so completion
honors overrides, aliases and the same site exclusions as execution. The maintainer convention audit always sees the
entire built-in catalog.

## Single-Source Contracts & Build Invariants

1. **Manifest parity**: `npm run build` compiles TypeScript (`dist/`) and regenerates `cli-manifest.json`. CI rejects any PR where `cli-manifest.json` drifts from `clis/` or `src/`.
2. **Public package exports & adapter AST surface**: `package.json#exports` (`@jackwener/opencli`, `./registry`, `./errors`, `./types`, `./browser/*`, `./download/*`, `./pipeline`) and runtime adapter `page.<method>()` / `page.wait(seconds)` AST contracts are locked by `src/package-exports.test.ts`.
3. **Config & transport deadlines**: Always resolve user state paths through `src/config-paths.ts` (`OPENCLI_CONFIG_DIR`) and thread `OPENCLI_BROWSER_COMMAND_TIMEOUT` through daemon client transport deadlines.
4. **Update & daemon ownership**: A CLI or desktop app only replaces a running daemon whose SemVer is strictly older; `app/`-managed invocations suppress global npm self-upgrade prompts (`src/update-check.ts`).
5. **Documentation sync**: Adding a new site under `clis/<site>/` requires `docs/adapters/browser/<site>.md` (enforced by `bash scripts/check-doc-coverage.sh --strict` and `npm run docs:build`). Update this page in the same PR whenever subsystem boundaries, wire protocols, or runtime paths change.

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

The daemon `/ext` WebSocket endpoint requires a syntactically valid Chromium
extension `Origin` (`chrome-extension://<32 lowercase a-p chars>`), rejects
missing or malformed origins, enforces `allowedExtensionIds` when configured,
and binds each active `contextId` to its owning `(origin, contextId)` pair so
another extension cannot evict an active profile or settle its pending commands.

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

The extension observes native JavaScript dialogs per debugger attachment (including attached cross-origin OOPIF frame targets, without storing or leaking `defaultPrompt`). A known dialog blocks new page input and evaluation with `javascript_dialog_open`. A dialog that interrupts a dispatched command returns `command_result_unknown`, so the caller must check the page before retrying. Explicit `dialog` commands (`status`, `accept`, `dismiss`) stay available. The bridge never accepts a dialog on its own.

Interactive grouping is optional. The profile preference `opencli_browser_tab_groups_enabled` defaults to true. An active owned lease or a verified idle marker anchors an ungrouped window. The browser-session group ledger or a verified idle marker establishes group ownership. An owned tab dragged into another group cannot authorize renaming or adopting it. Recovery restores leases without regrouping individual pages. First and additional tabs share a serialized lease acquisition path, and each owned lease tracks all of its tabs in `ownedTabIds` (including `tabs/new`, `tabs/new-fresh`, and `openerTabId` popups). A window or group can place a new tab. Only a newly created window's initial tab or a verified, unreserved idle marker may be reused by a new lease. Marker consumption rechecks the live URL, window membership and group placement after focus. Cleanup checks `hasOwnedPlacement` per tab and leaves shared, moved and navigating pages untouched. `finish` in `handoff` mode detaches the debugger, ungroups managed tabs, and drops the lease and 10-minute idle timer while leaving live deliverable pages open; `finish` in `close` mode optionally hands off `keepPages` before closing remaining owned tabs. Failure to park a tab never authorizes deletion.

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
`readonly` and `aria-readonly="true"` targets fail closed with `not_editable`.
A verified empty field can be filled again, but a changed value is preserved.
Atomic `interact` operations return `pageMeta` (`url`, `title`, `dialog`) alongside positive action receipts: a locator click requires a positive `clicked` acknowledgement for one match with a recognized match level and dispatch method, `focus` requires `focused: true` (`not_focusable` on detached/unfocusable nodes), text insertion requires `inserted: true`, and file selection must acknowledge the exact requested count. The extension rechecks the
borrowed page after waiting and hit-tests after hover. It checks the remaining
time before each mouse event, text insertion and file selection. A partial
gesture or a missing page identity after dispatch is uncertain. An incomplete response
means `command_result_unknown`. Never repeat the click through another path.
Successful key and click dispatch cannot establish an application outcome
such as a submitted form. Verify that separately on the page.

The Twitter adapter keeps post identity in `shared.js`. An embedded card
cannot supply either the status ID or the controls for its parent.
`tweet-state.js` checks the inverse control on the live post for reversible
actions. `tweet-menu.js` checks for a new menu item and a new acknowledgement
for hide and delete. Only a missing hide option before submission permits
one lookup of the same reply in its parent conversation.

### Direct CDP mode

Site adapters use `OPENCLI_CDP_ENDPOINT` to talk directly to a Chrome debugging endpoint. Direct CDP timeouts and connection closure during a pending command also report an unknown outcome. `CDPPage` maintains full adapter-surface parity with Browser Bridge `Page`: both inherit `CDPBasePage.clickWithQuads` and Playwright `Locator` chains backed by `locator-engine.ts`, and `CDPPage` supports `locatorClick`, `frames`, `evaluateInFrame`, OOPIF AX snapshot routing-key stripping before raw CDP `send`, pipe-separated `a|b` network capture patterns with `responseHeaders`, and `Page.javascriptDialogOpening` / `handleDialog` tracking (immediately aborting wedged evaluations on blocking JS dialogs).

The `browser` group requires Browser Bridge session and tab identities. With a CDP endpoint set, it exits with `cdp_endpoint_unsupported` before connecting to the extension browser.

Typical uses:

- remote Chrome
- headless Chrome

Both transports require a domain or URL for `getCookies`. Domain queries include child domains. URL queries honor host, path, HTTPS and expiry. Construct outbound cookie headers for the exact destination using `cookieHeaderForUrl` and recheck scope on every redirect, or disable redirects. Cookie lookup errors retain page and lease lifetime signals without copying raw transport diagnostics into command output.

## Authentication / Access Strategies

| Strategy | Runtime Path | Typical Use |
|---|---|---|
| `public` | Direct HTTP fetch (`browser: false`) | Public JSON/HTML/GraphQL endpoints requiring no login |
| `cookie` | Live browser surface (reuses authenticated session cookies / in-page `fetch`) | Same-origin authenticated REST/GraphQL APIs |
| `intercept` | Live browser surface (observes app responses after a same-document action) | Signed / encrypted endpoints where request signing lives in page JS |
| `ui` | Live browser surface (semantic locators + extension-side atomic interaction) | Complex stateful composers, rich editors, or DOM-only flows |

`installInterceptor` belongs to one document. Each installation starts an empty buffer. Late responses stay with the installation that started them. Incremental reads drain the buffer without discarding pending responses from that installation. The pipeline `intercept` step validates the trigger before installation and waits for a new match there, optionally after `click:`, `scroll` or `evaluate:`. A full navigation replaces the document, so `navigate:` is rejected before the action. For initial content, navigate first and read the rendered result. Missing responses raise `EMPTY_RESULT` and never return the previous step's data.

The key distinction is operational:

- `public` favors direct network access
- `cookie`, `intercept`, `ui` depend on a live browser surface

## Canonical Vocabulary — Use vs. Avoid

| Use (Canonical) | Avoid (Deprecated / Anti-Pattern) | Reason |
|---|---|---|
| JS/TS adapters (`clis/<site>/<cmd>.js` via `cli({ ... })`) | Legacy YAML adapter files | Single JS-first adapter contract with typed errors and shared site helpers. |
| `CliError` subclasses (`AuthRequiredError`, `ArgumentError`, etc. in `src/errors.ts`) | Raw `throw new Error(...)`, `return []` on login/block pages, `?? 'unknown'` / `'N/A'`, or `0` for unhydrated counts | Agents rely on stable `error.code`, actionable `hint`, and `sysexits.h` exit codes (`check:typed-error-lint`). |
| Explicit `snake_case` `columns` matching all emitted row keys | `camelCase` columns or emitting extra keys omitted from `columns` | Prevents silent data loss across `table` / `csv` / `md` and schema consumers (`check:silent-column-drop`). |
| Positional primary target + named `--flag` options (`--limit`) without silent clamping | `--query` flags for primary target or `Math.min(limit, ...)` silent clamping | Human CLI intuition + honest `ArgumentError` when out of bounds. |
| Playwright `Locator` chains (`page.getByRole`, `page.locator`) + full atomic `action: "interact"` & `browser run-code` | Two-step `exec` JS coordinate lookup, `page.evaluate` + `page.wait` poll loops (`adhoc-poll-loop`), untrusted raw DOM `.value =` / `el.click()`, or single-locale `aria-label` strings (`single-locale-selector`) | Eliminates React hydration races, framework value-tracker bypasses, N-process round-trip bloat, and non-English UI breakage across Bridge and Direct CDP. |
| Millisecond Playwright `waitFor*` (`waitForSelector`, `waitForURL`) vs. seconds-only `page.wait(sec <= 30)` | Passing strings (`page.wait('networkidle')`), conditionless objects, or millisecond numbers (`page.wait(250)`) to `page.wait`, or calling non-`IPage` methods | Keeps unit semantics deterministic and passes `src/package-exports.test.ts` AST gates. |
| Fail-closed `bind` (`{ tabId, origin }` → `bind_identity_mismatch`), multi-tab `ownedTabIds`, and `finish --handoff` | Trusting recycled numeric `tabId`s, tracking only a single `preferredTabId`, or leaving user deliverables to the 10-minute `idle.html` timer | Prevents wrong-tab mutations, orphaned popup leaks, and destruction of pages handed off to the human. |
| Shared site runners / gate detectors (`clis/xiaohongshu/*`, `clis/jd/page-state.js`, `clis/reddit/api.js`) | Copy-pasting adapter logic across twin brands (`rednote`) or sibling commands | Fixes land once and cover every sibling command. |
| `src/config-paths.ts` (`OPENCLI_CONFIG_DIR`) & `src/constants.ts` | Hardcoding `os.homedir() + '/.opencli'` or scattered loopback hosts/ports | Keeps multi-environment users and sandboxed offline tests isolated. |
| `@base-ui/react` + shadcn/ui (`base-nova`) + `path_lookup.rs` in `app/` | Legacy HeroUI / OverlayScrollbars or spawning `which` / `where.exe` on status polls | Single desktop UI primitive stack and zero-subprocess hot-path polling. |

## High-Risk Change Zones

Changes in these files affect broad cross-command or cross-process behavior:

- `src/cli.ts`, `src/commanderAdapter.ts`, `src/discovery.ts`, `src/execution.ts`, `src/runtime.ts`
- `src/daemon.ts`, `src/browser/**`, `extension/src/**`
- `src/pipeline/**`, `src/linked-adapter-hooks.ts`, `src/errors.ts`
- `app/src-tauri/src/**`

Run `npm run check` and targeted offline suites before merging cross-boundary changes; consult [Convention Audit](/conventions/convention-audit) for static AX gates.
