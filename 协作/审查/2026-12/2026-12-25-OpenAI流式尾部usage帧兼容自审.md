# OpenAI 流式尾部 usage 帧兼容修复自审 · 2026-12-25

- **分支**：`fix/openai-stream-trailing-usage`（基线：`beta@8b1f179`）
- **审查性质**：自审（非独立审查或人工批准）
- **问题现象**：通过 `openai-completions` 协议调用本机网关 `http://127.0.0.1:3425/v1` 的 `group/free-model` 发送「你好」时，模型已完整生成回复并返回用量，但 ApiX 提示「模型流被截断或包含未提供的工具」并进入「任务需要检查」。
- **根因**：`src/models/model-request.ts` 为 `openai-completions` 启用了 `stream_options: { include_usage: true }`。部分 OpenAI 兼容网关在 `finish_reason: "stop"` 结束帧之后追加的尾部 `usage` 帧中，未发送标准的 `"choices": []`，而是重复携带了一个空内容的 `choices[0]`（`delta: { role: "assistant", content: "" }, finish_reason: "stop"`）。`src/models/model-backend.ts` 在 `complete` 置为 `true` 后直接对任意后续 `choices[0]` 抛错，导致正常回答在 `[DONE]` 前被中止丢弃。

## 修改范围

- `src/models/model-backend.ts`：`openai-completions` 流式分支在 `complete === true` 之后，仅当后续 `choices[0]` 包含非空正文、工具调用、非 `stop` 的 `finish_reason` 或非法 `role` 时抛错；对无正文、无工具调用、合法角色且 `finish_reason` 为 `null` / `'stop'` 的尾部空占位/`usage` 帧直接跳过并保留已完成状态与用量观测。
- `test/model-backend.test.mjs`：新增 3 条回归用例，覆盖「`stop` 后追加重复空 `stop` + `usage` 帧正常完成并结算完整用量」「`stop` 后出现非 `stop` 的 `finish_reason` 仍拒绝」「`stop` 后出现工具调用帧仍拒绝」。
- `docs/INDEX.md`：更新「主对话澄清与模型恢复」行验收记录与已知限制。

## 验证结果

- `npm run build`：通过（退出码 0）。
- `npm run check`（`tsc --noEmit`、`node --check`、`check-stale-dist.mjs`、`eslint . --quiet`）：全部通过（退出码 0）。
- `node --test test/model-backend.test.mjs test/model-request.test.mjs test/model-lifecycle.test.mjs test/assistant-inference.test.mjs`：83/83 通过（0 失败、0 跳过）。
- 本机实测 `inferModel` 直连 `http://127.0.0.1:3425/v1`（`model: group/free-model`，提示词「你好」）：返回 `status: "completed"`、`usageComplete: true`、`terminal: true`、`inputTokens: 574`、`outputTokens: 1432`。

## 未验证项

- 未运行全仓 `npm test`（仅跑了受影响的 4 份模型/推理测试文件共 83 项）。
- 未实测其他第三方非标准网关变体（如 `finish_reason: ""` 等未在本次复现中出现的格式）。
