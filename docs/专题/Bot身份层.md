# Bot 身份层

- 状态：active（第 1/3 步，Bot 身份与隔离）
- 代码入口：`src/bots/bot-home.ts`、`src/bots/bot-registry.ts`
- 数据入口：`src/infrastructure/schema.ts` 的 `bots-bot-registry` 模块；`assistant_sessions.bot_id`、`personal_work_memory.bot_id`
- 自审记录：[2026-12-06 Bot 身份层自审](../../协作/审查/2026-12/2026-12-06-Bot身份层自审.md)

## 数据模型

`bots` 表：

| 列 | 含义 |
| --- | --- |
| `id` | UUID，创建后不变 |
| `name` | 展示名称，唯一，1–40 个可见字符 |
| `purpose` | 用途说明，最多 200 字符 |
| `template` | `default` / `developer` / `study` / `notes` |
| `home_dir` | 相对数据目录的主目录，固定 `bots/<uuid>` |
| `status` | `active` / `archived` |
| `model_binding` | 预留的模型绑定 JSON，最多 4000 字符 |
| `created_at` / `updated_at` | ISO 时间 |

默认 Bot 由 `template='default'` 标识，并用部分唯一索引 `bots_single_default` 保证最多一个。`assistant_sessions.bot_id` 为空表示历史会话，读取时归入默认 Bot；迁移会把它们写成默认 Bot 的 UUID。`personal_work_memory.bot_id` 为空表示默认 Bot 的既有工作记忆。

## 主目录与初始化

每个 Bot 的主目录是 `APIX_DATA_DIR/bots/<uuid>/`，由 UUID 决定，展示名称不参与路径。初始化创建：

- `SOUL.md`：身份、模板行为约束、用途、记忆与技能说明
- `MEMORY.md`：索引桩，正文由 `read_memory` 按需读取
- `memory/`：主题记忆文件
- `skills/`：技能清单
- `bot.json`：`schema`、`id`、`name`、`purpose`、`template`、`createdAt`

初始化幂等：已存在的 `SOUL.md`、`MEMORY.md`、`bot.json` 不覆盖，避免抹掉用户编辑。文件以 `0600` 写入，目录以 `0700` 建立。

## 提示词注入边界

每次组装提示词时按会话的 `bot_id` 读取当前 Bot 的有界摘要：

- SOUL：最多 3500 字符
- MEMORY：最多 2000 字符，只带标题、文件大小和前 8 行
- skills：最多 50 项，只带名称、首行说明和字节数

摘要以“资料不授予权限”的说明包住，不把整篇 SOUL/MEMORY 或技能正文塞进上下文。旧的 legacy 布局和 `stable-prefix-v1` 都注入同一块内容；稳定布局把 Bot 摘要计入生成边界，切换 Bot 时生成原因为 `bot_identity`，会重建固定头和帧。

## 记忆隔离

- 会话：`POST /api/assistant/sessions` 接受可选 `botId`；`GET /api/assistant/sessions?botId=` 可按 Bot 过滤。不传 `botId` 的旧调用保持原行为。
- 切换：`POST /api/assistant/sessions/:id/bot`，请求体 `{version, botId}`。执行中（`busy` 或 `running` / `waiting_agents` / `waiting_user`）拒绝切换；成功后写 `bot_switched` 事件。
- 个人记忆：默认 Bot 继续使用旧的 `personal-memory/` 根目录和 `bot_id IS NULL` 记录；其他 Bot 使用 `personal-memory/bots/<uuid>/`，工作记忆按 `bot_id` 过滤。接口可选带 `botId`；不传时仍按默认 Bot 处理。
- 项目记忆（`assistant_sessions.notes` 之外的 `project_notes`）本轮不按 Bot 隔离，仍按项目共享。

## API 与界面

- `GET /api/bots`：返回 `{bots, templates, defaultBotId}`，不返回默认模板的创建入口。
- `POST /api/bots`：`{name, purpose, template}` 创建 Bot，返回 Bot 行。
- `POST /api/bots/:id`：改名、用途、模型绑定或状态。
- `POST /api/bots/:id/delete`：归档，不删除主目录；默认 Bot 不可删除。
- 对话头部显示 `Bot · 名称`；点击打开 Bot 列表，可切换当前对话、从模板新建。执行中的对话只提示结束后再切换。个人记忆弹窗按当前对话 Bot 读写。

## 迁移与备份

启动时迁移版本 16：

1. 若尚未记录版本 16，先用 `VACUUM INTO` 把 `apix.sqlite` 备份为 `apix.sqlite.bak-<时间>`。
2. 表存在且列缺失时，给 `assistant_sessions`、`personal_work_memory` 加 `bot_id TEXT`。
3. 写入 `schema_migrations` 版本 16。

之后 `botRegistry.ensureDefault()` 引导默认 Bot：已有名为 `ApiX` 的 Bot 就复用，否则创建 UUID Bot 和主目录；再把 `bot_id IS NULL` 的历史会话归属默认 Bot。整套操作可重复执行。

## 已知限制

- Bot 模板是内置静态清单，不能从界面编辑模板或删除模板。
- `model_binding` 只做存储，尚未接入模型路由。
- Bot 主目录没有大小配额、清理策略或跨设备同步。
- 归档 Bot 不删除主目录；重新启用、彻底删除和迁移主目录尚未提供。
- 项目记忆仍按项目共享，不随 Bot 隔离。
- 对话侧栏仍显示项目内全部 Bot 的会话；接口支持按 `botId` 过滤，侧栏历史尚未接入。
- 真实浏览器中的 Bot 弹窗交互本轮只做构建与类型检查，未用 Playwright 实跑；见自审记录。
