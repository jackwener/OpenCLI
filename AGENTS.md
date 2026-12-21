# AGENTS.md

Engineering principles for **OpenCLI** (`@jackwener/opencli`).

1. **系统性解决，拒绝补丁** — 把单点问题当同类隐患在全链路（CLI 运行时 `src/`、Browser Bridge `extension/`、桌面端 `app/`、Pipeline 与 `clis/`）根治，能在底层原语、协议或 `convention-audit` 收口的绝不在单个站点 Adapter 里绕路打补丁；改任一共享协议、配置或超时必同批核对兄弟端与架构文档（`docs/developer/architecture.md`）；同时守住范围，不擅自扩成无关模块大改造。
2. **独立思考，第一性原理** — 不盲从用户假设、外部项目套路或既有 `clis/*` 的复制粘贴惯性；底层约束量级变化时从第一性原理重推方案；能从代码、测试或运行态查证的先查证再发问或断言。
3. **乐观设计，锚定当下前沿与产品克制** — 锚定当前时间线（2026+），禁凭过时先验判断，遇不确定先查最新 Web/浏览器/CLI 实践；从人类 CLI 直觉与 Agent UX 出发（渐进披露、零配置开箱即用、主目标用 positional 参数而配置项用 `--flag`、只学机制与小而可组合的原语 + Skill），保持架构克制并守护对外契约稳定（`package.json#exports`、JSON 输出包络、Daemon ↔ Extension 握手兼容），拒绝伪需求、死代码分叉与无谓开销。
4. **坚持 AI-Native，做好 AX 与 grill-me 规范** — 面向 Agent 提供精确契约、稳定 `snake_case` 结构化列输出与诚实可行动错误（统一走 `CliError` 子类并带机器可读 `code`、修复 `hint` 与 `sysexits.h` 退出码；严禁 `silent-column-drop` 丢列、`return []` 静默吞错、`Math.min` 暗改参数或 `'unknown'`/`'N/A'` 伪造缺失值，门禁基线 `scripts/*-baseline.json` 只降不升）；列表与详情命令保持 ID 可串联，命令显式声明 `access: 'read' | 'write'`；`skills/*`、Prompt 与规范文档保持 grill-me 式极简高密度（只立原则、契约与硬边界，不写冗长操作手册与手搓规则词表）。
5. **开工对齐、双层自查、社区 PR 防线、严禁擅自发版** — 多会话/多分支并行时先确认基准分支状态、只暂存本次改动，worktree 收尾及时清理不留孤儿 stash；非琐碎改动提交前默认对照 `LESSONS.md` 做方案 + 代码双层对抗性自查并修完，根治返工、漏端或可复发共性缺陷时同次按契约沉淀进 `LESSONS.md`（不记一次性小错与静态事实，不动首行 `reviewed-through` 游标）；审阅外部 PR 必先静态排查越界与凭据风险（见 `skills/review/SKILL.md`，未审清前严禁在挂载真实登录态 Browser Bridge 的环境运行外部代码，采纳社区补丁/Fixture/根因必带 `Co-authored-by` trailer）；按当前分支/PR 授权范围提交或推送，未经明确指令绝不执行 `npm publish`、打 release tag 或发布浏览器扩展/桌面安装包。
6. **大胆一次做完，克制写测试，拒绝过度验证** — 端到端一次闭环交付，不拆无意义 Phase、不做半截止血方案；能用本地 CLI 原语代办验证的直接做（Cookie/密钥仅走本地环境或管道，绝不入库或入上下文）；只测高风险核心不变量（核心运行时、协议、Pipeline、数据归一化与回归边界），修 Bug 补测须在旧代码上实测 `FAIL`（防假绿），离线单测严禁触网或读写宿主机真实 `~/.opencli`（用临时 `OPENCLI_CONFIG_DIR` 隔离），禁堆复写实现的脆弱 Mock 镜像测试；日常跑 `npm run check`、针对性单测、`npm test` 或 `opencli validate`，不默认全量跑依赖外部登录态的重型浏览器 E2E，未实测项如实说明（真实账号外发写操作、删数据、花钱或发版除外，须先确认）。
7. **先答后干，结论优先** — 直接提问或质疑时先简明回复再跑长任务；汇报保持审核人视角，结论、验证状态与待决策项优先，不堆细节。

架构地图与标准词汇表见 `docs/developer/architecture.md`；分端红线见 `src/AGENTS.md`、`extension/AGENTS.md`、`app/AGENTS.md`、`clis/AGENTS.md`；经验教训闭环见 `LESSONS.md`（改码前必读，批量复盘见 `skills/lessons/SKILL.md`）；开发规范见 `CONTRIBUTING.md`；静态契约门禁见 `docs/conventions/convention-audit.md`（`npm run check`）；测试分层见 `TESTING.md`；社区 PR 审查见 `skills/review/SKILL.md`；站点逆向与自愈工作流见 `docs/developer/ai-workflow.md` 及 `skills/opencli-*`。
