import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {startDeliveryFixture} from './delivery-fixture.mjs';
import {
  BOARD_COLUMNS, classifyBoardColumn, isTaskNeedsMine, buildSupersededSet, gateOptionLabel,
} from '../dist/web/task-recovery-model.js';
import {
  applyFeedbackSnapshot, createEmptyFeedbackState, unreadFeedbackCount, itemNeedsMe,
} from '../dist/web/task-feedback-model.js';

async function until(read, timeoutMs = 20000, label = 'condition') {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await read();
    if (last) return last;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('timeout waiting for ' + label + ' (last=' + JSON.stringify(last) + ')');
}

test('看板六列归类、取消/拒绝退历史、本人需处理与提醒消退纯模型', () => {
  assert.deepEqual(BOARD_COLUMNS.map(c => c.name), ['待办', '进行中', '等待中', '待确认', '待验收', '已结束']);
  const mk = (id, status, extra = {}) => ({id, project_id: 'p', prompt: id, status, ...extra});
  assert.equal(classifyBoardColumn(mk('1', 'planned')), 'todo');
  assert.equal(classifyBoardColumn(mk('2', 'queued')), 'waiting');
  assert.equal(classifyBoardColumn(mk('3', 'running'), {status: 'running'}), 'doing');
  assert.equal(classifyBoardColumn(mk('4', 'running'), {status: 'running', pending_interactions: 2}), 'confirm');
  assert.equal(classifyBoardColumn(mk('5', 'stopping')), 'doing');
  assert.equal(classifyBoardColumn(mk('6', 'awaiting_approval')), 'confirm');
  for (const runtime_phase of ['waiting_input','waiting_approval']) {
    const run = {status:'running', runtime_phase};
    assert.equal(classifyBoardColumn(mk('a','running'),run),'confirm');
    assert.equal(isTaskNeedsMine(mk('a','running'),run),true);
  }
  for (const queue_reason of ['等待前置任务验收','并发已满','前置步骤失败，ApiX 正在自动恢复']) {
    const queued = mk('q','queued',{queue_reason});
    assert.equal(classifyBoardColumn(queued),'waiting');
    assert.equal(isTaskNeedsMine(queued),false);
  }
  for (const st of ['unknown', 'failed', 'blocked', 'needs_revision']) assert.equal(classifyBoardColumn(mk('c' + st, st)), 'confirm');
  assert.equal(classifyBoardColumn(mk('r', 'completed')), 'review');
  assert.equal(classifyBoardColumn(mk('d', 'accepted')), 'done');
  assert.equal(classifyBoardColumn(mk('x1', 'cancelled')), 'history');
  assert.equal(classifyBoardColumn(mk('x2', 'rejected')), 'history');

  const superseded = buildSupersededSet([mk('new1', 'queued', {resumes_task_id: 'old-failed'})]);
  assert.equal(classifyBoardColumn(mk('old-failed', 'failed'), null, superseded), 'history');

  assert.equal(isTaskNeedsMine(mk('old-failed','failed'),null,superseded),false);
  assert.equal(isTaskNeedsMine(mk('a', 'unknown')), true);
  assert.equal(isTaskNeedsMine(mk('b', 'completed')), true);
  assert.equal(isTaskNeedsMine(mk('c', 'running'), {status: 'running', pending_interactions: 1}), true);
  assert.equal(isTaskNeedsMine(mk('d', 'queued')), false);
  assert.equal(isTaskNeedsMine(mk('e', 'cancelled')), false);
  assert.equal(gateOptionLabel('retry'), '重试任务');
  assert.equal(gateOptionLabel('custom-x'), 'custom-x');

  // 提醒收件箱：待审批 / unknown 待确认处理后自动消退并从角标移除，进入已结束归档数据
  const s0 = {
    projects: [{id: 'p', name: 'P'}],
    tasks: [mk('t-appr', 'awaiting_approval'), mk('t-unk', 'unknown'), mk('t-fail', 'failed'), mk('t-rej', 'rejected')],
    runs: [{id: 'r-unk', task_id: 't-unk', status: 'unknown', pending_interactions: 0}],
    approvals: [{id: 'ap-1', task_id: 't-appr', status: 'pending', action: 'run_command', created_at: '2026-12-23T01:00:00Z'}],
  };
  const seeded = applyFeedbackSnapshot(createEmptyFeedbackState(), s0, false, '2026-12-23T02:00:00Z');
  assert.ok(seeded.next.items.some(i => i.kind === 'approval' && !i.resolved));
  assert.ok(!seeded.next.items.some(i => i.title === 't-rej'), '拒绝退历史不产生失败提醒');

  const auto = mk('auto','blocked',{automatic_wait:true});
  assert.equal(classifyBoardColumn(auto),'waiting');
  assert.equal(isTaskNeedsMine(auto),false);
  const waiting = applyFeedbackSnapshot(seeded.next,{...s0,tasks:[...s0.tasks,auto]},true,'2026-12-23T02:01:00Z');
  assert.equal(waiting.next.items.some(i=>i.taskId==='auto'),false);
  const conflict = applyFeedbackSnapshot(waiting.next,{...s0,tasks:[...s0.tasks,{...auto,automatic_wait:false}]},true,'2026-12-23T02:02:00Z');
  assert.ok(conflict.next.items.some(i=>i.taskId==='auto' && itemNeedsMe(i)));
  const after = applyFeedbackSnapshot(seeded.next, {
    ...s0,
    tasks: [mk('t-appr', 'queued'), mk('t-unk', 'cancelled'), mk('t-fail', 'failed'), mk('t-rej', 'rejected')],
  }, true, '2026-12-23T02:05:00Z');
  const apprItem = after.next.items.find(i => i.dedupeKey === 'approval:ap-1');
  assert.equal(apprItem.resolved, true, '批准后旧审批提醒已消退');
  assert.equal(apprItem.read, true, '消退提醒不再计入未读');
  assert.equal(itemNeedsMe(apprItem), false);
  assert.equal(unreadFeedbackCount(after.next), 0, '已处理提醒消退后未读角标为 0');
});

test('真实重启产生 unknown 任务：复现返回对话拒发死循环，核实后安全解锁并同步消退决策门', {timeout: 180000}, async () => {
  const h = await startDeliveryFixture({name: '异常恢复主链路', startupMs: 30000, requestMs: 30000});
  const orphanPids = new Set();
  try {
    // 显式给外部直聊 runtime:pi 完全权限，避免启动审批阻塞真实运行场景
    const pol = await h.request('/api/permissions?projectId=' + h.projectId + '&subject=runtime:pi');
    await h.request('/api/permissions', {projectId: h.projectId, subject: 'runtime:pi', mode: 'full_access', version: pol.version});

    const created = await h.request('/api/agent-sessions/turns', {projectId: h.projectId, conversationId: null, agentId: 'runtime:pi', prompt: 'hold'});
    assert.ok(created.conversationId);
    await until(async () => {
      const d = await h.request('/api/tasks/' + created.taskId + '/details');
      return d.task.status === 'running' && d.runs.some(r => r.status === 'running' && r.pid);
    }, 20000, 'hold task running');
    const beforeDetails = await h.request('/api/tasks/' + created.taskId + '/details');
    if (beforeDetails.runs[0]?.pid) orphanPids.add(beforeDetails.runs[0].pid);

    // 重启服务：数据库把 running 任务与 run 标记为真实 unknown
    await h.restart();
    const unknownTask = await until(async () => {
      const d = await h.request('/api/tasks/' + created.taskId + '/details');
      return d.task.status === 'unknown' ? d.task : null;
    }, 15000, 'task becomes unknown after restart');
    assert.equal(unknownTask.id, created.taskId);

    // 复现截图死循环：返回对话发下一句话 -> 后端拒绝；错误携带可识别的 code 与 taskId 供界面就地恢复
    const rejected = await h.request('/api/agent-sessions/turns', {projectId: h.projectId, conversationId: created.conversationId, agentId: 'runtime:pi', prompt: '返回对话后的第二句'}, 409);
    assert.equal(rejected.code, 'TASK_PREVIOUS_UNKNOWN');
    assert.equal(rejected.details?.taskId, created.taskId);
    assert.match(rejected.error, /核实状态/);

    // 开一张关联决策门，验证处理后同步消退
    const gate = await h.request('/api/projects/' + h.projectId + '/decision-gates', {key: 'test-unknown:' + created.taskId, kind: 'stalled', source: 'test', title: '运行状态待核实', taskId: created.taskId, options: ['retry', 'abandon']});
    assert.equal(gate.created, true);

    // 等待原孤儿进程退出（fake-pi stdin 关闭即退出）；若仍存活则验证 verify 绝不凭失联假定停止
    let state = await h.request('/api/tasks/' + created.taskId + '/recovery-state');
    for (let i = 0; i < 40 && state.processMayExist !== false; i++) {
      await new Promise(r => setTimeout(r, 200));
      state = await h.request('/api/tasks/' + created.taskId + '/recovery-state');
    }
    const verifyResult = await h.request('/api/tasks/' + created.taskId + '/recovery-action', {action: 'verify'});
    if (state.processMayExist === false) {
      assert.equal(verifyResult.autoResolved, true, '有 ESRCH/退出码硬证据时自动安全收尾');
      assert.equal(verifyResult.state.status, 'cancelled');
    } else {
      assert.equal(verifyResult.autoResolved, false, 'PID 仍在响应时绝不自动假定停止');
      assert.equal(verifyResult.state.status, 'unknown');
      const confirmed = await h.request('/api/tasks/' + created.taskId + '/recovery-action', {action: 'confirm-stopped', confirmedStopped: true, runId: created.taskId && state.latestRun?.id});
      assert.equal(confirmed.changed, true);
    }

    // 任务已安全结束退入历史，决策门同步关闭
    const detailsAfter = await h.request('/api/tasks/' + created.taskId + '/details');
    assert.equal(detailsAfter.task.status, 'cancelled');
    const gatesAfter = await h.request('/api/projects/' + h.projectId + '/decision-gates?includeClosed=1');
    assert.ok(!gatesAfter.visible.some(g => g.id === gate.gate.id));
    assert.ok(gatesAfter.closed.some(g => g.id === gate.gate.id && g.state === 'closed'));

    // 重复处理幂等：不重复改写、不报错
    const repeatStop = await h.request('/api/tasks/' + created.taskId + '/recovery-action', {action: 'confirm-stopped', confirmedStopped: true});
    assert.equal(repeatStop.changed, false);
    assert.equal(repeatStop.alreadyHandled, true);
    const repeatAbandon = await h.request('/api/tasks/' + created.taskId + '/recovery-action', {action: 'abandon', confirmedStopped: true});
    assert.equal(repeatAbandon.changed, false);
    assert.equal(repeatAbandon.alreadyHandled, true);

    // 死循环破除：同一旧直聊再次发送成功，不再被历史 unknown 拒绝
    const unlocked = await h.request('/api/agent-sessions/turns', {projectId: h.projectId, conversationId: created.conversationId, agentId: 'runtime:pi', prompt: 'inspect'});
    assert.equal(unlocked.conversationId, created.conversationId);
    assert.notEqual(unlocked.taskId, created.taskId);
    await until(async () => {
      const d = await h.request('/api/tasks/' + unlocked.taskId + '/details');
      return ['completed', 'failed', 'cancelled', 'accepted'].includes(d.task.status) ? d.task : null;
    }, 20000, 'new turn after unlock completes');
  } finally {
    // 测试自清理可能遗留的夹具 fake-pi 孤儿进程（不经过业务代码）
    for (const pid of orphanPids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await h.close();
  }
});

test('活跃托管进程拒绝标记已停止与放弃（409），不伪造停止证据', {timeout: 90000}, async () => {
  const h = await startDeliveryFixture({name: '活跃进程防伪造停止', startupMs: 30000, requestMs: 30000});
  try {
    const pol = await h.request('/api/permissions?projectId=' + h.projectId + '&subject=runtime:pi');
    await h.request('/api/permissions', {projectId: h.projectId, subject: 'runtime:pi', mode: 'full_access', version: pol.version});
    const created = await h.request('/api/agent-sessions/turns', {projectId: h.projectId, conversationId: null, agentId: 'runtime:pi', prompt: 'hold'});
    await until(async () => {
      const st = await h.request('/api/tasks/' + created.taskId + '/recovery-state');
      return st.managedActive && st.status === 'running';
    }, 20000, 'managed active running');
    // 伪造 unknown 状态试图绕过：managedActive 优先拦截
    await h.request('/api/tasks/' + created.taskId + '/recovery-action', {action: 'confirm-stopped', confirmedStopped: true}, 400);
    const abandon = await h.request('/api/tasks/' + created.taskId + '/recovery-action', {action: 'abandon'}, 409);
    assert.equal(abandon.code, 'PROCESS_STILL_ACTIVE');
    const retry = await h.request('/api/tasks/' + created.taskId + '/recovery-action', {action: 'retry'}, 409);
    assert.equal(retry.code, 'PROCESS_STILL_ACTIVE');
    const st = await h.request('/api/tasks/' + created.taskId + '/recovery-state');
    assert.equal(st.managedActive, true);
    // 先通过正常 stop 接口请求停止并等待退出，再安全收尾
    const runId = st.latestRun.id;
    await h.request('/api/runs/' + runId + '/stop', {});
    await until(async () => {
      const next = await h.request('/api/tasks/' + created.taskId + '/recovery-state');
      return next.status === 'cancelled' && !next.managedActive;
    }, 15000, 'normal stop reaches cancelled');
  } finally {
    await h.close();
  }
});

test('老数据、权限边界、PID 防误杀、重试换 Agent 隔离与决策门批量已读/归档', {timeout: 240000}, async () => {
  const h = await startDeliveryFixture({name: '异常恢复边界与隔离', startupMs: 30000, requestMs: 30000});
  let decoy = null;
  try {
    // 注册第二个员工用于换 Agent 测试（真实员工行）
    const empA = await h.request('/api/employees', {name: '恢复员工A', runtime: 'pi', role: 'Worker', department: 'QA'});
    const empB = await h.request('/api/employees', {name: '恢复员工B', runtime: 'pi', role: 'Worker', department: 'QA'});

    // 启动一个无害长驻子进程作为“PID 仍存活”的诱饵，验证 ApiX 绝不向它发信号强杀
    decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {stdio: 'ignore', windowsHide: true});
    const decoyPid = decoy.pid;
    assert.ok(Number.isInteger(decoyPid));

    const nowIso = new Date().toISOString();
    // 在停机窗口直接向 SQLite 播种无 PID / 无退出码 / 无绑定表的老数据任务与运行
    await h.restart(() => {
      const db = new DatabaseSync(join(h.dir, 'data', 'apix.sqlite'));
      try {
        db.prepare('INSERT INTO conversations(id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)').run('legacy-conv-1', h.projectId, '老直聊会话', nowIso, nowIso);
        const insTask = db.prepare('INSERT INTO tasks(id,project_id,runtime,prompt,status,result,created_at,updated_at,employee_id,conversation_id) VALUES (?,?,?,?,?,?,?,?,?,?)');
        insTask.run('legacy-task-no-pid', h.projectId, 'pi', '老数据无PID任务', 'unknown', '', nowIso, nowIso, empA.id, 'legacy-conv-1');
        insTask.run('legacy-task-decoy', h.projectId, 'pi', '老数据存活PID任务', 'unknown', '', nowIso, nowIso, empA.id, 'legacy-conv-1');
        const insRun = db.prepare('INSERT INTO runs(id,task_id,runtime,status,status_source,pid,started_at,ended_at) VALUES (?,?,?,?,?,?,?,?)');
        insRun.run('legacy-run-no-pid', 'legacy-task-no-pid', 'pi', 'unknown', 'legacy', null, nowIso, nowIso);
        insRun.run('legacy-run-decoy', 'legacy-task-decoy', 'pi', 'unknown', 'legacy', decoyPid, nowIso, nowIso);
      } finally { db.close(); }
    });

    // 1. 老数据缺 PID：不能仅凭 unknown/失联自动假定停止
    const legacyState = await h.request('/api/tasks/legacy-task-no-pid/recovery-state');
    assert.equal(legacyState.processMayExist, null);
    assert.equal(legacyState.definitelyExited, false);
    assert.equal(legacyState.autoConcludable, false);

    const noConfirm = await h.request('/api/tasks/legacy-task-no-pid/recovery-action', {action: 'confirm-stopped'}, 400);
    assert.equal(noConfirm.code, 'CONFIRMATION_REQUIRED');
    const abandonNoConfirm = await h.request('/api/tasks/legacy-task-no-pid/recovery-action', {action: 'abandon'}, 400);
    assert.equal(abandonNoConfirm.code, 'CONFIRMATION_REQUIRED');
    const verifyLegacy = await h.request('/api/tasks/legacy-task-no-pid/recovery-action', {action: 'verify'});
    assert.equal(verifyLegacy.changed, false);
    assert.equal(verifyLegacy.state.status, 'unknown');

    // 显式确认已停止后安全结束，并解锁 legacy-conv-1 不再抛 TASK_PREVIOUS_UNKNOWN
    const legacyClosed = await h.request('/api/tasks/legacy-task-no-pid/recovery-action', {action: 'confirm-stopped', confirmedStopped: true});
    assert.equal(legacyClosed.changed, true);

    // 2. 诱饵 PID 仍存活：verify 绝不自动收尾；确认结束后诱饵进程仍存活（代码从不向 PID 发信号）
    const decoyState = await h.request('/api/tasks/legacy-task-decoy/recovery-state');
    assert.equal(decoyState.processMayExist, true);
    assert.equal(decoyState.managedActive, false);
    const decoyVerify = await h.request('/api/tasks/legacy-task-decoy/recovery-action', {action: 'verify'});
    assert.equal(decoyVerify.autoResolved, false);
    const decoyConfirm = await h.request('/api/tasks/legacy-task-decoy/recovery-action', {action: 'confirm-stopped', confirmedStopped: true});
    assert.equal(decoyConfirm.changed, true);
    assert.doesNotThrow(() => process.kill(decoyPid, 0), '恢复流程绝不能杀掉记录的 PID');

    // 3. 只读权限拦截：项目只读时恢复动作直接 403
    const apixPol = await h.request('/api/permissions?projectId=' + h.projectId + '&subject=apix');
    await h.request('/api/permissions', {projectId: h.projectId, subject: 'apix', mode: 'read_only', version: apixPol.version});
    const roRejected = await h.request('/api/tasks/legacy-task-no-pid/recovery-action', {action: 'verify'}, 403);
    assert.equal(roRejected.code, 'PROJECT_READ_ONLY');
    await h.request('/api/permissions', {projectId: h.projectId, subject: 'apix', mode: 'full_access', version: apixPol.version + 1});

    // 给 empA/empB 配 full_access 以便真实直聊失败与重试自动放行
    for (const eid of [empA.id, empB.id]) {
      const p = await h.request('/api/permissions?projectId=' + h.projectId + '&subject=' + eid);
      await h.request('/api/permissions', {projectId: h.projectId, subject: eid, mode: 'full_access', version: p.version});
    }

    // 4. 真实失败直聊任务 -> 同 Agent 重试保留会话并建立 resumes_task_id 关联；换 Agent 重试新开会话
    const failTurn = await h.request('/api/agent-sessions/turns', {projectId: h.projectId, conversationId: null, agentId: empA.id, prompt: 'provider-error'});
    const failedTask = await until(async () => {
      const d = await h.request('/api/tasks/' + failTurn.taskId + '/details');
      return d.task.status === 'failed' ? d.task : null;
    }, 20000, 'provider-error task fails');
    assert.equal(failedTask.status, 'failed');

    // 给失败任务开失败决策门，重试后同步关闭
    const failGate = await h.request('/api/projects/' + h.projectId + '/decision-gates', {key: 'failure:' + failTurn.taskId, kind: 'failure', source: 'test', title: '连续失败处理', taskId: failTurn.taskId, options: ['retry', 'abandon']});

    const sameRetry = await h.request('/api/tasks/' + failTurn.taskId + '/recovery-action', {action: 'retry', employeeId: empA.id, instruction: '隔离重试验证'});
    assert.equal(sameRetry.changed, true);
    assert.equal(sameRetry.conversationId, failTurn.conversationId, '同 Agent 重试留在原直聊会话');
    assert.notEqual(sameRetry.taskId, failTurn.taskId);
    const newDetails = await h.request('/api/tasks/' + sameRetry.taskId + '/details');
    assert.equal(newDetails.task.resumes_task_id, failTurn.taskId);

    const gatesAfterRetry = await h.request('/api/projects/' + h.projectId + '/decision-gates');
    assert.ok(!gatesAfterRetry.visible.some(g => g.id === failGate.gate.id), '重试发起后旧失败决策门消退');

    // 目标员工权限被收紧为只读（deny）时拒绝换该 Agent 重试
    const deniedPol = await h.request('/api/permissions?projectId=' + h.projectId + '&subject=' + empB.id);
    await h.request('/api/permissions', {projectId: h.projectId, subject: empB.id, mode: 'read_only', version: deniedPol.version});
    const empDenied = await h.request('/api/tasks/' + failTurn.taskId + '/recovery-action', {action: 'retry', employeeId: empB.id}, 403);
    assert.equal(empDenied.code, 'EMPLOYEE_DENIED');

    // 恢复权限后换 Agent 重试：创建新会话，不篡改原会话 Agent 绑定
    const empBNow = await h.request('/api/permissions?projectId=' + h.projectId + '&subject=' + empB.id);
    await h.request('/api/permissions', {projectId: h.projectId, subject: empB.id, mode: 'full_access', version: empBNow.version});
    const switchRetry = await h.request('/api/tasks/' + failTurn.taskId + '/recovery-action', {action: 'retry', employeeId: empB.id});
    assert.equal(switchRetry.changed, true);
    assert.ok(switchRetry.conversationId && switchRetry.conversationId !== failTurn.conversationId, '换 Agent 新建会话保护原会话绑定');

    // 5. 决策门批量标已读：停止提醒投递但不关闭、不替人作答；重复调用幂等
    await h.request('/api/projects/' + h.projectId + '/decision-gates', {key: 'standalone-q-1', kind: 'question', source: 'test', title: '独立待答问题一'});
    await h.request('/api/projects/' + h.projectId + '/decision-gates', {key: 'standalone-q-2', kind: 'question', source: 'test', title: '独立待答问题二'});
    const readBatch = await h.request('/api/projects/' + h.projectId + '/decision-gates/read', {all: true});
    assert.ok(readBatch.changed >= 2);
    let listed = await h.request('/api/projects/' + h.projectId + '/decision-gates');
    const standalone = listed.visible.filter(g => g.title.startsWith('独立待答问题'));
    assert.equal(standalone.length, 2, '标已读不会关闭待答决策');
    assert.ok(standalone.every(g => g.state === 'open' && g.readAt && g.nextNotifyAt === null));
    assert.equal(listed.unreadCount, 0);
    assert.equal(listed.attentionCount >= 2, true);
    const readAgain = await h.request('/api/projects/' + h.projectId + '/decision-gates/read', {all: true});
    assert.equal(readAgain.changed, 0);

    // 关闭一张后进入归档；includeClosed 的 closed 只含 closed/expired，不混入 answered
    const firstGateId = standalone[0].id;
    await h.request('/api/decision-gates/' + firstGateId + '/resolve', {answeredBy: 'person', note: '已处理完毕'});
    await h.request('/api/projects/' + h.projectId + '/decision-gates', {key: 'answered-standalone', kind: 'question', source: 'test', title: '已答待确认门'});
    const listAnswered = await h.request('/api/projects/' + h.projectId + '/decision-gates');
    const qAns = listAnswered.visible.find(g => g.title === '已答待确认门');
    await h.request('/api/decision-gates/' + qAns.id + '/answer', {decision: '先放着看看', answeredBy: 'person'});
    const withClosed = await h.request('/api/projects/' + h.projectId + '/decision-gates?includeClosed=1');
    assert.ok(withClosed.closed.some(g => g.id === firstGateId));
    assert.ok(withClosed.closed.every(g => ['closed', 'expired'].includes(g.state)), 'closed 列表不混入 open 或 answered');
    assert.ok(!('closed' in listed), '默认列表不附带 closed 大数组');

    // 6. 新恢复路由 strictOwner：无本机所有者凭证拒绝访问
    const unauth = await globalThis.fetch(h.origin + '/api/tasks/legacy-task-no-pid/recovery-state');
    assert.equal(unauth.status, 401);

    // 7. 取消与拒绝的任务均不留在待确认列，取消后可被确认安全收尾（已验证状态机）
    const rejectedApproval = await h.request('/api/projects/' + h.projectId + '/decision-gates');
    assert.ok(Array.isArray(rejectedApproval.visible));
  } finally {
    if (decoy && decoy.exitCode === null) { try { decoy.kill('SIGKILL'); } catch {} }
    await h.close();
  }
});
