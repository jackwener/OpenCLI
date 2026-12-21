# Convention Audit

`opencli convention-audit` scans adapter metadata plus source files for common
agent-native convention violations.

The command is intentionally report-first. It gives agents a shared fact base
before starting a sweep PR; `--strict` can be used later by CI gates.

## Usage

```bash
opencli convention-audit
opencli convention-audit --site twitter
opencli convention-audit twitter/search
opencli convention-audit --site pixiv -f yaml
opencli convention-audit --strict
```

Formats:

- `table` prints a grouped human-readable report.
- `yaml` is the recommended agent-facing format.
- `json` is available for stricter machine consumers.

## Rules

The first version reports these categories:

- `silent-column-drop`: source rows emit top-level keys that are not present in `columns`.
- `camelCase-in-columns`: output columns should use stable snake_case keys.
- `missing-access-metadata`: every adapter command must declare `access: 'read' | 'write'`.
- `silent-clamp`: `Math.min(...limit...)` can silently change user input instead of throwing `ArgumentError`.
- `silent-empty-fallback`: `return []` can hide fetch/parse failures from agents.
- `silent-sentinel`: `?? 'unknown'` / `|| 'N/A'` style fallbacks can turn missing data into fake data.
- `write-without-delete-pair`: write commands such as `like`, `save`, `follow`, `create`, or `post` should have an undo/delete counterpart when the site supports one.
- `adhoc-poll-loop`: AST check flagging `for` / `while` / `do...while` loops that combine `page.evaluate*` with fixed `page.wait` / `page.sleep` sleeps instead of Playwright `page.locator(...).click()` or `page.waitForSelector(...)`.
- `single-locale-selector`: AST check flagging UI selectors (`aria-label`, `placeholder`, `title`, `getByLabel`, `getByPlaceholder`, `getByTitle`, `locatorClick`, including embedded `evaluate` scripts) coupled to a single UI language without a structural selector branch (`data-testid`, role/tag hierarchy) or multi-locale fallback (`||`, `.or(...)`, regex `/Save|保存/i`).

The scanners are heuristic. Treat reports as prioritized review input by
default, then turn a specific rule into a strict CI gate only after the current
violations and exemptions are understood.

## CI & Local Gates

Run all fast deterministic contract checks locally with one command:

```bash
npm run check
```

`npm run check` runs TypeScript typecheck, rebuilds `dist/` and `cli-manifest.json`, checks adapter doc coverage and release provenance tests, and runs the two convention baseline gates below (**baselines must only shrink, never grow**):

`npm run check:silent-column-drop` enforces the `silent-column-drop` rule in
baseline mode. The baseline file is
`scripts/silent-column-drop-baseline.json`.

`npm run check:typed-error-lint` enforces the silent failure rules in baseline
mode:

- `silent-clamp`
- `silent-empty-fallback`
- `silent-sentinel`

The baseline file is `scripts/typed-error-lint-baseline.json`.

Each gate fails only on new violations beyond its baseline. This lets the repo
adopt the invariant immediately while existing findings are cleaned up in
separate sweep PRs.

When a sweep fixes existing silent-column-drop entries, update the baseline:

```bash
npm run build
node scripts/check-silent-column-drop.mjs --update-baseline
```

When a sweep fixes existing typed-error findings, update the baseline:

```bash
npm run build
node scripts/check-typed-error-lint.mjs --update-baseline
```

### Zero-Tolerance Adapter AST Gates (`src/package-exports.test.ts`)

In addition to baseline-ratcheted convention checks, `npx vitest run src/package-exports.test.ts` enforces three hard zero-violation AST contracts across every runtime adapter in `clis/**/*.{js,ts}`:

- **Known `page.<method>()` surface (`KNOWN_PAGE_METHODS`)**: verifies every `page.<method>()` and `ctx.page.<method>()` call targets a real method on `IPage` / `BasePage` / `Page`, catching hallucinated or CLI-confused calls (such as `page.keys('Escape')` instead of `page.press('Escape')` / `page.pressKey('Escape')`) even in plain `.js` adapters.
- **`page.wait` seconds & condition contract**: verifies every `page.wait(...)` call passes 1 valid argument—either a numeric literal in `0..30` seconds or a `WaitOptions` object (`{ selector | text | time, timeout? }` with `time` in `0..30`s and `timeout < 1000`s). Rejects silent 0ms no-op strings (`page.wait('networkidle')`), multi-arg calls, conditionless `{ timeout }` objects, and millisecond literals (`page.wait(250)` — use millisecond `page.waitForSelector` / `page.waitForURL` / `page.waitForFunction` or sub-second `page.wait(0.25)` instead).
- **Public `@jackwener/opencli/*` import boundary**: blocks relative `../src/` traversal and undeclared bare package imports in runtime adapters while verifying every `package.json#exports` subpath maps to a real source module.
