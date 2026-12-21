# src/ AGENTS.md

OpenCLI 核心运行时、注册表、Daemon、Pipeline 与对外包导出硬红线；全局架构与标准词汇表见 `docs/developer/architecture.md`。

- **单点配置与协议同源** — 环回地址、配置目录（`OPENCLI_CONFIG_DIR`）与超时（`OPENCLI_BROWSER_COMMAND_TIMEOUT`）统一由 `src/constants.ts`、`src/config-paths.ts`、`src/browser/config.ts` 单点导出并贯穿传输层截止时间，禁在子模块硬编码散落默认值；协议变更必须同步核对 `extension/src/protocol.ts` 与 `app/`。
- **Daemon 生命周期与对外契约稳定** — Daemon 替换必须经 `src/browser/daemon-version.ts` 按 SemVer 单向升级（禁旧 CLI 杀新 Daemon）；桌面端托管态在 `src/update-check.ts` 抑制全局 npm 升级提示；`package.json#exports` 公开子路径与 CLI JSON 包络（`{ ok, data | error }`）保持兼容并由 `src/package-exports.test.ts` 锁定，日志一律写 `stderr`。
- **强类型错误与参数边界** — 失败统一抛 `src/errors.ts` 中的 `CliError` 子类（带稳定 `code`、可行动 `hint` 与 `sysexits.h` 退出码），严禁静默吞错或暗改入参；注册表或命令元数据改动后必跑 `npm run build` 刷新 `cli-manifest.json`。
- **离线单测隔离与防假绿** — `src/**/*.test.ts` 严禁访问真实外网或触碰宿主机 `~/.opencli`（必须用临时目录 + `OPENCLI_CONFIG_DIR` 隔离，测试创建的子进程/Server 在退出前排空关闭）；修回归补测须确认在旧代码上真实 `FAIL`。
