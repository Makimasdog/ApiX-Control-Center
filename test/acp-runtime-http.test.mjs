import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';

async function until(check) {
  for (let i = 0; i < 400; i++) {
    const result = await check();
    if (result) return result;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('ACP HTTP fixture deadline');
}

// 这一层只走既有 HTTP 入口：登记 ACP 代理 -> 选择运行方式 -> 起任务 -> 审批 -> 终态。
// 用 test/fake-acp-agent.mjs 作为真实 stdio 子进程，不以 mock 替代协议。
test('ACP runs through the normal task entry with approval, usage and quiescent exit', {timeout: 120000}, async () => {
  const h = await startDeliveryFixture({legacy: true, startupMs: 30000});
  try {
    const employee = (await h.request('/api/employees', {name: 'ACP 员工', runtime: 'codex', role: '只读核查'})).id;
    await h.request('/api/employees/' + employee + '/acp-provider', {name: '本地 ACP 夹具', command: process.execPath, args: [resolve('test/fake-acp-agent.mjs')], env: {FAKE_ACP_FLAG: '1'}});
    const details = await h.request('/api/employees/' + employee + '/details');
    assert.equal(details.runtimeOptions.find(o => o.backend === 'acp').enabled, true);
    assert.equal(details.acpProvider.name, '本地 ACP 夹具');
    await h.request('/api/employees/' + employee + '/runtime-settings', {expectedVersion: 0, backend: 'acp', acknowledgeExperimental: true});
    await h.request('/api/permissions', {projectId: h.projectId, subject: employee, mode: 'full_access', version: 0});
    // ACP 没有工作区沙箱：在只读项目里必须被明确拒绝，而不是偷偷以宿主权限运行。
    const task = await h.request('/api/tasks', {projectId: h.projectId, employeeId: employee, prompt: '执行加法测试'});
    const {runId} = await h.request('/api/approvals/' + task.approvalId, {approved: true});
    const base = '/api/runs/' + runId;
    const interaction = await until(async () => (await h.request(base + '/interactions')).find(i => i.state === 'pending'));
    assert.equal((await h.request(base + '/runtime')).phase, 'waiting_approval');
    const answer = {requestId: 'acp-answer-1', expectedPermissionVersion: interaction.permissionVersion, answer: {decision: 'approve'}};
    assert.equal((await h.request(base + '/interactions/' + interaction.id + '/answer', answer)).delivery, 'accepted');
    const finished = await until(async () => {
      const d = await h.request('/api/tasks/' + task.taskId + '/details');
      return d.task.status === 'completed' && d;
    });
    assert(finished.task.result.includes('通过'), finished.task.result);
    const info = await h.request(base + '/runtime');
    assert.equal(info.backend, 'acp');
    assert.equal(info.stopEvidence, 'quiescent');
    assert.equal(info.capabilities.steer, false);
    assert.equal(info.capabilities.approvals, true);
    const page = await h.request(base + '/runtime-events?limit=200');
    assert(page.items.some(e => e.kind === 'tool.finished' && e.payload.status === 'completed'));
    assert(page.items.some(e => e.kind === 'usage.updated'));
    assert(page.items.some(e => e.kind === 'runtime.probe'));
    const employeeDetails = await h.request('/api/employees/' + employee + '/details');
    // 与现有 Claude 口径一致：input 含 cache read（11 + 3）。
    const usage = employeeDetails.runs.find(r => r.id === runId);
    assert.equal(usage.input_tokens, 14);
    assert.equal(usage.output_tokens, 7);
  } finally {
    await h.close();
  }
});

test('ACP provider rejects credential env and cannot be selected before it is configured', {timeout: 60000}, async () => {
  const h = await startDeliveryFixture({legacy: true, startupMs: 30000});
  try {
    const employee = (await h.request('/api/employees', {name: 'ACP 未配置', runtime: 'codex', role: '核查'})).id;
    const details = await h.request('/api/employees/' + employee + '/details');
    assert.equal(details.runtimeOptions.find(o => o.backend === 'acp').enabled, false);
    await h.request('/api/employees/' + employee + '/runtime-settings', {expectedVersion: 0, backend: 'acp', acknowledgeExperimental: true}, 400);
    await h.request('/api/employees/' + employee + '/acp-provider', {name: '坏配置', command: process.execPath, args: [], env: {OPENAI_API_KEY: 'sk-not-a-real-key'}}, 400);
  } finally {
    await h.close();
  }
});
