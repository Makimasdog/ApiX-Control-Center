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
