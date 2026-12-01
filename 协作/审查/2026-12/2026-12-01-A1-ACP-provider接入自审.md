# 2026-12-01 A1 · ACP provider 接入自审

范围：分支 `feat/acp-runtime`（基于 `ed55f53`），本独立工作树。
性质：自审，不是独立审查，也不是人工批准。未合并、未推送、未打 tag。

## 做了什么

- `src/agents/acp-client.ts`：JSON-RPC over stdio 传输（按行分帧、请求/响应配对、
  握手与 prompt 无超时、单帧上限 2MB）。
- `src/agents/acp-backend.ts`：`initialize → session/new` 或 `session/load` →
  `session/prompt`；消费 `session/update` 的 `agent_message_chunk`、`tool_call`、
  `tool_call_update`；应答 `session/request_permission`；`stopReason` 与 `usage`
  映射到现有 `turn.finished` / `usage.updated`。未声明的宿主请求（fs/terminal）
  一律回 `-32601`。
- `src/agents/acp-providers.ts` + `agent_acp_providers` 表：按员工登记
  命令/参数/非密钥环境；凭据形态的键直接拒绝。
- `runtime-controller`：`'acp'` 选项与后端；未配置时代码为 `enabled:false`
  且 `saveSettings` 拒绝；`open()` 要求 `full_access`；`provider_command`
  写入绑定并参与延续校验。
- `control-plane`：launch 不再先解析 legacy CLI；快照 executor 换 `acpExecutor`。
- 设置页：ACP 代理登记 + 「无文件沙箱」明文提示。

## 真实探针（sanitized，未读取凭据、未改 Alma/全局配置）

| 实现 | 版本 | initialize | session/new | prompt | 审批 | 取消 | 用量 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `agy acp` | Antigravity ACP Server 1.5.18 | ✅ protocolVersion 1，loadSession:true | ✅ | ✅ 流式 chunk，end_turn | ✅ allow 执行 / deny failed | ✅ stopReason=cancelled | ✅ input/output/cached/thought |
| `@agentclientprotocol/codex-acp` | 2.12.1 | ✅ 另有 steering 元数据 | ✅ | ✅ 只读 PONG | 未实测（只读未触发） | 未实测 | ✅ totalTokens 等 |

本次 codex-acp 真实回合后半段返回 `NATIVE_RUNTIME_ERROR: Internal error`
（此前文本为账号用量限制提示），宿主按失败收尾，未把提示当成交付。这是账号侧
状态，不算协议缺陷，但也**没有**完成「触发工具调用 → 审批」的 codex-acp 链路。

## 验证

- `tsc --noEmit`：通过。
- `npm run check`（含 `check-stale-dist`、`eslint . --quiet`）：通过。
- `node --test test/acp-backend.test.mjs test/acp-runtime-controller.test.mjs test/acp-runtime-http.test.mjs`：
  11 项全绿；HTTP 用例走真实 `server.mjs` 入口，完成「登记 → 选择 ACP →
  起任务 → 审批通过 → completed/quiescent → 用量聚合 → 事件含 runtime.probe」。
- schema 相关 4 个守卫测试通过；基线快照按 `scripts/schema-snapshot.mjs --boot`
  重新生成（新增表 `agent_acp_providers`、新增列 `provider_command`）。

## 契约与兼容

| 变更 | 兼容性 | 回滚 |
| --- | --- | --- |
| `RuntimeBackend` 增 `'acp'` | 只增不改；默认仍是 `cli` | 删除分支即可，旧绑定不受影响 |
| 新表 `agent_acp_providers` | 新装/升级都会建表，不回溯 | 表可留空，不影响其他后端 |
| `agent_run_bindings.provider_command` | 补列，非 ACP 行为 NULL | 列留空即可 |
| `settings.executor` 快照 | ACP 员工改用 `acpExecutor`；CLI/原生路径不变 | 回退分支即恢复 |
| 新路由 `/api/employees/:id/acp-provider` | 新增 | 不调用即无影响 |
| 事件 `runtime.probe` | 新事件名，UI 折叠忽略未知事件 | 无需处理 |
| 事件 `runtime.error` 新 code `ACP_REQUEST_ERROR` | 仅 ACP 后端会发出，其他后端不变；UI 按 message 显示 | 回退分支即恢复 |

## 追加：codex-acp `Internal error` 诊断（2026-12-01，提交 6e24e5c）

用户独立复现：codex-acp 2.12.1 在 ApiX 里跑同类只读任务，`session/prompt`
尾部返回 JSON-RPC `Internal error`，ApiX 记为 `NATIVE_RUNTIME_ERROR` + failed；
同启动包直接 stdio 跑为 `end_turn`。

排查与结论：

| 检查 | 结果 |
| --- | --- |
| ApiX worker env 过滤（`workerEnvironment` 去掉 `APIX_*` 与管理者密钥） | 单独复刻后 `end_turn`，不是原因 |
| 非 Git 临时目录（ApiX 该夹具项目无 `.git`） | `end_turn`，不是原因 |
| 用户自己的 HTTP 探针原样复跑（codex-acp） | 连续 4 次 `completed/quiescent`，`runtime.closed` 各 1 次，未复现 |
| 适配器 JSON-RPC error 形状 | `{code:-32002/-32603, message, data}`；ApiX 原来只留 message |
| 适配器 stderr | 空 |

修复（确定性，不依赖复现）：`AcpRequestError` 保留数字 code 与 600 字符以内的
data 摘要；`runtime.error` 在协议错误时用 `ACP_REQUEST_ERROR` 并附 `（code N）`。
新增夹具 `rpc-error` 模式与测试；真实 codex-acp 用不存在的 sessionId 验证
产出 `ACP_REQUEST_ERROR / Internal error（code -32603） / failed / quiescent`。

根因仍未确定：原报错疑似账号额度或上游瞬时错误（该会话此前曾返回用量限制
文本），但本轮 4 次复跑均成功，不做「已修复」结论，也未把失败记为成功。

## 未验证（如实标注）- ACP 的**回合之间排队补充**：能力声明 `queue:true`，夹具覆盖，但真实 provider
  多轮未跑。
- **原生延续**（`session/load`）：agy 实测可 load，但「回放被丢弃」只由夹具与
  一段真实 load 会话验证，没有用延续后的暗号做上下文断言。
- codex-acp 的工具调用 + 审批全链路（账号额度受限中断）。
- `questions` 为 `false`：ACP 没有独立问题通道，员工要提问只能走终端文字。
- 桌面打包内是否随附 codex-acp（本次只在 D 盘缓存里以绝对路径调用）。
- `acceptsMcp`：未接入（A2 反向 MCP 不在本轮）。
- 没有多 provider 并行、断网重连、超大 tool_call 的压测。

## 设计取舍

- **不做并发 steering**：agy 并行执行、codex-acp 排队，语义随实现漂移，故
  `steer:false`，补充消息只在回合之间发送。
- **仅映射一次性选项**：审批只选 `allow_once`/`reject_once`；`*_always` 会绕过
  宿主逐次审批，缺一次性选项时回 `cancelled`。
- **拒绝只读项目**：ACP 只有 cwd，没有文件沙箱；以「只读」名义启动等于给宿主
  权限，故要求 `full_access` 并在 UI 明文说明。
- **运行中禁止热替换**：provider 命令/参数/非密钥环境/文件指纹进入快照，
  改动即触发 `PERMISSION_CHANGED` 停止。
