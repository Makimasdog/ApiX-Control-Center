# 2026-12-23 beta2-recovery 异常恢复与看板直接处理自审

- 审查性质：**自审**（开发者本人对最终 diff 自审，不是独立审查，也不代表人工批准）。
- 分支与工作树：`fix/beta2-recovery`（`E:/Projects/wyy/ApiX-Control-Center/.agents/worktrees/beta2-recovery`，基于 `beta` `4871986`）。
- 边界遵守：未使用 herdr 或其他外部编码代理；未切分支、未合并、未推送、未打 tag；未改 `docs/INDEX.md`（因任务明确禁改，新建了 `docs/异常恢复与任务看板.md`）；未改共享 `node_modules`；未触碰其他工作树；未调用真实模型服务或真实个人数据，全部测试走 `startDeliveryFixture`（本地协议夹具 + `fake-pi`）与隔离临时目录。

## 一、真实反馈复现与根因

- 截图 1（`57cc139ec7e058d9/image.png`）：任务看板原五列（待办/进行中/待验收/需处理/已完成），unknown 任务堆在「需处理」，底部详情只给一个「需要回到对话处理 → 回到对话」按钮。
- 截图 2（`ef95d0c5678a4357/image.png`）：「任务与运行事件」弹窗直接铺原始事件分组。
- 死循环根因（代码实证）：
  1. `web/workspace-views.ts` 对 `unknown` 只提供 `open-conversation` 回到对话，无就地核实/停止/重试能力；
  2. `control-plane.mjs` 的 `createAgentSessionTurn` 遇到 `previous.status === 'unknown'` 直接抛 `上次运行状态未知，请先核实并处理该运行`；
  3. 普通直聊任务没有 `coordination_plan_briefs` 绑定，既有 `recoverTask` 内部的 `coordinator.assertRetry` 直接拒绝非计划任务；而 `resumeTask` 又允许未经停止确认就续接 `unknown` 任务。

## 二、改动范围（按目录归类）

- 后端新增：`src/coordination/task-recovery-actions.mjs`（核实状态/自动收敛、确认停止解锁、放弃退历史、计划任务复用 `recoverTask` 重试、直聊接续重试与换 Agent、幂等与权限/托管进程边界）。
- 后端最小接线：
  - `control-plane.mjs`：装配 `taskRecoveryActions` 并导出 `taskRecoveryState`/`taskRecoveryAction`/`markDecisionGatesRead`；`createAgentSessionTurn` 对 `unknown`/`stopping` 抛带 `statusCode: 409`、`code`、`details.taskId` 的可识别错误；加固 `onDecisionGateAnswered` 不再未经确认把 `unknown` 改回 `queued`/`cancelled`。
  - `src/infrastructure/routes-execution.mjs`：新增 `GET /api/tasks/:id/recovery-state`、`POST /api/tasks/:id/recovery-action`（`strictOwner: true`）。
  - `src/infrastructure/routes-decisions.mjs`：新增 `POST /api/projects/:id/decision-gates/read`（`strictOwner: true`）。
  - `src/coordination/decision-gates.mjs`：新增 `readAt` 视图字段、`markRead`（不递增 version、不停关闭门、停止后续提醒投递）、`reconcileTasks()`（挂入 `tick()` 但保持 `tick()` 返回值口径不变）、`list()` 的 `closed` 过滤修正与 `unreadCount`。
  - `src/execution/task-service.mjs`：`resumeTask` 对 `unknown` 强制要求 `confirmedStopped: true` 且无托管活跃运行，防止重放副作用。
- 前端：
  - 新增 `web/task-recovery-model.ts`：六列定义与归类、本人需处理判定、自然语言原因、选项/门原因文案（纯函数）。
  - `web/workspace-views.ts`：B 看板改为六列（待办/进行中/等待中/待确认/待验收/已结束），取消/拒绝退入「已结束归档」；详情坞提供「为什么在这里」自然语言说明、默认折叠的技术详情、就地核实/确认停止解锁/停止本轮/重试/换 Agent 重试/放弃、运行交互就地批准/回答、冲突文件列表与冲突定位跳转 C 视图；支持 `apix:board-select-task` 事件定位。C 代码审查逻辑未改（仅补了 `conflictFocusPath` 焦点选中支持）。
  - `web/agent-os.js`：外部直聊输入框上方内嵌异常恢复卡 + 发送禁用原因说明 + 「任务与运行事件」弹窗直达看板按钮。
  - `web/decision-gate-view.ts` / `web/decision-gates.ts`：自然语言原因与选项中文文案（保留 `data-gate-value` 原始值）、可折叠技术详情、就地任务恢复按钮、范围筛选（本人需处理/全部待处理/未读提醒/已结束归档）、批量标已读、响应 `apix:decision-gates-changed` 与快照刷新。
  - `web/task-feedback-model.ts` / `web/task-feedback.ts`：已处理提醒自动 `resolved` + 已读消退，新增「本人需处理」「已结束归档」筛选，失败/待确认/审批提醒直达看板；`FAILED_STATUSES` 去掉 `rejected`（取消/拒绝不再产生失败提醒）。
  - 样式：`workspace-views.css`、`coordinator.css`、`phase4.css`、`task-feedback.css` 追加样式，全部只消费既有语义 CSS 变量（无裸 hex 色值）。
- 测试与文档：
  - 新增 `test/task-recovery-actions.test.mjs`（4 个测试，覆盖纯模型、真实重启 unknown 闭环、活跃托管进程 409 拒绝伪造停止、老数据无 PID/诱饵 PID 存活/只读权限/员工 deny 权限/重试换 Agent 隔离/重复处理幂等/批量已读与归档/strictOwner 401）。
  - 更新受影响单测 `test/decision-gates-view.test.mjs`：把推荐选项文案断言从英文 `retry · 推荐` 改为断言中文标签 `重试任务（retry） · 推荐`（本次需求明确要求自然语言选项文案，`data-gate-value` 原始值未变）。
  - 新增 `scripts/verification/verify-task-recovery.mjs`；`package.json` 将单测登记进 `test` 与 `test:coverage`，新增 `test:ui:task-recovery` 并追加进 `test:ui:browser`。

## 三、自审发现并已修复的问题

1. 开发过程中发现初版 `doAbandon` 对 unknown 分支有冗余三元返回未传值风险，已重写为统一 `finishAbandon` CAS 事务；`doRetry` 去掉预改状态再重试的冗余写库，直接交给 `recoverTask` 自身的 TOCTOU 处理。
2. `doAbandon` 原先先查状态白名单再查托管活跃，导致 `running` 任务点放弃返回 400 泛化错误；改为先查 `managedActive` 返回 409 `PROCESS_STILL_ACTIVE`（重试同理）。
3. 确认 `decisionGates.markRead` 不递增 `version`，避免用户标已读后正在填写回答的 `expectedVersion` 被顶掉。
4. 确认新路由全部 `strictOwner: true`（测试覆盖无凭证 401）；恢复写操作全部过 `assertWritable` 与员工 `deny` 检查，无权限绕过。
5. 全库无 PID 终止调用（`grep process.kill` 仅有探测用 `process.kill(pid, 0)`）；`confirm-stopped` 在 `managedActive` 为 true 时明确拒绝。

## 四、验证结果（本工作树实测）

- `npm run build`（tsc）：通过。
- `npm run check`（`tsc --noEmit` + 各核心 `.mjs`/`.js` `node --check` + `check-stale-dist.mjs` + `eslint . --quiet`）：通过。
- 新增单测 `test/task-recovery-actions.test.mjs`：4 pass / 0 fail。
- 组合受影响单测（`task-recovery-actions`、`decision-gates`（unit/view/http/approval/store）、`task-feedback`、`workflow-recovery`（unit/http））：56 pass / 0 fail。
- 其他受影响单测（`agent-os`、`external-runtimes`、`schema-consistency`、`http-handler`、`native-runtime-http`、`execution-ui`）：35 项中 34 通过、1 失败；失败的 1 项为 `test/agent-os.test.mjs` 中 `schema migration releases a pending task from version 1 exactly once`，已在未修改的 `beta` 基线工作树（`4871986`）单独运行该测试复现同样失败，确认是基线既有问题，与本分支无关（本分支未改动 v1 迁移代码）。
- 新增 Playwright 实测 `scripts/verification/verify-task-recovery.mjs`：通过。
  - 验证内容：真实服务重启产生 unknown → 外部直聊页出现恢复卡 → 从恢复卡进入看板 B → 校验六列顺序 → 详情显示自然语言原因与折叠技术详情 → 13 主题（`light/graphite/midnight/matcha/mocha/sakura/tokyo/oled/monochrome/swiss/native/monodeck/obsidian`）在 1440px 和 390px 下全部无横向溢出并逐张截图 → 看板「确认已停止并解锁」二次确认后任务离开待确认、决策门同步关闭 → 同一直聊后端再发送成功（非 409）→ 冲突定位跳转代码审查 C → 已结束归档包含 rejected/cancelled/accepted → 本人需处理筛选 → 决策门面板批量标已读（后端 `unreadCount=0` 且门仍 open）与归档视图 → 顶栏提醒收件箱本人需处理与已结束归档筛选；全程 0 `pageerror`、0 API 404。
  - 截图留档位置（已移出项目目录）：`C:\Users\1\AppData\Local\Temp\opencode\beta2-recovery\artifacts\screenshots-30`（30 张 PNG）。
- 既有浏览器回归实测（全部通过）：
  - `verify-workspace-ui.mjs`（78 组截图、十三主题 × 三视图 × 1366/390px、审批取消、项目隔离、草稿、终端等）：通过。
  - `verify-task-feedback.mjs`（首次不轰炸、去重、权限拒绝降级、已读持久化、1440/390 与明暗色、0 pageerror）：通过。
  - `verify-amp-auto-start.mjs`（外部直聊首轮与续轮自动完成）：通过。
  - `verify-agent-sessions.mjs`（外部直聊创建、审批、切换、草稿保留、事件、刷新恢复）：通过。

## 五、已知限制与未验证项

1. 未运行全量 `npm test`（文件清单 180+ 项，耗时长；本次运行了新增测试与上述直接相关单测、5 套浏览器验收）。
2. 老数据若 `pid` 为 NULL 且无 `exit_code`（进程退出但没来得及落库），后端不会自动收尾，必须人工点「确认已停止并解锁」（安全设计：宁可多问一次也不猜进程死了）。
3. `verify` 自动收敛把任务置为 `cancelled`（退入历史归档），真实退出码保留在运行记录与评估文案里，未篡改原 `result` 文本。
4. 直聊任务若原来是 `rejected`（审批拒绝），没有运行副作用风险，可直接在对话继续发送新消息；重试按钮放在 `failed/unknown/blocked/needs_revision/cancelled` 上。
5. 外部直聊模型渠道（如 ACP 原生会话）的 `native_session_id` 续接仍沿用 `createAcpSessionTask` 原路径；本次只解除了 `unknown` 状态锁，不改变 ACP 会话绑定规则。
