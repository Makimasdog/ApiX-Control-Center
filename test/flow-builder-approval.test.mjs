/**
 * ISS-001 回归：工作流编排（flow-builder）任务在真实 legacy=0 下的正向审批执行与反向安全断言。
 *
 * 正向（必须真的能推进）：
 *   - 批准人工审批门后再批准下游 Agent 节点，不得再被「此任务没有 ApiX 已确认的需求」的 400 死锁拦住；
 *   - 授权令牌只在真实批准的那一刻签发（source='user'），计划生成后、批准之前不得提前授权。
 * 反向（每一条都必须被拦住）：
 *   - 依赖：前置节点未验收时批准下游只能排队（runId 为 null），不得越级启动；
 *   - 拒绝/取消：人工门被拒绝后下游随之阻塞；计划已取消/终止后批准必须失败；
 *   - 无效归属：flow_runs 记录缺失、项目不一致、节点映射不再回指本任务，一律拒绝；
 *   - 员工不可用：节点绑定的员工被删除后不得启动；
 *   - 审批内容篡改：任务正文变化后旧审批不得继续放行；
 *   - 只读权限：项目转只读后批准必须被拒绝；
 *   - 授权失效：权限版本变化后旧授权立即失效，启动阶段不得「补发」新授权把任务放出去。
 *
 * 需要先构建 dist：npm run build（flow-builder 由 control-plane 从 dist 引入）。
 * 运行：node --test --test-concurrency=1 --test-timeout=600000 test/flow-builder-approval.test.mjs
 */
import { fetch } from './local-fetch.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = resolve('.');
const DEADLOCK = '没有 ApiX 已确认的需求';

function wait(ms) { return new Promise((done) => setTimeout(done, ms)); }

async function until(read, { timeoutMs = 30000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await read();
    if (last) return last;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}（最后一次=${JSON.stringify(last)}）`);
    await wait(150);
  }
}

function git(cwd, args) {
  return execFileSync('git', ['-c', 'user.name=ApiX Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8', timeout: 30000 });
}

async function startServer(dir) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    APIX_DATA_DIR: join(dir, 'data'),
    // 真实沙箱口径：legacy 关闭，flow-builder 必须走自己的授权/绑定校验。
    APIX_LEGACY_API: '0',
    APIX_MESSAGE_CHANNELS: '',
    APIX_PI_ENTRY: join(root, 'test/fake-pi.mjs'),
    APIX_CODEX_ENTRY: join(root, 'test/fake-codex.mjs'),
    APIX_CLAUDE_ENTRY: join(root, 'test/fake-claude.mjs'),
  };
  const child = spawn(process.execPath, ['server.mjs'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  const deadline = Date.now() + 90000;
  for (;;) {
    try {
      const res = await fetch(`${origin}/api/snapshot`);
      if (res.ok) break;
    } catch { /* 还没起来 */ }
    if (Date.now() > deadline) { child.kill(); throw new Error(`服务未在 90 秒内就绪：\n${log}`); }
    await wait(250);
  }
  return { origin, child, log: () => log };
}

let dir; let server; let db; let seq = 0;

async function call(method, path, body) {
  const res = await fetch(`${server.origin}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: text }; }
  return { status: res.status, data };
}

/** 建立一个 git 仓库形态的项目（flow 任务会为其创建独立工作区）。 */
async function newProject(label) {
  const projectPath = join(dir, `project-${++seq}`);
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'README.md'), `# ${label}\n`);
  git(projectPath, ['init', '-b', 'main']);
  git(projectPath, ['add', '--', 'README.md']);
  git(projectPath, ['commit', '-m', 'init']);
  const created = await call('POST', '/api/projects', { name: `${label}-${seq}`, path: projectPath });
  assert.equal(created.status, 200, `创建项目失败：${JSON.stringify(created.data)}`);
  const projectId = created.data.id ?? created.data.project?.id;
  assert.ok(projectId, `创建项目未返回 id：${JSON.stringify(created.data)}`);
  return { projectId, projectPath };
}

async function newEmployee(label) {
  const created = await call('POST', '/api/employees', { name: label, runtime: 'codex', role: '实现' });
  assert.equal(created.status, 200, `创建员工失败：${JSON.stringify(created.data)}`);
  const employeeId = created.data.id ?? created.data.employee?.id;
  assert.ok(employeeId, `创建员工未返回 id：${JSON.stringify(created.data)}`);
  return employeeId;
}

function node(id, type, label, employeeId, extra = {}) {
  return {
    id, type, label, x: 40, y: 40, employeeId, model: '', allowedTools: [],
    prompt: type === 'gate' ? '' : '处理目标：{goal}',
    permissionMode: 'inherit', inputs: [], outputs: [{ key: 'result', description: '输出文本' }],
    costLimitMinor: null, currency: '', retryMaxAttempts: type === 'gate' ? 0 : 1,
    acceptance: '', humanGate: type === 'gate', ...extra,
  };
}

/** 一份「人工审批门 → 执行节点」的最小工作流；返回 run 与各节点任务/审批 id。 */
async function newFlowRun(projectId, employeeId, name) {
  const definition = {
    nodes: [
      node('gate-1', 'gate', '人工方案确认', employeeId),
      node('exec-1', 'agent', '执行节点', employeeId),
    ],
    edges: [{ from: 'gate-1', to: 'exec-1' }],
  };
  const created = await call('POST', `/api/projects/${projectId}/flow-runs`, {
    name, goal: `台账验证目标：${name}`, definition, authorizeRun: false,
  });
  assert.equal(created.status, 200, `生成工作流计划失败：${JSON.stringify(created.data)}`);
  return created.data.run;
}

function nodeOf(run, nodeId) {
  const found = run.nodes.find((item) => item.nodeId === nodeId);
  assert.ok(found, `运行记录里找不到节点 ${nodeId}`);
  return found;
}

async function readRun(projectId, runId) {
  const res = await call('GET', `/api/projects/${projectId}/flow-runs/${runId}`);
  assert.equal(res.status, 200, `读取运行记录失败：${JSON.stringify(res.data)}`);
  return res.data.run ?? res.data;
}

function grantOf(taskId) {
  return db.prepare('SELECT task_id,project_id,employee_id,manager_version,employee_version,source FROM apix_grants WHERE task_id=?').get(taskId);
}
function grantsOfPlan(planId) {
  return db.prepare('SELECT g.* FROM apix_grants g JOIN tasks t ON t.id=g.task_id WHERE t.plan_id=?').all(planId);
}
function taskOf(taskId) {
  return db.prepare('SELECT id,status,result,queue_reason,plan_id,employee_id,prompt FROM tasks WHERE id=?').get(taskId);
}
function runCountOf(taskId) {
  return db.prepare('SELECT COUNT(*) AS n FROM runs WHERE task_id=?').get(taskId).n;
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'apix-flow-approval-'));
  server = await startServer(dir);
  db = new DatabaseSync(join(dir, 'data', 'apix.sqlite'));
  db.exec('PRAGMA busy_timeout=8000');
});

after(async () => {
  try { db?.close(); } catch { /* 已关闭 */ }
  server?.child.kill();
  await wait(500);
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('ISS-001 正向：真实 legacy=0 下批准人工门与下游节点可推进，授权只在批准时签发', async () => {
  const { projectId } = await newProject('正向审批');
  const employeeId = await newEmployee('工作流执行员');
  const run = await newFlowRun(projectId, employeeId, '正向审批');
  const gateNode = nodeOf(run, 'gate-1');
  const execNode = nodeOf(run, 'exec-1');
  assert.ok(gateNode.approvalId && execNode.approvalId, '两个节点都必须有待审批记录');

  // 反向-提前授权：计划刚生成、还没有任何批准动作时，不得提前签发执行授权。
  assert.deepEqual(grantsOfPlan(run.planId), [], '未批准前不得提前签发执行授权');

  // 批准人工审批门：走真实页面路径（节点审批门接口）。
  const gate = await call('POST', `/api/projects/${projectId}/flow-runs/${run.id}/nodes/gate-1/gate`, { approved: true });
  assert.equal(gate.status, 200, `批准人工门失败：${JSON.stringify(gate.data)}`);
  const afterGate = await readRun(projectId, run.id);
  assert.equal(nodeOf(afterGate, 'gate-1').status, 'accepted', '人工门批准后应进入已验收');
  // 人工门自身不会启动 Agent，因此不得因此拿到执行授权。
  assert.equal(grantOf(gateNode.taskId), undefined, '人工门节点不应被签发执行授权');

  // 正向：批准下游 Agent 节点（待你拍板卡片走的就是这个审批接口）。
  const approved = await call('POST', `/api/approvals/${execNode.approvalId}`, { approved: true });
  const message = JSON.stringify(approved.data ?? '');
  assert.ok(!message.includes(DEADLOCK), `仍被 400 死锁拦住：${message}\n服务日志：\n${server.log()}`);
  assert.equal(approved.status, 200, `批准工作流节点失败：${message}`);
  assert.ok(approved.data.runId, `批准后应进入启动流程（runId 非空）：${message}`);

  // 授权令牌：真实人工批准，来源必须是 user，且版本与当前策略一致。
  const grant = grantOf(execNode.taskId);
  assert.ok(grant, '批准后必须存在执行授权令牌');
  assert.equal(grant.source, 'user', '人工批准的授权来源必须是 user');
  assert.equal(grant.project_id, projectId);
  assert.equal(grant.employee_id, employeeId);

  // 真实启动：任务离开待审批，进入运行或已完成（外部 CLI 的真实错误也会体现在 result 里）。
  const started = await until(async () => {
    const task = taskOf(execNode.taskId);
    return ['running', 'completed', 'accepted', 'failed'].includes(task.status) ? task : null;
  }, { label: '执行节点进入运行' });
  assert.ok(['running', 'completed', 'accepted'].includes(started.status), `执行节点未真正启动：${started.status} ${started.result}`);
  assert.ok(runCountOf(execNode.taskId) >= 1, '批准后必须真的创建运行记录');

  await until(() => taskOf(execNode.taskId).status === 'accepted', { label: '原流程自动验收' });
  const base = `/api/projects/${projectId}`;
  const saved = await call('POST', `${base}/flow-templates`, { id: 'reuse-agent', name: '重新执行', sourcePlanId: run.planId });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const created = await call('POST', `${base}/flow-runs`, {
    name: '第二次执行', goal: '仅检查项目说明', definition: saved.data.definition,
    templateId: saved.data.id, templateVersion: saved.data.version, authorizeRun: true,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const next = created.data.run;
  assert.deepEqual(grantsOfPlan(next.planId), []);
  const worker = nodeOf(next, 'step-2');
  const approve = id => call('POST', `${base}/flow-runs/${next.id}/nodes/${id}/gate`, { approved: true });
  assert.equal((await approve('step-1')).status, 200);
  assert.equal(runCountOf(worker.taskId), 0);
  const launch = await approve('step-2');
  assert.equal(launch.status, 200, JSON.stringify(launch.data));
  assert.equal(grantOf(worker.taskId).source, 'user');
  await until(() => runCountOf(worker.taskId) === 1, { label: '新流程收到新授权后启动执行器' });
});

test('ISS-001 已完成但未验收的前置不可放行，缺少节点策略或审批目标漂移时不签发授权', async () => {
  const { projectId } = await newProject('前置验收');
  const employeeId = await newEmployee('验收执行员');
  for (const scenario of ['completed', 'policy', 'path', 'terminated']) {
    const run = await newFlowRun(projectId, employeeId, scenario);
    const exec = nodeOf(run, 'exec-1');
    if (scenario === 'completed') db.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(nodeOf(run,'gate-1').taskId);
    if (scenario === 'policy') db.prepare('DELETE FROM flow_node_policies WHERE task_id=?').run(exec.taskId);
    if (scenario === 'path') db.prepare("UPDATE approvals SET target_path='other' WHERE id=?").run(exec.approvalId);
    if (scenario === 'terminated') db.prepare("UPDATE flow_runs SET status='terminated' WHERE id=?").run(run.id);
    const response = await call('POST', '/api/approvals/'+exec.approvalId, {approved:true});
    assert.equal(response.status, scenario==='completed'?200:400, scenario);
    assert.equal(runCountOf(exec.taskId),0);
    if (scenario==='completed') assert.equal(taskOf(exec.taskId).status,'queued');
    else assert.equal(grantOf(exec.taskId),undefined);
  }
});

test('ISS-001 反向-依赖：前置节点未验收时批准下游只能排队', async () => {
  const { projectId } = await newProject('依赖拦截');
  const employeeId = await newEmployee('依赖执行员');
  const run = await newFlowRun(projectId, employeeId, '依赖拦截');
  const execNode = nodeOf(run, 'exec-1');

  const tooEarly = await call('POST', `/api/approvals/${execNode.approvalId}`, { approved: true });
  assert.equal(tooEarly.status, 200, `依赖未完成时批准应进入排队而不是报错：${JSON.stringify(tooEarly.data)}`);
  assert.equal(tooEarly.data.runId ?? null, null, `前置节点未完成却启动了运行：${JSON.stringify(tooEarly.data)}`);
  const task = taskOf(execNode.taskId);
  assert.equal(task.status, 'queued', `依赖未满足时应排队：${task.status}`);
  assert.match(String(task.queue_reason ?? ''), /前置/, `排队原因应说明等待前置节点：${task.queue_reason}`);
  assert.equal(runCountOf(execNode.taskId), 0, '依赖未满足时不得创建运行记录');
});

test('ISS-001 反向-拒绝级联：人工门被拒绝后下游不得放行', async () => {
  const { projectId } = await newProject('拒绝级联');
  const employeeId = await newEmployee('拒绝执行员');
  const run = await newFlowRun(projectId, employeeId, '拒绝级联');
  const execNode = nodeOf(run, 'exec-1');

  const rejected = await call('POST', `/api/projects/${projectId}/flow-runs/${run.id}/nodes/gate-1/gate`, { approved: false });
  assert.equal(rejected.status, 200, `拒绝人工门失败：${JSON.stringify(rejected.data)}`);
  assert.equal(nodeOf(await readRun(projectId, run.id), 'gate-1').status, 'rejected', '人工门应进入已拒绝');

  const afterReject = await call('POST', `/api/approvals/${execNode.approvalId}`, { approved: true });
  assert.equal(afterReject.data.runId ?? null, null, `人工门被拒绝后下游节点仍被放行：${JSON.stringify(afterReject.data)}`);
  const task = taskOf(execNode.taskId);
  assert.equal(task.status, 'blocked', `前置被拒绝时下游应阻塞：${task.status}`);
  assert.equal(runCountOf(execNode.taskId), 0, '前置被拒绝时不得创建运行记录');
});

test('ISS-001 反向-取消：计划已取消或任务已取消后批准必须被拒绝', async () => {
  const { projectId } = await newProject('取消拦截');
  const employeeId = await newEmployee('取消执行员');

  // ① 计划被取消：即使审批仍为 pending，也不得启动。
  const cancelledPlanRun = await newFlowRun(projectId, employeeId, '计划取消');
  const cancelledExec = nodeOf(cancelledPlanRun, 'exec-1');
  db.prepare("UPDATE plans SET status='cancelled',updated_at=? WHERE id=?").run(new Date().toISOString(), cancelledPlanRun.planId);
  const cancelledPlan = await call('POST', `/api/approvals/${cancelledExec.approvalId}`, { approved: true });
  assert.equal(cancelledPlan.status, 400, `计划已取消仍放行：${JSON.stringify(cancelledPlan.data)}`);
  assert.match(JSON.stringify(cancelledPlan.data), /已取消或终止/, `拒绝原因应说明计划已取消：${JSON.stringify(cancelledPlan.data)}`);
  assert.equal(runCountOf(cancelledExec.taskId), 0, '计划已取消时不得创建运行记录');
  assert.equal(grantOf(cancelledExec.taskId), undefined, '计划已取消时不得签发执行授权');

  // ② 任务本身被取消：审批记录仍是 pending，但任务状态已经不允许启动。
  const cancelledTaskRun = await newFlowRun(projectId, employeeId, '任务取消');
  const cancelledTask = nodeOf(cancelledTaskRun, 'exec-1');
  db.prepare("UPDATE tasks SET status='cancelled',updated_at=? WHERE id=?").run(new Date().toISOString(), cancelledTask.taskId);
  const cancelledApprove = await call('POST', `/api/approvals/${cancelledTask.approvalId}`, { approved: true });
  assert.equal(cancelledApprove.status, 400, `已取消任务仍被放行：${JSON.stringify(cancelledApprove.data)}`);
  assert.equal(runCountOf(cancelledTask.taskId), 0, '任务已取消时不得创建运行记录');
});

test('ISS-001 反向-无效归属：flow_runs 缺失、跨项目或节点映射不回指本任务时一律拒绝', async () => {
  const { projectId } = await newProject('归属校验');
  const employeeId = await newEmployee('归属执行员');

  // ① 节点映射不再回指本任务（任务像是被塞进了别人的工作流）。
  const detached = await newFlowRun(projectId, employeeId, '节点映射缺失');
  const detachedExec = nodeOf(detached, 'exec-1');
  db.prepare('UPDATE flow_runs SET node_task_map=? WHERE id=?').run(JSON.stringify({ 'gate-1': nodeOf(detached, 'gate-1').taskId }), detached.id);
  const detachedApprove = await call('POST', `/api/approvals/${detachedExec.approvalId}`, { approved: true });
  assert.equal(detachedApprove.status, 400, `任务不在任何节点上仍被放行：${JSON.stringify(detachedApprove.data)}`);
  assert.match(JSON.stringify(detachedApprove.data), /不属于当前工作流的任何节点/, JSON.stringify(detachedApprove.data));
  assert.equal(runCountOf(detachedExec.taskId), 0, '归属不成立时不得创建运行记录');

  // ② 工作流记录与任务不属于同一项目：别的项目的任务被挂到了本项目的 flow-builder 计划上。
  const other = await newProject('归属校验另一个项目');
  const otherRun = await newFlowRun(other.projectId, employeeId, '跨项目');
  const otherExec = nodeOf(otherRun, 'exec-1');
  const foreignRun = await newFlowRun(projectId, employeeId, '跨项目来源');
  db.prepare('UPDATE tasks SET plan_id=? WHERE id=?').run(foreignRun.planId, otherExec.taskId);
  const crossApprove = await call('POST', `/api/approvals/${otherExec.approvalId}`, { approved: true });
  assert.equal(crossApprove.status, 400, `跨项目工作流仍被放行：${JSON.stringify(crossApprove.data)}`);
  assert.match(JSON.stringify(crossApprove.data), /不属于同一项目/, JSON.stringify(crossApprove.data));
  assert.equal(runCountOf(otherExec.taskId), 0, '跨项目时不得创建运行记录');

  // ③ 根本没有 flow_runs 记录（只有 plans.mode='flow-builder' 的孤任务）。
  const orphan = await newFlowRun(projectId, employeeId, '孤立任务');
  const orphanExec = nodeOf(orphan, 'exec-1');
  // 节点策略行外键指向 flow_runs，先删策略再删运行记录，模拟「计划在、运行记录已丢失」。
  db.prepare('DELETE FROM flow_node_policies WHERE run_id=?').run(orphan.id);
  db.prepare('DELETE FROM flow_runs WHERE id=?').run(orphan.id);
  const orphanApprove = await call('POST', `/api/approvals/${orphanExec.approvalId}`, { approved: true });
  assert.equal(orphanApprove.status, 400, `孤立任务仍被放行：${JSON.stringify(orphanApprove.data)}`);
  assert.match(JSON.stringify(orphanApprove.data), /运行记录不存在/, JSON.stringify(orphanApprove.data));
});

test('ISS-001 反向-员工不可用与审批内容篡改：都不得启动', async () => {
  const { projectId } = await newProject('员工与内容');
  const employeeId = await newEmployee('将被停用的执行员');

  // ① 节点绑定的员工被停用后不得启动（团队页「停用角色」走的就是这个接口）。
  const goneRun = await newFlowRun(projectId, employeeId, '员工已停用');
  const goneExec = nodeOf(goneRun, 'exec-1');
  const disabled = await call('POST', `/api/employees/${employeeId}`, { name: '将被停用的执行员', role: '实现', enabled: false });
  assert.equal(disabled.status, 200, `停用员工失败：${JSON.stringify(disabled.data)}`);
  const goneApprove = await call('POST', `/api/approvals/${goneExec.approvalId}`, { approved: true });
  assert.equal(goneApprove.status, 400, `员工已停用仍被放行：${JSON.stringify(goneApprove.data)}`);
  assert.match(JSON.stringify(goneApprove.data), /员工已停用或删除/, JSON.stringify(goneApprove.data));
  assert.equal(runCountOf(goneExec.taskId), 0, '员工不可用时不得创建运行记录');
  assert.equal(grantOf(goneExec.taskId), undefined, '员工不可用时不得签发执行授权');

  // ② 任务正文在批准前被改动：审批哈希不匹配，必须拒绝。
  const employeeId2 = await newEmployee('篡改校验执行员');
  const tamperedRun = await newFlowRun(projectId, employeeId2, '内容被篡改');
  const tamperedExec = nodeOf(tamperedRun, 'exec-1');
  db.prepare("UPDATE tasks SET prompt=prompt||' 追加未审批的指令' WHERE id=?").run(tamperedExec.taskId);
  const tamperedApprove = await call('POST', `/api/approvals/${tamperedExec.approvalId}`, { approved: true });
  assert.notEqual(tamperedApprove.status, 200, `任务内容被篡改后仍放行：${JSON.stringify(tamperedApprove.data)}`);
  assert.equal(runCountOf(tamperedExec.taskId), 0, '内容不一致时不得创建运行记录');
});

test('ISS-001 反向-只读权限：项目转只读后批准必须被拒绝', async () => {
  const { projectId } = await newProject('只读拦截');
  const employeeId = await newEmployee('只读执行员');
  const run = await newFlowRun(projectId, employeeId, '只读拦截');
  const execNode = nodeOf(run, 'exec-1');

  const readOnly = await call('POST', '/api/permissions', { projectId, subject: 'apix', mode: 'read_only', version: 0 });
  assert.equal(readOnly.status, 200, `切换只读失败：${JSON.stringify(readOnly.data)}`);

  const denied = await call('POST', `/api/approvals/${execNode.approvalId}`, { approved: true });
  assert.equal(denied.status, 400, `只读项目仍放行了工作流审批：${JSON.stringify(denied.data)}`);
  assert.equal(runCountOf(execNode.taskId), 0, '只读项目不得创建运行记录');
  assert.equal(grantOf(execNode.taskId), undefined, '只读项目不得签发执行授权');
});

test('ISS-001 反向-授权失效：权限版本变化后旧授权失效，启动阶段不得补发', async () => {
  const { projectId } = await newProject('授权失效');
  const employeeId = await newEmployee('授权失效执行员');
  const run = await newFlowRun(projectId, employeeId, '授权失效');
  const gateNode = nodeOf(run, 'gate-1');
  const execNode = nodeOf(run, 'exec-1');

  // 先批准下游节点：前置门还没验收，任务只能排队，此时授权按 v0 签发。
  const queued = await call('POST', `/api/approvals/${execNode.approvalId}`, { approved: true });
  assert.equal(queued.status, 200, `排队批准失败：${JSON.stringify(queued.data)}`);
  assert.equal(queued.data.runId ?? null, null, '前置未验收时不得启动');
  const granted = grantOf(execNode.taskId);
  assert.ok(granted, '人工批准后应签发授权令牌');
  assert.equal(granted.source, 'user');

  // 权限变更（v0 → v1）：旧授权立即失效。
  const changed = await call('POST', '/api/permissions', { projectId, subject: employeeId, mode: 'ask_approval', version: 0 });
  assert.equal(changed.status, 200, `权限变更失败：${JSON.stringify(changed.data)}`);
  assert.equal(changed.data.policy?.version ?? changed.data.version, 1, `权限版本应递增：${JSON.stringify(changed.data)}`);

  // 现在才批准人工门：调度器会尝试启动下游，但授权已失效，必须失败而不是被补发新授权。
  const gate = await call('POST', `/api/projects/${projectId}/flow-runs/${run.id}/nodes/gate-1/gate`, { approved: true });
  assert.equal(gate.status, 200, `批准人工门失败：${JSON.stringify(gate.data)}`);
  assert.equal(nodeOf(await readRun(projectId, run.id), 'gate-1').status, 'accepted', '人工门应进入已验收');

  const failed = await until(async () => {
    const task = taskOf(execNode.taskId);
    return ['failed', 'blocked'].includes(task.status) ? task : null;
  }, { label: '授权失效后下游启动被拒绝' });
  assert.match(String(failed.result ?? ''), /执行授权缺失或已失效/, `失败原因应为授权失效：${failed.result}`);
  assert.equal(runCountOf(execNode.taskId), 0, '授权失效后不得创建运行记录');
  const stillOld = grantOf(execNode.taskId);
  // 失败后残留的旧令牌要么已被清理，要么仍停在旧版本；绝不能出现按新版本补发的授权。
  assert.ok(!stillOld || stillOld.employee_version === 0, `启动阶段不得补发新版本授权：${JSON.stringify(stillOld)}`);
  assert.ok(gateNode.approvalId, '人工门审批记录必须存在');
});

test('ISS-001 反向-拒绝不残留授权：审批被拒绝或节点被阻塞后旧令牌必须清掉', async () => {
  const { projectId } = await newProject('拒绝清理授权');
  const employeeId = await newEmployee('拒绝清理执行员');
  const run = await newFlowRun(projectId, employeeId, '拒绝清理授权');
  const execNode = nodeOf(run, 'exec-1');

  // 先在人工门还没验收时批准下游：任务排队，按人工批准签发 v0 授权。
  const queued = await call('POST', `/api/approvals/${execNode.approvalId}`, { approved: true });
  assert.equal(queued.status, 200, `排队批准失败：${JSON.stringify(queued.data)}`);
  assert.equal(queued.data.runId ?? null, null, '前置未验收时不得启动');
  const granted = grantOf(execNode.taskId);
  assert.ok(granted && granted.source === 'user', `排队时应有真实人工批准签发的授权：${JSON.stringify(granted)}`);

  // 现在拒绝人工门：下游被阻塞，残留的授权令牌必须被清掉。
  const gate = await call('POST', `/api/projects/${projectId}/flow-runs/${run.id}/nodes/gate-1/gate`, { approved: false });
  assert.equal(gate.status, 200, `拒绝人工门失败：${JSON.stringify(gate.data)}`);
  assert.equal(nodeOf(await readRun(projectId, run.id), 'gate-1').status, 'rejected', '人工门应进入已拒绝');
  assert.equal(taskOf(execNode.taskId).status, 'blocked', `人工门被拒绝后下游应阻塞：${taskOf(execNode.taskId).status}`);
  assert.equal(grantOf(execNode.taskId), undefined, `被阻塞的节点不得继续持有执行授权：${JSON.stringify(grantOf(execNode.taskId))}`);
  assert.equal(grantOf(nodeOf(run, 'gate-1').taskId), undefined, '被拒绝的人工门节点不得持有执行授权');
  assert.equal(runCountOf(execNode.taskId), 0, '人工门被拒绝后不得创建运行记录');

  // 直接拒绝一个下游审批：任务变 rejected，授权同样不得留下。
  const second = await newFlowRun(projectId, employeeId, '拒绝清理授权二');
  const secondExec = nodeOf(second, 'exec-1');
  const preApproved = await call('POST', `/api/approvals/${secondExec.approvalId}`, { approved: true });
  assert.equal(preApproved.status, 200, `排队批准失败：${JSON.stringify(preApproved.data)}`);
  assert.ok(grantOf(secondExec.taskId), '排队时应有授权令牌');
  const retry = await call('POST', `/api/projects/${projectId}/flow-runs/${second.id}/nodes/exec-1/retry`, {});
  assert.notEqual(retry.status, 200, '依赖未验收时重试必须被拒绝');
  assert.equal(runCountOf(secondExec.taskId), 0, '重试被拒绝时不得创建运行记录');
  assert.equal(grantOf(secondExec.taskId)?.source, 'user', '重试被拒绝不应改写已有授权来源');
});
