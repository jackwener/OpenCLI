---
name: review
description: 以 maintainer 身份审阅 PR 和 Issue：先做越界与安全审查（保护本机真实登录态 Browser Bridge），再用第一性原理独立判断需求与方案，直接改进合理实现、规范 Co-authored-by 归属，并果断关闭不成立或低质重复请求。
---

# Review

只要求评审时，给出结论、依据和建议。处理单个或一批 PR / Issue 时，按本次授权修改、回推、评论、关闭和合入。

1. **先查越界与安全风险（Look for Harm First — 跑外部代码前必做）**
   - 外部 PR 代码在确认无害前，**严禁在连接了真实账号登录态（Browser Bridge / `~/.opencli`）的机器上直接运行**。
   - 先完整通读 diff，凡命中以下任一红线立即停审并交人工裁决（绝不自动运行或合入）：
     - 修改 `.github/`（workflows、permissions、secrets）、发版/安装脚本（`scripts/postinstall.js`、`scripts/fetch-adapters.js`、`scripts/verify-release.mjs`、`app/scripts/*`）或扩展 `manifest.json` 权限范围；
     - 新增未知外发域名、第三方代理/中转/返利链接、遥测上报，或把 Cookie / Token / 本地文件发往目标站点官方域之外；
     - 跨站点无 `domain`/`host_key` 约束扫描浏览器 Cookie 库、读取无关凭据/Keychain/Agent 配置；
     - 新增 npm/Cargo 依赖、`postinstall` 钩子、预编译二进制、混淆/编码载荷或运行时动态拼装执行远端字符串。

2. **第一性原理与系统性审视（治类不治例）**
   - 确认问题在当前 `main` 仍真实存在；区分「真需求」与「堆补丁方案」，对照 `AGENTS.md`、对应端 `<dir>/AGENTS.md` 与 `LESSONS.md` 检查是否漏修兄弟命令/兄弟端、是否违反 AX 契约（`silent-column-drop`、`return []` 吞错、单语种选择器、无界分页）。
   - 对过期、伪需求、破坏核心架构、短时间机器刷量或已被明确拒绝却无新论据重提的 PR / Issue，礼貌说明具体技术原因后直接关闭（需求成立但实现不可接受时保留 Issue 追踪）。

3. **Maintainer 推进、真实验证与贡献者归属**
   - 需求成立且方向合理但存在缺陷时，直接动手修完收口，不止步于留评论；补齐必要的离线回归单测（确认在旧代码上真 `FAIL`）并跑通 `npm run check` 与相关测试，诚实记录未实测项。
   - **规范归属（GitHub 只认 trailer）**：凡基于社区 PR 分支、Issue 补丁、真实抓包 Fixture 或具体根因分析构建的修复，commit 必须携带 `Co-authored-by: <login> <<id>+<login>@users.noreply.github.com>`（未知邮箱可通过 `gh api users/<login> --jq '"\(.id)+\(.login)@users.noreply.github.com"'` 获取），提交前用 `git log -1 --format='%(trailers:key=Co-authored-by)'` 核验；纯报告现象无代码/抓包/根因贡献的在正文中致谢 `(#<n>, @<login>)`。

4. **复审与收尾**
   - 优先在作者分支修正。无法回推时，另开 PR 保留原贡献，并在原 PR 说明去向。解决冲突后重新审查最终版本的方案与代码，确认无阻塞再合入，回复关联 Issue 并致谢。
   - 批量处理后通看整批改动，检查多个站点是否重复实现了同一能力。共性逻辑归到共享层，删除多余抽象，保留真实的站点差异。
