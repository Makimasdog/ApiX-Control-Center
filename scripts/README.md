# 开发脚本

| 目录 | 用途 |
| --- | --- |
| `evaluation/` | 编码任务目录与离线/真实模型评测入口 |
| `verification/` | 浏览器、交付、Bot 面板、ACP 续跑、真实协作及桌面通知验证 |
| `diagnostics/` | 独立架构能力诊断 |
| `maintenance/` | 本地临时产物归档（支持 `-WhatIf`，不删除） |
| `benchmark/` | 冷启动、空闲 RSS、派活延迟与账本写入性能基准（`run.mjs`） |
| `inspect/` | 只读账本单命令追溯（`why.mjs`） |
| `sweep/` | P0 只读巡检器（`sweep.mjs`，见 [Sweep 说明](sweep/README.md)） |
| `verify/` | 账本投影重建校验（`rebuild-projection.mjs`）与强杀崩溃模拟（`crash-sim.mjs`） |

根目录其余入口脚本包括 `apix-mcp-bridge.mjs`（ACP 反向 MCP 桥）、`check-stale-dist.mjs`、`desktop-dev.mjs`、`prepare-desktop.mjs`、`schema-snapshot.mjs` 与 `verify-desktop.mjs`。

Agent 系统评测入口：`npm run eval:agents -- --suite all`、`npm run test:evaluation`，先安装独立 OpenJudge 环境；真实模型须显式指定模型与单批费用上限。环境、协作场景、证据/归因和费用语义见 [OpenJudge 评测契约](../docs/专题/OpenJudge-Agent评测.md)。

真实 Codex/Claude 工具验收预检为 `npm run test:native:inspect`（不推理）；`test:real` 已完成真实协作与停止分段覆盖，支持 `--stop-only` 单独补测。当前累计预留超过最新 20 元门禁，拒绝继续付费调用；员工声明额度不等于已计量费用，见[原生验收说明](../docs/专题/真实Codex-Claude协作验收.md)。

免费完整界面回归使用 `npm run test:ui:all`，其中交付及 npm 自动驱动为 `test:ui:projects` / `verification/verify-project-browser.mjs`。原 `test:delivery:browser` 和 `test:npm:browser` 仍为等待人工浏览器操作的夹具，不可直接当无人值守回归结果。

Windows x64 安装器生命周期验收使用 `npm run test:desktop:installer`。命令构建并执行独立应用标识的 NSIS 测试包，只使用本地隔离数据。运行方式见 [Windows 桌面版](../docs/专题/Windows桌面版.md#验证)。

在仓库根目录运行，优先使用 package.json 提供的入口：`npm run eval:coding:real`、`npm run test:delivery:browser`、`npm run test:npm:browser`、`npm run test:real`。目录迁移不改变这些命令名、批准参数或费用语义。

真实模型和真实员工验证可能收费，仍须显式批准；移动脚本不代表已运行。浏览器脚本启动服务后必须完成界面流程并写入结果，不能把启动当作验证成功。具体操作和授权边界见 [开发约定](../docs/开发约定.md)。

历史第二轮夹具保留在 `verification/legacy/verify-round2.mjs`，未适配当前 owner 鉴权与遗留 API 隔离；本轮实际自检在就绪探测超时，不能用于当前验收。当前验证请使用上方 package.json 入口。临时归档见 [目录规则](../docs/目录结构.md#临时产物)。

视觉对比截图用 `scripts/verification/visual-capture.mjs before|after`：隔离夹具、明暗 × 1440/390 × 助手/总览/设置/运行记录/知识库五个路由，写入 `协作/截图/YYYY-MM/`，文件名 `YYYYMMDD-视觉对比-<主题>-<宽度>-<路由>-改前/改后.png`。改前与改后各跑一次，不提交到 `docs/` 下的源码目录。

归档脚本回归：`powershell -NoProfile -File test/archive-local-artifacts.test.ps1`，覆盖占用失败不拆目录、预览、日志、重试及证据保留。
