# GOAL-UI（冻结于 2026-12-03 00:00，基线 02282b9）

主题：**决策门的前端交互**。上一轮把「等人」做成了实体，这一轮让它像参考项目那样好用：
折叠不丢焦点、计数全局同步、点行直达上下文、失败不吞列表、回答有进行态、能筛能搜。

| 编号 | 目标一句话 | 对标机制 | 验收等级 | 涉及文件 | 状态 |
|---|---|---|---|---|---|
| F1 | 折叠时保活焦点行，且「从不只隐藏 1 行」；审批行超出上限时容量跟着涨 | orca `shared/bots/needs-you-fold.ts:22-41` + `shared/list-overflow.ts:12-24` 的 `keep` 谓词与 `visibleWithOverflow` | L3 | `web/decision-gate-view.ts` | pending |
| F2 | 待办计数做成模块级 external store：面板发布、侧边栏订阅，切换项目即时更新，无发布者时回退 | orca `bot-needs-you-published.ts:7-70`（Symbol token 分槽 + `useSyncExternalStore`） | L3 | `web/decision-gate-store.ts`、`web/decision-gates.ts`、`web/index.html` | pending |
| F3 | 点行直达它被问的地方：有任务就跳任务详情，没有就渲染不可点的行并说明去哪看 | orca `BotNeedRow.tsx:129-176`（`action===null` 降级为 span + 「open it where it runs」） | L2 | `web/decision-gate-view.ts`、`web/decision-gates.ts` | pending |
| F4 | 刷新失败不吞列表：有旧数据出 stale 横幅 + 重试；从未成功才整块错误态；空态与错误态分开 | orca `BotItemsReadFailed.tsx:10-27`、`bot-host-read-store.ts:344-347` 的 `refreshFailed = value && failed` | L3 | `web/decision-gate-view.ts`、`web/decision-gates.ts` | pending |
| F5 | 回答的进行态与失败回显：该行按钮 disabled + 「处理中」；失败在行内 `role=alert` 显示且不清空输入 | t3code `ChildThreadApprovals.tsx:66-95`（`isResponding` + 行内 `role="alert"`） | L3 | `web/decision-gate-view.ts`、`web/decision-gates.ts` | pending |
| F6 | 待办可筛可搜：按类型过滤 + 多词 AND 搜索；空结果区分「无匹配」与「没有待办」 | codeg `task-search.ts:33-52`（多词 AND）+ `task-list.tsx:93-100`（两层空态文案） | L2 | `web/decision-gate-view.ts` | pending |

## 冻结纪律
- 条目只增不减；做不动标 blocked 并写原因。
- 每条证据必须是「测试名 + 断言结论」或「真实命令输出」。

## 与上一轮的关系
- 数据层/HTTP 不动（`src/coordination/decision-gates.mjs` 不改），本轮只改前端与视图纯函数。
- 上一轮遗留的「浏览器内点击未实测」本轮用纯函数 + store 测试补齐可验证部分，仍不启动浏览器。
