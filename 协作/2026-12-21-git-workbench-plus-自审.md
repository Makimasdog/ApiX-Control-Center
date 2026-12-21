# Git 工作台增强（feat/git-workbench-plus）自审记录

- 日期：2026-12-21
- 分支：`feat/git-workbench-plus`（基于 `312d6f7`）
- 性质：开发者自审（非独立人工批准）

## 审查范围与设计检查

1. **多分支分叉合并图与引用（历史页）**
   - 增量模块：[project-git-plus.mjs](../src/projects/project-git-plus.mjs)（`getCommitGraphLog` / `parseDecorateRefs`）、[project-git-graph.ts](../web/project-git-graph.ts)（`buildCommitGraph` / `renderCommitGraphHtml`）。
   - 使用 `--branches --tags --remotes HEAD --topo-order --decorate=full` 获取全部分支、标签及父提交拓扑，避免分支名含 `/` 时与远端引用混淆。
   - 泳道布局在 SVG 中分离纵向连线与圆点，窄屏（390px）与宽屏（1440px）均无横向溢出。

2. **本地中文提交建议（变更页）**
   - 接口：`POST /api/projects/:id/git/commit-suggestion`（`strictOwner: true`，复用 `requireRepo` 校验仓库边界）。
   - 仅读取本地 `git diff --cached`（`--name-status -z`、`--numstat -z`、`--unified=0`），不调用外部模型、不外发、不自动提交；前端填充可编辑文本框，需人工确认后手动点击提交。

3. **工作树页与 Agent 隔离绑定**
   - 增量模块：[project-git-worktrees.ts](../web/project-git-worktrees.ts)。
   - 复用 `/api/projects/:id/worktrees` 的 `list` / `create` / `import` 接口，保留 `full_access` 权限与路径隔离校验。
   - 通过 `apix:bind-agent-project` 事件切换并绑定目标工作树项目与所选 Agent（`assistant` 或可用 `runtime:` 连接），仅预填新会话，不自动发送或启动付费任务。

## 验证结果

- `npm run build` & `npm run check`（含 `tsc --noEmit`、`node --check`、`check-stale-dist`、`eslint . --quiet`）：待终验运行后以提交信息为准
- 单元测试：`test/project-git.test.mjs`、`test/project-git-plus.test.mjs`、`test/project-worktrees.test.mjs`（已登记至 `package.json` `test` 与 `test:coverage`）
- 浏览器 E2E：`scripts/verification/verify-project-git.mjs`、`scripts/verification/verify-project-git-plus.mjs`（1440px & 390px）
- 未变更 `docs/INDEX.md`、未切分支、未合并/推送/打标签。
