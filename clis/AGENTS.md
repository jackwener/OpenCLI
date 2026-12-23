# clis/ AGENTS.md

内置站点 Adapter 硬红线；契约与静态门禁见 `CONTRIBUTING.md`、`docs/conventions/convention-audit.md` 与 `docs/conventions/listing-detail-id-pairing.md`。

- **声明式优先与同源复用** — 纯数据拉取优先用声明式 `pipeline`（`fetch` / `map` / `limit`），需精细鉴权/风控分流或页面交互时用 `func(page, kwargs)`；同站点多命令的登录墙/风控检测与双品牌同源站点（如 `xiaohongshu` / `rednote`）必须抽共享模块复用，严禁复制粘贴分叉。
- **AX 列契约与参数规范** — 每条命令显式声明 `access: 'read' | 'write'`；主目标用 `positional: true`，配置项（`limit`/`sort`/过滤）用具名 `--flag`；`columns` 一律 `snake_case` 且完整覆盖返回对象全部顶层键（零 `silent-column-drop`）；列表与详情命令保持 ID 可直接串联，写命令在站点支持时提供对应撤销/删除命令。
- **诚实强类型错误（禁静默假数据）** — 未登录跳转、滑块/风控拦截、限流或水合前空节点必须抛 `AuthRequiredError` 等 `CliError` 子类并给可行动 `hint`（如 `opencli <site> login`），严禁 `return []` 冒充零结果、映射为 `0`、`Math.min` 暗改用户 `limit` 或填 `'unknown'`/`'N/A'` 占位。
- **语言无关选择器、有界分页与产物同步** — DOM 定位优先用结构属性（`type="submit"`、`data-testid`、角色层级）+ 多语言兜底，禁硬编码单语种文案；游标/滚动分页必设「空页终止 + 重复游标防环」双守卫，隐藏窗口条数不足须诚实报错/提示；新增或改元数据必补 `docs/adapters/browser/<site>.md` 并跑 `npm run build` 更新 `cli-manifest.json`。
