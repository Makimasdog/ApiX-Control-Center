# 参考登记（前端交互，只读，不复制代码/文案/样式）

| 来源 | 具体文件 | 借鉴的机制 |
|---|---|---|
| orca | `src/shared/bots/needs-you-fold.ts` | 折叠容量 `Math.max(CAP, approvals.length)`；`ordered = approvals + 非审批`；折叠状态返回 `{ordered, visible, hidden, folds}` |
| orca | `src/shared/list-overflow.ts` | `visibleWithOverflow(rows, limit, keep)`：被 `keep` 选中的行即使超出 limit 也保留；「从不只隐藏 1 行」 |
| orca | `src/renderer/src/components/bots/bot-needs-you-published.ts` | 模块级 `Map<key, Map<token, count>>` + `Set<listener>`；发布者多、订阅者零 host 读；无发布者返回 null 由调用方回退 |
| orca | `src/renderer/src/components/bots/BotNeedRow.tsx` | `action === null` 时不渲染按钮，改成不可点的 span 并改写副文案；可见的 Open 副本 `aria-hidden tabIndex=-1` 避免双 tab 停靠 |
| orca | `src/renderer/src/components/bots/BotItemsReadFailed.tsx` | stale 与 failed 两档：有旧值显示「显示的是上次读取」+ 重试；无旧值显示「读取失败」+ 重试；容器 `role=alert` |
| t3code | `apps/web/src/components/chat/ChildThreadApprovals.tsx` | 回答中 `isResponding` 全按钮 disabled；失败只在卡片内 `role="alert"` 显示，不影响其它卡片 |
| t3code | `apps/web/src/components/chat/ComposerPendingApprovalActions.tsx` | 主按钮并排、其余进 More 菜单；有 warning 的选项加图标与 tooltip |
| codeg | `src/components/tasks/task-search.ts` | 多词按空白切分后 AND；`#12` 精确编号特判 |
| codeg | `src/components/tasks/task-list.tsx` | 空结果两层文案：有查询词 → 「没有与 X 匹配的」；否则 → 「没有符合筛选条件的」 |

不借鉴：品牌色值、图标、文案原文、字体。
