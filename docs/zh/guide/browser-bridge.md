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

## Session 生命周期

如果你希望多条 `opencli browser` 命令持续操作同一个页面，请使用稳定的 session 名称：

```bash
opencli browser --session my-session open https://example.com
opencli browser --session my-session state
opencli browser --session my-session extract "main"
```

OpenCLI 拥有的 browser session 使用交互式 tab lease，默认空闲超时为 10 分钟。完成后可以显式释放：

```bash
opencli browser --session my-session close
```

如果要把 OpenCLI 绑定到你已经手动打开的 Chrome tab，请使用 `opencli browser --session <session> bind`。绑定 session 没有 owned session 的 idle close 计时器，会一直保持到 `unbind`、tab 关闭、窗口关闭或 daemon 重启。对于 OpenCLI 自己创建的 owned session，使用 `--window foreground` 可以在可见自动化窗口里观察 OpenCLI 操作；使用 `--window background` 可以让这个自动化窗口留在后台。

交互会话默认使用 `OpenCLI Browser` 标签组。在扩展弹窗里关闭 **Group browser tabs** 后，当前浏览器配置下的新标签不再自动分组，现有分组保持不变。适配器使用单独的后台窗口，不创建标签组。释放最后一个自有标签时，如果窗口里只有这一个标签，扩展会把它变成带标记的空闲页。浏览器重启或扩展更新后，两类会话各自复用自己的空闲窗口。旧空白页、标记重复、正在跳转或还有其他标签的窗口都会跳过。这一机制不会恢复进行中的会话，也不会批量关闭旧窗口。新会话会保留同组的其他页面，包括空白标签。释放会话时，扩展会保留仍由其他会话使用的页面。

设置 `OPENCLI_CLOSE_OWNED_TAB=1` 后，显式关闭会话或清理一次性适配器时会关闭当前自有标签。此选项不会关闭绑定的用户标签。

## Daemon 生命周期

Daemon 在首次运行浏览器命令时自动启动，之后保持常驻运行。

```bash
opencli daemon stop      # 优雅关停
```

Daemon 为常驻模式，会一直运行直到你显式停止（`opencli daemon stop`）或卸载包。

## 外部浏览器后端（实验性）

可显式指定一个可信的本地模块来接入其他浏览器 SDK。模块以当前用户的权限执行，
运行 `doctor` 时也会加载。只使用自己控制的绝对路径。取消设置
`OPENCLI_BACKEND_MODULE` 即可恢复默认行为。此选项与 `OPENCLI_CDP_ENDPOINT` 互斥。

```sh
export OPENCLI_BACKEND_MODULE=/absolute/path/to/provider.mjs
opencli doctor
opencli browser --session demo open https://example.org/
opencli browser --session demo close
```

模块默认导出一个类，在原型上实现异步方法 `connect(options)` 和 `close()`。
从 `@jackwener/opencli/browser/backend` 导入类型 `IBrowserFactory` 和 `IPage`。
实验期间建议固定 OpenCLI 版本。OpenCLI 不自动发现或安装模块。
`doctor` 仅检查模块能否加载和方法是否存在，不连接浏览器。

- 每条命令创建一个工厂实例。`connect` 按 `surface` 和 `session` 返回页面。
  遇到不支持的选项（如显式指定 Profile）时，应在打开页面前拒绝。
- 即使连接失败也会调用 `close()` 断开客户端。保留跨进程命名会话，在页面上提供
  `session` 名称，实现 `page.closeWindow()` 供显式关闭和临时 Adapter 清理使用。
  不要关闭无关的用户标签页。
- Adapter 仅支持临时会话，适用时可指定 `--site-session ephemeral`。
  标签页绑定、守护进程会话列表和 Chrome 原生命令依赖扩展，不支持时直接报错。
