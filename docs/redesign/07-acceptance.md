# 07 · 验收清单

每条都是可测事实。`[u]` 表示现有 Playwright 脚本可断言或可扩展断言，`[m]` 表示人工按步骤操作但结论二值。

## 7.1 布局与页宽

- [ ] `[u]` 6 页 × 1440/1024/768/390 × 明暗 = 48 组合，`document.documentElement.scrollWidth <= innerWidth`，无横向溢出（表格自身 `overflow-x` 容器内部滚动不计）。
- [ ] `[u]` `verify-ui.mjs` 的 `overflow` 数组（`right > innerWidth + 2` 且非 `position: fixed` 的元素）为空。
- [ ] `[u]` 同时只有 1 个 `.page.active-page`。
- [ ] `[m]` 主内容宽度：1440 ≤ 1120；1024 ≤ 732；768 ≤ 736；390 ≤ 366（按侧栏 244 与留白实测）。
- [ ] `[u]` 所有 `padding` / `margin` / `gap` 计算值为 4 的倍数（允许 0 与 1px 分隔线）。
- [ ] `[m]` 1024 下任务页左列表折叠为下拉；767 下侧栏为抽屉且 `#navigation-toggle` 可见。
- [ ] `[m]` 390 下任务页主操作在底部 56px 操作条内，滚动到底时最后一个可点元素不被遮挡。

## 7.2 排版与断行

- [ ] `[u]` 正文计算字号 ≥ 14px，行高/字号 ≥ 1.5；表单控件 ≥ 13px。
- [ ] `[u]` 每页 `h1` 数量为 1，层级不跳级。
- [ ] `[m]` 长正文段落 `max-width` 落在 560–620px（约 42 汉字/行）。
- [ ] `[u]` 全站 `text-align: justify` 命中 0。
- [ ] `[m]` 含长 ID 的单元格（`t_7f3a…`、`worktrees/…`）单行省略 + `title`，无 2 字符孤行。
- [ ] `[m]` `1.2M tokens`、`92%`、`4 分 12 秒` 不被拆行（单位与数值同行）。
- [ ] `[m]` 中文与拉丁/数字混排时行首无悬空标点（抽 20 段确认，`line-break: strict`）。

## 7.3 颜色与对比度

- [ ] `[u]` `verify-ui.mjs` 的 `contrasts` 报告中 7 组均达标：`text-primary`/`text-secondary` ≥4.5、`text-muted` ≥4.5、`on-accent` ≥4.5、`success`/`warning`/`danger` 对其浅底 ≥4.5。当前实测（2026-12-07，顺序同报告键）：17.72 / 7.73 / 5.68 / 6.71 / 4.76 / 5.59 / 5.58。
- [ ] `[u]` 深色独立断言（`colorScheme: dark` 下重跑同一组），当前实测 16 / 6.93 / 6.31 / 4.65 / 9.47 / 9.41 / 6.05。
- [ ] `[u]` 浮层表面（`--surface-float`，96% 不透明）上的文字 ≥4.5:1：`verify-ui.mjs` 把浮层与 `--app-bg`/`--surface`/`--surface-raised`/`--surface-hover`/`--surface-inset`/`--nav-active` 逐档合成，配 `--text-primary`/`--text-secondary`/`--text-muted` 共 18 组；当前最低 5.38（深色，浮层压选中态上的弱化文字）。
- [ ] `[u]` 控件边框（输入框、复选框、未选中分段）对背景 ≥3:1。2026-12-07 直接由 `verify-ui.mjs` 断言：读 `--border-control`，半透明时按 `--surface` 与 `--app-bg` 实际合成，两套主题都要 ≥3。当前实测深色 3.34 / 3.14（36% 白叠加），浅色 3.31 / 3.31（`#848e9f`）。
- [ ] `[u]` 焦点环对相邻背景 ≥3:1（浅 6.35 / 深 7.18），`outline-offset: 3px` 使环不与边线重合。
- [ ] `[m]` 任一状态除颜色外还有文字；6 个胶囊在灰度下仍可区分。
- [ ] `[u]` `web/**/*.css` 十六进制色值仅出现在 `tokens.css` 与 `tokens.css` 明确列出的例外位置。

## 7.4 键盘与焦点

- [ ] `[u]` 页面第一个可聚焦元素是「跳到主内容」链接，激活后焦点落 `<main>`。
- [ ] `[m]` 仅键盘可完成：切一级入口 → 选中任务 → 切标签 → 开抽屉 → 关闭并回到触发元素。
- [ ] `[u]` 抽屉打开时 `document.activeElement` 在抽屉内；关闭后等于打开它的按钮。
- [ ] `[u]` 抽屉/对话框打开时主体 `inert`；连续 20 次 Tab 不逃出容器。
- [ ] `[u]` `Esc` 关闭抽屉/对话框/命令条且不触发提交。
- [ ] `[u]` 767 以下导航抽屉：关闭后 sidebar `inert`、打开时主体 `inert`、`Esc` 与遮罩关闭均恢复焦点（现有脚本已覆盖，阈值改 767 后仍需通过）。
- [ ] `[u]` `missingInputNames` 与 `missingButtonNames` 均为空（现有断言，扩展到新组件）。
- [ ] `[u]` 知识页 `resource-tabs` 方向键切换后 `aria-selected` 与焦点同时移动（现有断言，迁移到新知识页后仍需通过）。

## 7.5 目标尺寸与密度

- [ ] `[u]` 所有可点元素实测 ≥32×32。
- [ ] `[m]` 相邻可点目标间距 ≥8（抽侧栏、任务列表、表格行内操作）。
- [ ] `[u]` 表格行高 ≥40；任务卡高度不因标题 1/2 行跳动（`min-height: 72`）。
- [ ] `[m]` 390 下底部固定操作条不遮挡最后一个可点元素。

## 7.6 状态覆盖

- [ ] `[m]` 6 页 × 6 状态共 36 格逐格核对，画面与 05 描述一致。
- [ ] `[m]` 空态与失败态**文案不同**且不共用同一组件配置。
- [ ] `[u]` 列表容器 0 条时渲染空态、请求失败时渲染内联错误（不是空态）。
- [ ] `[m]` 局部失败时页面其余区块仍可操作（断网重连，抽总览与运行标签各一次）。
- [ ] `[m]` 未配置的 4 处引导（员工、worktree、知识库目录、供应商密钥）都能到达可完成配置的界面。
- [ ] `[u]` 待办条三类计数全 0 时 `hidden`，任一 >0 时可见；计数与未解决交互数一致。

## 7.7 组件契约

- [ ] `[u]` 胶囊结构统一（`.apix-pill > .apix-pill__dot[aria-hidden] + 文本`）。
- [ ] `[m]` 危险确认对话框：标题为疑问句、正文列 ≥2 条后果、默认焦点在"取消"、主按钮为具体动词。
- [ ] `[m]` 停止运行 / 删除项目 / 覆盖 worktree 三处均有二次确认；覆盖 worktree 需输入名称校验。
- [ ] `[u]` 事件流：100 条事件的 Run 折叠后可见行 ≤15；`runtime.error` 折叠态可见；展开前后事件总数守恒。
- [ ] `[u]` 动态 HTML 全经 `html` 标签模板；`npm run check` 无 `innerHTML` 插值告警；未知 `kind` 走兜底模板不报错。
- [ ] `[u]` 用量条 `role="progressbar"` 带 `aria-valuenow` / `aria-valuemax` / `aria-label`，与实际数值一致。
- [ ] `[u]` 表单重复提交只产生 1 次请求（现有 `formBusy` 断言，迁移后仍需通过）。

## 7.8 工程约束

- [ ] `[u]` `package.json` 未新增运行时依赖（对比改动前后）。
- [ ] `[u]` 无外部字体与 CDN 请求：`index.html` 加载的模块全部为 `./dist/web/*.js` 或 `./agent-os.js`。
- [ ] `[u]` 图标全部来自现有内联 SVG `symbol`（`<use href="#icon-*">`）；`<img src="*.svg">` 与图标字体引用为 0。
- [ ] `[u]` `npm run build && npm run check && npm run test:ui:browser` 在最终提交全绿。
- [ ] `[u]` `npm run check` 内的 `check-stale-dist` 通过（无 dist 孤儿产物）。
- [ ] `[u]` 根目录无新增散落文件；文档在 `docs/redesign/`，样式在 `web/styles/`。
- [ ] `[u]` 6 个 `<main id="page-*">` 与侧栏 6 个链接一一对应；全仓检索 `page-coordinator|page-director|page-workspace|page-memory|page-resources|page-assistant` 命中 0。
- [ ] `[u]` `docs/INDEX.md` 已更新受影响行；本批审查记录存在于 `协作/审查/`。

## 7.9 交付判定

- [ ] `[m]` 02 的三条流程按步骤走通，每步"下一步点哪里"都真实存在且可点。
- [ ] `[m]` 深链 `#/tasks/{id}/run` 冷启动直达运行标签；非法 hash 回落默认视图且控制台无报错。
- [ ] `[m]` 完整走查后 `pageerror` 数为 0，无未捕获 Promise 拒绝。
