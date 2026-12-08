import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';

async function until(read) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('approval fixture deadline');
}

/**
 * 决策门回答回灌：approval 类的回答必须真的解开任务的待审审批，
 * 而不只是把门标记成已回答。
 */
test('审批类决策门的回答会解开待审审批并让任务继续', {timeout:90000}, async () => {
  const h = await startDeliveryFixture({legacy:true, name:'决策门审批验收项目', startupMs:30000, requestMs:30000});
  try {
    const worker = join(h.dir, 'decision-gate-worker.mjs');
    await writeFile(worker, 'process.stdout.write("worker done")');
    await h.request('/api/adapters', {id:'dg-runtime', name:'dg-runtime', executable:process.execPath, args:[worker], format:'plain'});
    const employee = await h.request('/api/employees', {name:'dg worker', runtime:'dg-runtime', role:'implement'});
    // 默认全自动：不显式选逐次确认时任务直接排队，不该出现审批门
    const autoCreated = await h.request('/api/tasks', {projectId:h.projectId, employeeId:employee.id, prompt:'默认全自动直接排队'});
    const autoTask = await h.request(`/api/tasks/${autoCreated.taskId}/details`);
    assert(['queued','running','completed','accepted'].includes(autoTask.task.status), `自动放行任务应直接执行，实际 ${autoTask.task.status}`);
    const autoGates = await h.request(`/api/projects/${h.projectId}/decision-gates`);
    assert(!autoGates.visible.some(item => item.taskId === autoCreated.taskId), '自动放行的任务不应开审批门');

    // 显式选逐次确认后才走人工审批
    await h.request('/api/permissions', {projectId:h.projectId, subject:'apix', mode:'ask_approval', version:1});
    const created = await h.request('/api/tasks', {projectId:h.projectId, employeeId:employee.id, prompt:'验证决策门回答能解开审批'});
    const task = {id: created.taskId};
    const initial = await h.request(`/api/tasks/${task.id}/details`);
    assert.equal(initial.task.status, 'awaiting_approval');

    // 逐次确认下建任务应自动开一张审批门
    const listed = await h.request(`/api/projects/${h.projectId}/decision-gates`);
    const gate = listed.visible.find(item => item.kind === 'approval' && item.taskId === task.id);
    assert.ok(gate, '待审批任务应自动出现在待办里');
    assert.equal(listed.attentionCount, 1);

    // 同一任务重复开卡被去重
    const duplicate = await h.request(`/api/projects/${h.projectId}/decision-gates`, {
      key:`approval:${task.id}`, kind:'approval', source:'test', title:'重复开卡', taskId:task.id,
    });
    assert.equal(duplicate.created, false);

    const answered = await h.request(`/api/decision-gates/${gate.id}/answer`, {decision:'allow', answeredBy:'person'});
    assert.equal(answered.changed, true);

    const moved = await until(async () => {
      const details = await h.request(`/api/tasks/${task.id}/details`);
      return details.task.status !== 'awaiting_approval' ? details.task : null;
    });
    assert.ok(['queued','running','completed','accepted'].includes(moved.status), `任务应离开待审批，实际 ${moved.status}`);
  } finally {
    await h.close();
  }
});
