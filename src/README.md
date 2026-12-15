# 后端模块

按业务责任找目录，不再在 src 根目录新增实现文件。

| 目录 | 职责与主要入口 |
| --- | --- |
| `assistant/` | 主 Agent 循环、工具、上下文、推理桥、编码与交付证据；`assistant-loop.ts` |
| `assistant-core/` | 个人助手持久记忆、常驻 Gateway 与触发器、Web/微信/Telegram/Discord 消息渠道、AgentSkill 清单与 QuickJS 沙箱；`personal-memory.ts`、`gateway.ts`、`channels/`、`skills/` |
| `bots/` | Bot 身份、UUID 主目录、模板与注册表；工作项状态机与 worker 启动（`item-store.ts`、`worker-start.ts`）；跨 Bot 消息与 per-bot 自动化（`bot-messaging.ts`、`bot-automations.ts`），主循环工具入口在 `assistant/tool-registry.ts` |
| `models/` | 供应商、模型协议、每对话模型、本地模型、保存后自动验证与咨询；`model-backend.ts`、`model-verification.mjs` |
| `execution/` | 受管命令、任务服务、日志、能力、暂停/恢复与 Windows Job 辅助文件；`command-lifecycle.ts`、`task-service.mjs` |
| `agents/` | 员工设置、CLI / App Server / SDK / ACP 适配、会话导入、反向 MCP 委托、上下文、事件与可观测信息；`runtime-adapters.ts`、`acp-backend.ts` |
| `coordination/` | 需求、规划、架构契约、权限、调度、决策门、受控委托、Bot 代答、协作任务和自主监督；`coordinator.ts`、`decision-gates.mjs`、`delegation.ts` |
| `messaging/` | 信箱及员工消息通道；`mailbox.mjs`、`agent-service.mjs` |
| `projects/` | 项目身份、基线、工作区交接、项目与文件服务、交付检查 Worker 与就绪诊断；`project-folders.mjs`、`project-service.mjs` |
| `recovery/` | 故障分类与重试策略；`fault-policy.ts` |
| `validation/` | Node/npm 项目诊断及托管副本验证；`node-project.ts`、`npm-validation.ts` |
| `evaluation/` | 评测证据脱敏与受控预算网关；`evidence.mjs`、`model-gateway.mjs` |
| `infrastructure/` | 本机环境、数据库与模块 Schema 真源、HTTP 请求分发、路由模块、身份校验与静态资源 |

`server.mjs` 装配 HTTP 依赖并管理进程生命周期，`control-plane.mjs` 装配业务依赖。`infrastructure/http-handler.mjs` 的 `createHttpHandler` 接收路由表、所有者访问、Agent 和项目工具依赖，导入时不启动控制面。新增普通接口登记在对应的 `infrastructure/routes-*.mjs`。`route-definition.mjs` 定义请求体限额与声明方式，`api-routes.mjs` 按匹配顺序装配各组。专用路由和静态文件各自维护。

控制面装配时，先由 `infrastructure/database.mjs` 打开数据库、执行迁移并预热模块表，再由 `agents/runtime-catalog.mjs` 扫描命令。启动恢复完成后绑定适配器。迁移检查直接读取数据库模块，业务模块的表定义继续登记在 `infrastructure/schema.ts`。

`projects/project-service.mjs` 管理项目、对话和档案。`execution/task-service.mjs` 处理任务创建、审批、停止与验收，通过回调访问稍后初始化的协调器。`agents/acp-sessions.mjs` 在创建任务的同一事务里绑定续跑会话，HTTP 只接收请求体。`messaging/agent-service.mjs` 校验员工消息的任务与运行范围。

`coordination/director-service.mjs` 处理 Director 对话和提案，`coordination/plan-store.mjs` 管理计划与工作流模板的事务。`assistant/assistant-loop.ts` 驱动会话，普通调用和审批后继续执行都经过 `assistant/tool-execution.ts` 的预算、权限与审计检查。使用直接相对导入，不增加聚合导出或兼容空壳；类型和模块契约随所属领域放置，跨领域引用保持显式。

TS 由根 `tsconfig.json` 编译到 `dist/src/<领域>/`；mjs 和平台支持文件直接从 src 执行。不要编辑生成物。Windows `.ps1`/`.cs` 与执行模块同目录，交付检查 Worker 与项目模块同目录。模块索引见 [代码索引](../docs/参考/代码索引.md)。
