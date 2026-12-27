import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { startDeliveryFixture } from './delivery-fixture.mjs';

test('成功计划转模板只保留结构，新计划按当前权限逐步审批', async t => {
  const app = await startDeliveryFixture({ startupMs: 60000 });
  const { request, projectId } = app;
  const db = new DatabaseSync(join(app.dir, 'data', 'apix.sqlite'));
  t.after(async () => {
    db.close();
    await app.close();
  });
  const base = `/api/projects/${projectId}`;
  const templates = `${base}/flow-templates`;
  const runs = `${base}/flow-runs`;
  const employee = await request('/api/employees', { name: '检查员', runtime: 'codex', role: '检查' });
  const employeeId = employee.id ?? employee.employee.id;
  const gate = { id: 'gate', type: 'gate', label: '审批历史参数', employeeId };
  const input = { id: 'from-plan', name: '验收模板', description: '历史参数', definition: {} };
  for (const approved of [false, true]) {
    const { run } = await request(runs, { goal: '历史参数', definition: { nodes: [gate], edges: [] } });
    const save = { ...input, sourcePlanId: run.planId };
    await request(templates, save, 400);
    await request(`${runs}/${run.id}/nodes/gate/gate`, { approved });
    const list = await request(templates);
    assert.equal(list.successfulPlans.some(p => p.id === run.planId), approved);
    const saved = await request(templates, save, approved ? 200 : 400);
    if (!approved) continue;
    assert.doesNotMatch(JSON.stringify(saved), /历史参数/);
    const next = await request(runs, { name: '新流程', goal: '新目标', templateId: saved.id,
      templateVersion: saved.version, definition: saved.definition, authorizeRun: true });
    assert.notEqual(next.run.planId, run.planId);
    assert.notEqual(next.run.nodes[0].approvalId, run.nodes[0].approvalId);
    assert.equal(next.run.nodes[0].status, 'awaiting_approval');
    assert.equal(next.run.name, '新流程');
    assert.deepEqual(next.launched, []);
    await request(`${runs}/${next.run.id}/nodes/step-1/gate`, { approved: true });
    assert.equal((await request(`${runs}/${next.run.id}`)).status, 'completed');
  }

  const agent = { type: 'agent', prompt: '历史参数', employeeId, permissionMode: 'full_access', retryMaxAttempts: 2 };
  const { run } = await request(runs, { goal: '历史参数', definition: {
    nodes: [{ ...agent, id: 'old1', label: '检查' }, { ...agent, id: 'old2', label: '返工' }, gate],
    edges: [{ from: 'old1', to: 'old2' }, { from: 'old2', to: 'gate' }],
  } });
  // 多步骤历史快照落在实际业务表中，不运行外部员工。
  const save = { ...input, sourcePlanId: run.planId };
  for (const status of ['failed', 'needs_revision', 'completed', 'accepted']) {
    db.prepare('UPDATE tasks SET status=? WHERE plan_id=?').run(status, run.planId);
    if (status !== 'accepted') await request(templates, save, 400);
  }
  const other = await request('/api/projects', { name: '其他项目', path: join(app.project, 'src') });
  await request(`/api/projects/${other.id}/flow-templates`, save, 400);
  const saved = await request(templates, save);
  assert.equal(saved.version, 2);
  assert.doesNotMatch(JSON.stringify(saved), /历史参数|old1|old2|full_access/);
  const { nodes, edges } = saved.definition;
  assert.deepEqual(nodes.map(n => n.employeeId), [employeeId, employeeId, employeeId]);
  assert.match(nodes[0].label, /检查/);
  assert.match(nodes[1].label, /返工/);
  assert.equal(nodes[1].retryMaxAttempts, 2);
  assert.equal(nodes[2].type, 'gate');
  assert.deepEqual(edges, [{ from: 'step-1', to: 'step-2' }, { from: 'step-2', to: 'step-3' }]);
  nodes[0].prompt = '编辑后的检查：{goal}';
  const edited = await request(templates, { id: saved.id, name: saved.name, definition: saved.definition });
  const next = await request(runs, { goal: '新目标', templateId: edited.id, templateVersion: edited.version,
    definition: edited.definition, authorizeRun: true });
  assert.deepEqual(next.launched, []);
  assert.equal(next.waitingGates.length, 3);
  const first = next.run.nodes[0];
  assert.match(db.prepare('SELECT prompt FROM tasks WHERE id=?').get(first.taskId).prompt, /编辑后的检查：新目标/);
  await request('/api/permissions', { projectId, subject: 'apix', mode: 'read_only', version: 1 });
  await request(`/api/approvals/${first.approvalId}`, { approved: true }, 400);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM apix_grants WHERE task_id=?').get(first.taskId).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE task_id=?').get(first.taskId).n, 0);
});
