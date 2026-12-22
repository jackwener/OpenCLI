# app/ AGENTS.md

OpenCLIApp（Tauri v2 桌面伴侣与运行时托管器）硬红线；设计规范见 `app/README.md` 与 `app/docs/*`。

- **单一 UI 原语栈与入口契约** — 统一使用 React 19 + Tailwind CSS v4 + shadcn/ui（`base-nova`）+ `@base-ui/react` 及 OKLCH 语义令牌覆盖 `SettingsApp`、`WizardApp` 与托盘弹窗；严禁引入第二套组件库，且必须保留 Vite `SettingsApp`/`WizardApp` chunk 名与既有 `localStorage` 键兼容。
- **热路径零子进程与关停一致性** — 状态轮询与可执行文件探测一律走 `app/src-tauri/src/path_lookup.rs` 进程内 `PATH`/`PATHEXT` 解析，严禁在轮询路径 spawn `which`/`where.exe`；后台监督与退出流统一受全局 `SHUTTING_DOWN` 与有界退避守卫，窗口显示遵守 `frontend_ready` 握手 + 兜底定时器。
- **内嵌运行时与环境变量透传** — `npm run prepare:runtime-resources` 打包根仓运行时须校验目标平台 Node SHA-256、剔除测试与 `__fixtures__` 且防前端依赖泄漏；Daemon 监督严格遵循 SemVer 防降级重启，Quiet Browser Mode（`OPENCLI_WINDOW=background` / `OPENCLI_CLOSE_OWNED_TAB=1`）不得覆盖调用方显式传入的 `OPENCLI_*` 环境变量。
- **验证门禁** — 改动 `app/` 后在 `app/` 下跑 `npm run typecheck`、`npm run build:web` 与 `cargo test --manifest-path src-tauri/Cargo.toml --lib`。
