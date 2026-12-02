import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createDecisionGates, decisionGateConstants, gateAnswerAllows} from '../src/coordination/decision-gates.mjs';

/**
 * 夹具：内存库 + 可推进时钟 + 事件记录
 * 只建决策门依赖的最小表（projects/tasks/runs/agent_health），避免把控制平面整块拖进来
 */
function fixture(work) {
  const db = new DatabaseSync(':memory:');
  let clock = Date.parse('2026-12-02T00:00:00Z');
  db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,status TEXT);
    CREATE TABLE runs(id TEXT PRIMARY KEY,task_id TEXT,status TEXT,started_at TEXT);
    CREATE TABLE agent_health(run_id TEXT PRIMARY KEY,task_id TEXT,last_activity_at TEXT,state TEXT);
    INSERT INTO projects VALUES ('p');
    INSERT INTO tasks VALUES ('t','p','running');`);
  const events = [], notified = [], answered = [];
  const deps = {
    db,
    row: (sql, ...params) => db.prepare(sql).get(...params),
    rows: (sql, ...params) => db.prepare(sql).all(...params),
    now: () => new Date(clock).toISOString(),
    record: (...args) => events.push(args),
    notify: gate => notified.push(gate.id),
    onAnswer: gate => answered.push(gate.id),
  };
  const gates = createDecisionGates(deps);
  try {
    work({db, deps, gates, events, notified, answered, advance: minutes => { clock += minutes * 60_000; }});
  } finally {
    db.close();
  }
}

test('同一 gate_key 活跃期只开一张，关闭后才允许再开', () => {
  fixture(({gates}) => {
    const first = gates.open({projectId: 'p', key: 'approval:t1', kind: 'approval', source: 'test', title: '批准执行'});
    assert.equal(first.created, true);
    const second = gates.open({projectId: 'p', key: 'approval:t1', kind: 'approval', source: 'test', title: '重复'});
    assert.equal(second.created, false);
    assert.equal(second.gate.id, first.gate.id);
    assert.equal(second.gate.title, '批准执行', '去重时不得刷新既有正文');
    gates.answer(first.gate.id, {decision: 'allow'});
    const third = gates.open({projectId: 'p', key: 'approval:t1', kind: 'approval', source: 'test', title: '新一轮'});
    assert.equal(third.created, true);
    assert.notEqual(third.gate.id, first.gate.id);
  });
});

test('回答只认第一次：重复回答与并发版本都不覆盖既有答案', () => {
  fixture(({gates, answered}) => {
    const {gate} = gates.open({projectId: 'p', key: 'q:1', kind: 'question', source: 'test', title: '选哪个方案'});
    const ok = gates.answer(gate.id, {decision: 'A', answeredBy: 'person'});
    assert.equal(ok.changed, true);
    assert.equal(ok.gate.state, 'answered');
    assert.equal(ok.gate.answeredBy, 'person');
    const again = gates.answer(gate.id, {decision: 'B'});
    assert.equal(again.changed, false);
    assert.equal(again.reason, 'already-decided');
    assert.equal(again.gate.answer, 'A');
    assert.deepEqual(answered, [gate.id], '回灌回调只触发一次');

    const stale = gates.open({projectId: 'p', key: 'q:2', kind: 'question', source: 'test', title: 'v'});
    const rejected = gates.answer(stale.gate.id, {decision: 'x', expectedVersion: stale.gate.version + 9});
    assert.equal(rejected.changed, false);
    assert.equal(rejected.reason, 'stale');
    assert.equal(gates.details(stale.gate.id).state, 'open');
  });
});

test('回答为空串被拒绝，来源不在枚举内落 unknown', () => {
  fixture(({gates}) => {
    const {gate} = gates.open({projectId: 'p', key: 'q:3', kind: 'question', source: 'test', title: 'v'});
    assert.equal(gates.answer(gate.id, {decision: '   '}).reason, 'empty-answer');
    const result = gates.answer(gate.id, {decision: 'ok', answeredBy: 'random-bot'});
    assert.equal(result.gate.answeredBy, 'unknown');
  });
});

test('待办投影：审批类置顶且永不折叠，其余折叠上限 5', () => {
  fixture(({gates}) => {
    for (let index = 0; index < 7; index++) {
      gates.open({projectId: 'p', key: `question:${index}`, kind: 'question', source: 'test', title: `q${index}`});
    }
    gates.open({projectId: 'p', key: 'approval:1', kind: 'approval', source: 'test', title: '审批一'});
    gates.open({projectId: 'p', key: 'approval:2', kind: 'approval', source: 'test', title: '审批二'});
    const view = gates.list('p');
    assert.equal(view.attentionCount, 9);
    assert.equal(view.visible.length, 5, '折叠后可见行数等于 cap');
    assert.deepEqual(view.visible.slice(0, 2).map(gate => gate.kind), ['approval', 'approval'], '审批类恒在最前');
    assert.equal(view.hidden.length, 4);
    assert.equal(view.folds, 4);
    // 审批数超过 cap 时全部显示，其余全折叠
    for (let index = 0; index < 4; index++) gates.open({projectId: 'p', key: `approval:extra:${index}`, kind: 'approval', source: 'test', title: `a${index}`});
    const dense = gates.list('p');
    assert.equal(dense.visible.filter(gate => gate.kind === 'approval').length, 6);
    assert.equal(dense.visible.filter(gate => gate.kind !== 'approval').length, 0);
  });
});

test('tell=never 时静默记录：门仍在册但不进待办投影', () => {
  fixture(({gates}) => {
    const saved = gates.savePolicy('p', {tell: 'never', version: 0});
    assert.equal(saved.version, 1);
    const {gate, suppressed} = gates.open({projectId: 'p', key: 'q:silent', kind: 'question', source: 'test', title: '静默'});
    assert.equal(suppressed, 'never');
    const view = gates.list('p');
    assert.equal(view.attentionCount, 0);
    assert.equal(view.muted, true);
    assert.equal(view.total, 1, '静默不等于丢弃，记录仍在');
    assert.ok(gates.details(gate.id));
    assert.throws(() => gates.savePolicy('p', {tell: 'sometimes', version: 1}), /打扰策略无效/);
    assert.throws(() => gates.savePolicy('p', {tell: 'needed', version: 0}), /已变化/);
  });
});

test('失败计数：第 3 次才打扰，第 10 次关单并停止自动修复', () => {
  fixture(({gates, db}) => {
    assert.equal(gates.noteFailure({taskId: 't', projectId: 'p', error: 'e1'}).asked, false);
    assert.equal(gates.noteFailure({taskId: 't', projectId: 'p', error: 'e2'}).asked, false);
    const third = gates.noteFailure({taskId: 't', projectId: 'p', error: 'e3'});
    assert.equal(third.attempts, 3);
    assert.equal(third.asked, true);
    assert.equal(third.cancelled, false);
    assert.equal(gates.list('p').attentionCount, 1);
    for (let attempt = 4; attempt < 10; attempt++) gates.noteFailure({taskId: 't', projectId: 'p', error: `e${attempt}`});
    const tenth = gates.noteFailure({taskId: 't', projectId: 'p', error: 'e10'});
    assert.equal(tenth.cancelled, true);
    assert.match(tenth.gate.title, /10 次/);
    assert.notEqual(tenth.gate.id, third.gate.id, '终局卡不能被同 key 去重吃掉');
    assert.equal(gates.details(third.gate.id).state, 'closed', '第 3 次的门由终局卡取代');
    assert.equal(gates.details(tenth.gate.id).state, 'open');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM decision_gate_failures WHERE task_id=?').get('t').n, 0, '关单后计数清零');
    gates.clearFailures('t');
  });
});

test('重发退避按分钟表推进，走完分钟表后放弃投递但门保持 open', () => {
  fixture(({gates, advance, notified}) => {
    const {gate} = gates.open({projectId: 'p', key: 'q:backoff', kind: 'question', source: 'test', title: '退避'});
    assert.equal(gates.claimDue().length, 1, '开门即到首次提醒时间');
    assert.equal(gates.claimDue().length, 0, '同一时刻不重复投递');
    advance(1);
    assert.equal(gates.claimDue().length, 1, '第 2 次在 1 分钟后');
    advance(2);
    assert.equal(gates.claimDue().length, 1, '第 3 次在 3 分钟后');
    for (const minutes of [4, 8, 10, 10, 10, 10, 10]) {
      advance(minutes);
      gates.claimDue();
    }
    assert.equal(notified.length, decisionGateConstants.RESEND_AT_MINUTES.length, '投递次数等于分钟表格数');
    advance(30);
    assert.equal(gates.claimDue().length, 0, '退避表走完后不再投递');
    assert.equal(gates.details(gate.id).state, 'open');
    assert.equal(gates.details(gate.id).givenUp, true);
  });
});

test('过期回收与失联检测：租约超时开一张，离线再开一张，重复 tick 不重复开', () => {
  fixture(({gates, db, advance, deps}) => {
    const {gate} = gates.open({projectId: 'p', key: 'q:expire', kind: 'question', source: 'test', title: '会过期', expiresAt: new Date(Date.parse(deps.now()) + 60_000).toISOString()});
    advance(2);
    assert.equal(gates.tick(), 0);
    assert.equal(gates.details(gate.id).state, 'expired');

    db.prepare("INSERT INTO runs VALUES ('r1','t','running',?)").run(deps.now());
    db.prepare("INSERT INTO agent_health VALUES ('r1','t',?,'suspected')").run(deps.now());
    advance(6);
    assert.equal(gates.tick(), 1, '6 分钟无活动且状态存疑 → 开一张租约门');
    advance(5);
    assert.equal(gates.tick(), 1, '11 分钟无响应 → 再开一张离线门');
    assert.equal(gates.tick(), 0, '重复 tick 不重复开');
    const view = gates.list('p', {includeClosed: true});
    const stalls = [...view.visible, ...view.hidden].filter(item => item.kind === 'stalled');
    assert.equal(stalls.length, 2, '租约与离线各一张，key 不同');
  });
});

test('停机后恢复不连环投递：同一次 tick 只投一次，下一次至少隔 1 分钟', () => {
  fixture(({gates, advance, notified, deps}) => {
    const {gate} = gates.open({projectId: 'p', key: 'q:burst', kind: 'question', source: 'test', title: '补投'});
    advance(40);
    assert.equal(gates.claimDue().length, 1, '一轮只投一张');
    assert.equal(notified.length, 1);
    const detail = gates.details(gate.id);
    assert.ok(Date.parse(detail.nextNotifyAt) >= Date.parse(deps.now()) + 59_000, '下一次不早于 1 分钟后');
    assert.equal(Date.parse(detail.nextNotifyAt), Date.parse(detail.createdAt) + 45 * 60_000, '跳过错过的槽位，落在 45 分钟那一格');
    assert.equal(gates.claimDue().length, 0, '同一时刻不再投');
  });
});

test('tell=never 的项目不投递，只保留记录', () => {
  fixture(({gates, advance, notified}) => {
    gates.savePolicy('p', {tell: 'never', version: 0});
    const {gate} = gates.open({projectId: 'p', key: 'q:mute', kind: 'question', source: 'test', title: '静默'});
    advance(1);
    assert.equal(gates.claimDue().length, 0);
    assert.equal(notified.length, 0);
    assert.equal(gates.details(gate.id).state, 'open');
  });
});

test('tell=always 时已回答未确认的门也进待办，但不计入待处理数', () => {
  fixture(({gates}) => {
    gates.savePolicy('p', {tell: 'always', version: 0});
    const {gate} = gates.open({projectId: 'p', key: 'q:confirm', kind: 'question', source: 'test', title: '待确认'});
    gates.answer(gate.id, {decision: 'done'});
    const view = gates.list('p');
    assert.equal(view.attentionCount, 0);
    assert.equal(view.confirmCount, 1);
    assert.equal(view.visible.length, 1);
    assert.equal(view.visible[0].state, 'answered');
  });
});

test('待办投影先审批后普通，分别按创建时间升序', () => {
  fixture(({gates, advance}) => {
    gates.open({projectId: 'p', key: 'q:old', kind: 'question', source: 'test', title: '旧问题'});
    advance(1);
    gates.open({projectId: 'p', key: 'a:new', kind: 'approval', source: 'test', title: '新审批'});
    advance(1);
    gates.open({projectId: 'p', key: 'q:new', kind: 'question', source: 'test', title: '新问题'});
    const view = gates.list('p');
    assert.deepEqual(view.visible.map(gate => gate.kind), ['approval', 'question', 'question']);
    assert.deepEqual(view.visible.map(gate => gate.title), ['新审批', '旧问题', '新问题']);
  });
});

test('回答值到审批结论的映射：认不出就不下结论', () => {
  assert.equal(gateAnswerAllows('allow'), true);
  assert.equal(gateAnswerAllows('同意'), true);
  assert.equal(gateAnswerAllows('deny'), false);
  assert.equal(gateAnswerAllows('拒绝'), false);
  assert.equal(gateAnswerAllows('再看看'), null);
  assert.equal(gateAnswerAllows(''), null);
});

test('审批门拒绝认不出的回答，保持 open 等明确结论', () => {
  fixture(({gates}) => {
    const {gate} = gates.open({projectId: 'p', key: 'approval:ambiguous', kind: 'approval', source: 'test', title: '批准？', options: ['allow', 'deny']});
    const vague = gates.answer(gate.id, {decision: '再看看'});
    assert.equal(vague.changed, false);
    assert.equal(vague.reason, 'unrecognized');
    assert.equal(gates.details(gate.id).state, 'open');
    assert.equal(gates.answer(gate.id, {decision: 'allow'}).changed, true);
    // 普通问题仍允许自由文本
    const question = gates.open({projectId: 'p', key: 'q:free', kind: 'question', source: 'test', title: '选哪个'});
    assert.equal(gates.answer(question.gate.id, {decision: '用方案 A'}).changed, true);
  });
});

test('从静默切回后重新挂上提醒', () => {
  fixture(({gates, advance, notified}) => {
    gates.savePolicy('p', {tell: 'never', version: 0});
    const {gate} = gates.open({projectId: 'p', key: 'q:revive', kind: 'question', source: 'test', title: '静默过'});
    advance(1);
    assert.equal(gates.claimDue().length, 0);
    assert.equal(gates.details(gate.id).nextNotifyAt, null);
    gates.savePolicy('p', {tell: 'needed', version: 1});
    advance(1);
    assert.equal(gates.claimDue().length, 1, '切回后恢复投递');
    assert.equal(notified.length, 1);
  });
});
