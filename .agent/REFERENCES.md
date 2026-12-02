# 参考登记（只读，不复制代码/字符串/注释）

| 来源 | 具体文件 | 借鉴的机制 |
|---|---|---|
| https://github.com/stablyai/orca | `src/main/runtime/orchestration/workers/approvals/terminal-worker-approval-hold.ts` | 审批 hold 的 CAS 状态机：`open → answering → answered → closed`，只有从 open 出发的一步能写决定 |
| https://github.com/stablyai/orca | `src/shared/bots/bot-now.ts`、`src/shared/bots/needs-you-fold.ts` | 待办来源收敛为 `waitsOnOwner`（blocked/waiting/permission）；折叠上限 5，审批行永不折叠且置顶 |
| https://github.com/stablyai/orca | `src/shared/orchestration/approvals/worker-approval-payload.ts` | `WorkerApprovalAnswerer` 来源枚举（person/coordinator/auto/worker-ended/unknown），用于区分谁答的 |
| https://github.com/pingdotgg/t3code | `apps/server/src/orchestration-v2/Orchestrator.ts`（dispatchRuntimeRequestRespond） | 回答前校验 `status==='pending'`，只认第一次回答；拒绝路径带 feedback |
| https://github.com/pingdotgg/t3code | `packages/contracts/src/providerPolicy.ts` | 权限档位等级比较（rank 表）——本次仅参考，不落地 |
| https://github.com/spacering-net/codeg | `src-tauri/src/db/entities/work_task.rs` | 任务状态机里 `awaiting_input` 的定位：卡住不等于失败，单独成态 |
| https://github.com/spacering-net/codeg | `src-tauri/src/work_task/engine.rs`（track_request / flip_awaiting） | 挂起请求集合空↔非空决定是否进入等待态，避免反复抖动 |
| https://github.com/KKKKhazix/agent-autoloop | `kernel/decide.ts` | 打扰阈值：连续失败 3 次发卡、10 次取消；重发分钟表 0/1/3/7/15/25/35/45/55；57 分钟放弃投递 |
| https://github.com/KKKKhazix/agent-autoloop | `kernel/due.ts` | 租约 5 分钟、离线 10 分钟，超时各开一张卡 |
| https://github.com/KKKKhazix/agent-autoloop | `kernel/query.ts`（cardView） | 卡片对外的白名单字段，内部字段不外泄 |
| https://github.com/KKKKhazix/agent-autoloop | `protocol/rules.ts` | `rule.tell = always/needed/never` 的打扰策略 |

不借鉴：品牌资源、界面文案、图标、字体、许可证文件。
