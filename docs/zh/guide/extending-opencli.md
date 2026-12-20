# 扩展 OpenCLI

OpenCLI 有四类扩展路径。按源码放在哪里、命令要如何共享来选。

| 目标 | 使用方式 | 源码位置 | 命令入口 |
|------|----------|----------|----------|
| 在自己的 Git repo 里写个人网站命令 | 本地 plugin | 你的项目目录，symlink 到 `~/.opencli/plugins/` | `opencli <plugin> <command>` |
| 快速写一个只在本机用的 adapter | User adapter | `~/.opencli/clis/<site>/<command>.js` | `opencli <site> <command>` |
| 本地修改官方 adapter | Adapter override | `~/.opencli/clis/<site>/` | `opencli <site> <command>` |
| 发布或安装第三方命令 | Plugin | Git repo，安装到 `~/.opencli/plugins/` | `opencli <plugin> <command>` |

## 精简内置命令

`OPENCLI_CONFIG_DIR` 可显式指向可信项目目录，例如 `"$PWD/.opencli"`。默认目录为
`~/.opencli`。在这个目录创建 `config.json` 即可隐藏指定站点的内置命令。

```json
{ "disabledSites": ["arxiv", "hackernews"] }
```

设置 `"disableBuiltins": true` 可只保留本地适配器、插件和核心命令。
`OPENCLI_DISABLE_BUILTINS=1` 或 `0` 覆盖这个开关，`OPENCLI_DISABLED_SITES`
用逗号分隔要追加的站点。同名本地命令仍然可用。此设置仅影响命令发现，不提供权限隔离。

## 把个人命令放在自己的 Git repo

如果你希望源码留在普通项目目录里，用 Git 管理，使用本地 plugin。

```bash
opencli plugin create my-cnn
cd my-cnn
git init
opencli plugin install "file://$(pwd)"
opencli my-cnn hello
```

`plugin install file://...` 会在 `~/.opencli/plugins/` 下创建 symlink。源码仍然留在你的项目目录，编辑和提交都在项目目录完成。

长期维护的自建命令推荐走这条路径。

## `~/.opencli/clis` 下的私人 adapter

如果你只想快速生成一个本机 adapter，不需要单独项目目录，可以用 user adapter。

```bash
opencli adapter init cnn/top
# edit ~/.opencli/clis/cnn/top.js
opencli adapter check cnn/top
opencli adapter test cnn/top
opencli cnn top
```

User adapter 加载路径是：

```text
~/.opencli/clis/<site>/<command>.js
```

这条路径适合快速本地自动化。需要版本管理、review、共享的代码推荐做成 plugin。

`adapter check` 找不到匹配的命令时会以 `validation_failed` 退出。可用 `opencli list` 核对站点和命令名。

`adapter check` 校验命令定义。`adapter test` 会执行命令，写入型适配器可能更改账号数据。下面以接受网址和条数限制的只读适配器为例，首次运行时保存验证样本。

```bash
opencli adapter check example/detail
opencli adapter test example/detail --write-fixture --args '["https://example.com/item/1", "--limit", 3]'
opencli adapter test example/detail
```

最后一条命令复用 `~/.opencli/sites/example/verify/detail.json` 里保存的参数。显式传入 `--args` 会覆盖本次运行的参数。只有在需要用本次参数和结果替换原有样本时，才使用 `--update-fixture`。

## 本地覆盖官方适配器

`~/.opencli/clis/<site>/` 下的本地命令优先于同名内置命令。只想覆盖一个命令时，保留这个命令文件及其依赖的本地模块即可。其他命令继续使用内置版本，无需修改 manifest。

用 `eject` 复制整个站点，用 `status` 查看哪些站点有本地文件。

```bash
opencli adapter eject twitter
opencli adapter status
```

`adapter test` 也会执行本地版本。升级后，本地副本仍会覆盖包内的更新。清理前请先备份改动。`opencli adapter reset twitter` 会移除整个站点的本地目录，包括自定义命令。

## Plugin：共享命令

Plugin 是第三方命令包。可以从 GitHub、任意 git URL 或本地目录安装。

```bash
opencli plugin install github:user/opencli-plugin-my-tool
opencli plugin install https://github.com/user/opencli-plugin-my-tool
opencli plugin install file:///absolute/path/to/plugin
opencli plugin list
opencli plugin update --all
opencli plugin uninstall my-tool
```

每个 plugin 目录会扫描 `.ts` 和 `.js` 命令文件。TypeScript plugin 会在安装时 transpile。

manifest 字段、TypeScript 示例、更新行为和 monorepo 发布方式见 [插件](./plugins.md)。

## 一个 repo 管多个自建站点

Git 托管的 plugin collection 可以在 `opencli-plugin.json` 里声明多个 sub-plugin：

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

本地开发时，直接安装每个 sub-plugin 目录：

```bash
opencli plugin install file:///absolute/path/opencli-plugins/packages/cnn
opencli plugin install file:///absolute/path/opencli-plugins/packages/reuters
```

本地 `file://` 安装要求目标目录本身就是一个有效 plugin，并且目录内有命令文件。monorepo root 请推到 GitHub 后走 GitHub monorepo 安装流程。
