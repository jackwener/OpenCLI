# 扩展 OpenCLI

OpenCLI 采用统一的扩展模型：通过 **`~/.opencli/clis/` 下的本地 JS 适配器** 沉淀可复用命令，通过 **`opencli browser run-code`** 完成即席自动化与原型验证，并配合 **Agent Skills** 让 AI Agent 驱动侦察、编写与修复。

| 目标 | 使用方式 | 源码位置 | 命令入口 |
|------|----------|----------|----------|
| 无需编写 adapter，直接跑即席浏览器自动化或原型验证 | `opencli browser` 与 `run-code` | 已登录 Chrome 会话（无需落盘文件） | `opencli browser run-code '...' --session <name>` |
| 快速写一个只在本机用的自定义命令 | User JS adapter | `~/.opencli/clis/<site>/<command>.js` | `opencli <site> <command>` |
| 在自己的 Git 仓库中维护或共享自定义适配器 | 软链 User adapter | 你的 Git 仓库软链到 `~/.opencli/clis/<site>` | `opencli <site> <command>` |
| 本地修改官方内置适配器 | Adapter override | `~/.opencli/clis/<site>/` | `opencli <site> <command>` |
| 让 AI Agent 自动浏览网页、编写或修复适配器 | Agent Skills | `skills/opencli-*`（`npx skills add jackwener/opencli`） | Agent 调用 `opencli browser` 与 `opencli adapter` |

## 精简内置命令

`OPENCLI_CONFIG_DIR` 可显式指向可信项目目录，例如 `"$PWD/.opencli"`。默认目录为
`~/.opencli`。在这个目录创建 `config.json` 即可隐藏指定站点的内置命令。

```json
{ "disabledSites": ["arxiv", "hackernews"] }
```

设置 `"disableBuiltins": true` 可只保留本地适配器和核心命令。
`OPENCLI_DISABLE_BUILTINS=1` 或 `0` 覆盖这个开关，`OPENCLI_DISABLED_SITES`
用逗号分隔要追加的站点。同名本地命令仍然可用。此设置仅影响命令发现，不提供权限隔离。

## 使用 `opencli browser run-code` 即席自动化与原型验证

如果只是一次性网页操作，或者正在探索目标页面的选择器与接口，无需先建 adapter 文件，可以直接在已登录的 Chrome 会话上运行兼容 Playwright 的 `Locator` 链：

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

当流程需要反复复用时，可以把同一套 `page` 逻辑迁入 JS 适配器的 `func(page, kwargs)`（如果 `opencli browser network --session work` 发现了清晰的 JSON 接口，优先改写为声明式 `pipeline`）。完整的 `cli()` 与 `page` 接口约定见 [TypeScript Adapter Guide](/developer/ts-adapter)。

## `~/.opencli/clis` 下的自定义 JS 适配器

需要把流程固化为确定性 CLI 命令并随内置站点一起自动发现时，使用本地 JS 适配器：

```bash
opencli adapter init cnn/top
# 编辑 ~/.opencli/clis/cnn/top.js
opencli adapter check cnn/top
opencli adapter test cnn/top
opencli cnn top
```

本地适配器的加载路径为：

```text
~/.opencli/clis/<site>/<command>.js
```

`adapter check` 只校验命令定义而不执行代码；找不到匹配命令时会以 `validation_failed` 退出（可用 `opencli list` 核对已注册的站点和命令名）。

`adapter test` 会真实执行命令，写入型适配器可能更改账号数据。下面以接受网址和条数限制的只读适配器为例，首次运行时保存验证样本：

```bash
opencli adapter check example/detail
opencli adapter test example/detail --write-fixture --args '["https://example.com/item/1", "--limit", 3]'
opencli adapter test example/detail
```

后续运行会复用 `~/.opencli/sites/example/verify/detail.json` 里保存的参数。显式传入 `--args` 会覆盖当次运行参数；只有在需要用新参数和结果替换原有样本时，才使用 `--update-fixture`。

### 在独立 Git 仓库中管理或共享适配器

如果你希望源码留在独立的 Git 项目目录中做版本管理或团队共享，把命令保存为仓库内的 `<site>/<command>.js`，再将站点目录软链到 `~/.opencli/clis/<site>`：

```bash
mkdir -p ~/.opencli/clis
ln -s /absolute/path/to/my-adapters/cnn ~/.opencli/clis/cnn
opencli adapter check cnn
opencli cnn top
```

无论是直接放在 `~/.opencli/clis/` 下的文件，还是通过软链（或 Windows 目录 Junction）指向外部仓库的目录，OpenCLI 都会自动将 `@jackwener/opencli/registry` 与 `@jackwener/opencli/errors` 解析到当前运行的宿主包，无需在外部仓库内额外安装 `node_modules`。

## 本地覆盖官方适配器

`~/.opencli/clis/<site>/` 下的本地命令优先于同名内置命令。只想覆盖单个命令时，只保留该命令文件及其依赖的本地辅助模块即可；同站点的其他命令继续使用内置版本，无需修改 manifest。

用 `eject` 复制整个站点到本地编辑，用 `status` 查看哪些站点存在本地覆盖或自定义目录：

```bash
opencli adapter eject twitter
opencli adapter status
```

`adapter test` 会执行当前生效的本地版本。升级 OpenCLI 后，本地副本仍会优先于包内更新；清理前请先备份改动。`opencli adapter reset twitter` 会移除站点的本地覆盖目录（若为软链则只解除软链，不会删除外部仓库文件），恢复官方内置版本。

## Agent Skills：浏览器控制与适配器开发

安装 OpenCLI 随包分发的 Agent Skills，即可让 Claude Code、Codex、Cursor 等 AI Agent 直接驱动已登录的 Chrome 会话、基于实时网络/DOM 证据编写新 JS 适配器，或根据运行轨迹自动修复失效命令：

```bash
npx skills add jackwener/opencli
```

- `opencli-browser` — 通过快照、语义定位器、`run-code` 与网络抓包操作已登录 Chrome
- `opencli-adapter-author` — 从站点侦察、API 发现、`adapter init` 到 `adapter test` 验证的端到端开发闭环
- `opencli-autofix` — 基于运行 trace 诊断并修复失效的适配器
- `opencli-usage` — 检索已注册命令、查看 `--help -f json` 参数结构与解析输出包络

完整协作流程见 [AI Workflow](/developer/ai-workflow)。
