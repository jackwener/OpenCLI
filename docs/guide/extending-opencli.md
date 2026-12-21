# Extending OpenCLI

OpenCLI uses a single, unified extension model built around **local JavaScript adapters (`~/.opencli/clis/`)**, **`opencli browser run-code`** for ad-hoc automation, and **Agent Skills** for AI-assisted workflows.

| Goal | Use | Source location | Command surface |
|------|-----|-----------------|-----------------|
| Run ad-hoc browser flows or prototype UI logic without an adapter | `opencli browser` & `run-code` | Live Chrome session (no file needed) | `opencli browser run-code '...' --session <name>` |
| Draft a private custom adapter on this machine | User JS adapter | `~/.opencli/clis/<site>/<command>.js` | `opencli <site> <command>` |
| Keep or share custom adapters in your own Git repo | Symlinked user adapter | Your Git repo linked into `~/.opencli/clis/<site>` | `opencli <site> <command>` |
| Edit an official adapter locally | Adapter override | `~/.opencli/clis/<site>/` | `opencli <site> <command>` |
| Let a coding agent browse, scaffold, or repair adapters | Agent Skills | `skills/opencli-*` (`npx skills add jackwener/opencli`) | Agent invokes `opencli browser` & `opencli adapter` |

## Limit the built-in catalog

Use `OPENCLI_CONFIG_DIR` to select a trusted project directory such as
`"$PWD/.opencli"`. The default is `~/.opencli`. In that directory, create
`config.json` to hide specific built-in sites.

```json
{ "disabledSites": ["arxiv", "hackernews"] }
```

Set `"disableBuiltins": true` to keep only local adapters and core
commands. `OPENCLI_DISABLE_BUILTINS=1` or `0` overrides that switch.
`OPENCLI_DISABLED_SITES` adds comma-separated sites. A local command can
still use a disabled site's name. This controls discovery, not access rights.

## Ad-hoc automation with `opencli browser run-code`

When a task is one-off or you are still exploring a page's selectors and APIs, run Playwright-aligned `Locator` chains directly against your logged-in Chrome session without creating an adapter file first:

```bash
opencli browser open https://example.com --session work
opencli browser run-code 'async (page, arg) => {
  await page.getByPlaceholder("Search").fill(arg.q);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForSelector("[data-testid=result-row]", { state: "visible", timeout: 8000 });
  return await page.locator("[data-testid=result-row]").allInnerTexts();
}' --arg '{"q":"opencli"}' --session work
opencli browser close --session work
```

Once a workflow becomes recurring, move the same `page` logic into a reusable JS adapter's `func(page, kwargs)` (or replace DOM steps with a declarative `pipeline` if `opencli browser network --session work` reveals a clean JSON endpoint). See the [TypeScript Adapter Guide](/developer/ts-adapter) for the full `cli()` and `page` contract.

## Custom JS adapters in `~/.opencli/clis`

Use a user adapter when you want a deterministic CLI command discovered automatically alongside built-in sites:

```bash
opencli adapter init cnn/top
# edit ~/.opencli/clis/cnn/top.js
opencli adapter check cnn/top
opencli adapter test cnn/top
opencli cnn top
```

User adapters are loaded from:

```text
~/.opencli/clis/<site>/<command>.js
```

`adapter check` validates definitions without executing the adapter and fails with `validation_failed` if no command matches (check registered site and command names with `opencli list`).

`adapter test` executes the real command, so a write adapter can change account data. For a read-only adapter that accepts a URL and a limit, save a verification fixture on the first run:

```bash
opencli adapter check example/detail
opencli adapter test example/detail --write-fixture --args '["https://example.com/item/1", "--limit", 3]'
opencli adapter test example/detail
```

Subsequent runs reuse the saved arguments from `~/.opencli/sites/example/verify/detail.json`. Passing `--args` overrides saved arguments for that run. Use `--update-fixture` only when you want to replace the saved arguments and expectations with the new result.

### Keeping or sharing custom adapters in your own Git repo

To version-control custom commands in a normal Git repository (or install a teammate's adapter repository), keep `<site>/<command>.js` in your repository and symlink the site directory into `~/.opencli/clis/<site>`:

```bash
mkdir -p ~/.opencli/clis
ln -s /absolute/path/to/my-adapters/cnn ~/.opencli/clis/cnn
opencli adapter check cnn
opencli cnn top
```

OpenCLI automatically resolves `@jackwener/opencli/registry` and `@jackwener/opencli/errors` against the running host package for both files inside `~/.opencli/clis/` and symlinked external directories (including Windows directory junctions), without writing `node_modules` into your repository.

## Local overrides for official adapters

A local command in `~/.opencli/clis/<site>/` takes precedence over the bundled command with the same name. To override one command, keep just that file and any local helpers it imports. The other commands continue using the packaged versions with no manifest edit required.

Use `eject` to copy a whole site for local editing, and `status` to inspect which sites have local overrides or custom directories:

```bash
opencli adapter eject twitter
opencli adapter status
```

`adapter test` runs the active override. Local copies continue shadowing package updates until removed; back up any edits before resetting. `opencli adapter reset twitter` removes the local site directory (or unlinks a symlinked site directory without deleting the external target) and restores the bundled adapter.

## Agent Skills for browser control and adapter authoring

Install OpenCLI's packaged skills so coding agents (Claude Code, Codex, Cursor, etc.) can drive Chrome sessions ad-hoc, author new JS adapters from live network/DOM evidence, and repair broken commands:

```bash
npx skills add jackwener/opencli
```

- `opencli-browser` — drive logged-in Chrome tabs with snapshots, semantic locators, `run-code`, and network capture
- `opencli-adapter-author` — end-to-end recon, API discovery, `adapter init`, and `adapter test` verification
- `opencli-autofix` — diagnose and repair broken adapters from runtime traces
- `opencli-usage` — discover registered commands, inspect `--help -f json` schemas, and interpret outputs

See [AI Workflow](/developer/ai-workflow) for how these primitives fit together.
