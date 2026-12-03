# PROGRESS-MODEL（append-only）

## 轮次 1 · 2026-12-03 10:25 · 模型自动验证
**为什么**：用户截图里「已保存模型 DeepSeek V4.1 Flash，请进行连接测试」要求手动点按钮；产品方向是无感使用，配置保存后就该自己验证完。

**做了什么**：
- 新增 `src/models/model-verification.mjs`：`verify()` 幂等触发真实连接测试（进行中不重复、同配置已验证不重测、配置变化才重测），`statusFor()` 读 pending/running/verified/failed
- `schema.ts` 新增 `models-model-verification`（单行表，存 model/base_url/key_version/state/reason/duration）
- `control-plane.mjs`：保存模型设置后自动触发；`readiness()` 在首次计算时若发现 pending 也自动触发；`saveManagerSettings` 改为包装（保存即验证）
- `readiness.mjs`：model 项按验证结果给 ready/check，文案改为「已自动验证模型 X（用时 N 秒）」/「自动验证失败：原因」/「正在自动验证…」；`authenticationVerified` 改为真实值
- `test/delivery-fixture.mjs` 增加 `APIX_CONNECTION_TEST` 应答分支

**证据**：
- `node --test` 模型验证两文件 + readiness + schema 三文件 → 21 pass / 0 fail
- 端到端：readiness 首次调用触发验证 → `state=ready`、`authenticationVerified=true`、模型桩记录到 `connection_test` 调用
**结论**：保存配置后无需再点「配置与测试模型」；失败时保留原因并提示更新配置后重试。
