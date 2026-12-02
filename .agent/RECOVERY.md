[COMPACTION-RECOVERY]
Route: ct-attack-defense
Active target: E:/Projects/wyy/ApiX-Decision-Gates（分支 feat/decision-gates，基线 bbdcd7c）
Goal: 人工决策门（可枚举/去重/节流/回答），全部条目 L2 + ≥2 条 L3
Exact identifiers/evidence:
- 模块 src/coordination/decision-gates.mjs；schema key coordination-decision-gates
- 路由 /api/projects/:id/decision-gates、/api/decision-gates/:id/answer|resolve、/api/projects/:id/decision-gate-policy
- 测试 decision-gates{,-view,-http,-approval}.test.mjs（15 + 7 + 1 + 1）
- 自动开卡点：control-plane.mjs createTask 提交后；失败计数：runFinalizer.onTaskStatus
Bound slots:
- MAIN=E:/Projects/wyy/ApiX-Control-Center（main, bbdcd7c）
- WRK=E:/Projects/wyy/ApiX-Decision-Gates
- SMOKE_DATA=C:/Users/1/AppData/Local/Temp/opencode/apix-dg-smoke2（PORT=4500，可能仍在运行）
Technical scope: 本地工作区 / 客户端 / 修改本地文件
Deliverable checkpoints: G1–G6 done；G3/G4 达 L3；G2 L3 的偏差已修但未再自检
Current stage & primary technique: 第 6 步集成与交付
Observed ledger:
- (Observed) 33 pass / 0 fail（决策门四文件 + schema 三文件）
- (Observed) npm run check 全绿
- (Observed) 静态资源 /、/dist/web/decision-gates.js、/dist/web/decision-gate-view.js、/coordinator.css 均 200
- (Observed) approval 集成测试：建任务自动开卡 → 回答 allow → 任务离开 awaiting_approval
Next action: 写交付报告（GOAL 对照表 / 参考登记 / 分支 / 提交清单 / 验证输出 / 未验证项）
Continuation cues: continue / 继续 / 照做
