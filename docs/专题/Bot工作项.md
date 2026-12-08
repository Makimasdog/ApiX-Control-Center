# Bot 工作项与编排

- **状态**：active（2026-12-06 落地）
- **代码入口**：`src/bots/item-store.ts`、`src/bots/worker-start.ts`、`src/coordination/workflow.ts`、`src/messaging/agent-mailbox.ts`、`control-plane.mjs`、`web/bot-items.ts`
- **相关**：[Bot 身份层](Bot身份层.md)、[功能索引](../INDEX.md)

## 定位

工作项是 owner 与 Bot 之间的最小协作单元：一条可验收的意图，带状态、评论、提问和 worker 关联。工作项**不替代**计划（`plans`）和任务（`tasks`），只引用它们；真正执行仍走既有调度、运行时和 worktree 流程。

## 数据模型

模块 `bots-item-store` 由 `moduleSchemas` 注册，`ensureModuleSchema` 幂等建表。

| 表 | 关键字段 | 说明 |
| --- | --- | --- |
| `bot_items` | `id`、`bot_id`、`title`、`description`、`done_means`、`status`、`version`、`created_at`、`updated_at` | 工作项主体；`status` 有 CHECK 约束，`version` 从 1 开始 |
| `bot_item_comments` | `item_id`、`author`、`body`、`dedupe_key`、`created_at` | `dedupe_key` 带部分唯一索引，用于 worker 终态和回答去重 |
| `bot_item_links` | `item_id`、`kind`、`ref` | `kind` 取 `worker` / `task` / `run` / `pr` / `session`；`(item_id,kind,ref)` 唯一 |
| `bot_item_asks` | `item_id`、`question`、`options_json`、`answer`、`answered_at` | 一个提问只能回答一次；候选项最多 20 个 |

工作项属于且仅属于一个 Bot。所有读取（`get` / `update` / `transition` / `comment` / `ask` / `answer`）都以 `WHERE id=? AND bot_id=?` 定位，跨 Bot 一律返回 `ITEM_NOT_FOUND`。

`messaging-agent-mailbox` 模块新增 `bot_wakeups` 表，记录待 Bot 主循环消费的唤醒（`bot_id`、`item_id`、`reason`、`payload`、`consumed_at`）。未消费的唤醒按 `(bot_id,id)` 建部分索引。

## 状态机

```
planned -> in-progress -> needs-you -> in-progress -> done
                       -> waiting   -> in-progress
                       -> done
planned / in-progress / needs-you / waiting -> canceled
done / canceled 为终态，不再接受写入
```

- 非法流转返回 `ITEM_TRANSITION_INVALID`（409），消息带 `from` / `to`。
- 状态与可编辑字段（标题、说明、完成标准）都受 `version` 保护：提交旧版本返回 `ITEM_VERSION_CONFLICT`（409），响应带当前 `version`。
- 评论和关联不递增 `version`；提问会切换状态并递增，回答后回到 `in-progress` 再递增一次。
- 从 `needs-you` 允许直接 `done` 或 `canceled`，避免 owner 为收口多点一次「继续」。

## worker 编排

`POST /api/bots/:id/workers`（body：`itemId`、`projectId`，可选 `employeeId`）走 `src/bots/worker-start.ts`：

1. 拒绝 `done` / `canceled` 的工作项；已有活跃 task 关联时返回 `ITEM_WORKER_ACTIVE`（409）。
2. 由 `scheduling.candidates(projectId, implementation, employeeId)` 选员工；没有候选直接报错。
3. `control-plane.mjs` 的 `createBotItemTask` 建 `plans`（mode=`bot-item`）、`tasks`（status=`queued`，带 `plan_id`）和已批准的 `approvals`，再用 `scheduling.bind` 记录选择的员工与 Bot/工作项。
4. 写入 `worker` 与 `task` 关联，评论 `worker-start:<taskId>`，把工作项推到 `in-progress`，然后交给既有 `pumpTasks()`。
5. 运行时真正启动后，`launch()` 调用 `botItems.attachRun(taskId, runId)` 补写 `run` 关联。

执行许可：`coordinator.assertDirectExecution` 增加 `assertBotItemExecution(task)`，只对 plan mode 为 `bot-item`、存在 task 关联、工作项未结束且 Bot 仍 active 的任务放行。任务因此照常获得独立 worktree。

`GET /api/bots/:id/workers` 返回该 Bot 每个工作项的 worker/task/run 关联和 `active` 标记，供 UI 判断能否再次开工。

## 员工提问先由 Bot 代答

工作项关联的任务在运行中提出结构化问题时，`control-plane.mjs` 的 `reviewNativeWorkerQuestion` 先看协调计划范围；没有计划需求可引用的工作项任务走 `reviewBotItemQuestion`：

1. 用 `botItems.itemsForRun(runId)` 找到工作项和它的 Bot，读取该 Bot 的 SOUL / MEMORY 摘要（`botRegistry.contextFor`）与任务事实（任务说明、项目名称与说明）。
2. 交给 `src/coordination/bot-question.ts` 的 `answerBotQuestion`：模型必须给出一段能在材料中逐字找到的 `basis`，答案还要符合运行时格式（codex 为 `{answers:[...]}`，claude / cli 为字符串）；有候选项时必须命中候选项。
3. 依据不存在、回复不可解析、问题涉及推送/开 PR/合并/删除/发布/扣费等不可逆外发，或涉及密码、密钥、令牌、提权时，一律视为「不确定」。

不确定时把问题写进工作项（`botItems.ask`），工作项转到 `needs-you`，同时原交互仍留在「待你拍板」，与手工提问走同一条回答路径。代答成功会记录 `interaction.auto_answered`（含 `sources`），用量记在 `bot_answer` 目的下。

边界：只对**已关联工作项**的运行生效；普通任务没有工作项时保持原行为（问题直接交给 owner）。Bot 代答不等于授权：审批仍由权限层和交互层处理，Bot 不会替人批准对外动作。

## 结果回写

`finishRuntime` 收尾的 `onTaskStatus` 钩子调用 `syncBotItemTask(taskId)`，读取任务终态与最近一次 run，经 `recordWorkerItemOutcome(items, ...)` 进入 `applyWorkerOutcome`：

| 任务状态 | 工作项状态 | 评论 |
| --- | --- | --- |
| `completed` / `accepted` | `needs-you` | worker 已完成，等待你核对 |
| `failed` / `blocked` / `unknown` / `cancelled` / `rejected` / `needs_revision` | `waiting` | worker 未完成，等待处理 |
| `running` / `queued` / `awaiting_approval` | `in-progress` | worker 正在执行 |

同一 `runId`（缺失时退回 `taskId`）与状态的组合只写一条评论，重复回调直接跳过。`done` / `canceled` 的工作项不再回写。对已有终态但评论写入失败的边界，错误被吞掉以保证任务收尾继续，服务端 stderr 留一行提示。

## 唤醒

- 新评论：`reason=comment`。
- 回答提问：`reason=answer`，同时写入 `回答：<文本>` 评论。
- `control-plane.mjs` 的 `onWake` 先发 `bot-item-wake` 变更事件，再在下一轮事件循环调用 `assistant.wakeForBot(botId, ...)`；只有真正唤醒（找到空闲会话并入队系统事件）后才 `drain` 对应唤醒，否则保留在队列。
- `assistant-loop` 的 `wakeForBot` 只挑选该 Bot 最近一个 `idle|stopped|attention` 且无 pending 的会话，追加 `bot_item_wake` 系统事件后 `kick`。

## HTTP 接口

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/bot-items?botId=&status=` | 列出某 Bot 的工作项；缺省 Bot 时用默认 Bot |
| `POST /api/bot-items` | 新建（`botId`、`title`，可选 `description`、`doneMeans`） |
| `GET /api/bot-items/:id` | 读取单项（含评论、关联、提问） |
| `POST /api/bot-items/:id` | 更新标题/说明/完成标准（需 `version`） |
| `POST /api/bot-items/:id/transition` | 状态流转（`status`、`version`） |
| `POST /api/bot-items/:id/comments` | 评论（`author`、`body`） |
| `POST /api/bot-items/:id/asks` | 提问（`question`、`options`），切到 `needs-you` |
| `POST /api/bot-items/:id/asks/:askId/answer` | 回答（`answer`，可选 `version`），回到 `in-progress` 并唤醒 |
| `GET /api/bots/:id/workers` | worker/task/run 关联 |
| `POST /api/bots/:id/workers` | 从工作项开 worker |

`BotItemError` 在 `control-plane.mjs` 统一映射为 `ToolError`，HTTP 状态取错误自带的 400/404/409。写接口复用现有 `configLimit` / `messageLimit` 请求体上限。

## 前端

`web/bot-items.ts` 在助手页挂一个 `dialog`，入口是对话头部「工作项」按钮。面板包含：

- 状态页签：进行中 / 需要你 / 等待 / 已完成 / 计划中 / 全部，带数量。
- 工作项卡片：标题、状态文本、说明、完成标准、worker/task/run 关联、开放提问、最近三条评论。
- 操作：开 worker、状态流转、评论、从候选项或自由文本回答问题、新建工作项。
- 空、加载、错误状态都有独立文案；状态提示用 `role=status` 文本，不依赖颜色。
- 所有动态片段经 `web/html.ts` 的 `html` 模板转义；按钮最小高度 44px。

## 已知限制

- 工作项没有删除接口；作废走 `canceled`。
- 一个工作项同一时刻只允许一个活跃 worker；并行拆分需要建多个工作项。
- `pr` / `session` 关联类型已建表，但当前没有自动写入方。
- 唤醒只尝试 Bot 最近一个空闲会话；所有会话都忙时唤醒留在队列，等下一次事件触发。
- HTTP 层是单 owner 模型，工作项按 id 寻址，没有请求级 Bot 鉴权；跨 Bot 隔离由 item-store 的 `bot_id` 条件保证。
- 浏览器验收只覆盖面板本身（`scripts/verification/verify-bot-items.mjs`：新建、页签空态、候选项回答、评论、Esc 关闭、390px 视口）；真实 worker 从建任务到 worktree 执行再回写的完整链路仍未实跑。
