# 2026-12-23 预览版分类与回放自审

任务 gtask_0cffc4f8eb，分支 chore/beta2-preview，基线 5adae6c。本记录为开发自审，未进行独立审查。

## 看板与旧任务

排队和等待资源、前置任务验收属于等待中。自主计划复用调度器的 waitingDependency 和 waitingRepair，仅在计划运行中输出 automatic_wait，保留原始任务状态。冲突、未知、需人工修复、启动审批、运行审批和提问进入待确认。本人需处理从列归属派生，另含待验收。自动等待不发异常提醒，已接续任务保留历史，不显示重复处理动作。

实测入口为外部直聊 → 旧任务会话 → 助手回复下的「查看事件」→「运行摘要」。摘要给出运行次数、载入事件数、状态及下一步。可继续筛选、搜索最近 100 条事件并查看单次运行。

## 直聊

核查 Pi 增量、整帧与 Claude 正文提取、工具进度、持久化、SSE、历史读取与上下文。数组仅接收 text 块，兼容字符串。重复结束帧不重复追加正文。推理增量只产生固定中文状态，过滤已知内部标签和协议行。工具按调用标识归并，仅呈现名称、状态及明确 publicSummary，未声明摘要时不展示原始参数与输出。保留普通脱敏错误。进度在运行中展开，完成后收起，支持 Enter 和空格回看。审批、只读、进程证据和项目隔离门禁未放宽。

## 验证与限制

- npm run build、npm run check（含 tsc --noEmit）、改动文件 eslint --quiet、git diff --check 通过。
- node --test --test-concurrency=1 运行 autonomy、direct-chat、task-feedback、task-recovery-actions、workflow-recovery 共 50 项通过。均为 test 与 test:coverage 已登记文件。并行运行浏览器时首段曾达 1056 ms，串行复测通过原小于 1000 ms 的断言，未证明高负载时稳定达标。
- Playwright 的 verify-task-recovery、verify-beta2-preview、verify-direct-chat 最终串行通过。覆盖旧日志实际点击、等待和本人筛选、冲突、两个聊天入口、连续 20 轮、键盘折叠、工具回放、断网恢复、13 主题及 390px。看板脚本生成 30 张截图。
- 全程隔离夹具，未调用真实远端或访问真实用户数据。未跑全库、真实辅助读屏器和各厂商在线协议。旧版若已把无标记的推理混入普通正文，无法可靠分离，未重写历史库。按本轮要求未改 docs/INDEX.md，未合并或推送。
