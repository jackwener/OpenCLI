# What OpenCLI took from the ChatGPT Chrome plugin

The ChatGPT/Codex Chrome extension drives the user's Chrome with `chrome.debugger` 1.3, the same as OpenCLI. The useful gap was never attach — it was **where locator wait and tab identity live**.

## Locator wait belongs in the extension

Codex REPL locators (`getByRole`, `getByLabel`, `getByText`, `getByTestId`) compile to Playwright-internal selectors (`internal:role=button[name="Save"]`) and ride inbound JSON-RPC:

- `playwright_locator_wait_for` `{ selector, state, timeout_ms }`
- `playwright_locator_click` `{ selector, button?, force?, timeout_ms? }`
- `playwright_locator_fill` / `press` / `select_option` / `set_checked`

The Node SDK does not hold a CDP session. The extension waits and clicks on the same debugger attach.

OpenCLI already exposed `--role/--name/--label/--text/--testid` on the CLI, but resolution was a one-shot `exec` of generated JS, then a second click. That races React hydration (the bell disappears between poll and click).

Now:

```
opencli browser click --role button --name Save
page.locatorClick({ css: 'button._btnWidgetIcon', timeoutMs: 10000 })
```

send `action: "interact"` to the extension. The service worker waits until one visible, enabled match has a reachable click point, then `Input.dispatchMouseEvent`. Foreground sessions also drop a non-interactive cursor overlay at the click point.

## Bind is fail-closed identity

Codex `claimTab` requires `providerTabId + title + url` equality and never silently binds a same-domain neighbor. After Chrome restart, numeric tab ids recycle.

OpenCLI `bind` now stores `{ tabId, url, title, origin }`. Later commands on that borrowed lease refuse the tab if its origin no longer matches (`bind_identity_mismatch`). Same-origin navigation (the agent clicking around) is allowed.

## Not copied

- Node REPL locator objects (locks the agent to one runtime)
- Bezier-scored virtual mouse (P0 overlay is a jump-to-center ring)
- Computer Use / `@Browser` isolated profile

A click result confirms dispatch only. Check the form or destination separately for the expected outcome. If dispatch is unconfirmed, inspect the current page before any retry. Browser commands cannot use trusted native input on a hidden document.
