# Beta2 同版集成与直聊入口联调（自审）

- 性质：**自审**（非独立审查或人工批准）
- 分支：`chore/beta2-preview`（基线 `4871986`）
- 工作树：`E:/Projects/wyy/ApiX-Control-Center/.agents/worktrees/beta2-preview`
- 任务：`gtask_a66687c341`（打通两个直聊入口并验收历史卡死场景）

## 一、集成方式与范围

以补丁 + 手工接线把四个来源分支相对 `beta`（`4871986`）的已提交增量放入本工作树，未执行 `git merge`、未改四个来源工作树：

- `fix/beta2-direct-chat`（7bef25e）：外部直聊独立消息链、SSE、审批/停止/重试、显式开发任务入口。
- `fix/beta2-stream`（a0f8cde）：主对话 SSE 流式正文/公开进度/公开摘要、即发即清与乐观发送、契约噪音收敛、去掉输入框上方独立思考条。
- `fix/beta2-recovery`（2907b01）：看板六列与就地恢复动作、`unknown` 原地核实/确认停止解锁/重试/放弃、决策门与提醒治理。
- `fix/beta2-updates`（5fc3f07）：更新检查区分私有仓 404/不可见与通道状态，显式 gh 只读授权，Beta 不降级，布局修复。

共享文件手工并集：

- `package.json`：`test` / `test:coverage` 合并新增 `test/direct-chat.test.mjs`、`test/assistant-stream.test.mjs`、`test/task-recovery-actions.test.mjs`；脚本并集包含 `test:ui:direct-chat`、`test:ui:assistant-stream`（含 pretest）、`test:ui:task-recovery`、`test:ui:updates`（含 pretest）、`test:ui:beta2-preview`（含 pretest）；`test:ui:browser` 修正分隔并以 `&& node ...` 追加新增验收脚本。
- `control-plane.mjs`：直聊服务、`onSummary` 透传、恢复动作/决策门导出与 `unknown` 判定并集。
- `web/agent-os.js`：直聊页挂载、异常恢复卡与直聊线程打开事件并集。

## 二、联调改动（本工作树）

1. **主工作台统一输入区选外部 Agent 改为共用独立直聊消息链**（`web/assistant.ts`、`web/agent-os.js`）
   - 默认“新建外部直聊”发送改为 `POST /api/projects/:id/direct-chat/messages`，不再调用 `/api/agent-sessions/turns`，不创建看板任务。
   - 目标选择器列出同项目、同 Agent 的独立直聊线程（`thread:<id>`）用于安全续接；旧任务会话仍以 `legacy:<id>` 列出并可显式续接，沿用旧任务/审批管线；显式“发起开发任务”入口、审批与工作流保持。
   - 即发即清：点击发送立即清空输入框与外部草稿槽；失败时若输入框为空自动回填原草稿，若用户已输入新内容则保留新输入并提示原草稿已保留。
   - 旧 `unknown`：主入口选择旧任务会话遇到 `TASK_PREVIOUS_UNKNOWN/STOPPING` 时回到原会话，由原处恢复卡（或看板）核实/确认停止后解锁继续；不自动重放、不伪造停止。
   - `web/agent-os.js` 新增 `apix:open-direct-chat-thread` 处理，主入口发送后直接打开对应直聊线程。
   - `api` 辅助错误附带 `code/status`，便于识别 409 旧运行锁。
2. **普通非工程问答不再只靠白名单**（`src/assistant/assistant-loop.ts`）
   - `ordinaryChat` 保留工程词与明确执行指令排除，其余不含工程/工作区指向的通用咨询与创作请求按聊天延后基线；写入/命令/委派/验收工具仍在副作用前强制补建基线并走完整验收，聊天中意外发起写操作仍被冻结……
   - 新增单测覆盖“帮我想城市/写一句鼓励的话/讲一下光合作用/介绍咖啡豆/总结一天/猫为什么晒太阳”等非白名单问答零快照零契约噪音，同时工程写入请求仍触发审批。
3. **320px/390px 对话工具栏**（`web/styles/design-system.css`）
   - 窄屏顶栏与工具栏允许换行并能收缩，保留 `verify-ui` 320px 原断言与 390px 检查点，底部输入区不被遮挡。
4. **旧关键回归修复**
   - `web/workspace-shell.ts`：观察目标（Git 分支胶囊/变更徽标）在旧模拟页面未挂载时做空值保护，修复基线已有的 `verify-external-agents` 两个 `MutationObserver.observe` 类型错误（真实页面行为不变）。
   - `scripts/verification/verify-workspace-continuity.mjs`：外部目标用例改为独立直聊线程 + 旧任务会话历史；文件预览改用当前编辑器的 `[data-editor-path]` 断言（替换已失效的 `.file-preview-code-wrap`）。
   - `scripts/verification/verify-workspace-ui.mjs`：主输入框外部 Agent 发送断言改为独立直聊链 + 不建任务 + 审批生效；显式任务入口改为通过“发起开发任务”对话框验证仍走旧任务/审批管线。
5. **新增交叉验收脚本**（`scripts/verification/verify-beta2-preview.mjs`，已登记 `test:ui:beta2-preview` 与 `test:ui:browser`）
   - 覆盖：主入口慢响应首段实时可见与即发即清、工具/公开进度入消息流且不渲染协议内部推理原文、主入口失败恢复不覆盖新输入、Pi 失败重试解除与畸形事件恢复、两入口共同 20 轮续接、看板不积累、真实隔离项目权限（只读/逐次确认批准前 0 进程/拒绝/主入口审批）、旧 `unknown` 一键定位看板、一键新建外部直聊、原地确认停止后异常项消失并可继续发送。

## 三、自审发现并修复

1. `package.json` 并集初版把各分支长命令追加成裸路径，漏了 `&& node` 分隔；已修正 `test:ui:browser` 并核验 `test`/`test:coverage` 164 个文件全部存在、新增单测均已登记。
2. `verify-external-agents` 在基线工作树即失败（旧模拟页缺少动态面板节点，`workspace-shell` 对空节点 observe 抛错）；加空值保护后本工作树与真实页面均通过。
3. `verify-workspace-continuity` 的 `.file-preview-code-wrap` 选择器在当前编辑器版本已失效（基线既有）；改为断言当前编辑器 `[data-editor-path]` 恢复。
4. 主入口慢响应期间若用户继续输入，成功回调不再覆盖输入框；失败回填同样只填空输入框。
5. 直聊线程列表加载与目标选择保持同项目、同 Agent 过滤，跨项目不串；切换项目后自动刷新。
6. 未改 `docs/INDEX.md`（房间规则禁止）；四个来源工作树未改动，未合并/未推送/未打 tag。

## 四、验证结果（本工作树实测）

- `npm run build`：通过。
- `npm run check`（`tsc --noEmit`、核心 `.mjs/.js` `node --check`、`check-stale-dist.mjs`、`eslint . --quiet`）：通过。
- 单元测试批次：344 pass / 0 fail / 0 cancelled（`direct-chat`、`assistant-stream`、`task-recovery-actions`、`app-updates`、`chat-baseline`、`decision-gates*`、`task-feedback`、`assistant-loop`、`assistant-inference`、`conversation-ui`、`html`、`static-files`、`http-handler`、`external-runtimes`、`schema-consistency`、`workspace-appearance`、`model-backend`、`model-request`、`token-usage`、`prompt-projection`、`tui-turn-stream`、`tui-conversation`、`assistant-completion-evidence`）；补充通用问答单测后复跑 `assistant-stream` + `chat-baseline` 24 pass。
- 浏览器/验收实测全部通过：
  - 新增 `verify-beta2-preview.mjs`（交叉验收，含两入口/权限/异常项全链路）。
  - `verify-direct-chat.mjs`、`verify-assistant-stream.mjs`（14 项）、`verify-task-recovery.mjs`、`verify-app-updates.mjs`。
  - 旧关键回归：`verify-workspace-ui.mjs`（78 组截图）、`verify-ui.mjs`（72 用例，含 320px）、`verify-workspace-continuity.mjs`、`verify-agent-sessions.mjs`、`verify-amp-auto-start.mjs`、`verify-assistant-workbench.mjs`（29 用例）、`verify-task-feedback.mjs`、`verify-external-agents.mjs`、`verify-session-tools.mjs`。
- 全部验证隔离运行：仅本机假 Pi/假 gh/假供应商、隔离临时项目与数据目录，无真实外部 CLI 账号、真实个人数据、真实 GitHub 或付费模型调用。

## 五、已知限制与未验证项

1. 未运行全量 `npm test`（清单 164 项串行耗时长），已运行上述相关单测与 13 套浏览器验收。
2. 未访问真实外部 Agent CLI/个人账号/付费模型；真实权限与进程隔离仅通过本地隔离项目、模拟 Pi 进程和本机 HTTP 验证。
3. 旧任务会话未解除 `unknown` 前仍禁止发送，需在原会话恢复卡或看板人工确认停止后继续（安全设计，不自动重放）。
4. 主入口选择旧任务会话续接仍走旧任务/审批管线（历史任务语义）；默认新建与直聊线程续接全部走独立直聊消息链。
5. 未合并、未推送、未打 tag、未改 `docs/INDEX.md`。
