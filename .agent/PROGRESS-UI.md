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

## 轮次 2 · 2026-12-03 08:44 · 按自检结论修六处
**打回项**：F3 L2 不成立（跳任务自匹配成无限循环）；F1/F5/F4 有运行真值缺陷（展开不可收、成功后不重绘、resolveProject 在 try 外）；双端折叠规则不一致。
**修了什么**：
- `jumpToTask` 只在 `#page-missions` 内找按钮 + 一次性 `jumping` 标记 + 失败面板提示；`agent-os.js` 的 `apix:open-task` 监听同样限定 scope
- 展开态改为只控制 `<details open>`，`folds` 保持，用户可点回收起
- 无筛选时直接沿用后端 `visible/hidden`（`guardHidden` 只做焦点提升与「只藏一行」保护），有筛选才重折
- `answer/resolve` 的 `finally` 无条件重绘，成功路径不再停在「处理中」
- `resolveProject()` 挪进 try，连项目都解析不出也走错误态
- 行内输入改为按行存 `drafts`，重绘回填；`changed:false` 时把后端 reason 翻成行内提示
- stale 横幅显示具体错误原因
**证据**：`node --test` 五文件 → 36 pass / 0 fail；`npm run check` 全绿；新增用例「有筛选才重折」「行内草稿与面板提示」。

## 轮次 3 · 2026-12-03 08:42 · 二次自检后收尾
**复核结论**：#1/#2/#3/#5/#6 已修；#4 部分修（`/api/snapshot` 非 2xx 时仍静默隐藏）。
**修了什么**：
- `resolveProject()` 对非 2xx 抛错，走 stale/error 分支，不再与「确实没有项目」混成空串
- 门消失后修剪 `drafts`；`responding` 在 `refresh` 前先清，避免新列表闪一帧「处理中」
**证据**：`node --test` 五文件 → 36 pass / 0 fail；`npm run check` 全绿；静态资源冒烟全 200，页面含 `#decision-gate-badge`，脚本含 `page-missions` scope，CSS 含 stale 样式。
