<!-- reviewed-through: 249b403e (2026-12-10 03:56 +0800) -->
# Lessons from Merged Work

记录返工、漏修兄弟端（`src/` · `extension/` · `app/` · `clis/`）、集成回退、薄弱验证或踩坑根治暴露的**共性缺陷模式**。改代码与提交前双层自查必对照本文，日常根治同类隐患时同次按契约沉淀（**勿改首行 `reviewed-through` 游标**，仅 `lessons` 批量复盘推进）；静态架构与模块边界记 `docs/developer/architecture.md`，不入本文。

- **条目契约**：`**可证伪规则**` → 根因与具体证据（已有提交 SHA 或同次修复涉及的文件/符号） → `Seen N× (YYYY-MM-DD, ...)`（按 `+0800` 独立自然日计数；命中已有规则则补证据并加日期；禁写日记式流水账）。
- **3× 晋升闭环（防膨胀 + 防假绿）**：满 **3 个自然日**（或写下后再次重犯）必须在同次提交晋升——**优先**把防崩溃、协议失配或契约断裂的规则下沉进确定性门禁（`npm run check` / `opencli convention-audit` / 离线单测，且补测必须先在旧代码上实测 `FAIL`；禁为文案措辞或文档格式手搓脆弱正则脚本；现有 baseline 只降不升）；无法静态拦截的提炼进根或目录 `AGENTS.md`，随后折叠进文末 `## 已晋升` 单行归档；活跃区保持 ≤ 200 行。

## 跨端契约、Daemon 与 Browser Bridge

**Daemon 进程接管与桌面端托管运行时必须按 SemVer 单向升级，严禁旧 CLI 杀掉新 Daemon 或在托管环境下弹全局 npm 升级提示。**
- 多版本并存时 CLI 曾无条件重启已运行的更新版 Daemon，改为在 `src/browser/daemon-version.ts` 与 `daemon-lifecycle.ts` 仅替换比当前 CLI 更旧的实例（`caaca36b`）；`app/` 打包内嵌运行时同样通过 SemVer 校验防降级重启，并在 `src/update-check.ts` 抑制托管态 npm 全局升级提示（`249b403e`）。
- Seen 2× (2026-11-06, 2026-12-10).

**页面注入与反检测脚本严禁包裹或替换 `window.eval` 等依赖直接调用词法作用域的 ECMAScript 内建原语。**
- 反检测模块包裹 `window.eval` 后，页面脚本的所有直接 `eval(code)` 按规范退化为全局作用域间接 `eval`，导致依赖局部 `exports`/`module` 绑定的 CJS/UMD 加载器抛 `ReferenceError` 白屏；移除 `eval` 补丁并用 `vm` 沙盒单测锁定局部绑定可见性（`1c161bf2`）。
- Seen 1× (2026-12-07).

**清单必须整批校验后才能覆盖已注册命令，补全与执行须使用同一份有效别名集合。**
- 清单尾行非法时，前面的注册曾污染已有别名，补全还会列出已被用户覆盖的名称。`6dcd1f25` 在 `src/registry.ts` 先归一化再注册，由 `src/engine.test.ts` 和 `tests/e2e/management.test.ts` 验证失败后原注册表不变及覆盖后的实际候选。
- Seen 1× (2026-12-16).

## 站点 Adapter、分页与诚实错误（AX）

**UI 自动化选择器严禁耦合单一界面语言文案（如英文 `aria-label` 或菜单字面量），必须优先用结构化语义选择器并配多语言兜底。**
- 非英文界面下 Twitter 删除菜单与发帖确认 Toast（`7fd45ecb`）、Claude 发送按钮与消息容器（`23e3dde3`）、ChatGPT 提交按钮（`848dba27`）均曾因硬编码单一语言文案失效；统一改为结构属性（`type="submit"`、`data-testid`、角色层级）优先 + 多语言回退。
- ChatGPT 会话重命名/归档的菜单与对话框曾以英文文案兜底被退回；`clis/chatgpt/conversation-management.js` 改用会话 ID 键控的侧栏行、`aria-keyshortcuts` 与 `data-inline-rename-input`，`conversation-management.test.js` 覆盖五种界面语言与纯文案菜单。
- Seen 2× (2026-12-07, 2026-12-22).

**业务写入必须由同一目标上的新证据确认，点击成功、旧提示和其他会话的新内容均不能证明本次写入成功。**
- 跳转后的历史消息与乐观更新曾导致误报。`96e10cf9`、`7366e200`、`56e962c7` 把会话、工作区或帖子身份和回执绑定，`clis/chatgpt/send.test.js`、`clis/doubao/ask.test.js`、`clis/twitter/tweet-state.test.js` 覆盖跨会话、旧节点、回滚与丢回执。
- ChatGPT 侧栏乐观改名与过期的归档列表曾让会话管理误报成功；`clis/chatgpt/conversation-management.js` 的 `confirm()` 只认同一 ID 的已保存记录（`no-store`、拒绝重定向、布尔 `is_archived`），`conversation-management.test.js` 覆盖乐观更新、重定向到同名会话与丢回执。
- Seen 2× (2026-12-16, 2026-12-22).

## 桌面端（`app/`）、跨平台路径与构建打包

**高频状态轮询与可执行文件探测严禁 spawn `which`/`where.exe` 子进程，Windows 软链/Junction 与归档解压须走跨平台无冲突原生原语。**
- 桌面端轮询高频拉起 `where.exe`/`which` 造成句柄抖动与关停竞态，改为 `app/src-tauri/src/path_lookup.rs` 进程内 `PATH`/`PATHEXT` 解析 + 全局 `SHUTTING_DOWN` 守卫，并用 `bsdtar`/`.NET ZipFile` 替代易冲突的 PowerShell 解压（`249b403e`）；用户运行时与外链 Adapter 目录（`~/.opencli`）在 Windows 下须显式兼容并安全替换陈旧 Junction / 目录符号链接（`025bd3fe`、`a54fa3b7`）。
- Seen 2× (2026-11-06, 2026-12-10).

## 已晋升（门禁 / AGENTS.md）

- **Adapter 输出行严禁静默丢弃 `columns` 未声明的顶层字段（`silent-column-drop`），基线只降不升** → `npm run check:silent-column-drop`（`scripts/check-silent-column-drop.mjs`，CI 门禁）+ `clis/AGENTS.md`。
- **Adapter 严禁 `return []` 静默吞错、`Math.min` 暗改 `limit` 或 `'unknown'`/`'N/A'` 伪造缺失值，基线只降不升** → `npm run check:typed-error-lint`（`scripts/check-typed-error-lint.mjs`，CI 门禁）+ `AGENTS.md` #4。
- **源码或 Adapter 元数据变更必须同步重编 `cli-manifest.json` 并保持零 diff 漂移** → `npm run build` + `npm run check`（`.github/workflows/ci.yml` manifest 门禁）。
- **新增内置站点 Adapter 必须同步补齐 `docs/adapters/browser/<site>.md` 并通过 VitePress 构建** → `bash scripts/check-doc-coverage.sh --strict` + `npm run docs:build`（`.github/workflows/doc-check.yml`）。
- **npm 发版必须经 GitHub Actions OIDC SLSA Provenance 校验，禁本地手推 `npm publish`** → `node --test scripts/verify-release.test.mjs`（`deca0fee`）+ `AGENTS.md` #5。
- **跨进程配置由同一来源解析，排队、建页、导航和每次输入共享剩余期限，迟到的完成回调不得恢复派发** → `src/browser/daemon-client.test.ts`、`extension/src/background.test.ts`、`src/execution.test.ts`（`566c55da`、`0dff94f8`、`456467d7`、`750a3a69`）。Seen 3× (2026-11-06, 2026-12-07, 2026-12-16).
- **借用页按标签和来源核对身份，点击前复核唯一目标与遮挡，缺失或部分输入回执须保留未决状态且不重放** → `src/browser/page.test.ts`、`extension/src/{background,locator}.test.ts`（`7e67174a`、`a7a6aa09`、`ebdaf75c`、`68a69e8d`、`750a3a69`）。Seen 3× (2026-10-17, 2026-12-10, 2026-12-16).
- **首次导航与释放须按租约隔离，每个已结束的临时页只清理一次，预导航失败也须核对所有权，未决时保留页面** → `src/execution.test.ts`、`extension/src/background.test.ts`（`cf3cb425`、`aeaff2b7`、`caae1b00`、`d8f7a54d`、`750a3a69`）。Seen 3× (2026-10-20, 2026-12-07, 2026-12-16).
- **站点共享读取器区分登录、受限、未水合、真实空结果与缺失统计，禁止将未知状态填作空列表或零** → `clis/instagram/{profile,search}.test.js`、`clis/reddit/listings.test.js`（`916705f3`、`36bbbd7f`、`3562bdf9`、`b9b8af7a`、`90273646`、`c5554d7f`）。Seen 3× (2026-10-26, 2026-11-06, 2026-12-16).
- **同源命令共用翻页与筛选，空页和重复游标须有界停止，丢行、未知分支或裁剪均不得标成耗尽** → `clis/twitter/thread.test.js`、`clis/xiaohongshu/search.test.js`（`cf10d43a`、`59e6f72f`、`ebdaf75c`、`01b34b60`、`c5321308`、`24391086`）。Seen 3× (2026-10-17, 2026-12-07, 2026-12-16).
