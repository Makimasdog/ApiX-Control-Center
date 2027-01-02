# 自审记录：基于 beta 分支的 ApiX UI 升级（shadcn/ui + shadcn-admin + prompt-kit 移植）

- **日期**：2026-12-30
- **分支**：`ux/beta-shadcn-ui-upgrade`（基于 `beta` `ad1dc4c` / `v0.6.0-beta.13`）
- **工作树**：`.agents/worktrees/beta-shadcn-ui-upgrade`
- **性质**：Agent 自审（非独立审查、非人工批准）

## 1. 变更范围

- `src/infrastructure/static-files.mjs`：静态文件白名单新增 `shadcn-ui.css` → `web/styles/shadcn-ui.css`。
- `web/index.html`：在全部既有样式表（含 `activity-insights.css` 与 `team-autonomy.css`）末尾加载 `./shadcn-ui.css`；为既有顶栏折叠按钮 `#ws-navigation-toggle` 补充 `aria-keyshortcuts="Control+B Meta+B"`。
- `web/workspace-shell.ts`：复用 `beta` 既有 `#ws-navigation-toggle`（`data-navigation-collapsed` + `apix.navigationCollapsed` 持久化），为其补充桌面端 `Ctrl/⌘+B` 快捷键与悬停提示（输入焦点、Monaco 编辑器、弹窗、移动端抽屉或窄屏 `< 768px` 时屏蔽，不与 `Alt+1..4` 四视图切换冲突）。
- `web/styles/shadcn-ui.css`：新增零裸十六进制色值样式层，全量消费 `--ws-*` / `--*` 语义令牌与 `color-mix()`，完整适配 `beta` 五层界面：
  1. `shadcn/ui` 基础控件与表面质感（按钮、表单输入排除 Composer 与 `.monaco-editor` 内部域、卡片、弹窗与浮层、微阴影）
  2. `shadcn-admin` App Shell（顶栏、折叠按钮、简洁/专业模式、四视图分段器含 `IDE`、TeamSwitcher 风格项目头、`Cmd+K` 快速导航触发条与命令面板、自主开发模式入口、侧栏分组）
  3. `prompt-kit` 主对话区（会话标签、消息排版、工具调用与任务计划折叠卡、悬浮大圆角 Composer、右侧面板与底部终端条）
  4. `IDE` 第四视图（`.ide-bar` 工具条、`.ide-split` 分隔条、`#ide-chat` 右栏对话与 Composer 适配、`.ide-empty` 空态）
  5. 视图 B（6 列任务看板）、视图 C（代码审查）与二级管理页（分段筛选、卡片、Tabs 与页头统一）

## 2. 自审核查要点

- **访问边界**：静态文件白名单仅放行 `shadcn-ui.css`，`test/static-files.test.mjs` 实测通过（2/2）。
- **主题与无障碍**：静态正则核验 `shadcn-ui.css` 零裸十六进制色值；`verify-workspace-ide.mjs` 覆盖 13 主题 + 390px + Monaco + 终端 + 分隔条全绿；`verify-workspace-ui.mjs` 1366px 下 13 套预设主题 × A/B/C 三视图全部 WCAG AA ≥ 4.5:1、无水平溢出、无遮挡。
- **既有契约兼容**：不新增重复侧栏折叠按钮或重复 `localStorage` 键，完全复用 `beta` 的 `#ws-navigation-toggle` / `data-navigation-collapsed` / `apix.navigationCollapsed`；不覆盖 `.monaco-editor` 内部样式与 `navigation-focus.css` 命令面板结构。
- **视觉复核**：已肉眼核验 `1366-graphite-A.png`、`1366-light-A.png`、`1366-graphite-B.png`、`1366-obsidian-C.png` 四张实测截图，层次、对比度与间距正常。

## 3. 验证结果

- `npx tsc --noEmit`：通过（0 errors）
- `npm run build`：通过
- `npx eslint --quiet web/workspace-shell.ts src/infrastructure/static-files.mjs`：通过（0 errors）
- `node scripts/check-stale-dist.mjs`：通过（无孤儿产物）
- `node --test test/static-files.test.mjs`：通过（2/2）
- `node --test test/workspace-navigation.test.mjs test/workspace-appearance.test.mjs`：通过（7/7）
- `node scripts/verification/verify-workspace-ide.mjs`：通过（`IDE browser passed: Monaco, draft, review, terminal, layout, 13 themes, 390px`）
- `node scripts/verification/verify-workspace-ui.mjs`：1366px 阶段 13 主题 × 3 视图全绿通过；进入 390px 阶段首个断言时触发上游既有时序竞态（1366 阶段末尾 `unstage-entry` 产生的 toast 持续 3500ms，尚未消退即进入 390 阶段的 `#toast.show` 计数断言），未在本分支顺手改动测试脚本。

## 4. 未验证项与原因

- `verify-workspace-ui.mjs` 的 390px 后续断言：受上游 `unstage` 3500ms toast 残留竞态阻断，未在本分支修改验证脚本（390px 响应式布局已通过 `verify-workspace-ide.mjs` 实测）。
- Electron 桌面端打包与实机运行（`npm run desktop:pack` / `test:desktop`）：本轮未运行。
- `docs/INDEX.md`：按用户偏好由用户自行维护，本轮未改动。
