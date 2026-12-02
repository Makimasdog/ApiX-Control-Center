# PROGRESS（append-only）

## 轮次 1 · 2026-12-02 22:36 · 决策门内核
**做了什么**：新增 `src/coordination/decision-gates.mjs`（open/answer/resolve/claimDue/expire/sweepStalls/noteFailure/list/tick）；`schema.ts` 增加 `coordination-decision-gates` 块；8 条单测。
**证据**：`npm run build` 退出 0；`node --test test/decision-gates.test.mjs` → 8 pass / 0 fail。
**结论变化**：G1/G2/G5 的判定逻辑在模块层成立；G4 的回灌回调已具备，但还没有 HTTP 与任务恢复的接线。
**下一步**：接 control-plane 装配、HTTP 路由与协作页 UI。

## 轮次 2 · 2026-12-02 22:47 · 装配 + HTTP + 面板
**做了什么**：
- `control-plane.mjs` 装配 `decisionGates`（record 进事件账本、notify 发 changeBus、onAnswer 触发调度泵重新评估），加 15s 监督定时器，导出 7 个函数。
- `api-routes.mjs` 新增 7 条路由：列表/详情/策略读写/开卡/回答/关闭。
- `web/decision-gate-view.ts` 纯渲染（排序、折叠、转义）；`web/decision-gates.ts` 负责项目解析、轮询、回答；协作页插入「待你拍板」区块；`coordinator.css` 追加样式。
- 测试：视图 6 条、HTTP 闭环 1 条（真实服务 + 真实 SQLite）。
**证据**：
- `npm run build` 退出 0
- `node --test test/decision-gates*.test.mjs` → 15 pass / 0 fail
- `npm run check` 全绿（含 stale-dist 与 eslint --quiet）
- schema 基线已按 `node scripts/schema-snapshot.mjs --boot` 重生成，schema 守卫 9 pass
**结论变化**：G1–G3、G6 达到可运行状态；G4 的 HTTP 幂等已实测（第二次回答返回 `already-decided`）。
**下一步**：跑自检 reviewer，核对 L2/L3 证据；再决定 G4 的「回答后真正重启任务」是否需要单测补强。

## 轮次 3 · 2026-12-02 23:05 · 按自检结论返工（G2/G4/G5/G6）
**自检结论**：G1、G3 通过；G2/G4/G5/G6 打回 doing。四个具体缺陷：
1. `noteFailure` 没有生产调用方（只有测试在调）
2. 第 10 次失败与第 3 次共用 key，被去重吃掉；`answering` 状态不可达
3. `claimDue` 停机恢复后同分钟连投；`tell=never` 仍投递；`always` 完全没实现
4. `onAnswer` 调 `pumpTasks()` 是空转（pump 只扫 queued，守卫列表全是被忽略的状态）；面板 `refresh()` 被 `busy` 短路

**修了什么**：
- 删除 `answering` 状态（schema 唯一索引改为 `WHERE state='open'`），状态机只剩 open/answered/closed/expired
- `noteFailure` 接到 `runFinalizer.onTaskStatus`（failed 计数、completed/accepted 清零）
- 第 10 次用独立 key `failure:<task>:final`，先关掉前三张卡再开终局卡
- `claimDue`：按项目策略过滤（never 不投）、补投下限 1 分钟、分钟表走完才放弃
- 新增 `gateAnswerAllows()`：allow/deny/同意/拒绝等映射，认不出的自由文本不下结论
- `onDecisionGateAnswered`：approval 类门解析 pending approval 并走 `resolveApproval`；blocked 任务改回 queued 后 pump；其余记录 `needs_manual_apply` 交回人工
- 面板：`refresh(force)` 可穿过 busy；已回答的门只留「确认并收起」
- 新增测试：补投不突发、never 不投、always 可见已回答、排序一致、回答映射、审批回灌集成

**证据**：
- `node --test` 四个决策门测试文件 → 22 pass / 0 fail
- `test/decision-gates-approval.test.mjs`：回答 allow → 任务从 awaiting_approval 离开（真实服务）
- `npm run check` 全绿；schema 基线已按新索引重生成
- 静态资源冒烟（PORT=4500）：`/`、`/dist/web/decision-gates.js`、`/dist/web/decision-gate-view.js`、`/coordinator.css` 全部 200，页面引用存在

**下一步**：第二次独立自检，重点验证 G4/G5/G6 的新证据是否成立。

## 轮次 4 · 2026-12-02 23:20 · 按第二次自检补硬偏差
**自检结论**：全部 L2 达成，G3/G4 达 L3；G2 的 L3 因两处硬偏差不认，另有三个高危（认不出答案静默丢失、failure 选项无落地、审批类门无自动开卡点）。
**修了什么**：
- approval 类门拒绝认不出的回答（`reason:'unrecognized'`，门保持 open），避免"卡片消失、审批还挂着"
- 失联门分桶改为「该运行已关掉多少张同类卡」：默认一张，人处理掉才开下一张
- 补投跳过错过的槽位（停机 40 分钟 → 下一次落在 45 分钟那格），不再把退避压成 1 分钟一发
- `never → needed` 回切时重新挂上提醒
- `createTask` 对需要审批的任务自动开 approval 门（`permissions.decision !== 'allow'`）
- failure 门的 retry/abandon 落到任务状态（queued / cancelled）后再 pump
**证据**：
- `node --test` 决策门四文件 + schema 三文件 → 33 pass / 0 fail
- 新增用例：审批门拒绝模糊回答、静默切回恢复投递、建任务自动开卡（approval 集成测试改为从列表取自动生成的卡）
- `npm run check` 全绿
**结论变化**：G2 的 L3 两处偏差已消除；G4 的审批链路现在有生产者（建任务自动开卡）和消费者（回答解析审批）。
**下一步**：交付；未验证项写清楚（浏览器内点击）。

## 轮次 5 · 2026-12-03 00:22 · 第三次复核后收尾
**做了什么**：
- 失联门分桶只数 `closed/expired`，回答过的不算结掉 → 不会「答一次就再弹一次」
- 退避补投增加 57 分钟窗口校验，`RESEND_WINDOW_MS` 常量不再是死代码
**证据**：`node --test` 决策门四文件 → 24 pass / 0 fail；`npm run check` 全绿；eslint 0 error
**结论变化**：第三次自检（只复核 G2 两处硬偏差）判定 **G2 L3 达**；#4/#6 均有内存库实测。
