# 本机 Agent 接入与用量

## 开始使用

打开侧栏底部的「本机 Agent」，或从「活动与用量」进入。无需项目即可查看本机用量。选择项目后，在「接入管理」中重新扫描，选择已发现的运行时，点击「进入会话」。此步骤只预选目标，发送前请核对项目、权限和当前客户端。也可以创建绑定员工，或从「接入自定义 CLI」登记其他非交互程序。

扫描代表找到可启动入口。登录状态、服务商余额和实际模型可用性需要通过客户端确认。ApiX 不会在扫描期间安装软件、创建账号或发起推理。

| 客户端 | 内置接入方式 | 本机历史用量 | 额度来源 |
| --- | --- | --- | --- |
| Codex | CLI，保留已有原生接入选项 | 会话和归档 JSONL | 本机 token_count 中的 rate_limits |
| Claude Code | CLI，保留已有原生接入选项 | 本机项目 JSONL | 已写入本机的 rate_limit_event |
| Pi | RPC | 会话 JSONL | 暂无 |
| Oh My Pi | ACP | 会话 JSONL | 暂无 |
| OpenCode | CLI | 只读 SQLite 和旧版消息 JSON | 暂无 |
| Antigravity | agy ACP | 暂无 | 暂无 |
| Amp | 非交互 CLI | 暂无 | 暂无 |
| Gemini CLI、Kimi Code | 保留已有 CLI 接入 | 暂无 | 暂无 |

OMP 和 Antigravity 通过 ACP 回传的任务用量可在 ApiX 的项目记录中查看，具体字段取决于客户端。两者没有工作区只读沙箱，选择只读时拒绝启动。Amp 非交互接入只接受已经授权的全自动任务，不支持逐次确认、只读或结构化用量回传。ApiX 不会代为修改权限。已有同名自定义适配器继续按原配置执行。

## 用量口径

首次点击「读取本机用量」才会扫描标准位置。近 7 日和近 30 日按本机自然日计算并包含今天。切换周期会查询相应汇总，手动刷新可跳过 60 秒内存缓存。扫描在工作线程中进行。应用不会向供应商查询实时余额，也不会将历史对话正文、文件路径或账号标识返回给页面。

- 总 Token 等于输入加输出。缓存计入输入，仅单独列出供分析。次数是去重后的用量记录数，账单上的请求次数可能不同。
- 本机历史包含其他入口产生的会话，可能与 ApiX 的「活动与用量」重叠。请勿直接相加。项目费用估算仍沿用原有口径。
- 额度显示最近有效采样的剩余百分比、采样时间和重置时间。不同账号的记录可能混在同一数据目录中。切换账号后以官方客户端为准。没有可用记录时显示未知。
- 每个来源最多扫描 600 个文件、64 MiB 日志，单个日志最多读取末尾 16 MiB。分叉改写时间、超长日志、格式变化、数据库未落盘的 WAL 或缺少唯一标识可能导致偏差。受限或异常的扫描会标记为部分数据或失败。
- Windows 支持将标准 `.codex`、`.claude`、`.local/share/opencode` 根目录通过单层目录联接迁到其他本地盘。会话目录下的链接不跟随。自定义数据路径和多账号独立目录目前不自动合并。

## 接口和验证

`POST /api/external-agents/usage` 需要本机所有者会话，仅接收 `days`（1、7、30）和 `refresh`（布尔值）。拒绝客户端提供目录。常规访问工作台时由现有同源会话机制处理。

```sh
npm run build
node --test --test-concurrency=1 test/external-runtimes.test.mjs test/external-usage.test.mjs test/external-usage-http.test.mjs
node scripts/verification/verify-external-agents.mjs
```

实现参考 Orca 本地源码 `3b140bc043` 中的 `src/main/preflight/installed-agent-detection.ts`、`src/main/{codex,claude,opencode}-usage/` 和 `src/main/rate-limits/providers/`，沿用 ApiX 的任务运行、审批及项目统计机制。此版本只使用本机已有的额度事件，未实现在线账户查询。
