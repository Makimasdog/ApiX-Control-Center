# 09 · 前端交互、动效与 B4 过程分组改动记录

日期：2026-12-07
分支：`ux/frontend-refresh`
范围：只改前端表现与交互，后端接口、schema、预算、权限、模型调用不变。

## 1. 目标与边界

把已有页面收进一套交互语言：同一套动效时长与出场规则、同一套弹窗焦点行为、同一套空态/加载/错误结构、同一套标题栏与控件尺寸。没有重写页面，没有做 B5 信息架构合并，也没有做 B6 命令条。

- `web/styles/tokens.css` 仍是唯一十六进制色值来源；新增 `web/styles/components.css` 只引用变量。
- 保留既有 DOM id、`data-*` 钩子与深链；标题栏按钮只增加图标和 `.action-label` 节点，不改 id。
- 无新增运行时依赖、外部字体或 CDN；图标继续用内联 SVG symbol。
- 动态文本继续走 `html``` 转义或 `textContent`。

## 2. 共享交互基元（`web/ui.ts`）

| 基元 | 行为 |
| --- | --- |
| `closeDialog(dialog)` | 关闭前先加 `is-closing` 播 130ms 出场动画（`--motion-expand` 200ms × 0.65）；`prefers-reduced-motion: reduce` 下直接关闭；240ms 兜底。 |
| `installDialogMotion(dialog)` | Esc 走同一套出场动画；补一圈 Tab 环绕，焦点在最后一个可聚焦元素后回到第一个；对同一 dialog 幂等。模块加载时自动安装到页面已有 `<dialog>`。 |
| `confirmAction(request)` | 复用 `#confirm-dialog` 做破坏性操作二次确认，默认焦点在“取消”；Esc 关闭也走 `closeDialog`，结果由 close 事件收尾。 |
| `toast(message)` | 复用/创建 `#toast`，`role=status`、`aria-live=polite`；不抢焦点。 |
| `skeletonList(rows,label)` | 带 `role=status` 与可访问名称的骨架列表，替代“正在读取…”纯文本。 |
| `emptyState` / `errorState` / `retryButton` | 成对的空态与错误态；错误态 `role=alert`，操作按钮放在状态框内部。 |
| `usageBar(options)` | 共享用量条：`role=progressbar`、`aria-label`、`aria-valuemin/max/now/valuetext`；未知值显示“未知”，不冒充 0；`data-level` 区分正常/接近/超出。 |

样式在 `web/styles/components.css`：

- 出场 `apix-dialog-out`、背景 `apix-backdrop-out`、列表入场 `apix-list-in`、骨架 `apix-skeleton-sweep`。
- `prefers-reduced-motion: reduce` 下弹窗、页面、新消息、列表入场统一改成 `apix-fade-in`（只变透明度）；思考光标和点阵改成透明度呼吸；骨架与工作光晕停止动画。
- 加载骨架、空态/错误态、用量条、B4 过程组、窄屏标题栏与移动端导航都在这一层。

## 3. 页面与面板落地

### 助手标题栏

- 六个动作按钮补内联 SVG 图标与 `.action-label`，`aria-label`/`title` 与可见文字一致。
- `renderBotHeader` 改为更新 `.action-label` 与 `aria-label`，不再覆盖按钮的全部内容。
- ≤900px 隐藏文字标签、按钮至少 44×44；≤760px 标题栏折成两行（上下文一行、动作一行），按钮不互相遮挡。
- 窄屏抽屉/详情/文件面板从 94px 开始，避让两行标题栏。
- 旧版 650px 以下隐藏的 `.sidebar-bottom` 在抽屉导航里恢复，二级页面入口在手机宽度可达。
- 抽屉打开时侧栏保留 `transform: translateZ(0)`。Chromium 133 在 transform 从 `translateX(-100%)` 回到 `none` 后，偶发把抽屉里 `position: fixed` 的“更多”气泡面板排除在绘制与命中之外：面板有正常尺寸，`elementFromPoint` 却返回侧栏本身，点击会超时。保留非 `none` 的 transform 让面板有稳定包含块；`verify-ui` 的移动端路由检查在修复前用三路并发可稳定复现，修复后 120 轮抽屉/气泡开关与三路并发 72 组合审计均通过。

### Bot 面板

- `web/bot-items.ts`、`web/bot-ops.ts`、`web/assistant.ts` 的 Bot 弹窗统一接入 `installDialogMotion`、`closeDialog`。
- 工作项：读取时骨架；失败显示错误态和“重新读取”，失败原因保留；无 Bot、无工作项、当前页签为空分别给不同文案；创建、评论、回答、开 worker、状态流转都设置 `aria-busy` 并显示轻提示。
- 消息与自动化：收件箱/等待回复/自动化三个列表各自有骨架、空态、错误态与重试；发送、回复、创建自动化、暂停/恢复有提交中状态与轻提示。
- 删除自动化从 `window.confirm` 改为站内 `confirmAction`，默认焦点取消，确认按钮用危险样式；`verify-bot-ops.mjs` 的删除流程同步改为点 `#confirm-accept`。

### 用量条

- 助手上下文占用：原 `<progress>` 换成 `usageBar`。
- 调度设置的项目预算：原 `settings-budget-progress` 换成 `usageBar`，保留原可访问名称。
- 任务 Token 用量：新增“任务用量观测覆盖”条，`calls - incomplete` 为已观测请求数。

## 4. B4 过程分组

`web/agent-run-model.ts` 新增纯函数 `groupRunEvents(runId, events)`，`web/run-group-view.ts` 负责渲染；旧的 `foldAgentRun` 保留给已有调用和单元测试。

- 先按事件 id 去重，再按 id 升序分组。
- `tool.started` / `tool.finished` 按 `turnId + toolCallId` 配成一组；连续 `output.delta` 合并正文并统计字符数；`turn.*`、`runtime.bound/closed`、`interaction.opened/resolved` 各自配对。
- `message.delivery` 每条独立且常驻可见；`runtime.error` 每条独立、`error=true`、渲染为 `<article>`，不进 `<details>`。
- `usage.updated` 只计入用量条，不生成过程组。
- 未识别 kind 走独立兜底组，不抛错、不吞事件。
- 守恒条件：`sum(group.count) + usageCount === total`（去重后的源事件数）。渲染层把每组的条数写在 `data-event-count`，事件 id 写在 `data-event-ids`。
- `web/agent-run-view.ts` 与 `web/task-events.ts` 都改为分组渲染；任务详情先过滤再分组，显示条数与分组条数分别给出。运行中的工具组和异常组默认展开；用户手动展开的组在轮询刷新后保持。

## 5. 验收

已执行并通过：

```bash
npm run build
npm run check
APIX_PLAYWRIGHT_MODULE=E:/Projects/wyy/ApiX-Control-Center/.tmp/apix-full-playwright.mjs npm run test:ui:browser
```

`test:ui:browser` 现在依次运行：

- `verify-ui.mjs`：9 个路由（新增 knowledge）× 4 个宽度 × 明暗 = 72 个组合；检查横向溢出、标题、导航关闭、控件可访问名称、对比度；新增弹窗焦点陷阱、Tab 不逃逸、Esc 关闭后焦点回到触发按钮。对比度探针改为让浏览器解析 `var()` 后再算，避免读到未解析文本。打开协调页会触发既有的“保存配置后自动验证连接”，脚本只允许这一种 `connection_test` 调用。移动端导航改为按状态等待（抽屉开启、气泡面板开启、目标有真实尺寸）再点击，不再依赖固定时序；修复后另以三路并发重复执行 72 组合审计验证稳定性。
- `verify-bot-items.mjs`：工作项状态页签、提问回答、评论、移动端布局。
- `verify-bot-ops.mjs`：收件回复、跨 Bot 发送、自动化创建/暂停/删除、站内二次确认。
- `verify-bot-ui.mjs`（新增）：Bot 新建与切换、弹窗焦点陷阱与 Esc 焦点归还、出场动画标记、工作项骨架/模拟失败/重试、删除二次确认可取消、用量条 progressbar 语义、B4 分组守恒与异常常驻（纯函数与 DOM 两层）、390px 标题栏不重叠与不横向溢出、reduced-motion 下弹窗只做透明度动画。

## 6. 已知限制与未验证

- `verify-task-flow.mjs` 未纳入本轮门禁：在当前基线中，它在 390px 读发送键尺寸时可能读到 200ms 尺寸过渡的中间帧，之后又依赖移动端弹出菜单里的设置入口；这两处是脚本原有的时序/布局假设，与本轮改动无关，本轮未修改该脚本。桌面 1440px 与 320px 的组合此前也依赖同一脚本，结论不完整。
- 真实模型、真实 Agent 运行、真实 worker 全链路未在本轮重跑；B4 只用夹具事件验证。
- Electron 桌面壳、高 DPI、屏幕阅读器、真实移动设备未验收。
- 截图只做了自动化断言，最终视觉判断仍需 owner 人工过目。
- 浅色与深色对比度由令牌计算并通过 4.5:1；图形边界与大字未单独列阈值。

## 7. 回滚

按主题拆分提交：交互基元与样式、Bot 面板、B4 分组、全站视觉、验收脚本。回滚单个主题不会影响后端；`components.css` 可从 `index.html` 与静态白名单同时移除，页面回到原生 dialog 与旧状态文案。

## 8. 视觉层级与版式节奏（2026-12-07 第二轮）

在交互基元之上补一层纯视觉调整：深色表面层级、页头/区块/卡片的三级节奏、标题字号阶梯，以及 390px 英雄态压字缺陷。不碰逻辑、不动 DOM id、不加依赖。

### 8.1 深色表面层级

参照 T3 Code 与 Orca 的实际取值：深色描边是白色低透明度叠加，浮层是 96% 不透明的卡面。ApiX 原来是实色灰描边 + 全不透明浮层，所以边界与层次都读不出来。

| 角色 | 改前 | 改后 | 依据 |
| --- | --- | --- | --- |
| `--theme-border`（深色） | `--p-neutral-5` 实色灰 | `--p-white-8` = `rgba(255,255,255,.08)` | T3 Code `#ffffff14`、Orca `#ffffff12`，两档合成 8% |
| `--theme-border-control`（深色） | `--p-ink-3` = `#242428` | `--p-white-36` = `rgba(255,255,255,.36)` | Orca 的 15% 只有 1.54:1，不能当控件描边；36% 是六档底色都过 3:1 的最低档 |
| `--theme-border-control`（浅色） | `--p-neutral-6` = `#d8d8d2` | `--p-slate-control` = `#848e9f` | B1 登记值；`#d8d8d2` 对白只有 1.43:1，等于撤回了 B1 |
| `--theme-surface-float`（深色） | 无，浮层用 `--surface-raised` 实色 | `--p-float-96` = `rgba(22,22,24,.96)` | Orca 对话框 `#171717f5` |
| `--theme-border`/`--theme-surface`（浅色） | 不变 | 不变 | 浅底上白叠加不可见，继续用实色 neutral |

**控件描边（第二轮复核修正）。** 第一版把 `--theme-border-control` 深色也改成 15% 白，实测对卡面只有 1.54:1、对画布 1.71:1，跌破 `07-acceptance.md` 7.3 的 ≥3:1 可断言项；浅色 `#d8d8d2` 对白 1.43:1，同样跌破。现在深色用 36% 白，合成值在六档底色上分别是画布 3.14、卡面 3.34、抬升 3.34、悬浮 3.31、内嵌 3.25、选中 3.27；浅色用 B1 已登记的 `#848e9f`，对白 3.31、对侧栏 3.08。注意 35% 在 8 位合成后画布上是 2.998，四舍五入看似 3.00 但不稳，所以取 36%。`--p-white-15` 只有控件描边一个消费者，直接改名为 `--p-white-36`，不留死值。

叠加的意义是边界跟着底走：同一条 8% 白线叠在画布上比叠在卡面上暗一档，卡片边界自然浮出来，不需要为每一层单独调灰。

半透明只给浮层（对话框、气泡面板、抽屉），卡片仍是实色 `--theme-surface`。原因是常规对比度探针按单层颜色计算；卡片一旦半透明，正文就得按它下面的每一层底色分别算，结论会随滚动位置变。

**浮层的处理方式：纳入探针，不定死。** 浮层 96% 不透明，压在画布上合成约 `#151517`、压在卡面上约 `#161618`、压在抬升/悬浮/内嵌/选中上又各不同。如果把它"定死为对画布的固定合成值"，就忽略了它实际可以盖在卡片、悬浮态、选中态之上，等于挑了一个最有利的底色。现在 `verify-ui.mjs` 把 `--surface-float` 与六档底色（`--app-bg`、`--surface`、`--surface-raised`、`--surface-hover`、`--surface-inset`、`--nav-active`）逐档合成，再配 `--text-primary`/`--text-secondary`/`--text-muted` 算 18 组比值，全部 ≥4.5:1 才算过。最差一档是浮层压选中态 `#242428`：主文字 15.18、次文字 6.58、弱化文字 5.38。这条断言与控件描边断言一起进 `test:ui:browser`，两套主题都跑。

落点 5 个文件：`tokens.css`（第 1 层新增三个 rgba 值，第 2 层改引用）、`design-system.css`（`dialog`/`.assistant-dialog`/`.editor-dialog`/`.sidebar-popover-panel`）、`assistant.css`、`desktop.css`（供应商抽屉）、`agent-workbench.css`（运行详情对话框）。提交 `8618bf7 style(web): 半透明描边与浮层表面`。

### 8.2 版式节奏

改前各页的页头到首块间距在 24/25/28px 之间漂移，卡片标题与正文直接贴住，同一层级的区块在不同页用不同的 gap。现在统一成一张表：

| 关系 | 值 | 令牌 |
| --- | --- | --- |
| 页头 → 首个区块 | 32 | `--s-6` |
| 区块 → 区块 | 24 | `--s-5` |
| 区块内卡片之间 | 16 | `--s-4` |
| 卡片内边距 | 12 | `--s-3` |
| 卡片标题 → 说明 | 8 | `--s-1` |
| 说明 → 内容 | 12 | `--s-3` |
| 标签 → 控件 | 4 | `--s-1` |

实测（1440px，隔离夹具）：总览页头 → 内容 32、指标卡 → 双列区 16、双列区 → 任务流转 24、区块标题 → 说明 8；设置、运行记录、能力中心页头 → 首块均为 32；能力中心标签栏 → 内容 16（原来标签栏无下边距、内容自带 25px 上内边距，两边各给一半）。

`.page-intro` 与 `.overview-header` 合并为同一条规则，并把标题组包进 `.page-intro-copy`（`index.html` 五处、`knowledge.ts`、`employee.ts` 各一处），这样右侧操作在窄屏换行时不会挤压标题组。`.page > :first-child + .section-block { margin-top: 0 }` 取代原来只针对设置页的选择器，所有页的首块都不再叠加上边距。

### 8.3 标题阶梯

`design-system.css` 第 4 节新增全局规则：

```css
h1 { font-size: var(--fs-h1); line-height: var(--lh-h1); }   /* 19/26 */
h2 { font-size: var(--fs-h2); line-height: var(--lh-h2); }   /* 15/22 */
h3 { font-size: var(--fs-h3); line-height: var(--lh-h3); }   /* 14/20 */
h1, h2, h3 { font-weight: 600; }
```

各页遗留的 15–30px 硬编码标题随之删除：总览、设置、运行记录、知识库、项目、能力中心、协作进度、与 ApiX 沟通、工作流图、运行详情、对话框标题。探测结果（1440 与 390 两档，九个路由全部可见 h1/h2/h3）没有落在阶梯外的字号：

```
1440 overview: H1 19px/600, H2 15px/600 ×3, H3 14px/600 ×5
1440 settings: H1 19px/600, H2 15px/600
1440 missions: H1 19px/600, H2 15px/600 ×3, H3 14px/600
390  overview: 同 1440
```

助手英雄态是唯一例外：欢迎语 h1 用 `--fs-display`（24px），窄屏降到 `--fs-h1`（19px）。这是英雄态标题，不是页标题。

### 8.4 390px 英雄态压字

main 分支就有的缺陷：「协作工作台 · 尚未委派 Agent 任务」这一条在英雄态下 `position: absolute; inset: 44px 0 auto 0`，正好落在居中的「今天想完成什么？」上。窄屏标题栏折成两行后偏移更不够。

改法是让这条回到文档流，只保留视觉降权（`opacity: .65`，展开时恢复 1），不再用绝对定位抢位置。窄屏另外把 `.assistant-main:has(.assistant-welcome)` 的 `padding-top` 归零、标题栏改 `position: static`，欢迎区在剩余高度里居中。

对比图 `协作/截图/2026-12/20261207-视觉对比-深色-390-助手-改前.png` 与 `...-改后.png`：改前「协作工作台」与标题叠在一起，改后两者分行。

### 8.5 before/after 截图

截图脚本是 `scripts/verification/visual-capture.mjs`（已提交，登记在 `scripts/README.md`），隔离夹具（`ApiX 界面验收项目`），不读个人数据。用法 `node scripts/verification/visual-capture.mjs before|after`，明暗 × 1440/390 × 五个路由，各 20 张。

截图按仓库约定放 `协作/截图/YYYY-MM/`（见 `docs/目录结构.md`：「新增审查和截图分别放协作的月度审查与截图子目录，不复制到源码旁」），不在 `docs/` 下另起目录。文件名 `YYYYMMDD-视觉对比-<主题>-<宽度>-<路由>-改前/改后.png`，与 `协作/截图/2026-10/` 已有的 `20261017-事件面板.png` 风格一致。

| 文件组 | 说明 |
| --- | --- |
| [`协作/截图/2026-12/20261207-视觉对比-*-改前.png`](../../协作/截图/2026-12/) | 改前（`7f9e61f` 深色表面层级提交之前） |
| [`协作/截图/2026-12/20261207-视觉对比-*-改后.png`](../../协作/截图/2026-12/) | 改后（本轮控件描边修正之后） |

主题取 `浅色`/`深色`，宽度取 `1440`/`390`，路由取 `助手`、`总览`、`设置`、`运行记录`、`知识库`。共 40 张（20 组 × 改前/改后）。

肉眼可见的差异：

- **总览（1440）**：改前卡片与画布之间只有一层极淡的实色描边，指标卡、双列区、任务流转三块挤在 18px 的间隔里；改后卡片边界清楚，三块间距拉开到 16/24，页头与内容之间留出 32。
- **设置（1440）**：改前标题 24px 配 13px 说明且中间只有 6px，供应商中心卡片离标签栏 25px；改后标题 19px、说明与标题之间 8px、标签栏到卡片 16。
- **运行记录（1440）**：「任务」区块标题与状态下拉之间原来贴住，改后 12px；「运行时连接」的 h3 从 15px 收敛到 14px，与卡片标题同级。
- **知识库（深色）**：改前卡片浮在纯黑上几乎看不到边，改后 8% 白描边让卡片与画布分层；左右两栏 gap 从 24 收到 16。
- **助手（390）**：改前协作工作台条压住 h1，改后分行显示。

### 8.6 验收

```bash
npm run build        # 通过
npm run check        # 通过：tsc --noEmit、node --check、stale-dist、eslint --quiet
APIX_PLAYWRIGHT_MODULE=E:/Projects/wyy/ApiX-Control-Center/.tmp/apix-full-playwright.mjs npm run test:ui:browser
```

`test:ui:browser` 输出 `{"passed":true,"cases":72,...}`，三套 Bot 面板回归全部通过。

`verify-ui.mjs` 在原有七组语义色之外新增两条断言，两套主题都跑：

- **控件描边**：`--border-control` 按实际底色合成后，对 `--surface` 与 `--app-bg` 都 ≥3:1。深色 36% 白的合成值 3.34 / 3.14；浅色实色 `#848e9f` 3.31 / 3.31。
- **浮层文字**：`--surface-float` 与六档底色逐档合成，配 `--text-primary`/`--text-secondary`/`--text-muted` 共 18 组，全部 ≥4.5:1（最差 5.38）。

`verify-ui.mjs` 的语义色报告（两套主题，七个前景/背景组合）：

```
light {"text-primary":17.72,"text-secondary":7.73,"text-muted":5.68,"on-accent":6.71,
       "success":4.76,"warning":5.59,"danger":5.58}   min 4.76
dark  {"text-primary":16,"text-secondary":6.93,"text-muted":6.31,"on-accent":4.65,
       "success":9.47,"warning":9.41,"danger":6.05}   min 4.65
```

全部 ≥ 4.5:1。深色最低项是主按钮文字（4.65），浅色最低项是成功色（4.76），两者都不是本轮引入的色值。

### 8.7 未覆盖

- 高 DPI、真实移动设备、屏幕阅读器未验收；截图只覆盖明暗两套主题的标准 DPI。
- 悬浮与选中态在深色下的明度差没有单独量化，只做了肉眼复核。
- 浮层半透明在内容滚动时的实际观感未逐页截图，只在对话框与抽屉上核对。对比度已按六档底色合成断言，但滚动时透出的内容本身不在断言范围内。
- 深色描边改为白叠加后，浅色主题的描边是实色 `#848e9f`（B1 值），两套主题的描边观感不完全对称。

## 9. Node 导入回归与 B4 测试契约（2026-12-07 第三轮）

### 9.1 回归

任务明细页的两个模块 `web/token-usage-view.ts`、`web/task-events.ts` 都 `import` `./ui.js`。`web/ui.ts` 在模块顶层无条件执行 `document.querySelectorAll('dialog').forEach(...)` 与 `document.readyState` 检查，Node 里没有 `document`，导入即抛 `ReferenceError: document is not defined`。`test/conversation-model.test.mjs`、`test/html.test.mjs`、`test/prompt-diagnostics.test.mjs`、`test/token-usage.test.mjs` 都在 Node 里导入这两个视图，于是四个文件一起红。

修法是把「页面加载时给已有 dialog 装动效」包进 `typeof document !== 'undefined'`，浏览器里行为不变，Node 里跳过自动安装；`toast`、`confirmAction`、`closeDialog`、`installDialogMotion` 里的 DOM 引用本来就在函数体内，只在被调用时才执行，不用改。

其余顶层 DOM 引用都在页面入口模块里：`web/agent-run-view.ts`、`web/assistant.ts`、`web/agent-skills.ts`、`web/chat-history.ts` 在模块顶层创建 dialog 或查询固定容器。它们只由 `index.html` 在浏览器里加载，没有任何 Node 测试导入，不存在同样的导入崩溃路径，本轮不动。

### 9.2 为什么漏掉

上一轮和这一轮的门禁都只跑 `npm run build`、`npm run check` 和 `npm run test:ui:browser`。`npm test` 不在 `test:ui:browser` 链上，`npm run check` 也只到 `tsc --noEmit` 和 `eslint`，不执行测试。所以「Node 里能导入 `dist/web/*.js`」这条约束没有任何门禁覆盖，视觉和浏览器回归全绿也发现不了它。CI 的 `check` 作业会跑 `npm test`，推上去必然红。

从这一轮起，改到 `web/**` 的提交要单独跑一遍受影响的 `node --test`，不只依赖浏览器门禁。

### 9.3 顺带修的两个 B4 测试契约

同一次 `npm test` 还暴露两处 B4 落地时没同步的测试：

- `test/html.test.mjs` 还在断言旧平铺卡片的 `<details class="task-event-card">`。B4 之后未知 kind 走兜底组，实际渲染是 `<details class="run-group run-group--unknown" data-run-group="event:1">`。断言改为新结构，转义与「不出现原始 `<img>`」两条保留。
- `test/conversation-model.test.mjs` 断言 3000 字长日志原样出现在列表里。旧实现是预览 180 字 + 完整正文；B4 的分组正文对未知 kind 截到 600 字。这里选择让分组正文保留完整内容（`web/agent-run-model.ts` 去掉 `clip`，投递/异常/未知三类都不截断），正文区已有 `max-height: 280px` + 滚动，不需要在数据层再截一刀。事件内容本来就要给诊断看，截掉反而要再点开原始日志才能查到。

`test/conversation-model.test.mjs` 的用例名从「escapes both previews and complete long logs」改为「keeps the complete long log escaped」，与现在只有正文、没有独立预览的实现一致。

### 9.4 验证

```
npm run build        → 通过（tsc，退出码 0）
npm run check        → 通过（tsc --noEmit、node --check、stale-dist、eslint --quiet）
node --test test/conversation-model.test.mjs → tests 9 / pass 9 / fail 0
node --test test/html.test.mjs               → tests 10 / pass 10 / fail 0
node --test test/prompt-diagnostics.test.mjs → tests 5 / pass 5 / fail 0
node --test test/token-usage.test.mjs        → tests 25 / pass 25 / fail 0
node --test test/static-files.test.mjs       → tests 2 / pass 2 / fail 0
APIX_PLAYWRIGHT_MODULE=... npm run test:ui:browser
  → {"passed":true,"cases":72}，三套 Bot 面板回归通过
```
