# Browser Bridge Setup

> **⚠️ Important**: Browser commands reuse your Chrome login session. You must be logged into the target website in Chrome before running commands.

OpenCLI connects to your browser through a lightweight **Browser Bridge** Chrome Extension + micro-daemon (zero config, auto-start).

## Extension Installation

### Method 1: Chrome Web Store (Recommended)

Install **OpenCLI** from the [Chrome Web Store](https://chromewebstore.google.com/detail/opencli/ildkmabpimmkaediidaifkhjpohdnifk).

### Method 2: Download Pre-built Release

1. Go to the GitHub [Releases page](https://github.com/jackwener/opencli/releases) and download the latest `opencli-extension-v{version}.zip`.
2. Unzip the file and open `chrome://extensions`, enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the unzipped folder.

### Method 3: Load Unpacked Source (For Developers)

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` directory from the repository.

## Verification

That's it! The daemon auto-starts when you run any browser command. No tokens, no manual configuration.

```bash
opencli doctor            # Check extension + daemon connectivity
```

## Tab Targeting

Browser commands require an explicit `--session <name>` option. Use the same session name for a multi-step flow, and use different names to isolate parallel work.

```bash
opencli browser --session baidu open https://www.baidu.com/
opencli browser --session baidu tab list
opencli browser --session baidu tab new https://www.baidu.com/
opencli browser --session baidu eval --tab <targetId> 'document.title'
opencli browser --session baidu tab select <targetId>
opencli browser --session baidu get title
opencli browser --session baidu tab close <targetId>
```

Use `open <url> --fresh` for a new tab and a new document. It skips the saved selection for this command. It cannot be combined with `--tab` or used in a session bound to a user tab. The tab still shares the Chrome profile. Use the returned `page` to target it.

Key rules:

- `opencli browser --session <session> open <url>` and `opencli browser --session <session> tab new [url]` return a `targetId`.
- `opencli browser --session <session> tab list` prints the `targetId` values of tabs that already exist.
- `--tab <targetId>` routes a single browser command to that specific tab.
- `tab new` creates a new tab but does not change the default browser target.
- `tab select <targetId>` makes that tab the default target for later untargeted `opencli browser ...` commands.
- `tab close <targetId>` removes the tab; if it was the current default target, the stored default is cleared.
- Owned session leases track every tab opened in the session (`ownedTabIds`, including `tab new` and `target="_blank"` popups) so `tab list` and session cleanup stay consistent across multi-tab flows without touching tabs moved into user windows or groups.

## Snapshots, Playwright Locators & `run-code`

Observe pages with scoped snapshots, act via unified refs or Playwright selectors, and read inline `changes` without redundant round-trips:

```bash
# Scoped observation (--depth, --max-chars, -i / --interactive, positional [target])
opencli browser --session demo open https://example.com
opencli browser --session demo snapshot -i --max-chars 20000
opencli browser --session demo snapshot "role=main" --depth 5

# Unified target syntax: snapshot refs (e12 / [ref=e12] / 12), Playwright selectors, or semantic flags
opencli browser --session demo fill e4 "opencli"
opencli browser --session demo click 'role=button[name="Save"][exact]'
opencli browser --session demo click --role button --name Delete --nth 0
```

- **Unified refs & boundaries**: `[ref=e12]` handles (`e12`, `[ref=e12]`, `aria-ref=e12`, or numeric `12`) work across separate CLI invocations for both `--source dom` and `--source ax` snapshots. Snapshots inline child frames and pierce open Shadow DOM roots automatically.
- **Full atomic `interact` & post-action `changes`**: Interaction verbs (`click`, `dblclick`, `hover`, `focus`, `fill`, `clear`, `type`, `press`, `select`, `check`, `uncheck`, `upload`, `drag`, `scroll-to`) wait atomically in the extension for a visible, enabled, unobstructed match, dispatch trusted CDP input, and return `changes: { url, title, navigated, dialog }`.
- **Multi-step Playwright `run-code`**: Chain multi-step UI flows in a single turn using [Playwright `Locator` idioms](/guide/codex-browser-lessons) instead of spawning many CLI processes or mutating raw DOM state in `eval`:
  ```bash
  opencli browser --session demo run-code 'async (page, arg) => {
    await page.getByPlaceholder("Search").fill(arg.query);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.waitForSelector("[data-testid=result]", { state: "visible", timeout: 8000 });
    return await page.title();
  }' --arg '{"query":"opencli"}'
  ```
  `run-code` supports `--max-chars <n>` (default `30000`) and returns `{ result, logs, changes }`.
- **Native JavaScript dialogs**: Blocking `alert`, `confirm`, `prompt`, and `beforeunload` dialogs never auto-accept; blocked commands report `javascript_dialog_open` or `changes.dialog`. Inspect or resolve them explicitly:
  ```bash
  opencli browser --session demo dialog status
  opencli browser --session demo dialog accept --prompt "confirmed"
  opencli browser --session demo dialog dismiss
  ```

## Session Lifecycle

Use a stable session name when you want multiple `opencli browser` commands to keep operating on the same page:

```bash
opencli browser --session my-session open https://example.com
opencli browser --session my-session snapshot -i
opencli browser --session my-session extract --selector "main"
# Positional [target] scoping (or unscoped default <main>/<article>/<body>) also works:
opencli browser --session my-session extract "main"
```

Owned browser sessions use an interactive tab lease with a 10-minute idle timeout. Choose how to end the session based on whether the page is a deliverable for the user or ephemeral automation scratch work:

```bash
# Deliverable handoff: detach debugger, ungroup from "OpenCLI Browser", and cancel
# the 10-minute idle timer so the live page stays open and clean for the user
opencli browser --session my-session finish --handoff

# Ephemeral cleanup: close owned scratch tabs (optionally handing off specific targetIds via --keep)
opencli browser --session my-session finish --close

# Release lease and park the reusable container tab for future sessions
opencli browser --session my-session close
```

Use `opencli browser --session <session> bind` (or target a background tab directly with `bind --tab-id <chromeTabId>` / `bind --url <pattern>`) when you want to attach OpenCLI to a Chrome tab you already opened manually. `bind` locks fail-closed identity (`{ tabId, origin }` → `bind_identity_mismatch` on cross-origin drift). Bound sessions do not have the owned-session idle close timer; they stay attached until `unbind`, `finish`, tab close, window close, or daemon restart. For owned sessions, use `--window foreground` to watch OpenCLI work in a visible automation window, or `--window background` to keep that automation window out of the way. On macOS, new background windows start minimized so they do not take over a fullscreen desktop. Use `--window foreground` if the site needs a visible window to update.

Interactive browser sessions use the `OpenCLI Browser` group by default. Turn off **Group browser tabs** in the extension popup to skip future grouping in this profile. Existing groups stay intact. Adapter sessions use a separate, ungrouped background window. On release, the last owned tab in a single-tab window becomes a marked OpenCLI idle page. After a restart or extension update each role can reuse its own window. An old blank page, a duplicated marker, a pending navigation or additional tabs prevent recovery. This mechanism does not restore active sessions or close old windows. New sessions leave other pages in the group alone, including blank tabs. Releasing a session leaves a page used by another session in place.

To close the current owned tab on explicit session close or one-shot adapter cleanup, set `OPENCLI_CLOSE_OWNED_TAB=1`. Bound user tabs are never closed by that option.

## WSL connectivity

If Chrome runs on Windows and `opencli doctor` in WSL reports a [disconnected extension](/guide/troubleshooting), check `wslinfo --networking-mode`. Compare the result with `opencli doctor` in a native Windows shell, running one daemon at a time. A working native connection narrows the investigation to differences between the two environments. For profile selection errors, check `opencli profile list` first.

## Native Chrome management

Use Chrome APIs to manage ordinary browser tabs, groups and windows:

```bash
opencli browser chrome describe
opencli browser chrome describe tabs.group
opencli browser chrome call tabs.query '[{}]'
opencli browser chrome call tabs.group '[{"tabIds":[123,456]}]'
opencli browser chrome call tabGroups.update '[789,{"title":"Research","color":"blue"}]'
opencli browser chrome call tabs.ungroup '[[123,456]]'
```

Replace the example IDs with **numeric Chrome IDs** returned by the native queries, not the `targetId` strings used by page commands. Arguments are a JSON array of positional arguments. The success envelope contains native Chrome values in `data`; methods returning nothing return `null`.

`describe` lists the supported browser-management methods. For a method it returns its signature, availability, current permissions and official reference URL. These commands use the selected `--profile` and do not attach a page. Native-created tabs and windows persist after the CLI exits. Mutations affecting an active OpenCLI session or its managed group return `managed_resource_conflict`.

## API discovery

```bash
opencli browser --session research open https://example.com
opencli browser --session research network --static
# Follow a returned request key to inspect its captured response:
opencli browser --session research network --detail '<key>'
```

`network` summarizes captured API requests; `--static` also parses loaded JavaScript with an AST scanner. Each candidate includes method, URL, parameter names and evidence (`network`, `static`, or `network+static`). Script locations and request keys link back to the evidence. Unresolved expressions appear as `EXPR`; they are not guessed into observed routes.

Static candidates are not executed. The agent decides which endpoints to investigate, writes a normal JS adapter, and runs it with the existing CLI. There is no draft store or activation workflow.

Limits are explicit: up to 20 document scripts, 2 MiB per script, a 2 MiB combined inline-script budget, and a 10-second timeout per external script. External scripts are fetched through Node without browser credentials. Imports, workers, alias/data-flow resolution and scripts not present in the current document are not crawled. The report includes parse/fetch errors, omitted scripts and `analysisComplete` for this bounded scan; it does not claim complete site coverage. A drained network buffer falls back to the session cache, with `networkSource` and `networkSavedAt` identifying cached evidence.

### Real-browser regression test

After building the CLI and extension, use Chrome for Testing or Chromium:

```bash
OPENCLI_P0_E2E=1 CHROME_PATH=/path/to/chrome npx vitest run tests/e2e/browser-p0-chrome.test.ts
```

The test uses a temporary Chrome profile and an installation copy with a separate port. It covers native group operations, discovery/cache, and the existing Node/browser JS adapter contracts.

## How It Works

```
┌─────────────┐     WebSocket      ┌──────────────┐     Chrome API     ┌─────────┐
│  opencli    │ ◄──────────────► │  micro-daemon │ ◄──────────────► │  Chrome  │
│  (Node.js)  │    localhost:19825  │  (auto-start) │    Extension       │ Browser  │
└─────────────┘                    └──────────────┘                    └─────────┘
```

The daemon manages the WebSocket connection between your CLI commands and the Chrome extension. The extension executes JavaScript in the context of web pages, with access to the logged-in session.

## Daemon Lifecycle

The daemon auto-starts on first browser command and stays alive persistently.

```bash
opencli daemon stop      # Graceful shutdown
```

The daemon is persistent — it stays alive until you explicitly stop it (`opencli daemon stop`) or uninstall the package.

### Repeated invocations

If something keeps calling OpenCLI while no command appears to be running, look at `recentCallers` in `opencli daemon status` or `opencli browser session list`. Each entry covers one profile, surface and session (one-shot and pooled adapter sessions are grouped as `site:<site>`):

- `lastParentPid` is the process that spawned the last CLI process, as reported by that client. It is `null` for clients that do not report it. `lastPid` has usually exited already.
- `invocationCount` and `lastIntervalMs` show roughly how often the session is called. Processes are told apart by the last few pids, so pid reuse or many overlapping processes can skew the numbers. `sameParentCount` estimates the latest consecutive calls with the same parent; if it stays at 1, a wrapper shell is probably starting each call.
- `inFlight` is the only field about the present. The rest is history held in daemon memory. An entry is dropped after 24 hours without activity, or earlier if 500 newer entries push it out, so a session that stays active can have totals covering several days.
- Commands are recorded just before they are sent to the extension, so an entry does not prove that a command succeeded. It also does not show that a process is alive or that a debugger is attached. Pids can be reused, so check the process before acting on it.

## Extension ID Allowlist (Optional)

By default, the local daemon requires a valid Chromium extension `Origin` (`chrome-extension://<32-char-id>`), rejects connections with a missing or malformed `Origin`, and binds each active profile `contextId` to its owning extension origin.

If you install from the Chrome Web Store and want to restrict the daemon strictly to the official extension ID (`ildkmabpimmkaediidaifkhjpohdnifk`), configure `allowedExtensionIds` in `~/.opencli/config.json`:

```json
{
  "allowedExtensionIds": ["ildkmabpimmkaediidaifkhjpohdnifk"]
}
```

Or pass `OPENCLI_ALLOWED_EXTENSION_IDS=ildkmabpimmkaediidaifkhjpohdnifk` in the environment, then run `opencli daemon restart`. You can inspect each connected profile's extension ID with `opencli doctor`.

## Running OpenCLI from a remote machine

If you need to run `opencli` on a remote server (CI runner, agent host) but keep the browser session on your local machine, see [Remote Orchestration](/guide/remote-orchestration). It walks through the SSH reverse-tunnel pattern so the daemon never leaves localhost.


### Native input and hidden pages

Native click, key, hover, double-click and drag actions require the target page
to report `document.visibilityState === 'visible'`. If Chrome reports a hidden
page (for example a background tab or a minimized/occluded window), OpenCLI
returns `COMMAND_EXEC` before dispatching native input. Visibility-check failures
also stop the action. Select the intended tab and restore/uncover its window,
then retry. OpenCLI does not automatically focus the window or replay a blocked
native action through synthetic DOM events. Visibility is a precondition, not a
verification that the application completed the requested action.
