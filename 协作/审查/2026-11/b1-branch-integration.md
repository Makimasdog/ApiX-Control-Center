# B1 四分支临时集成验收

主工作区分支 `chore/b1-branch-integration`，基线 `fe7702e`。按 `1a5a8c4`、`2742082`、`78dc84d`、`6279717` 依次对当前集成头执行 `git merge-tree --write-tree`。第一条快进，后三条保留双亲合并历史。以下为本轮自审记录。

| 源提交 | 逐次试算与处理 |
| --- | --- |
| `1a5a8c4` 会话撤销 | 无冲突，快进。撤销预览、确认和文件状态测试随源提交引入。 |
| `2742082` 执行方式授权出处 | `test/coding-http.test.mjs` 合并授权出处和撤销前后断言。`web/assistant.ts` 保留两块面板、事件处理和清理，授权块沿用签名缓存，轮询内容未变时复用降级按钮。`web/styles/assistant.css` 保留两组样式。合并 `fd69904` 前相关回归 97 项通过。 |
| `78dc84d` 输入框项目名 | `web/assistant.ts` 保留撤销状态与授权块清理，将项目名刷新接到 `setProjectName`。`web/styles/assistant.css` 叠加项目名样式。合并 `f7005e7` 前相关回归 114 项通过。 |
| `6279717` 环境变量供应商导入 | 无冲突。自审检查候选白名单、预设 ID、服务端密钥存储、重复导入和公开响应。生产 HTTP 回归增加假密钥断言，覆盖候选、导入、重复、列表及空选择拒绝。 |

## 最终集成树验证

- `package.json` 的 `test` 和 `test:coverage` 各含 92 条测试文件路径，分别等于 `main` 与四条源分支对应清单的并集，路径均存在。
- 以下静态检查均通过。`package.json` 另做并集检查，`web/styles/assistant.css` 做样式自审。

```bash
node node_modules/typescript/bin/tsc --noEmit
npm run build
node node_modules/eslint/bin/eslint.js --quiet --no-warn-ignored -- \
  control-plane.mjs src/assistant/assistant-coding.ts src/assistant/assistant-loop.ts \
  src/coordination/permissions.ts src/coordination/workflow.ts \
  src/infrastructure/api-routes.mjs src/models/agent-providers.mjs \
  test/agent-providers.test.mjs test/coding-harness.mjs test/coding-http.test.mjs \
  test/session-undo.test.mjs test/workflow.test.mjs web/assistant.ts web/provider-center.ts
```

两组回归在暂存树导出的临时副本完成。副本复用本机 `node_modules`，先运行 `npm run build` 生成 `dist`。测试进程仅继承下列 Windows 运行变量并清空消息渠道，副本无真实 `.env`，HTTP 用例使用假密钥与临时数据。测试后逐文件核对归档副本与暂存树一致，本记录的补充是验证后唯一的改动。

Git Bash 复现命令如下。第一组 140 项通过，第二组 5 项通过，两组均为 0 失败、0 跳过。

```bash
env -i PATH="$PATH" SYSTEMROOT="$SYSTEMROOT" WINDIR="$WINDIR" TEMP="$TEMP" TMP="$TMP" COMSPEC="$COMSPEC" PATHEXT="$PATHEXT" APIX_MESSAGE_CHANNELS='' \
  node --test --test-concurrency=1 --test-reporter=tap \
  test/agent-providers.test.mjs test/assistant-loop.test.mjs test/coding-files.test.mjs \
  test/coding-http.test.mjs test/coding-view.test.mjs test/conversation-ui.test.mjs \
  test/execution-control.test.mjs test/execution-ui.test.mjs test/model-credentials.test.mjs \
  test/session-undo.test.mjs test/static-files.test.mjs test/workflow.test.mjs

env -i PATH="$PATH" SYSTEMROOT="$SYSTEMROOT" WINDIR="$WINDIR" TEMP="$TEMP" TMP="$TMP" COMSPEC="$COMSPEC" PATHEXT="$PATHEXT" APIX_MESSAGE_CHANNELS='' \
  node --test --test-concurrency=1 --test-reporter=tap \
  --test-name-pattern='^(Assistant HTTP choice survives refresh and default permission asks before a side effect|manager aborts tool-enabled inference when project permission is revoked|full access requires explicit worker permission; automatic dispatch and permission revocation are enforced|provider center scopes worker credentials and tracks API channel without reporting subscription balance: (codex|claude))$' \
  test/coordinator.test.mjs
```

未运行全量测试、覆盖率统计或真实浏览器验收。本轮验收范围为受影响回归，`coordinator` 仅运行上述名称子集。
