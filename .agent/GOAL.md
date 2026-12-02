# GOAL（冻结于 2026-12-02 22:55，基线 bbdcd7c）

主题：**人工决策门（Decision Gate）**——把「agent 停在等人」变成可枚举、可去重、可节流、可回答的队列，
并让「什么时候该打扰人」有明确阈值。参考实现覆盖 orca / t3code / codeg / agent-autoloop。

| 编号 | 目标一句话 | 对标机制 | 验收等级 | 涉及文件 | 状态 |
|---|---|---|---|---|---|
| G1 | 决策门数据层与状态机：`decision_gates` 表 + open→answering→answered/expired/closed，同一 `gate_key` 活跃期只允许一条 | orca `terminal-worker-approval-hold.ts` 的 CAS 状态机；autoloop `cards.key` 去重 | L2 | `src/coordination/decision-gates.mjs`、`src/infrastructure/schema.ts` | done |
| G2 | 打扰判定：连续失败 3 次才开卡、10 次关闭；租约 5 分钟无心跳、离线 10 分钟各开一张；重发按 0/1/3/7/15/25/35/45/55 分钟退避，57 分钟放弃投递 | autoloop `kernel/decide.ts` 常量（MAX_ATTEMPTS=10、RESEND_AT、RESEND_WINDOW=57min）、`kernel/due.ts`（RUN_LEASE=5min、OFFLINE_AFTER=10min） | L3 | `src/coordination/decision-gates.mjs` | done |
| G3 | 待办投影：`attentionCount` 计数、审批类恒排最前且永不折叠、其余折叠上限 5、按创建时间升序 | orca `bot-now.ts`（waitsOnOwner）、`needs-you-fold.ts`（NEEDS_YOU_CAP=5，审批行永不折叠） | L3 | `src/coordination/decision-gates.mjs` | done |
| G4 | 回答回灌：只认第一次回答（CAS + version），写入 `answered_by` 来源枚举，重复回答返回 `changed:false`，回答后回调恢复挂起任务 | t3code `Orchestrator.dispatchRuntimeRequestRespond` 校验（pending / 只认一次）；orca `WorkerApprovalAnswerer` | L3 | `src/coordination/decision-gates.mjs`、`control-plane.mjs` | done |
| G5 | 打扰策略：按项目配置 `tell = always/needed/never` 与重发退避表，never 时不进投影、always 时连完成通知也开卡 | autoloop `rule.tell`、`defaultChannels` | L2 | `src/coordination/decision-gates.mjs`、`src/infrastructure/schema.ts` | done |
| G6 | UI 入口：协作进度页新增「待你拍板」区块，显示计数徽标、审批行置顶、点开可回答并即时刷新 | orca `BotNeedsYouSection.tsx` + `botNeedsYouCount` 发布 | L2 | `web/decision-gates.ts`、`web/index.html`、`web/coordination.css` | done |

## 冻结纪律
- 条目只增不减；做不动标 `blocked` 并写原因，保留在册。
- 每条完成后必须留下证据：命令 + 真实输出，或测试名 + 断言结论。

## 不适用（对齐说明）
- autoloop 的无人值守调度模型（agent 自行从事件流接活、无人在环）与 ApiX 的「人复核 + 验收问责」冲突，只取其「何时打扰」阈值。
- orca 的多终端 worker 舰队依赖 Electron 终端 pane，ApiX 的执行单元是 task/run，故只取状态机与注意力投影，不取其终端选择器。
- t3code 的 four-mode 权限档位需要 provider 侧 permissionMode 映射，ApiX 当前 provider 无该能力位，暂不落地，记入后续。

## 修订注记（2026-12-02 23:08）
- G1 原文写「open→answering→answered」，自检发现 `answering` 没有写入点、是不可达状态，已删除；实际状态机为 open→answered/closed/expired。条目目标未变（数据层与状态机 + 活跃期唯一）。
- G6 涉及文件实际是 `web/styles/coordinator.css`（原文误写 `web/coordination.css`）。
- G6 的浏览器内点击尚未实测（本机无 playwright），证据为：视图纯函数单测 7 条、静态资源 200、挂载代码静态审查。
