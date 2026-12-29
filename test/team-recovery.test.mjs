import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyTeamIncident } from '../dist/src/recovery/team/signals.js';
import { decideRecovery, normalizeRecoveryPolicy } from '../dist/src/recovery/team/policy.js';
import { createTeamRecoveryService } from '../dist/src/recovery/team/service.js';
import { createTeamRecoveryRoutes } from '../dist/src/recovery/team/routes.js';

const now = '2026-12-29T01:00:00.000Z';
const later = '2026-12-29T01:10:00.000Z';
const scope = { projectId: 'p', taskId: 't', teamRunId: 'team', scopeRevision: 1, originalRunSettled: true };
const evidence = { projectId: 'p', runId: 'r', errorText: '429' };
const counters = { recoveriesUsed: 0, retriesUsed: 0, relaysUsed: 0, narrowUsed: 0, consecutiveSameFault: 1, originalRunSettled: true };
const loop = { repeatedActionSignature: 'build', repeatedActionCount: 3 };
const stalled = { lastProgressAt: '2026-12-29T00:54:00Z' };
function decide(input, used = {}, policy = {}) {
  return decideRecovery(classifyTeamIncident({ projectId: 'p', now, ...input }), { ...counters, ...used }, normalizeRecoveryPolicy(policy));
}
function fixture(t, path = ':memory:') {
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const brake = { paused: false, revision: 0 };
  const state = () => brake;
  return { db, brake, state, service: createTeamRecoveryService({ db, state, now: () => now }) };
}

test('九类信号、配额优先级与摘要脱敏', () => {
  for (const [input, category] of [
    [evidence, 'rate_limit'], [{ errorText: 'rate limit' }, 'rate_limit'],
    [{ errorText: '429 insufficient_quota' }, 'quota_exceeded'], [{ errorText: '额度耗尽' }, 'quota_exceeded'],
    [{ errorText: '503' }, 'model_error'], [{ errorText: 'timeout' }, 'model_error'], [stalled, 'stalled'],
    [loop, 'tool_loop'], [{ failedTestCommands: ['secret'] }, 'test_failure'], [{ budgetUsedRatio: 0.85 }, 'budget_pressure'],
    [{ stopPaused: true }, 'cancelled_or_stopped'], [{ exitCode: 1 }, 'unknown'],
  ]) {
    const incident = classifyTeamIncident({ now, projectId: 'p', ...input });
    assert.equal(incident.category, category);
    assert.doesNotMatch(JSON.stringify(incident), /secret/);
  }
});

test('急停与取消覆盖所有自动策略，未确认结束不并发重试', () => {
  for (const input of [{ stopPaused: true }, { runStatus: 'cancelled' }, { runStatus: 'stopped' }])
    assert.equal(decide({ ...evidence, ...input }, {}, { allowRelay: true }).kind, 'stop');
  for (const input of [stalled, evidence, { errorText: '502' }]) {
    assert.match(decide(input, { originalRunSettled: undefined }).reason, /禁止并发重试/);
    assert.equal(decide(input).kind, 'retry');
  }
  assert.equal(decide(stalled, { retriesUsed: 2 }).kind, 'narrow');
});

test('次数封顶、硬预算停止、费用未知与预算压力转人工', () => {
  const policy = normalizeRecoveryPolicy({ maxRecoveries: 100, maxRetriesPerIncident: 99, maxRelays: 100 });
  assert.deepEqual([policy.maxRecoveries, policy.maxRetriesPerIncident, policy.maxRelays], [10, 5, 5]);
  assert.equal(decide(evidence, { recoveriesUsed: 3 }).kind, 'stop');
  assert.equal(decide(evidence, {}, { budgetRemainingRatio: 0 }).kind, 'stop');
  assert.equal(decide(evidence, { costUnknown: true }).kind, 'manual');
  assert.equal(decide(evidence, { costUnknown: true }, { budgetHardLimit: false }).kind, 'retry');
  assert.equal(decide({ budgetUsedRatio: 0.85 }).kind, 'manual');
  assert.equal(decide({}).kind, 'manual');
});

test('限流与模型退避、循环与测试收窄、额度不原地重试', () => {
  const relay = { allowRelay: true };
  assert.equal(decide(evidence, { retriesUsed: 1 }).delayMs, 2000);
  assert.equal(decide({ errorText: '503' }, { retriesUsed: 1 }, { maxDelayMs: 1500 }).delayMs, 1500);
  assert.equal(decide(evidence, { consecutiveSameFault: 3 }, relay).kind, 'relay');
  assert.equal(decide(evidence, { retriesUsed: 2 }).kind, 'manual');
  for (const input of [loop, { failedTestCommands: ['test'] }]) {
    assert.equal(decide(input).kind, 'narrow');
    assert.equal(decide(input, { narrowUsed: 1 }, relay).kind, 'relay');
    assert.equal(decide(input, { narrowUsed: 1, relaysUsed: 2 }, relay).kind, 'manual');
  }
  const quota = { errorText: 'insufficient balance' };
  assert.equal(decide(quota).kind, 'manual');
  assert.equal(decide(quota, {}, relay).kind, 'relay');
});

test('退避期间取消后恢复零重放，漏掉取消通知也受双版本保护', t => {
  const { service, brake } = fixture(t);
  service.evaluate(scope, evidence);
  brake.paused = true;
  brake.revision++;
  assert.equal(service.cancelScope(scope).status, 'cancelled');
  brake.paused = false;
  brake.revision++;
  assert.equal(service.claimDue(later, scope), null);
  service.evaluate(scope, evidence);
  brake.revision += 2;
  assert.equal(service.claimDue(later, scope), null);
  service.evaluate(scope, evidence);
  assert.equal(service.claimDue(later, { ...scope, scopeRevision: 2 }), null);
  assert.equal(service.claimDue(later, scope), null);
  assert.deepEqual(service.timeline(scope).map(e => e.attempt.status), ['cancelled','planned','cancelled','planned','cancelled','planned']);
});

test('急停期间禁止领取，人工与终止决策不可领取', t => {
  const { service, brake } = fixture(t);
  service.evaluate(scope, evidence);
  brake.paused = true;
  assert.equal(service.claimDue(later, scope), null);
  assert.equal(service.evaluate(scope, evidence).decision.kind, 'stop');
  brake.paused = false;
  assert.equal(service.evaluate(scope, { ...evidence, costUnknown: true }).decision.kind, 'manual');
  assert.equal(service.claimDue(later, scope), null);
  service.evaluate(scope, evidence);
  assert.equal(service.evaluate(scope, { ...evidence, budgetUsedRatio: 1 }).decision.kind, 'stop');
  assert.equal(service.claimDue(later, scope), null);
});

test('混合限流与预算边界、领取前存活状态变化、自定义停滞阈值', t => {
  const { service } = fixture(t);
  assert.equal(service.evaluate(scope, { ...evidence, budgetUsedRatio: 0.85 }).decision.kind, 'manual');
  const plan = service.evaluate(scope, { projectId: 'p', lastProgressAt: '2026-12-29T00:59:59Z' }, { stallThresholdMs: 900 });
  assert.equal(plan.incident.category, 'stalled');
  assert.equal(service.claimDue(later, { ...scope, originalRunSettled: false }), null);
  assert.equal(service.claimDue(later, scope), null);
});

test('Retry-After、重复评估、跨运行累计和硬停止', t => {
  const { service } = fixture(t);
  const plan = service.evaluate({ ...scope, retryAfterMs: 8000 }, evidence);
  assert.equal(plan.scheduledAt, '2026-12-29T01:00:08.000Z');
  assert.equal(service.evaluate(scope, evidence).id, plan.id);
  assert.equal(service.claimDue(now, scope), null);
  assert.equal(service.claimDue(plan.scheduledAt, scope).id, plan.id);
  assert.equal(service.evaluate(scope, { ...evidence, runId: 'r2' }).decision.delayMs, 2000);
  service.claimDue(later, scope);
  assert.equal(service.evaluate(scope, evidence, { allowRelay: true }).decision.kind, 'relay');
  service.claimDue(later, scope);
  assert.equal(service.evaluate(scope, evidence).decision.kind, 'stop');
});

test('两条独立 SQLite 连接并发领取，仅一次成功', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'apix-team-recovery-'));
  const path = join(dir, 'attempts.db');
  const db = new DatabaseSync(path);
  try {
    const service = createTeamRecoveryService({ db, state: () => ({ paused: false, revision: 0 }), now: () => now });
    service.evaluate(scope, evidence);
    const workerData = { path, scope, later, url: new URL('../dist/src/recovery/team/service.js', import.meta.url).href };
    const workers = [1, 2].map(() => new Worker(`
      const { parentPort, workerData: d } = require('node:worker_threads');
      const db = new (require('node:sqlite').DatabaseSync)(d.path);
      db.exec('PRAGMA busy_timeout=5000');
      import(d.url).then(({ createTeamRecoveryService }) => {
        const service = createTeamRecoveryService({ db, state: () => ({ paused: false, revision: 0 }) });
        parentPort.once('message', () => {
          const result = service.claimDue(d.later, d.scope);
          db.close();
          parentPort.postMessage(result);
        });
        parentPort.postMessage('ready');
      });`, { eval: true, workerData }));
    const receive = () => Promise.all(workers.map(w => new Promise((resolve, reject) => {
      w.once('message', resolve);
      w.once('error', reject);
    })));
    try {
      await receive();
      const results = receive();
      workers.forEach(w => w.postMessage('claim'));
      assert.equal((await results).filter(Boolean).length, 1);
      assert.equal(service.timeline(scope).length, 2);
    } finally {
      await Promise.all(workers.map(w => w.terminate()));
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test('事件写入失败时原子回滚领取', t => {
  const { db, service } = fixture(t);
  service.evaluate(scope, evidence);
  db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON team_recovery_events BEGIN SELECT RAISE(ABORT,'event failed'); END");
  assert.throws(() => service.claimDue(later, scope), /event failed/);
  db.exec('DROP TRIGGER fail_event');
  assert.equal(service.claimDue(later, scope).status, 'executed');
});

test('项目隔离、游标分页、所有者路由和无副作用预览', t => {
  const { service, state, brake } = fixture(t);
  const [get, post] = createTeamRecoveryRoutes({ service, state, assertProject(id) { assert.equal(id, 'p'); } });
  const ctx = { m: get.pattern.exec('/api/projects/p/team-recovery/timeline'), query: new URLSearchParams('taskId=t&limit=1'), body: { evidence, originalRunSettled: true } };
  assert.ok(get.strictOwner && post.strictOwner && post.pattern.test('/api/projects/p/team-recovery/classify'));
  assert.equal(post.handler(ctx).decision.kind, 'retry');
  brake.paused = true;
  assert.equal(post.handler(ctx).decision.kind, 'stop');
  brake.paused = false;
  assert.deepEqual(get.handler(ctx), []);
  assert.throws(() => post.handler({ ...ctx, body: { projectId: 'q' } }));
  assert.throws(() => get.handler({ ...ctx, m: ['', 'q'] }));
  assert.throws(() => service.evaluate(scope, { ...evidence, projectId: 'q' }));
  service.evaluate(scope, evidence);
  assert.equal(service.claimDue(later, { ...scope, projectId: 'q' }), null);
  service.claimDue(later, scope);
  assert.deepEqual(service.timeline({ projectId: 'q', taskId: 't' }), []);
  assert.deepEqual(service.timeline({ projectId: 'p', teamRunId: 'other' }), []);
  const latest = get.handler(ctx);
  assert.equal(latest.length, 1);
  ctx.query.set('before', latest[0].id);
  assert.equal(get.handler(ctx)[0].attempt.status, 'planned');
});
