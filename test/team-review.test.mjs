import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewDelivery } from '../dist/src/coordination/team-review/service.js';
import { adjudicateReviews, evaluateReviews } from '../dist/src/coordination/team-review/adjudication.js';
import { computeEvidenceFingerprint, isEvidenceFresh, assertFreshForRepair } from '../dist/src/coordination/team-review/evidence.js';
import { createTeamReviewRoutes } from '../dist/src/coordination/team-review/routes.js';

function freeze(diffText = '+ return items[0].name;') {
  const changedFiles = ['items.ts', 'items.test.ts'];
  return { taskId: 't', projectId: 'p', changedFiles, diffText, capturedAt: new Date().toISOString(),
    testResults: [{ command: 'unit', exitCode: 0, summary: 'ok', passed: true }],
    authorIdentity: { employeeId: 'author', model: 'A' },
    deliveryFingerprint: computeEvidenceFingerprint({ diffText, changedFiles }) };
}
const evidence = freeze();
const policy = { reviewers: [
  { id: 'one', label: '边界', lens: 'correctness', model: 'B' },
  { id: 'two', label: '覆盖率', lens: 'tests', model: 'C' },
], currentEvidenceFingerprint: evidence.deliveryFingerprint };
const issue = { severity: 'P1', path: 'items.ts', line: 0, evidence: '空数组越界', recommendation: '检查长度' };
const reply = (findings = [], verdict = findings.length ? 'changes_requested' : 'approve') => JSON.stringify({ verdict, findings, summary: '已核对' });
const run = (fn = () => reply(), p = policy, e = evidence, signal = new AbortController().signal) =>
  reviewDelivery(e, p, { runReviewer: async (...args) => fn(...args) }, signal);
const decide = (reports, overrides = {}) => adjudicateReviews(reports, { ...policy, ...overrides });
const first = raw => ({ reviewer }) => reviewer.id === 'one' ? raw : reply();

test('两个独立视角只读通过，顺序稳定，支持代码块及带前言的 JSON', async () => {
  const reports = await run(({ reviewer, prompt, tools }) => {
    assert.deepEqual(tools, []);
    assert.ok(prompt.includes(evidence.diffText) && prompt.includes(reviewer.lens));
    return reviewer.id === 'one' ? '```json\n' + reply() + '\n```' : '结果 ' + reply();
  });
  assert.deepEqual(reports.map(r => r.reviewerId), ['one', 'two']);
  assert.deepEqual(decide(reports), { kind: 'pass' });
  assert.equal(decide(reports, { minReviews: 3 }).kind, 'arbitrate');
  assert.equal(decide([reports[0], reports[0]]).kind, 'arbitrate');
});

test('遗漏边界要求返工，新证据废弃旧报告，复审通过', async () => {
  const reports = await run(first(reply([issue])));
  assert.equal(decide(reports).kind, 'repair');
  const next = freeze('+ return items[0]?.name;');
  const p = { ...policy, currentEvidenceFingerprint: next.deliveryFingerprint, repairRound: 1 };
  assert.equal(assertFreshForRepair(evidence, next).changed, true);
  assert.equal(decide(reports, p).kind, 'arbitrate');
  const fresh = await run(undefined, p, next);
  assert.equal(decide([...reports, ...fresh], p).kind, 'pass');
});

test('文件集合稳定，未变、伪造、跨任务或失败检查不可复审', async () => {
  const same = { ...evidence, changedFiles: ['items.test.ts', 'items.ts', 'items.ts'] };
  assert.ok(isEvidenceFresh(same, evidence.deliveryFingerprint));
  assert.equal(assertFreshForRepair(evidence, same).reason, 'unchanged');
  assert.equal(assertFreshForRepair(evidence, { ...same, taskId: 'other' }).reason, 'invalid_evidence');
  for (const patch of [{ changedFiles: ['items.ts'] }, { diffText: 'new' }, { testResults: [] }, { testResults: [{ passed: false, exitCode: 1 }] }]) {
    assert.deepEqual(await run(undefined, policy, { ...evidence, ...patch }), []);
  }
});

test('返工默认一次、硬上限三次、P0 零轮、调用预算必须覆盖复审', async () => {
  const reports = await run(first(reply([{ ...issue, severity: 'P0' }])));
  for (const p of [{ repairRound: 1 }, { maxRepairs: 0 }, { maxRepairs: 9, repairRound: 3 }, { callBudget: 4 }]) {
    assert.equal(decide(reports, p).kind, 'arbitrate');
  }
  assert.equal(decide(reports, { maxRepairs: 3, repairRound: 2, callBudget: 5 }).kind, 'repair');
});

test('直接冲突优先于返工，普通认可不构成冲突', async () => {
  const reports = await run(({ reviewer }) => reviewer.id === 'one'
    ? reply([{ ...issue, action: 'remove' }]) : reply([{ ...issue, severity: 'P3', action: 'keep' }], 'approve'));
  assert.match(decide(reports).reason, /冲突/);
  reports[1].findings[0].line = 1;
  assert.equal(decide(reports).kind, 'repair');
});

test('建议合并保留较高等级，可配置阻断', async () => {
  const reports = await run(({ reviewer }) => reply([{ ...issue, severity: reviewer.id === 'one' ? 'P3' : 'P2' }]));
  const { decision, findings } = evaluateReviews(reports, policy);
  assert.equal(decision.kind, 'pass');
  assert.deepEqual(findings.map(f => f.severity), ['P2']);
  assert.equal(decide(reports, { allowMinorFindingsOnPass: false }).kind, 'repair');
});

test('剔除作者、重复 id 与同员工，拒绝相同视角且同模型', async () => {
  const [a, b] = policy.reviewers;
  const p = { ...policy, reviewers: [{ ...a, id: 'self', employeeId: 'author' }, a, a, { ...b, employeeId: a.id }, b] };
  assert.deepEqual((await run(undefined, p)).map(r => r.reviewerId), ['one', 'two']);
  const same = { ...policy, reviewers: [a, { ...a, id: 'other' }] };
  assert.equal(decide(await run(undefined, same), same).kind, 'arbitrate');
});

test('同模型始终仲裁，独立性未知显式放宽只适用于低风险', async () => {
  for (const model of [' b ', undefined]) {
    const e = { ...evidence, authorIdentity: { employeeId: 'author', model } };
    const reports = await run(undefined, policy, e);
    assert.match(reports[0].summary, /同模型|未核实/);
    assert.equal(decide(reports).kind, 'arbitrate');
    assert.equal(decide(reports, { allowUnknownIndependence: true }).kind, model ? 'arbitrate' : 'pass');
    assert.equal(decide(await run(first(reply([issue])), policy, e), { allowUnknownIndependence: true }).kind, 'arbitrate');
  }
});

test('超时取消子信号，即使执行器忽略也能结束', async () => {
  let child;
  const reports = await run((_, signal) => { child = signal; return new Promise(() => {}); }, { ...policy, timeoutMs: 10 });
  assert.ok(child.aborted && reports.every(r => !r.rawValid && r.summary.includes('超时')));
  assert.equal(decide(reports).kind, 'arbitrate');
});

test('异常、无结论、坏 JSON 与错误字段不能放行', async () => {
  for (const raw of ['!'.repeat(500), '[' + reply() + ']', reply([], 'inconclusive'), reply([], 'changes_requested'),
    ...[{ severity: 'P4' }, { line: -1 }, { line: 1.5 }, { recommendation: '' }, { evidence: null }].map(p => reply([{ ...issue, ...p }]))]) {
    const reports = await run(first(raw));
    if (raw.startsWith('!')) assert.equal(reports[0].rawExcerpt.length, 240);
    assert.equal(decide(reports).kind, 'arbitrate');
  }
  assert.equal(decide(await run(() => { throw new Error('failed'); })).kind, 'arbitrate');
});

test('过滤范围外路径并标明，不能凭空要求返工', async () => {
  const reports = await run(first(reply([{ ...issue, path: 'outside.ts' }])));
  assert.match(reports[0].summary, /out_of_scope/);
  assert.deepEqual(reports[0].findings, []);
  assert.equal(decide(reports).kind, 'arbitrate');
});

test('限制并发和逻辑调用，预算不足两人不能通过', async () => {
  const reviewers = Array.from({ length: 45 }, (_, i) => ({ id: String(i), label: 'test', lens: String(i), model: 'B' }));
  for (const callBudget of [0, 1, 99]) {
    let calls = 0, active = 0, peak = 0;
    const p = { ...policy, reviewers, callBudget, concurrency: 3 };
    const reports = await run(async () => {
      calls++;
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return reply();
    }, p);
    assert.equal(calls, callBudget === 99 ? 40 : callBudget);
    assert.ok(peak <= 3);
    assert.equal(decide(reports, p).kind, calls < 2 ? 'arbitrate' : 'pass');
  }
});

test('急停中断在途并阻止后续调用', async () => {
  const controller = new AbortController();
  let calls = 0;
  const start = () => run(() => { calls++; controller.abort(); return reply(); }, policy, evidence, controller.signal);
  await assert.rejects(start(), { name: 'AbortError' });
  await assert.rejects(start(), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('纯裁决路由核验项目、证据、权限及入参，执行默认关闭', async () => {
  const [route, disabled] = createTeamReviewRoutes({ ownsEvidence: (id, fp) => id === 'p' && fp === evidence.deliveryFingerprint });
  assert.ok(route.strictOwner && disabled.strictOwner);
  const reports = await run();
  async function request(body, id = 'p', target = route) {
    let result;
    await target.handler({ body, m: ['', id], send: (status, data) => { result = { status, data }; } });
    return result;
  }
  assert.ok(route.pattern.test('/api/projects/p/team-review/adjudicate'));
  assert.ok(disabled.pattern.test('/api/tasks/t/team-review/run'));
  assert.deepEqual((await request({ reports, policy })).data, { decision: { kind: 'pass' }, findings: [] });
  assert.equal((await request({ reports, policy }, 'other')).status, 403);
  assert.equal((await request({ reports, policy, projectId: 'other' })).status, 403);
  assert.equal((await request({ reports, policy: { ...policy, allowUnknownIndependence: 'false' } })).status, 400);
  assert.equal((await request({}, 't', disabled)).status, 503);
});
