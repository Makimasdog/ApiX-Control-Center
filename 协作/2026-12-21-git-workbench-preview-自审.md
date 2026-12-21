# Git 工作台预览整合（feat/git-workbench-preview）自审记录

- 日期：2026-12-21
- 分支：`feat/git-workbench-preview`（工作树 `E:/Projects/wyy/ApiX-Control-Center/.agents/worktrees/git-workbench-preview`，基线 `a021cd3`，即 `312d6f7` + `feat/git-workbench-plus`）
- 性质：编码 Agent 自审（非独立审查、非人工批准；未启动子 Agent）
- 整合方式：未使用项目 `git merge` / 切分支 / 推送 / 标签，仅将三条来源分支相对 `312d6f7` 的增量以 `git diff` 补丁与手动接线应用到本工作树；来源分支与 `main`、`docs/INDEX.md` 未改动。

## 一、整合范围

### 1. 来源增量应用
- `feat/git-sync-panel`（`eb2b70f`）：`control-plane.mjs`（导出 `projectGitSync`）、`src/infrastructure/routes-projects.mjs`（`git/sync|fetch|pull|push`）、`src/projects/project-git-sync.mjs`、`web/project-git-sync.ts`、`scripts/verification/verify-project-git-sync.mjs`、`test/project-git-sync.test.mjs`、`web/styles/design-system.css`（同步区 36 行）。
- `feat/git-stash-merge`（`f6caf75`）：`src/infrastructure/routes-projects.mjs`（`git/merge|merge/continue|conflict|conflict/resolve|stashes|stash/save|stash/apply`）、`src/projects/project-git-stash-merge.mjs`、`src/projects/project-git.mjs`（`readMergeAndStashState`、`stateToken` 纳入 `mergeHead` 与顶部储藏哈希、分支返回完整 `oid`、导出合并/冲突/储藏方法）、`web/project-git-stash-merge.ts`、`web/styles/design-system.css`（合并/储藏/冲突 33 行）、`scripts/verification/verify-project-git-stash-merge.mjs`、`test/project-git-stash-merge.test.mjs`。
- `feat/git-tui`（`e2bea05`）：`src/tui/git-panel.mjs`、`src/tui/client.mjs`、`src/tui/commands.mjs`、`src/tui/editor.mjs`（`/git` 子命令补全）、`src/tui/main.mjs`、`src/tui/view.mjs`、`test/tui-git.test.mjs`。

### 2. 公用文件手动合并
- `src/projects/project-git.mjs`：保留预览的 `getCommitGraphLog` / `generateLocalCommitSuggestion`，接入 `createProjectGitStashMerge` 与完整 `oid`。
- `web/project-git.ts`：保留提交图、提交建议、工作树页（`changes|branches|stashes|history|worktrees` 五标签），接入同步区 `mountProjectGitSync`、合并确认框/进行中状态条、储藏页、三方冲突解决器；`setProject` 重置全部状态并调用 `syncController.setProject`；写操作后刷新同步区。
- `web/styles/design-system.css`：`.git-subtabs` 由 4 列改 5 列，`.git-subtab` 加 `min-width:0; overflow:hidden; text-overflow:ellipsis` 保障 390px 五标签可达；并入同步、储藏、合并、冲突、工作树、提交图样式（逐类名核对无缺失）。
- `package.json`：`test` 与 `test:coverage` 追加 `test/project-git-sync.test.mjs`、`test/project-git-stash-merge.test.mjs`、`test/tui-git.test.mjs`；`test:tui` 追加 `test/tui-git.test.mjs`。显式清单共 146 个测试文件（`test`/`test:coverage`）与 12 个（`test:tui`），逐个核对文件存在，0 缺失；预览既有 `test/project-git-plus.test.mjs`、`test/project-worktrees.test.mjs`、`test/project-git.test.mjs` 保留。
- `control-plane.mjs` / `src/infrastructure/routes-projects.mjs`：保留预览的 `git/log?limit=40`、`git/commit-suggestion` 路由，追加 7 条储藏/合并路由与 4 条同步路由，全部 `strictOwner: true`。

## 二、语义核验结论

1. **工作树创建与实际 Agent 执行绑定**：工作树页创建/导入独立工作树后，绑定动作仅切换项目并预填会话 Agent（`apix:bind-agent-project`），不自动创建任务（`/api/snapshot` 中绑定项目任务数为 0）。绑定后由真实页面提交一轮任务，探针记录 `cwd` 为工作树项目目录（`data/project-worktree-<uuid>`）、`APIX_PROJECT_ID` 为工作树项目 ID、`APIX_AGENT_ID` 为所选 `runtime:codex`，未落在源项目目录；任务状态 `completed`。
2. **项目隔离权限**：源项目降为 `read_only` 后工作树项目仍为 `full_access`；工作树项目降为 `read_only` 后 `/api/agent-sessions/turns` 返回 400「只读」；恢复源项目权限不影响工作树项目只读状态。Git/同步/储藏/工作树接口均按项目 ID 校验 `full_access` 与目录一致性（单测覆盖）。
3. **同步确认与目标变化重确认**：服务端校验 `confirmed===true`、`expectedProjectId/Branch/Head/Remote/Upstream/TargetFingerprint`；浏览器打开确认框后把远端同名改址到第二个本地 bare 仓，点击确认被拦截且第二 bare 仓 `show-ref` 为空；单测覆盖改 URL、改 `pushurl`、改上游分支、改 pushurl 列表、分叉拒绝 Pull/Push、钩子拒绝、只读权限拒绝。
4. **多目标 / mirror**：`pushUrlCount > 1` 与 `remote.<name>.mirror=true` 时服务端 `pushRemote` 拒绝，浏览器同步区禁用 Push 并显示「多个推送目标」/「mirror」警示（390/1440 实测）；`push.followTags=true` 时标签未被推送（单测）。
5. **合并冲突与储藏 OID**：合并前校验 `confirm`、干净树、`expectedState`、`expectedTargetHead`（同名分支被外部移动后旧 OID 拒绝）；冲突时返回 `MERGE_HEAD`，三方解决校验 `expectedWorkingHash` 并拦截残留冲突标记；储藏应用绑定 `expectedHash`，stash 序号漂移（外部新增储藏）时旧 `stash@{0}` + 旧 OID 被拒，刷新后以 `stash@{1}` + 原 OID 精确应用且记录保留。
6. **终端 /git**：`/git` 帮助、子命令补全、真实隔离仓库全流程（status/diff/stage/unstage/commit 取消与确认/log/branch create/switch）、只读权限拒绝写入、严格所有者鉴权 401、ANSI 转义、陈旧 `expectedState` 拒绝、不向模型发送内容（`h.calls.length===0`）。
7. **390px 标签可达性**：5 个标签 `变更/分支/储藏/历史/工作树` 在 390px 与 1440px 均 `checkVisibility=true`、位于视口内、`scrollWidth===clientWidth` 无截断，逐一点击切换 `aria-selected=true`，页面无横向溢出。

## 三、验证结果（最终工作树状态）

运行环境：Windows x64，Node v24.22.1，Git 2.52.0.windows.1，Playwright（`PLAYWRIGHT_BROWSERS_PATH=D:/DevCache/ms-playwright`，chromium headless）。全部仓库均为临时目录自建隔离仓库与本地 bare 仓，未触达真实远端。

- `npm run build`：通过（0 错误）。
- `npm run check`（含 `tsc --noEmit`、`node --check`、`check-stale-dist`、`eslint . --quiet`）：通过，`stale-dist` 无孤儿产物，0 错误 0 警告。
- 新增单测 + 原 Git 测试：`node --test --test-concurrency=2 test/project-git.test.mjs test/project-git-plus.test.mjs test/project-worktrees.test.mjs test/project-git-sync.test.mjs test/project-git-stash-merge.test.mjs test/tui-git.test.mjs` → **9/9 通过**。
- 受影响 TUI 测试：`node --test test/tui-git.test.mjs test/tui-editor-plus.test.mjs test/apix-tui-view.test.mjs test/apix-tui.test.mjs test/tui-quick-model.test.mjs test/tui-stream-view.test.mjs test/tui-turn-stream.test.mjs test/tui-conversation.test.mjs test/tui-sessions.test.mjs test/tui-usage.test.mjs test/provider-discovery.test.mjs test/chat-baseline.test.mjs`（含 `test:tui` 全清单）→ **106/106 通过**。
- 浏览器端到端（每套 390px & 1440px，0 `pageerror`，无横向溢出）：
  - `node scripts/verification/verify-project-git.mjs`：通过。
  - `node scripts/verification/verify-project-git-sync.mjs`：通过。
  - `node scripts/verification/verify-project-git-stash-merge.mjs`：通过。
  - `node scripts/verification/verify-project-git-plus.mjs`：通过。
- 补充自建隔离核验（临时脚本，未纳入提交，位于被忽略的 `.tmp/verification/`）：
  - 5 标签 390/1440 可达与切换：通过。
  - 绑定工作树后真实 Agent 执行 cwd/项目/Agent 与项目权限隔离：通过。
  - 多 pushurl 与 mirror 浏览器 Push 禁用与警示（390/1440）：通过。
- 证据与截图路径（均被 `.gitignore` 的 `.tmp*/` 忽略）：
  - `.tmp/verification/project-git/`
  - `.tmp/verification/project-git-sync/`
  - `.tmp/verification/project-git-stash-merge/`
  - `.tmp/verification/project-git-plus/`
  - `.tmp/verification/tabs-check/`、`.tmp/verification/bind-exec/`、`.tmp/verification/sync-multi/`

## 四、已知限制与未验证项

- 未在 POSIX、Electron 桌面端打包窗口运行；未运行全量 `npm test` 套件（仅运行受影响的 Git/TUI/工作树/同步/储藏测试与 4 套浏览器验收）。
- 同步与合并只操作隔离本地 bare 仓/本地仓库，未验证真实网络远端（按任务约束禁止触达）。
- 绑定后的 Agent 执行探针使用假 Codex 入口脚本验证 cwd/环境变量/任务落点与权限隔离，未启动真实付费模型。
- 按任务约束保留 `docs/INDEX.md` 原状未修改；未合并、未推送、未打标签、未改动全局配置与来源分支。
- 未修改 `src/tui/git-panel.mjs` 与各来源新增模块源码（与来源分支逐文件 `cmp` 一致），仅做接线与样式/测试清单整合。
- 补充核验的临时脚本位于 `.tmp/verification/`，未纳入版本库；如需长期回归可后续迁移到 `scripts/verification/`。
