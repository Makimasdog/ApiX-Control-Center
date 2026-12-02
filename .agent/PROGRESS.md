# PROGRESS（append-only）

## 轮次 1 · 2026-12-02 22:36 · 决策门内核
**做了什么**：新增 `src/coordination/decision-gates.mjs`（open/answer/resolve/claimDue/expire/sweepStalls/noteFailure/list/tick）；`schema.ts` 增加 `coordination-decision-gates` 块；8 条单测。
**证据**：`npm run build` 退出 0；`node --test test/decision-gates.test.mjs` → 8 pass / 0 fail。
**结论变化**：G1/G2/G5 的判定逻辑在模块层成立；G4 的回灌回调已具备，但还没有 HTTP 与任务恢复的接线。
**下一步**：接 control-plane 装配、HTTP 路由与协作页 UI。

## 轮次 2 · 2026-12-02 22:47 · 装配 + HTTP + 面板
**做了什么**：
- `control-plane.mjs` 装配 `decisionGates`（record 进事件账本、notify 发 changeBus、onAnswer 触发调度泵重新评估），加 15s 监督定时器，导出 7 个函数。
- `api-routes.mjs` 新增 7 条路由：列表/详情/策略读写/开卡/回答/关闭。
- `web/decision-gate-view.ts` 纯渲染（排序、折叠、转义）；`web/decision-gates.ts` 负责项目解析、轮询、回答；协作页插入「待你拍板」区块；`coordinator.css` 追加样式。
- 测试：视图 6 条、HTTP 闭环 1 条（真实服务 + 真实 SQLite）。
**证据**：
- `npm run build` 退出 0
- `node --test test/decision-gates*.test.mjs` → 15 pass / 0 fail
- `npm run check` 全绿（含 stale-dist 与 eslint --quiet）
- schema 基线已按 `node scripts/schema-snapshot.mjs --boot` 重生成，schema 守卫 9 pass
**结论变化**：G1–G3、G6 达到可运行状态；G4 的 HTTP 幂等已实测（第二次回答返回 `already-decided`）。
**下一步**：跑自检 reviewer，核对 L2/L3 证据；再决定 G4 的「回答后真正重启任务」是否需要单测补强。
