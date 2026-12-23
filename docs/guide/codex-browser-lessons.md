# What OpenCLI took from Codex & 2026 Playwright Agents

Browser agents driving a user's logged-in Chrome via `chrome.debugger` 1.3 succeed or fail on three boundaries: **where actionability wait lives**, **how Playwright pretraining maps onto RPCs**, and **how real-browser tab leases end**.

## 1. Full atomic `interact` & unified locator engine

Codex REPL locators (`getByRole`, `getByLabel`, `getByText`, `getByTestId`) compile to structured selectors and execute wait + input [inside the extension](/guide/browser-bridge) on a single debugger attach.

OpenCLI originally split CLI `--role/--name` lookup (`exec` JS) from a second click command, racing React hydration, and its first step (`page.locatorClick`) covered clicks only.

In 2026, OpenCLI unifies target parsing (`src/browser/target-syntax.ts`) and W3C ACCNAME 1.2 + HTML-AAM role + open Shadow DOM + inline frame offset evaluation (`src/browser/locator-engine.ts` and `extension/src/locator.ts`) across the full atomic `action: "interact"` verb set:

- **Operations**: `click`, `dblclick`, `hover`, `focus`, `fill`, `type`, `press`, `check`, `uncheck`, `select-option`, `wait`, `resolve`
- **Targets**: unified snapshot refs (`e12`, `[ref=e12]`, `12` across DOM and AX snapshots), Playwright selector strings (`role=button[name="Save"][exact]`, `dialog >> text="Confirm"`), and semantic options (`exact`, regex, `placeholder`, `alt`, `title`, `nth`)
- **Receipts & state delta**: the extension waits until a visible, enabled, unobstructed target settles across animation frames, dispatches trusted CDP input, and returns positive receipts (`clicked: true` / `inserted: true`) plus compact `pageMeta` / `changes` (`{ url, title, navigated, dialog }`) so agents do not burn an extra snapshot turn after every action. [Direct CDP](/advanced/cdp) (`CDPPage`) runs the same locator engine and atomic input contracts.

## 2. Thin lazy Node `Locator` chains + `browser run-code`

OpenCLI previously avoided [Node locator objects](/developer/ts-adapter) under the assumption that REPL locators required bundling `playwright-core` or holding a persistent CDP socket in Node.

That tradeoff disappears with **thin lazy `Locator` descriptors** (`src/browser/locator.ts`):

```ts
await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click();
```

- `page.locator(...)`, `page.getByRole(...)`, `page.getByLabel(...)`, `page.frameLocator(...)`, `.filter(...)`, `.first()`, and `.nth(i)` are zero-dependency immutable descriptors in Node.
- Nothing touches the browser until a terminal action or query (`.click()`, `.fill()`, `.press()`, `.selectOption()`, `.waitFor()`, `.innerText()`), which serializes the entire chain into **one atomic `interact` RPC** (or Direct CDP evaluation).
- Paired with `opencli browser run-code` (`src/browser/run-code.ts`), agents execute multi-step Playwright scripts in a single CLI turn—capturing `logs` and post-run `changes` with trusted input instead of spawning N CLI processes or falling back to untrusted raw DOM `eval` (`el.value = ...`, `el.click()`).

## 3. Fail-closed `bind`, multi-tab leases, and `finish --handoff`

- **Fail-closed `bind` identity**: Chrome recycles numeric tab IDs across restarts. `opencli browser bind` (by focused tab, `--tab-id`, or `--url`) records `{ tabId, url, title, origin }` and refuses commands with `bind_identity_mismatch` if cross-origin drift occurs, while permitting same-origin navigation.
- **Multi-tab `ownedTabIds` & blocking dialogs**: Owned session leases track every tab opened via `open`, `tab new`, or `target="_blank"` popups (`hasOwnedPlacement` prevents closing tabs moved into user windows/groups). Native `alert`/`confirm`/`prompt` dialogs never auto-accept; they abort wedged evaluations immediately into structured dialog metadata for `opencli browser dialog status|accept|dismiss`.
- **Deliverable `finish --handoff`**: A 10-minute interactive idle timer or `browser close` parking `idle.html` destroys pages an agent prepared for the human. `opencli browser finish --handoff` detaches `chrome.debugger` (removing Chrome's debug banner), ungroups the tab from `OpenCLI Browser`, and drops the lease/timer while leaving the live page open and clean; `finish --close [--keep <targetId...>]` cleans up ephemeral scratch tabs.

## Still not copied

- **Bezier-scored virtual mouse**: foreground sessions render a lightweight non-interactive ring at the resolved click point.
- **Isolated `@Browser` profile**: OpenCLI reuses the user's logged-in Chrome profile (or explicit `--profile`) rather than maintaining a disconnected shadow browser.

Action receipts confirm input dispatch only—verify business state changes (such as a newly created post or saved record) on the target identity before reporting write success. When an action reports `outcome: unknown`, inspect live state before any retry. Trusted native input fails closed (`native_input_hidden`) on hidden or minimized documents.
