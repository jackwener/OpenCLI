# Getting Started

> **Make any website your CLI.**
> Zero risk · Reuse Chrome login · AI-powered discovery · Browser automation

[![npm](https://img.shields.io/npm/v/@jackwener/opencli?style=flat-square)](https://www.npmjs.com/package/@jackwener/opencli)
[![Node.js Version](https://img.shields.io/node/v/@jackwener/opencli?style=flat-square)](https://nodejs.org)
[![License](https://img.shields.io/npm/l/@jackwener/opencli?style=flat-square)](https://github.com/jackwener/opencli/blob/main/LICENSE)

OpenCLI turns **any website** into a command-line interface — Bilibili, Zhihu, 小红书, Twitter/X, Reddit, YouTube, and [many more](/adapters/) — powered by browser session reuse and AI-native discovery.

OpenCLI is a **general-purpose browser automation CLI** and an agent-browser alternative. Browse unfamiliar sites without adapters; use adapters for reusable site commands. See the [migration guide](./agent-browser-alternative).

## Highlights

- **Browser Automation** — `browser` gives AI agents direct browser control: click, type/fill, extract, screenshot — fully scriptable.
- **Website → CLI** — Turn any website into a deterministic CLI: 100+ site surfaces are already registered, or author your own with the `opencli-adapter-author` skill.
- **Account-safe** — Reuses Chrome's logged-in state; your credentials never leave the browser.
- **AI Agent ready** — `opencli browser *` primitives (`open` / `network` / `state` / `eval`) and `adapter init|check|test` drive the adapter-authoring loop.
- **No built-in LLM dependency** — Commands run without LLM inference; an AI agent orchestrating actions still has its own model costs.
- **Deterministic adapters** — Site commands provide structured output schemas. Pipeable, scriptable, CI-friendly.

## Quick Start

### Install via npm

```bash
npm install -g @jackwener/opencli
```

### Browse without a site adapter

Set up [Browser Bridge](./browser-bridge), then run:

```bash
opencli doctor
opencli browser --session work open https://example.com
opencli browser --session work state
opencli browser --session work extract
opencli browser --session work close
```

Install the `opencli-browser` skill so your AI agent can use the same browser primitives:

```bash
npx skills add jackwener/opencli --skill opencli-browser
```

### Basic Usage

```bash
opencli list                              # See all commands
opencli hackernews top --limit 5          # Public API, no browser
opencli bilibili hot --limit 5            # Browser command
opencli zhihu hot -f json                 # JSON output
```

### Output Formats

All built-in commands support `--format` / `-f`:

```bash
opencli bilibili hot -f table   # Rich terminal table
opencli bilibili hot -f json    # JSON (pipe to jq or LLMs)
opencli bilibili hot -f jsonl   # one JSON record per line
opencli bilibili hot -f yaml    # YAML (human-readable)
opencli bilibili hot -f md      # Markdown
opencli bilibili hot -f csv     # CSV
opencli bilibili hot -v         # Verbose: show pipeline debug
```

Use `-f jsonl` to process each result independently without unwrapping the JSON
envelope. An empty list produces no lines. Failures retain the JSON error envelope on stdout and a nonzero exit code.

### Tab Completion

OpenCLI supports intelligent tab completion to speed up command input:

For **Zsh**, add this block to `~/.zshrc` after any shell framework setup.
It initializes Zsh completion only if the framework hasn't already loaded it.

```zsh
if (( ! $+functions[compdef] )); then
  autoload -Uz compinit && compinit
fi
eval "$(opencli completion zsh)"
```

For **Bash** or **Fish**, use the line for your shell:

```bash
# Add shell completion to your startup config
echo 'eval "$(opencli completion bash)"' >> ~/.bashrc            # Bash
echo 'opencli completion fish | source' >> ~/.config/fish/config.fish  # Fish
```

Then restart your shell and try Tab:

```text
opencli [Tab]          # Complete site names (bilibili, zhihu, twitter...)
opencli bilibili [Tab] # Complete commands (hot, search, me, download...)
```

The completion includes:
- All available sites and adapters
- Built-in commands (list, validate, verify, browser, doctor, plugin...)
- Command aliases
- Real-time updates as you add new adapters

## Next Steps

- [Installation details](/guide/installation)
- [Browser Bridge setup](/guide/browser-bridge)
- [Extending OpenCLI — custom commands and plugins](/guide/extending-opencli)
- [Plugins — extend with community adapters](/guide/plugins)
- [All available adapters](/adapters/)
- [For developers / AI agents](/developer/contributing)
