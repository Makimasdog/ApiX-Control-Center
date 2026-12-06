# Bot 消息与自动化

- **状态**：active（2026-12-07 落地，Orca 式 bot + 多智能体第 3/3 步）
- **代码入口**：`src/bots/bot-messaging.ts`、`src/bots/bot-automations.ts`、`src/bots/bot-errors.ts`、`control-plane.mjs`、`web/bot-ops.ts`
- **相关**：[Bot 身份层](Bot身份层.md)、[Bot 工作项与编排](Bot工作项.md)、[功能索引](../INDEX.md)

## 定位

前两步让 Bot 有独立身份和工作项。这一步补上两件事：

1. Bot 之间可以互相派活和提问，回复按消息 id 回到原会话。
2. 自动化归属具体 Bot，按 cron、间隔、文件、事件或一次性时间唤醒该 Bot。

两者都复用已有基础：消息收件复用 `bot_wakeups` 唤醒队列，自动化复用 `assistant-core/gateway-triggers.ts` 的触发解析和时区处理，主循环仍由 `wakeForBot` 接管。没有新增调度器、模型调用或外部渠道。

## 数据模型

模块 `bots-bot-messaging`：

| 表 | 关键字段 | 说明 |
| --- | --- | --- |
| `bot_messages` | `id`、`from_bot_id`、`to_bot_id`、`chat_id`、`type`、`body`、`item_id`、`state`、`reply_to_id`、`created_at` | `type` 取 `question` / `handoff` / `reply`；`state` 取 `pending` / `delivered` / `replied` / `closed` |

- `chat_id` 标识一条对话链。新建 question / handoff 时生成，reply 沿用原消息的 `chat_id`。
- `reply_to_id` 上有部分唯一索引 `bot_messages_reply`：每条消息最多一个回复，这是防重复投递的数据库兜底。
- `item_id` 只能指向发送方自己的工作项；跨 Bot 的工作项按不存在处理。

模块 `bots-bot-automations`：

| 表 | 关键字段 | 说明 |
| --- | --- | --- |
| `bot_automations` | `id`、`bot_id`、`name`、`trigger_json`、`prompt`、`once`、`run_at`、`status`、`next_at`、`checkpoint`、`last_error`、`last_run_at` | `status` 取 `active` / `paused` / `done` |
| `bot_automation_runs` | `automation_id`、`occurrence`、`state`、`started_at`、`ended_at` | 主键 `(automation_id, occurrence)`；`state` 取 `started` / `delivered` / `failed` / `skipped` |

- 周期性自动化在 `trigger_json` 保存 `cron` / `heartbeat` / `file` / `git.push` / `mail.received` 触发；一次性自动化 `once=1`，只认 `run_at`。
- `next_at` 是下一次到期时间（epoch 毫秒），`checkpoint` 用于文件触发比较文件身份，二者与 Gateway 规则同义。
- `occurrence` 是幂等键：到期触发用 `due:<next_at>`，一次性用 `run:<run_at>`，事件触发用 `event:<事件指纹>`。

## 消息路由

```
A --question/handoff--> B          chat_id=新会话
                          |
                          +--reply--> A   chat_id 不变，reply_to_id=B 收到的消息
```

- `send`：校验收发双方都是 active Bot，且不是同一个 Bot；写入消息后向目标 Bot 的 `bot_wakeups` 入队 `reason=bot-message`。
- 主循环真正接管唤醒后，对应消息从 `pending` 变为 `delivered`；主循环忙时唤醒留在队列，消息保持 `pending`。
- `reply`：只有收件方能回复。回复写入后把原消息标为 `replied`，并向原发送方入队 `reason=bot-message-reply`。
- 读取按收发双方过滤：`GET /api/bot-messages/:id`、`list` 和 `reply` 都会把无关 Bot 当作消息不存在（404）。
- `box=inbox` 返回当前 Bot 收到的消息；`box=waiting` 返回当前 Bot 发出、尚未收到回复的 question / handoff。

## 防回环

三层约束：

1. **每条消息最多回复一次**：`reply_to_id` 唯一索引；重复投递返回已有回复并带 `duplicate: true`，不再入队、不再唤醒。
2. **reply 是终态**：`type=reply` 的消息不能再被回复，继续讨论必须新建 question 或 handoff。
3. **接收方被明确告知不要自动回复**：普通回复的唤醒载荷带 `noAutoReply: true`，主循环看到的内容会写「除非出现新的工作项或新的问题，不要再次回复」。只有回复携带了新的 `itemId` 或 `question` 时才允许继续处理。

## 助手工具

主循环通过两个内置工具完成消息收发，定义在 `src/assistant/tool-registry.ts`，执行入口在 `control-plane.mjs`：

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `send_bot_message` | `to_bot_id`、`type`（`question` / `handoff`）、`body`、可选 `item_id` | 向另一个存在且 active 的 Bot 发消息；`item_id` 只能是发送方自己的工作项 |
| `reply_bot_message` | `message_id`、`body` | 只回复发给当前 Bot 的 question / handoff；每条消息最多一次，reply 消息不能再回复 |

- 工具标为非只读，并列入 `coordinatorOnly`：planner 不能使用，executor 也不能调用；coordinator 仍受 `tool_access` 的 allow / deny 约束。
- 工具只从会话的 `bot_id` 识别发送方；没有 Bot 身份的助手会话会返回 `BOT_CONTEXT_REQUIRED`，不会借用默认 Bot。
- 发送和回复复用 `bot-messaging.ts` 的校验、回复路由、幂等和唤醒逻辑，不另写一套。
- 每次调用都经过现有的 `governance.check` / `governance.audit`，并留下 `tool_started` / `tool_result` 会话事件；`tool_audit` 记录参数（脱敏后）和结果。
- 非 `full_access` 项目仍走现有审批门禁；工具本身不绕过项目权限。

## 自动化触发

| 触发 | 行为 |
| --- | --- |
| `cron` | 五字段表达式 + IANA 时区，`nextOccurrence` 用 `cron-parser` 计算；时区与夏令时沿用 Gateway 现有处理 |
| `heartbeat` | 每 `intervalSeconds` 秒唤醒一次（60–86400） |
| `file` | 以 Bot 主目录为根，按间隔检查文件身份；只有创建、删除或内容身份变化才唤醒 |
| `git.push` / `mail.received` | 通过 `POST /api/bot-automations/events` 投递本地事件，按 `(kind, source, eventId)` 去重 |
| `once` | `run_at` 必须带 `Z` 或显式时区偏移的 ISO 8601；到点唤醒一次后 `status=done` |

- 到期由 `botAutomations.start()` 每秒轮询（随 `server.mjs` 启动，关闭时停止）。
- 唤醒只向 `bot_wakeups` 入队 `reason=automation`；是否真正接管仍由 `wakeForBot` 的空闲会话、pending 和忙状态规则决定。
- 暂停中的自动化不参与 tick，也不会被事件唤醒。从暂停恢复时按当前时间重算下一次，避免补发停机期间错过的时点。

## 幂等与重启

- 每次到期先在 `bot_automation_runs` 写入 `(automation_id, occurrence)`；唯一主键冲突表示这一 occurrence 已处理过，只推进 `next_at`，不重复唤醒。
- 重启后 `next_at` 和运行记录都在库里；新的服务实例不会重复触发已经记录过的 occurrence。
- 一次性任务结束后 `status=done`、`next_at=NULL`，不会再被 tick 选中。
- 事件触发同样先写运行记录，重复事件返回 `delivered: 0`。

## 唤醒内容

`assistant-loop.wakeForBot` 现在接受可选的 `kind` 和 `content`：

- 工作项评论 / 回答不传，仍写入 `bot_item_wake` 和原文案，行为不变。
- Bot 消息写入 `bot_message`，内容包含发送方名称、消息 id、会话 id、正文，以及可回复的消息 id 和 `reply_bot_message` 工具名。
- 自动化写入 `bot_automation`，内容为「自动化名称 + 完整提示词」。

完整正文在 `control-plane.mjs` 的 `botWakeEvidence` 里按消息 / 自动化 id 从数据库读取，不塞进 `bot_wakeups.payload`（该列有 4000 字符上限）。

## HTTP 接口

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/bot-messages?botId=&box=inbox\|waiting\|all` | 列出收件、等待回复或全部消息 |
| `POST /api/bot-messages` | 发送（`botId`、`toBotId`、`type`、`body`，可选 `itemId`） |
| `GET /api/bot-messages/:id?botId=` | 读取单条（含回复） |
| `POST /api/bot-messages/:id/reply` | 回复（`botId`、`body`，可选 `itemId`、`question`） |
| `GET /api/bot-automations?botId=` | 列出自动化与最近运行记录 |
| `POST /api/bot-automations` | 新建（`botId`、`name`、`prompt`；`once` + `runAt`，或 `trigger`） |
| `GET /api/bot-automations/:id?botId=` | 读取单个自动化 |
| `POST /api/bot-automations/:id` | 改名、改提示词、暂停 / 恢复（`status`） |
| `POST /api/bot-automations/:id/delete` | 删除自动化及其运行记录 |
| `POST /api/bot-automations/events` | 投递 `git.push` / `mail.received` 事件 |

错误统一由 `botOpsRoute` 映射成 `ToolError`：400 参数错误、404 不存在、409 冲突；请求体仍走 `messageLimit` / `configLimit`。权限沿用本机所有者门禁。

## 前端

`web/bot-ops.ts` 在助手页挂一个 `dialog`，入口是对话头部「消息与自动化」按钮。面板包含：

- 收件箱：发送方、消息类型与状态、正文、关联工作项、回复表单（可附带新问题）。
- 发送表单：选择其他 active Bot、question / handoff、正文和可选工作项 id。
- 等待回复：当前 Bot 发出但尚未回复的消息，以及已有回复内容。
- 自动化：名称、触发摘要、下次 / 上次运行、错误、最近五条运行记录；新建、暂停 / 恢复、删除。
- 空、加载、读取失败和操作失败都有独立文案；按钮和摘要最小高度 44px；动态片段全部经 `web/html.ts` 的 `html` 模板转义。

## 已知限制

- 唤醒内容最多 8000 字符。消息正文最长 8000 字符，超长时末尾会被截断；自动化提示词限制为 7500 字符，保证前缀和完整提示词都能放进一次唤醒。
- 助手工具只对带 `bot_id` 的会话开放；普通项目会话调用会得到 `BOT_CONTEXT_REQUIRED`。非 `full_access` 项目仍需要 owner 批准，不能靠工具绕过权限。
- 文件触发的根目录是 Bot 主目录，不是项目目录；需要监听项目文件时仍使用 Gateway 全局规则。
- 事件触发依赖本地 `POST /api/bot-automations/events`，不会主动连接 Git 或邮件服务。
- 自动化不支持编辑触发方式；改触发方式需要删除后重建。
- 运行记录保留在 `bot_automation_runs`，删除自动化会级联删除；当前没有单独的清理或归档策略。
- 唤醒只尝试 Bot 最近一个空闲会话；所有会话都忙时，消息和自动化事件留在队列，等下一次事件触发。
- 会话进入 `completed` 后不会被新的 Bot 消息或自动化自动唤醒；沿用现有 `wakeForBot` 只接管 idle / stopped / attention 的规则，需要在原会话继续或新建会话。
- 消息和自动化都按 Bot 归属；HTTP 层是单 owner 模型，没有请求级 Bot 鉴权，跨 Bot 隔离由查询条件和模块校验保证。
- 浏览器验收脚本 `scripts/verification/verify-bot-ops.mjs` 覆盖发送、回复、自动化暂停 / 删除和 390px 布局；真实模型自主决定是否调用工具仍由端到端测试的预设动作模拟，未接真实模型。
