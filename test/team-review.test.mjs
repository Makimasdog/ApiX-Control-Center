import { EventEmitter, getEventListeners } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { Readable } from 'node:stream';
import { createHttpHandler } from '../src/infrastructure/http-handler.mjs';
import assert from 'node:assert/strict';
import { reviewDelivery } from '../dist/src/coordination/team-review/service.js';
import { adjudicateReviews, evaluateReviews } from '../dist/src/coordination/team-review/adjudication.js';
import { computeContextFingerprint, computeEvidenceFingerprint, isEvidenceFresh, assertFreshForRepair } from '../dist/src/coordination/team-review/evidence.js';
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

test('两个独立视角只读通过，顺序稳定，支持代码块及纯 JSON', async () => {
  const reports = await run(({ reviewer, prompt, tools }) => {
    assert.deepEqual(tools, []);
    assert.ok(prompt.includes('只输出一个完整 JSON 对象，不要 Markdown 围栏、前言、后记或更正说明。'));
    assert.ok(prompt.includes(evidence.diffText) && prompt.includes(reviewer.lens));
    return reviewer.id === 'one' ? '```json\n' + reply() + '\n```' : '  ' + reply() + '  ';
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
  assert.deepEqual((await request({ reports, policy, changedFiles: evidence.changedFiles })).data, { decision: { kind: 'pass' }, findings: [] });
  assert.equal((await request({ reports, policy }, 'other')).status, 403);
  assert.equal((await request({ reports, policy, projectId: 'other' })).status, 403);
  assert.equal((await request({ reports, policy: { ...policy, allowUnknownIndependence: 'false' } })).status, 400);
  assert.equal((await request({}, 't', disabled)).status, 503);
});

test('严格拒绝更正块、多对象、数组和正文包围的报告', async () => {
  const fence = text => '```json\n' + text + '\n```';
  const approve = reply();
  const high = reply([{ ...issue, severity: 'P0' }]);
  for (const raw of [fence(approve) + '\n更正\n' + fence(high), '结果 [' + approve + ']',
    approve + high, '说明' + approve, fence(approve) + '完', fence('[' + approve + ']'), 'null']) {
    const reports = await run(first(raw));
    assert.equal(reports[0].rawValid, false);
    assert.equal(reports[0].verdict, 'inconclusive');
    assert.equal(decide(reports).kind, 'arbitrate');
  }
});

test('历史报告不重复扣减本轮调用预算', async () => {
  const approvals = await run();
  const old = { ...approvals[0], evidenceFingerprint: 'old' };
  assert.equal(decide([...approvals, old], { callBudget: 2 }).kind, 'pass');
  const blockers = await run(first(reply([{ ...issue, severity: 'P0' }])));
  assert.equal(decide([old, ...blockers], { callBudget: 5 }).kind, 'repair');
  assert.equal(decide(blockers, { callBudget: 4 }).kind, 'arbitrate');
});

test('超时且执行器忽略取消时停止派发，成功和失败均释放监听器', async () => {
  const reviewers = [...policy.reviewers, { ...policy.reviewers[0], id: 'three' }];
  const p = { ...policy, reviewers, concurrency: 1, timeoutMs: 5 };
  const children = [];
  let active = 0, peak = 0;
  const reports = await run(async (_, child) => {
    children.push(child);
    peak = Math.max(++active, peak);
    await wait(60);
    active--;
    return reply();
  }, p);
  assert.equal(reports.length, 1);
  assert.equal(peak, 1);
  assert.equal(children.length, 1);
  assert.equal(children[0].aborted, true);
  assert.equal(decide(reports, p).kind, 'arbitrate');
  await run(({ reviewer }, child) => {
    children.push(child);
    if (reviewer.id === 'two') throw new Error('failed');
    return reply();
  });
  for (const child of children) assert.equal(getEventListeners(child, 'abort').length, 0);
  await wait(65);
  assert.equal(active, 0);
});

test('文件分隔符不构成返工，项目、任务、作者和检查均绑定审查上下文', async () => {
  const a = { ...evidence, changedFiles: ['a/b'] };
  a.deliveryFingerprint = computeEvidenceFingerprint(a);
  const b = { ...a, changedFiles: ['a\\b'] };
  b.deliveryFingerprint = computeEvidenceFingerprint(b);
  assert.equal(assertFreshForRepair(a, b).reason, 'unchanged');
  const reports = await run();
  const currentContextFingerprint = computeContextFingerprint(evidence);
  assert.ok(reports.every(r => r.contextFingerprint === currentContextFingerprint));
  assert.equal(decide(reports, { currentContextFingerprint }).kind, 'pass');
  for (const patch of [{ taskId: 'new' }, { projectId: 'other' }, { authorIdentity: { employeeId: 'alt', model: 'A' } },
    { testResults: [{ ...evidence.testResults[0], exitCode: 1 }] }]) {
    const next = { ...policy, currentContextFingerprint: computeContextFingerprint({ ...evidence, ...patch }) };
    assert.equal(decide(reports, next).kind, 'arbitrate');
    assert.deepEqual(await run(undefined, next), []);
  }
});

test('非法数值策略不启动审查且不能返工或放行', async () => {
  const blockers = await run(first(reply([issue])));
  const approvals = await run();
  let calls = 0;
  for (const key of ['callBudget', 'repairRound', 'maxRepairs', 'minReviews', 'timeoutMs', 'concurrency']) {
    for (const value of [NaN, Infinity, -Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const p = { ...policy, [key]: value };
      assert.deepEqual(await run(() => { calls++; return reply(); }, p), []);
      assert.equal(decide(blockers, p).kind, 'arbitrate');
      assert.equal(decide(approvals, p).kind, 'arbitrate');
    }
  }
  assert.equal(calls, 0);
});

async function invoke(route, body, res = new EventEmitter()) {
  let result;
  await route.handler({ body, req: {}, res, m: ['', 't'], send: (status, data) => { result = { status, data }; } });
  return result;
}

test('试算拒绝越界路径，服务端清单优先且加载失败不信任客户端', async () => {
  const reports = await run(first(reply([issue])));
  const routes = loadChangedFiles => createTeamReviewRoutes({ ownsEvidence: () => true, loadChangedFiles })[0];
  const body = { reports, policy };
  assert.equal((await invoke(routes(), body)).status, 400);
  assert.equal((await invoke(routes(() => null), { ...body, changedFiles: evidence.changedFiles })).status, 400);
  const route = routes(() => evidence.changedFiles);
  assert.equal((await invoke(route, body)).data.decision.kind, 'repair');
  for (const path of ['../outside', 'outside.ts', '..\\outside']) {
    reports[0].findings[0].path = path;
    const result = await invoke(route, { ...body, changedFiles: [path] });
    assert.equal(result.status, 400);
    assert.equal(result.data.rejectedCount, 1);
    assert.ok(!JSON.stringify(result.data).includes(path));
    assert.equal((await invoke(routes(), { ...body, changedFiles: evidence.changedFiles })).status, 400);
  }
});

test('执行路由拒绝未授权、错任务和断开的请求，授权后返回真实编排结果', async () => {
  let calls = 0;
  const routes = authorizeReview => createTeamReviewRoutes({ ownsEvidence: () => true, authorizeReview,
    async runAuthorizedReview({ taskId, projectId, signal }) {
      calls++;
      assert.equal(taskId, 't');
      assert.equal(projectId, 'p');
      const reports = await run(undefined, policy, evidence, signal);
      return { reports, decision: decide(reports) };
    } })[1];
  const body = { projectId: 'p' };
  assert.equal((await invoke(routes(), body)).status, 503);
  assert.equal((await invoke(routes(() => false), body)).status, 403);
  assert.equal((await invoke(routes(() => true), { ...body, taskId: 'other' })).status, 400);
  const res = new EventEmitter();
  assert.equal(await invoke(routes(() => { res.emit('close'); return true; }), body, res), undefined);
  assert.equal(calls, 0);
  const result = await invoke(routes(() => true), body, res);
  assert.equal(result.status, 200);
  assert.equal(result.data.decision.kind, 'pass');
  assert.equal(result.data.reports.length, 2);
  assert.equal(calls, 1);
  assert.equal(res.listenerCount('close'), 0);
});

async function dispatchReview(authorizeReview, runAuthorizedReview, res = new EventEmitter()) {
  const handler = createHttpHandler({ port: 19382,
    ownerAccess: { authorized: () => true, verified: () => true },
    apiRoutes: createTeamReviewRoutes({ ownsEvidence: () => true, authorizeReview, runAuthorizedReview }) });
  const req = Object.assign(Readable.from([Buffer.from('{"projectId":"p"}')]), {
    method: 'POST', url: '/api/tasks/t/team-review/run', complete: true,
    headers: { host: '127.0.0.1:19382', 'content-type': 'application/json' },
  });
  const writes = [];
  res.writeHead = status => writes.push(status);
  res.end = body => writes.push(body);
  await handler(req, res);
  assert.equal(res.listenerCount('close'), 0);
  return writes;
}

test('\u771F\u5B9E HTTP \u5206\u6D3E\u4E0D\u56DE\u663E\u6388\u6743\u6216\u6267\u884C\u5F02\u5E38\u4E2D\u7684\u8DEF\u5F84\u3001\u7B56\u7565\u4E0E details', async () => {
  const fail = async () => {
    throw Object.assign(new Error('ENOENT Z:\\secret\\path executorPolicy'), {
      code: 'ENOENT', statusCode: 401, details: { internal: 'private-policy' },
    });
  };
  for (const [authorize, execute] of [[fail, () => null], [() => true, fail]]) {
    const [status, body] = await dispatchReview(authorize, execute);
    assert.equal(status, 500);
    assert.doesNotMatch(body, /secret|path|executorPolicy|details|private-policy|ENOENT/);
    assert.deepEqual(JSON.parse(body), { error: '\u4EA4\u53C9\u5BA1\u67E5\u6267\u884C\u5931\u8D25\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u6216\u8054\u7CFB\u7BA1\u7406\u5458' });
  }
});

test('\u771F\u5B9E HTTP \u5206\u6D3E\u5728\u6388\u6743\u65AD\u8FDE\u3001\u5DF2\u7ED3\u675F\u6216\u5F02\u5E38\u65F6\u96F6\u5199\u56DE', async () => {
  let executions = 0;
  for (const state of ['close', 'writableEnded', 'destroyed', 'deny', 'throw']) {
    const res = new EventEmitter();
    const writes = await dispatchReview(async () => {
      if (state === 'writableEnded' || state === 'destroyed') res[state] = true;
      else res.emit('close');
      if (state === 'throw') throw new Error('internal');
      return state !== 'deny';
    }, () => { executions++; }, res);
    assert.deepEqual(writes, []);
  }
  assert.equal(executions, 0);
  const res = new EventEmitter();
  assert.deepEqual(await dispatchReview(() => true, async () => {
    res.emit('close');
    throw new Error('internal');
  }, res), []);
});
