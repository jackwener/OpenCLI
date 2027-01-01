# Browser Bridge 设置

> **⚠️ 重要**: 浏览器命令复用你的 Chrome 登录会话。运行命令前必须在 Chrome 中登录目标网站。

OpenCLI 通过轻量级 **Browser Bridge** Chrome 扩展 + 微守护进程连接浏览器（零配置，自动启动）。

## 扩展安装

### 方法 1：Chrome Web Store（推荐）

在 [Chrome Web Store](https://chromewebstore.google.com/detail/opencli/ildkmabpimmkaediidaifkhjpohdnifk) 安装 **OpenCLI** 扩展。

### 方法 2：下载预构建版本

1. 前往 GitHub [Releases 页面](https://github.com/jackwener/opencli/releases) 下载最新的 `opencli-extension-v{version}.zip`。
2. 解压后打开 `chrome://extensions`，启用**开发者模式**。
3. 点击**加载已解压的扩展程序**，选择解压后的文件夹。

### 方法 3：加载源码（开发者）

1. 打开 `chrome://extensions`，启用**开发者模式**。
2. 点击**加载已解压的扩展程序**，选择仓库中的 `extension/` 目录。

## 验证

```bash
opencli doctor            # 检查扩展 + 守护进程连接
```

## 多 Tab 定位

浏览器命令通过 `--session <name>` 指定页面 session。同一个多步骤流程使用同一个 session；并行任务使用不同 session 隔离。

```bash
opencli browser --session baidu open https://www.baidu.com/
opencli browser --session baidu tab list
opencli browser --session baidu tab new https://www.baidu.com/
opencli browser --session baidu eval --tab <targetId> 'document.title'
opencli browser --session baidu tab select <targetId>
opencli browser --session baidu get title
opencli browser --session baidu tab close <targetId>
```

用 `open <url> --fresh` 新建标签页和文档。本次命令跳过已保存的选择，不能与 `--tab` 同用，也不能用于已绑定用户标签页的会话。新页仍使用同一个 Chrome 配置。后续可用返回的 `page` 指定该页。

规则如下：

- `opencli browser --session <session> open <url>` 和 `opencli browser --session <session> tab new [url]` 都会返回 `targetId`。
- `opencli browser --session <session> tab list` 会打印当前已存在 tab 的 `targetId`。
- `--tab <targetId>` 会把单条 browser 命令路由到对应 tab。
- `tab new` 只会新建 tab，不会改变默认浏览器目标。
- `tab select <targetId>` 会把该 tab 设为后续未显式指定 target 的 `opencli browser ...` 命令默认目标。
- `tab close <targetId>` 会关闭该 tab；如果它正好是当前默认目标，会一并清掉这条默认绑定。
- 自有会话租约会完整追踪该 session 内打开的所有标签页（`ownedTabIds`，包括 `tab new` 与 `target="_blank"` 弹窗），使 `tab list` 与会话清理在多标签页流程下保持一致，且绝不误关被用户移入其他窗口或分组的标签页。

## 页面快照、Playwright 选择器与 `run-code`

通过局部快照按需观测页面，使用统一的引用或 Playwright 选择器执行原子交互，并直接从返回的 `changes` 读取页面状态变化：

```bash
# 按子树与字符预算观测（支持 [target]、-i / --interactive、--depth、--max-chars）
opencli browser --session demo open https://example.com
opencli browser --session demo snapshot -i --max-chars 20000
opencli browser --session demo snapshot "role=main" --depth 5

# 统一目标语法：快照引用（e12 / [ref=e12] / 12）、Playwright 选择器字符串或语义参数
opencli browser --session demo fill e4 "opencli"
opencli browser --session demo click 'role=button[name="Save"][exact]'
opencli browser --session demo click --role button --name Delete --nth 0
```

- **统一引用与跨边界穿透**：`[ref=e12]` 引用（支持 `e12`、`[ref=e12]`、`aria-ref=e12` 与数字 `12`）在 `--source dom` 与 `--source ax` 快照下均可跨 CLI 进程持久复用；快照与定位引擎默认内联子 iframe 并穿透开放的 Shadow DOM。
- **全套原子 `interact` 与 `changes` 状态增量**：交互命令（`click`、`dblclick`、`hover`、`focus`、`fill`、`clear`、`type`、`press`、`select`、`check`、`uncheck`、`upload`、`drag`、`scroll-to`）在扩展内原子等待目标可见、可用且无遮挡后派发原生可信 CDP 输入，并在响应中内联返回 `changes: { url, title, navigated, dialog }`，无需每次点击后再多跑一轮快照。
- **多步 Playwright `run-code`**：多步交互优先用单次 `run-code` 运行 [Playwright `Locator` 链](/guide/codex-browser-lessons)，避免连续拉起多个 CLI 进程或在 `eval` 中手写非受控 DOM 赋值：
  ```bash
  opencli browser --session demo run-code 'async (page, arg) => {
    await page.getByPlaceholder("Search").fill(arg.query);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.waitForSelector("[data-testid=result]", { state: "visible", timeout: 8000 });
    return await page.title();
  }' --arg '{"query":"opencli"}'
  ```
  `run-code` 支持 `--max-chars <n>`（默认 `30000`），返回 `{ result, logs, changes }`。
- **原生 JavaScript 弹窗**：阻塞式 `alert`、`confirm`、`prompt`、`beforeunload` 绝不自动确认；被拦截命令会返回 `javascript_dialog_open` 或 `changes.dialog`，可通过 `dialog` 显式处理：
  ```bash
  opencli browser --session demo dialog status
  opencli browser --session demo dialog accept --prompt "confirmed"
  opencli browser --session demo dialog dismiss
  ```

## Session 生命周期

如果你希望多条 `opencli browser` 命令持续操作同一个页面，请使用稳定的 session 名称：

```bash
opencli browser --session my-session open https://example.com
opencli browser --session my-session snapshot -i
opencli browser --session my-session extract --selector "main"
# 也支持位置参数 [target] 限定子树（省略时默认提取 <main>/<article>/<body>）：
opencli browser --session my-session extract "main"
```

OpenCLI 拥有的 browser session 使用交互式 tab lease，默认空闲超时为 10 分钟。任务结束时，按页面用途选择交付或清理方式：

```bash
# 交付给用户（handoff）：解绑 debugger、移出 "OpenCLI Browser" 分组并取消 10 分钟空闲计时，保留干净页面供用户继续浏览
opencli browser --session my-session finish --handoff

# 临时自动化清理：关闭自有临时标签（可用 --keep <targetId...> 保留指定交付页）
opencli browser --session my-session finish --close

# 释放租约并将容器标签驻留为空闲复用页
opencli browser --session my-session close
```

如果要把 OpenCLI 绑定到你已经手动打开的 Chrome tab，请使用 `opencli browser --session <session> bind`（也可通过 `bind --tab-id <chromeTabId>` 或 `bind --url <pattern>` 免聚焦精准绑定）。`bind` 会按 `{ tabId, origin }` 做 fail-closed 身份校验（跨源漂移拒绝执行并返回 `bind_identity_mismatch`）。绑定 session 没有 owned session 的 idle close 计时器，会一直保持到 `unbind`、`finish`、tab 关闭、窗口关闭或 daemon 重启。对于 OpenCLI 自己创建的 owned session，使用 `--window foreground` 可以在可见自动化窗口里观察 OpenCLI 操作；使用 `--window background` 可以让这个自动化窗口留在后台。

交互会话默认使用 `OpenCLI Browser` 标签组。在扩展弹窗里关闭 **Group browser tabs** 后，当前浏览器配置下的新标签不再自动分组，现有分组保持不变。[适配器](/zh/adapters/)使用单独的后台窗口，不创建标签组。释放最后一个自有标签时，如果窗口里只有这一个标签，扩展会把它变成带标记的空闲页。浏览器重启或扩展更新后，两类会话各自复用自己的空闲窗口。旧空白页、标记重复、正在跳转或还有其他标签的窗口都会跳过。这一机制不会恢复进行中的会话，也不会批量关闭旧窗口。新会话会保留同组的其他页面，包括空白标签。释放会话时，扩展会保留仍由其他会话使用的页面。

设置 `OPENCLI_CLOSE_OWNED_TAB=1` 后，显式关闭会话或清理一次性适配器时会关闭当前自有标签。此选项不会关闭绑定的用户标签。

## Daemon 生命周期

Daemon 在首次运行浏览器命令时自动启动，之后保持常驻运行。

```bash
opencli daemon stop      # 优雅关停
```

Daemon 为常驻模式，会一直运行直到你显式停止（`opencli daemon stop`）或卸载包。

### 排查重复调用

如果没有命令在运行，却一直有程序调用 OpenCLI，请查看 `opencli daemon status` 或 `opencli browser session list` 中的 `recentCallers`。每条记录对应一个浏览器配置、surface 和会话（一次性及池化的适配器会话合并为 `site:<site>`）：

- `lastParentPid` 是客户端上报的、启动最近一个 CLI 进程的父进程；客户端未上报时为 `null`。`lastPid` 对应的进程通常已经退出。
- `invocationCount` 和 `lastIntervalMs` 是估算的调用次数和最近一次间隔。daemon 只按最近几个 PID 区分进程，PID 复用或大量进程交错时会有偏差。`sameParentCount` 是估算的、最近连续来自同一父进程的次数；如果一直是 1，每次调用很可能都由一个临时 shell 启动。
- 只有 `inFlight` 表示当前状态，其余字段是 daemon 内存中的历史。记录在连续 24 小时没有活动后清除，超过 500 条时会更早淘汰最久未活动的记录；持续活跃的会话，累计次数可能跨越多天。
- 命令在发给扩展之前就会记录，因此有记录不代表命令执行成功，也不能说明进程仍在运行或调试器仍已附加。PID 可能被复用，操作前请先核对进程。

## 扩展 ID 白名单（可选）

默认情况下，本地 daemon 要求 `/ext` WebSocket 连接携带合法的 Chromium 扩展 `Origin`（`chrome-extension://<32位ID>`），拒绝缺失或畸形 `Origin`，并按 `(origin, contextId)` 隔离绑定，避免其他扩展顶替已有连接。

如果你通过 Chrome Web Store 安装扩展并希望严格锁定为官方扩展 ID（`ildkmabpimmkaediidaifkhjpohdnifk`），可在 `~/.opencli/config.json` 中配置 `allowedExtensionIds`：

```json
{
  "allowedExtensionIds": ["ildkmabpimmkaediidaifkhjpohdnifk"]
}
```

也可以通过环境变量 `OPENCLI_ALLOWED_EXTENSION_IDS=ildkmabpimmkaediidaifkhjpohdnifk` 指定，修改后执行 `opencli daemon restart` 生效。可通过 `opencli doctor` 查看当前已连接扩展的 ID。
