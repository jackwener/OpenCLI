# Extending OpenCLI

OpenCLI has four extension paths. Pick the path based on where you want the source code to live and how you want commands to be shared.

| Goal | Use | Source location | Command surface |
|------|-----|-----------------|-----------------|
| Build a personal website command in your own Git repo | Local plugin | Your project directory, symlinked into `~/.opencli/plugins/` | `opencli <plugin> <command>` |
| Quickly draft a private adapter on this machine | User adapter | `~/.opencli/clis/<site>/<command>.js` | `opencli <site> <command>` |
| Edit an official adapter locally | Adapter override | `~/.opencli/clis/<site>/` | `opencli <site> <command>` |
| Publish or install third-party commands | Plugin | Git repo, installed into `~/.opencli/plugins/` | `opencli <plugin> <command>` |

## Limit the built-in catalog

Use `OPENCLI_CONFIG_DIR` to select a trusted project directory such as
`"$PWD/.opencli"`. The default is `~/.opencli`. In that directory, create
`config.json` to hide specific built-in sites.

```json
{ "disabledSites": ["arxiv", "hackernews"] }
```

Set `"disableBuiltins": true` to keep only local adapters, plugins and core
commands. `OPENCLI_DISABLE_BUILTINS=1` or `0` overrides that switch.
`OPENCLI_DISABLED_SITES` adds comma-separated sites. A local command can
still use a disabled site's name. This controls discovery, not access rights.

## Personal commands in your own Git repo

Use a local plugin when you want the code to stay in a normal project directory and be managed by Git.

```bash
opencli plugin create my-cnn
cd my-cnn
git init
opencli plugin install "file://$(pwd)"
opencli my-cnn hello
```

`plugin install file://...` creates a symlink under `~/.opencli/plugins/`. Your source files stay in your project directory, so edits and commits happen there.

This is the recommended path for custom commands you own long-term.

## Private adapters in `~/.opencli/clis`

Use a user adapter when you want the fastest local adapter loop and do not need a separate project directory.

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

This path is convenient for quick local automation. For code you want to version, review, or share, prefer a plugin.

`adapter check` fails with `validation_failed` if no command matches. Check the site and command names with `opencli list`.

`adapter check` validates the definition. `adapter test` executes the command, so a write adapter can change account data. For a read-only adapter that accepts a URL and a limit, you can save a fixture on the first run.

```bash
opencli adapter check example/detail
opencli adapter test example/detail --write-fixture --args '["https://example.com/item/1", "--limit", 3]'
opencli adapter test example/detail
```

The last run reuses the arguments from `~/.opencli/sites/example/verify/detail.json`. Passing `--args` overrides saved arguments for that run. Use `--update-fixture` only when you want to replace the saved arguments and expectations with the new result.

## Local overrides for official adapters

A local command in `~/.opencli/clis/<site>/` takes precedence over the bundled command with the same name. To override one command, keep just that file and any local helpers it imports. The other commands still use the packaged versions. No manifest edit is needed.

Use `eject` to copy a whole site and `status` to see which sites have local files.

```bash
opencli adapter eject twitter
opencli adapter status
```

`adapter test` also runs the override. Local copies keep shadowing package updates until you remove them. Back up any edits first. `opencli adapter reset twitter` removes the entire local site directory, including custom commands.

## Plugins for sharing commands

Plugins are third-party command packages. They can be installed from GitHub, any git-cloneable URL, or a local directory.

```bash
opencli plugin install github:user/opencli-plugin-my-tool
opencli plugin install https://github.com/user/opencli-plugin-my-tool
opencli plugin install file:///absolute/path/to/plugin
opencli plugin list
opencli plugin update --all
opencli plugin uninstall my-tool
```

Each plugin directory is scanned for `.ts` and `.js` command files. TypeScript plugins are transpiled during install.

See [Plugins](./plugins.md) for manifest fields, TypeScript examples, update behavior, and monorepo publishing.

## Multiple custom sites in one repo

For a Git-hosted plugin collection, declare sub-plugins in `opencli-plugin.json` and install from GitHub:

```json
{
  "plugins": {
    "cnn": { "path": "packages/cnn" },
    "reuters": { "path": "packages/reuters" }
  }
}
```

```bash
opencli plugin install github:user/opencli-plugins
opencli plugin install github:user/opencli-plugins/cnn
```

For local development, install each sub-plugin directory directly:

```bash
opencli plugin install file:///absolute/path/opencli-plugins/packages/cnn
opencli plugin install file:///absolute/path/opencli-plugins/packages/reuters
```

Local `file://` installs expect the target directory itself to be a valid plugin with command files. For a monorepo root, push it to GitHub and install it with the GitHub monorepo flow.
