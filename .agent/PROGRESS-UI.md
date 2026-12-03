# PROGRESS-UI（append-only）

## 轮次 1 · 2026-12-03 08:20 · 决策门前端交互
**做了什么**：
- `web/decision-gate-view.ts` 扩展为带交互状态的纯渲染：`foldGates`（审批优先、容量上浮、焦点保活、从不只隐藏一行）、`filterGates/matchGate`（多词 AND）、stale/error/loading、responding、行内 answerError、任务跳转入口
- `web/decision-gate-store.ts` 新增模块级发布/订阅（Symbol token 分槽、幂等发布、单订阅者异常隔离）
- `web/decision-gates.ts` 接入：状态机、搜索防抖 150ms、焦点恢复、stale 保留旧列表、行内失败、跳任务（切页 + 等渲染 + `apix:open-task`）
- `web/index.html` 侧边栏「协作进度」加计数徽标节点；`coordinator.css` 补工具条/失败态/行内状态样式

**证据**：
- `npm run build` 退出 0
- `node --test test/decision-gates-view.test.mjs test/decision-gate-store.test.mjs` → 17 pass / 0 fail
- 连同后端四文件一起跑 → 34 pass / 0 fail
- `npm run check` 全绿（tsc --noEmit、stale-dist、eslint --quiet）

**结论变化**：F1–F6 全部有实现与纯函数/store 测试；浏览器内点击仍未实测。
**下一步**：独立自检复核 6 条，再交付。
