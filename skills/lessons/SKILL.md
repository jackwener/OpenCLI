---
name: lessons
description: 增量复盘 main 分支新合入提交，提取返工、漏修兄弟端与薄弱验证暴露的共性缺陷写入 LESSONS.md，累加 Seen 自然日计数，并将满 3 次的规则晋升为确定性门禁（npm run check / vitest）或 AGENTS.md。
---

# Merged-Work Lessons Loop (`LESSONS.md`)

把合并后的返工与回退转化为确定性防线，同时严控文档体积不膨胀。

1. **读取游标与提交区间**
   - 拉取最新 `origin/main`，读取 `LESSONS.md` 首行 `<!-- reviewed-through: <sha> (...) -->`。
   - 查看 `TZ=Asia/Shanghai git log <sha>..origin/main`，聚焦：同日/次日二次修复、revert、漏修兄弟端（`src/` · `extension/` · `app/` · `clis/`）、多分支合入丢文件（`git show --stat`）以及因离线/契约验证单薄逃逸的回归。

2. **归类与去重（治类不治例）**
   - 跳过一次性拼写小错、常规新功能开发与静态架构事实（架构与词汇表入 `docs/developer/architecture.md`）。
   - 对照 `LESSONS.md` 活跃区、`## 已晋升` 以及根/子目录 `AGENTS.md`：
     - **命中已有活跃规则**：追加新 `<cause/fix sha>` 与涉及文件/符号证据，将该提交的 `+0800` 自然日（`YYYY-MM-DD`）并入 `Seen N× (...)`（`N` 为去重后的独立自然日数）。
     - **已晋升规则再次失守**：直接加固对应的自动化检查或单测，确保在改动实际触发的路径上拦截该逃逸形态。
     - **新共性缺陷类**：新增 `**可证伪祈使句规则**` → 精炼根因 + 提交 SHA 与符号证据 → `Seen 1× (YYYY-MM-DD)`。

3. **3× 晋升闭环（防膨胀硬边界）**
   - 凡达到 **3 个独立自然日**（`Seen 3×`）——或刚写下即再次重犯——**必须在同次提交完成晋升**：
     1. **首选**：下沉进快速离线确定性门禁（`npm run check`、`src/convention-audit*`、`scripts/check-*.mjs` 或离线 `vitest` 单测）；必须确认旧错误形态会触发真实 `FAIL` 且当前 `HEAD` 通过（严禁手搓针对文案措辞或排版的脆弱正则脚本）。
     2. **退路**（仅当静态/单测确实无法覆盖时）：提炼为一句话写入根 `AGENTS.md` 或对应目录 `<dir>/AGENTS.md`。
   - 晋升后将原条目折叠为 `## 已晋升（门禁 / AGENTS.md）` 下的一行归档并注明落点；保持活跃区 ≤ 200 行。

4. **推进水位线**
   - 将 `LESSONS.md` 首行更新为刚刚复盘完毕的 `origin/main` 提交：`<!-- reviewed-through: <short-sha> (<YYYY-MM-DD HH:MM +0800>) -->`（锚定已合入的基准 SHA，避免本轮 lessons 提交 rebase 后游标失效）。
