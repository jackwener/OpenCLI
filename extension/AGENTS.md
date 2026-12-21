# extension/ AGENTS.md

Chrome / Chromium MV3 Browser Bridge 扩展硬红线；协议对端见 `src/daemon.ts`、`src/browser/` 与 `docs/guide/codex-browser-lessons.md`。

- **绑定标签页身份 Fail-Closed** — 数字 `tabId` 在浏览器重启或关页后会复用，借用标签页（`bind`）必须持久化并校验 `{ tabId, origin }`（跨域漂移立即拒收并报 `bind_identity_mismatch`），严禁静默退化到相邻同域标签页。
- **扩展侧原子定位交互与可见性诚实边界** — 选择器等待（唯一可见匹配）与鼠标/键盘派发统一在扩展侧同一 `chrome.debugger` 会话内原子完成（`extension/src/locator.ts`），消除 CLI 往返水合竞态；后台/隐藏窗口无法可靠重放原生输入时必须直接拒绝，禁假装成功。
- **幂等租约与容器清洁** — 单租约首次导航仅触发一次；`releaseLease` 与扩展重启恢复必须在 `extension/src/idle-container.ts` / `background.ts` 解组占位标签并回收空闲自动化窗口；页面注入脚本严禁包裹 `window.eval` 破坏直接调用词法作用域。
- **最小权限与构建同步** — 严守 `extension/manifest.json` 最小权限声明（理由与 `extension/README.md` 同步）；修改 `extension/src/*` 后必同步构建校验 `extension/dist/` 并跑 `npx vitest run --project extension`。
