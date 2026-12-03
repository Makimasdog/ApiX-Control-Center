import {ensureModuleSchema} from '../../dist/src/infrastructure/schema.js';
/**
 * 模型自动验证 - 保存模型配置后自动做一次真实连接测试，不再等人点「连接测试」
 *
 * 所属层级：模型层
 * 核心功能：
 *   1. verify() - 幂等地触发一次真实连接测试（会调模型、有费用），进行中不重复
 *   2. statusFor() - 读当前验证状态（pending/running/verified/failed + 失败原因）
 * 依赖关系：
 *   - 被 control-plane.mjs 装配：保存管理者设置后、计算 readiness 时触发
 *   - runTest 由外部注入（真实连接测试，走预算与计费管线）
 *
 * 设计原则：配置可用与否是事实，不是待办；验证一次就落库，配置变了才重测。
 * 这里不复制密钥，key_version 只存环境变量名，用于判断「密钥换过了」。
 */

export function createModelVerification({db, row, now, runTest, record = () => {}}) {
  ensureModuleSchema(db, 'models-model-verification');
  let running = false;
  // 最近一次后台验证的 promise：测试要能等到它结束；自己先接住拒绝避免 unhandled
  let lastRun = Promise.resolve();

  const sameConfig = (saved, settings) => !!saved
    && saved.model === (settings.model ?? '')
    && saved.base_url === (settings.baseUrl ?? '')
    && saved.key_version === (settings.apiKeyEnv ?? '');

  function state() {
    return row('SELECT * FROM model_verifications WHERE id=1');
  }

  /**
   * 当前配置的验证状态
   * pending = 还没测过或配置已变；running = 测试进行中；verified/failed = 有结论
   */
  function statusFor(settings) {
    const saved = state();
    if (!sameConfig(saved, settings)) return {state: 'pending', model: settings.model ?? ''};
    return saved;
  }

  /**
   * 触发一次真实验证
   * @returns 当前状态（running 或已有结论），不等待测试完成
   */
  async function verify(settings, projectId) {
    if (running) return statusFor(settings);
    const saved = state();
    if (sameConfig(saved, settings) && saved.state === 'verified') return saved;
    running = true;
    db.prepare(`INSERT INTO model_verifications(id,model,base_url,key_version,state,started_at) VALUES (1,?,?,?,'running',?)
      ON CONFLICT(id) DO UPDATE SET model=excluded.model,base_url=excluded.base_url,key_version=excluded.key_version,
      state='running',reason=NULL,duration_ms=NULL,started_at=excluded.started_at,verified_at=NULL`).run(
      settings.model ?? '', settings.baseUrl ?? '', settings.apiKeyEnv ?? '', now(),
    );
    record(projectId, 'model.verification_started', {model: settings.model ?? ''});
    lastRun = (async () => {
      try {
        const result = await runTest(projectId, settings);
        db.prepare("UPDATE model_verifications SET state='verified',reason=NULL,duration_ms=?,verified_at=? WHERE id=1")
          .run(result?.durationMs ?? null, now());
        record(projectId, 'model.verification_succeeded', {model: settings.model ?? '', durationMs: result?.durationMs ?? null});
      } catch (error) {
        const reason = String(error?.message ?? error).slice(0, 500);
        db.prepare("UPDATE model_verifications SET state='failed',reason=?,verified_at=? WHERE id=1").run(reason, now());
        record(projectId, 'model.verification_failed', {model: settings.model ?? '', error: reason.slice(0, 300)});
      } finally {
        running = false;
      }
    })();
    lastRun.catch(() => {});
    return statusFor(settings);
  }

  return {state, statusFor, verify, settled: () => lastRun};
}
