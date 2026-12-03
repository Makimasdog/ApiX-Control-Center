[COMPACTION-RECOVERY]
Route: ct-attack-defense
Active target: E:/Projects/wyy/ApiX-Decision-Gates-UI（分支 feat/decision-gate-ui，基线 02282b9）
Goal: 决策门前端交互（F1–F6），全部 L2、≥2 条 L3
Files:
- web/decision-gate-view.ts（foldGates/filterGates/decisionGatesView + ViewOptions）
- web/decision-gate-store.ts（publishGateCount/readGateCount/subscribeGateCount/resetGateCounts）
- web/decision-gates.ts（面板状态机 + 搜索 + 跳任务 + 徽标）
- web/index.html（#decision-gate-badge）、web/styles/coordinator.css
- test/decision-gates-view.test.mjs（17 条含新增 5 条）、test/decision-gate-store.test.mjs（5 条）
Evidence:
- (Observed) 34 pass / 0 fail（后端四文件 + 前端两文件）
- (Observed) npm run check 全绿
- (Observed) build 退出 0，dist/web/decision-gate-store.js 生成
Not verified: 浏览器内点击、窄屏布局
Next action: 自检 → 提交 → 交付
Continuation cues: continue / 继续
