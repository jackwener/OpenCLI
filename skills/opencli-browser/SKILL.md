---
name: opencli-browser
description: Drive logged-in Chrome with OpenCLI via Playwright-aligned snapshots, semantic locators, multi-step run-code, API evidence capture, and fail-closed tab/session lifecycles. For reusable adapters, see opencli-adapter-author.
allowed-tools: Bash(opencli:*), Read, Edit, Write
---

# Browser tools for agents

Check existing site adapters first with `opencli list <query>`; inspect exact flags with
`opencli browser <command> --help -f json`; run `opencli doctor` for connectivity checks.

## Scope, envelope, and write safety

Page commands require `--session <name>`. Reuse one session across a task; use separate
names to isolate parallel work. `--profile <name>` selects a Chrome profile; `--window
foreground|background` sets owned-window visibility (trusted native CDP input requires
`document.visibilityState === "visible"`).

Output is one JSON envelope: `{ "ok": true, "data": ... }` or
`{ "ok": false, "error": { "code", "message", "hint", "outcome"? } }` with a nonzero exit
code. Logs go to stderr; `network --follow` and `console --follow` stream JSONL.

**Never auto-replay uncertain writes**: if an action returns `error.outcome: "unknown"`
(`command_result_unknown` / mid-flight timeout / interrupting dialog), inspect live page
state before retrying. Dispatch confirmation proves input delivery, not business commit.

## Primary loop: scoped `snapshot` → atomic action → inline `changes`

```sh
opencli browser open https://example.com --session research
opencli browser snapshot -i --max-chars 20000 --session research
opencli browser fill e4 "opencli" --session research
opencli browser click 'role=button[name="Save"][exact]' --session research
```

1. **Observe (`snapshot` / `state`)**:
   - Scope large SPAs instead of dumping full trees: pass positional `[target]` (`e12`,
     `role=main`, `dialog`, CSS), `-i` (`--interactive`), `--depth <n>`, and `--max-chars <n>`
     (returns `{ truncated, total_chars, hint }` with recovery hints).
   - Child frames and open Shadow DOM are traversed inline. `--source ax` uses the CDP AX
     tree; `--diagnostics` adds title, URL, and SSR state globals (`__NEXT_DATA__`, etc.).
2. **Target & act atomically** (`click`, `dblclick`, `hover`, `focus`, `fill`, `clear`,
   `type`, `press`, `select`, `check`, `uncheck`, `upload`, `paste`, `drag`, `scroll-to`):
   - **Snapshot refs**: `e12`, `[ref=e12]`, `aria-ref=e12`, or `12` (persisted across CLI
     calls for both `dom` and `ax` snapshots; unrelated to `eval` array indices).
   - **Playwright selector strings**: `'role=button[name="Save"][exact]'`,
     `'text="Sign in"'`, `'label="Email"'`, `'dialog >> role=button[name=/confirm|确定/i]'`.
   - **Semantic flags**: `--role`, `--name`, `--exact`, `--label`, `--text`,
     `--placeholder`, `--alt`, `--title`, `--testid`, `--nth <0-based>`
     (`--from-*` / `--to-*` on `drag`).
3. **Read inline `changes` before re-snapshotting**:
   - Mutating actions return `changes: { url, title, navigated, dialog }` alongside action
     receipts. Use `changes` to confirm navigation or opened modals directly; re-run
     `snapshot` only when you need fresh refs for newly rendered controls.

## Multi-step flows: prefer `run-code` over process spam or raw DOM `eval`

When chaining multiple interactions or conditional waits, run one Playwright snippet via
`run-code` instead of spawning 8 separate CLI processes or hacking untrusted DOM state in
`eval` (`el.value = ...` and synthetic `el.click()` bypass framework state trackers and
`isTrusted` user activation):

```sh
opencli browser run-code 'async (page, arg) => {
  await page.getByPlaceholder("Search").fill(arg.q);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForSelector("[data-testid=result-row]", { state: "visible", timeout: 8000 });
  return await page.locator("[data-testid=result-row]").allInnerTexts();
}' --arg '{"q":"opencli"}' --max-chars 30000 --session research
```

- Supports `async (page, arg) => { ... }` or top-level `await` statements.
- `Locator` chains (`getByRole`, `getByText`, `getByLabel`, `getByPlaceholder`,
  `getByAltText`, `getByTitle`, `getByTestId`, `getByRef`, `locator`, `frameLocator`,
  `.filter`, `.first`, `.last`, `.nth`) auto-wait (`timeout` in **ms**, default `8000`)
  and dispatch trusted atomic input.
- Returns `{ result, truncated?, total_chars?, logs, changes }`. Reserve `eval [--frame <i>]`
  for read-only in-page JS inspection.

## Extraction, waits, network, and console

- **Read**: `extract [target] [--chunk-size 20000] [--start <next_start_char>]` emits
  denoised Markdown chunks (loaded DOM only — for virtualized grids, prefer network APIs or
  verify row counts against end markers). `get text|value|attributes|html [target]` and
  `screenshot [path] [--full-page] [--annotate]` capture targeted state.
- **Wait**: `wait selector|text|url|xhr|download|time [value] [--state visible|hidden|attached|detached] [--timeout 10s]`.
- **APIs & logs**:
  ```sh
  opencli browser network --session research
  opencli browser network --detail <RequestKey> --session research
  opencli browser network --static --session research
  opencli browser console --level error --since 30s --session research
  ```
  `network` captures live API shapes and caches entries for `--detail` / `--filter` /
  `--raw`. `--static` adds unexecuted Acorn AST endpoint candidates (`EXPR` marks dynamic
  segments; check `analysisComplete` and `networkSource`).

## Dialogs, tab borrowing, and session finish (real-browser diff)

- **Native JS dialogs**: `alert`/`confirm`/`prompt`/`beforeunload` never auto-accept;
  blocked commands report `javascript_dialog_open` or `changes.dialog`. Handle explicitly
  with `opencli browser dialog status|accept|dismiss [--prompt <text>] --session <name>`.
  If closing a session reports it, the page may hold unsaved work: `accept` leaves,
  `dismiss` stays. Then close again.
- **Multi-tab sessions**: `tab list|new|select|close` and `--tab <targetId>` manage all
  tabs in the session lease (`targetId` strings differ from numeric Chrome tab IDs).
  `open <url> --fresh` creates and pins a clean tab without reusing prior state.
- **Fail-closed user tab borrowing**:
  `opencli browser bind [--page <targetId> | --tab-id <chromeTabId>] [--url <url>] --session <name>`
  pins `{ tabId, origin }` without focusing background tabs when named (refuses cross-origin
  drift with `bind_identity_mismatch`, blocks tab creation/closure, and has no idle close
  timer). `unbind` detaches cleanly.
- **Session completion (`finish` vs `close`)**:
  - **Deliverable handoff**: `opencli browser finish --handoff --session <name>` detaches
    `chrome.debugger`, ungroups the tab from `OpenCLI Browser`, and cancels the 10-minute
    idle timer so pages prepared for the user stay open and untouched.
  - **Ephemeral cleanup**: `opencli browser finish --close [--keep <targetId...>] --session <name>`
    or `OPENCLI_CLOSE_OWNED_TAB=1 opencli browser close --session <name>` closes owned
    tabs (`--keep` hands off selected deliverables while closing scratch tabs). Plain
    `close` parks a warm idle container tab for reuse; bound user tabs are never closed.

## Native Chrome management

Sessionless Chrome API calls operate on numeric Chrome IDs without attaching a debugger:

```sh
opencli browser chrome describe [tabs.group]
opencli browser chrome call tabs.query '[{}]'
opencli browser chrome call tabs.group '[{"tabIds":[123,456]}]'
opencli browser chrome call tabGroups.update '[789,{"title":"Research","color":"blue"}]'
opencli browser chrome call tabs.ungroup '[[123,456]]'
```

Created tabs/groups persist; touching active OpenCLI session tabs or managed groups returns
`managed_resource_conflict`.
