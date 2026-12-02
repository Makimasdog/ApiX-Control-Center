[COMPACTION-RECOVERY]
Route: ct-attack-defense
Active target: E:/Projects/wyy/ApiX-Decision-Gates（分支 feat/decision-gates，基线 bbdcd7c）
Goal: 新增「人工决策门」：可枚举/去重/节流/回答的人工待办队列，全部条目达 L2、≥2 条达 L3
Exact identifiers/evidence:
- 模块 src/coordination/decision-gates.mjs；schema key coordination-decision-gates
- 路由 /api/projects/:id/decision-gates、/api/decision-gates/:id/answer|resolve、/api/projects/:id/decision-gate-policy
- 测试 test/decision-gates.test.mjs（8）、test/decision-gates-view.test.mjs（6）、test/decision-gates-http.test.mjs（1）
- 参照仓库克隆在 C:/Users/1/AppData/Local/Temp/opencode/apix-ref/{orca,t3code,codeg,agent-autoloop}
Bound slots:
- MAIN=E:/Projects/wyy/ApiX-Control-Center（main, bbdcd7c）
- WRK=E:/Projects/wyy/ApiX-Decision-Gates（feat/decision-gates）
- SMOKE_DATA=C:/Users/1/AppData/Local/Temp/opencode/apix-dg-smoke（PORT=4499，已建项目 02a8b32e-…）
Technical scope: 本地工作区 / 客户端 / 修改本地文件
Deliverable checkpoints:
- G1 done（内核 + 测试）· G2 done（阈值 + 退避测试）· G3 done（折叠测试）· G4 doing（HTTP 幂等通，任务恢复未单测）· G5 done（策略 + 静默测试）· G6 doing（面板已接，未做浏览器实测）
Current stage & primary technique: 第 3 步长跑，集成后自检前
Observed ledger:
- (Observed) npm run build 退出 0
- (Observed) node --test 决策门三文件 15 pass / 0 fail
- (Observed) npm run check 全绿；schema 守卫 9 pass
- (Observed) curl 冒烟：开卡 201 → 列表 attentionCount=1 → 回答 changed:true → 二次回答 changed:false
Next action: 派独立 reviewer 自检 L2/L3 证据；补 G4 任务恢复单测；更新 GOAL 状态与提交
Continuation cues: continue / 继续 / 照做
