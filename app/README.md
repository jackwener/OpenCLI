# OpenCLIApp

Open-source Tauri desktop companion and lifecycle manager for **OpenCLI** (`@jackwener/opencli`), licensed under Apache-2.0.

## Highlights

- **Menu-bar / tray utility + Settings control center** built with **React 19, TypeScript, Tailwind CSS v4, shadcn/ui (`base-nova`), and Base UI (`@base-ui/react`)**.
- **Zero-dependency CLI dispatch**: bundles a verified Node.js runtime and the workspace `@jackwener/opencli` package into app resources, exposing an app-managed `opencli` shim (`/usr/local/bin/opencli` on macOS, `%LOCALAPPDATA%\Microsoft\WindowsApps\opencli.cmd` on Windows).
- **Multi-Chromium Browser Bridge**: auto-detects and lets you choose between Google Chrome, Microsoft Edge, Brave, Arc, Chromium, Vivaldi, or a custom browser binary (including apps on external volumes via macOS LaunchServices).
- **Quiet Browser Mode**: optional setting to keep CLI browser commands in the background (`OPENCLI_WINDOW=background`) and auto-close automation tabs (`OPENCLI_CLOSE_OWNED_TAB=1`), while respecting per-command CLI env overrides.
- **Live Command Collection**: surfaces built-in, user/private (`~/.opencli/clis/`), overridden, and plugin adapters with structured argument controls, command runner, and `⌘K` / `Ctrl+K` quick switcher.
- **Stay Signed In, Web → Markdown, Account Analysis, Agent Skills & Diagnostics**: complete local-first toolkit for AI agents (Claude Code, Codex, Cursor, Antigravity).

## Development

From the monorepo root:

```bash
# 1. Build OpenCLI core runtime once
npm install
npm run build

# 2. Install desktop frontend dependencies
cd app
npm install

# 3. Preview UI directly in browser (with built-in dev mock bridge)
npm run dev:web

# 4. Run full Tauri desktop app against local OpenCLI runtime
npm run dev
```

## Testing & Verification

```bash
cd app

# Frontend typecheck & production bundle
npm run typecheck
npm run build:web

# Rust backend tests
cargo test --manifest-path src-tauri/Cargo.toml

# Stage & verify bundled runtime resources (macOS/Windows x64 & arm64)
npm run prepare:runtime-resources
```

## Production Packaging

```bash
cd app
npm run build         # Stages pruned monorepo OpenCLI + verified Node runtime & builds Tauri app
npm run build:pkg     # macOS .pkg installer (with /usr/local/bin/opencli shim & keep-awake helper)
```

`npm run prepare:runtime-resources` packs `@jackwener/opencli` from the monorepo root, downloads and SHA-256 verifies the exact target Node.js binary (`darwin-arm64`, `darwin-x64`, `win32-x64`, `win32-arm64`), prunes all non-runtime test suites and fixtures, and verifies zero frontend packages leak into the bundled runtime tree.
