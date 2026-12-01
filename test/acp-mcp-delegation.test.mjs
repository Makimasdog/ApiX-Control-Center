import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {startDelegationFixture, prepareDelegationProject} from './delegation-harness.mjs';

const delay = ms => new Promise(done => setTimeout(done, ms));
async function until(check, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error('ACP delegation fixture deadline');
}

async function parentTask(h, sessionId, parent) {
  return until(async () => {
    const session = await h.request('/api/coordination/sessions/' + sessionId);
    return session.tasks.find(task => task.employee_id === parent) ?? null;
  });
}

/**
 * A2 端到端：真实 server.mjs 入口 → 真实 ACP stdio 父代理 → 真实 MCP stdio 桥 → 员工通道。
 * 父代理在 ACP 回合里用注入的 MCP 工具发起委托、查状态、再汇报，然后继续自己的任务。
 */
test('ACP 员工经注入的 MCP 桥发起委托、查询状态并继续自己的工作', {timeout: 240000}, async () => {
  process.env.FAKE_ACP_DELEGATE = '1';
  const h = await startDelegationFixture();
  try {
    const {projectId, parent, child, session} = await prepareDelegationProject(h);
    const task = await parentTask(h, session.id, parent);
    const finished = await until(async () => {
      const details = await h.request('/api/tasks/' + task.id + '/details');
      return ['completed', 'failed', 'needs_revision'].includes(details.task.status) && details;
    });
    assert(finished.events.some(event => event.kind === 'delegation.injected'), 'expected delegation.injected');
    assert.equal(finished.task.status, 'completed', finished.task.result);
    const payload = JSON.parse(finished.task.result.slice(finished.task.result.indexOf('委托结果：') + '委托结果：'.length));
    assert.deepEqual([...payload.tools].sort(), ['delegate', 'delegation_status', 'list_agents', 'report']);
    assert.equal(payload.target, child);
    assert.match(payload.first.handle, /^delegation:/);
    assert.equal(payload.first.depth, 1);
    assert.equal(payload.first.targetEmployeeId, child);
    // 幂等：同一个键重复调用返回同一条委托，不创建第二条。
    assert.equal(payload.duplicate.duplicate, true);
    assert.equal(payload.duplicate.delegationId, payload.first.delegationId);
    assert.equal(payload.reported.note, '父代理已收到句柄并继续自己的工作');
    // 子流程出现在独立的协调会话里，任务尚未完成（不能把未完成记成完成）。
    const childSession = await until(async () => {
      const list = await h.request('/api/coordination/sessions?projectId=' + projectId + '&summary=1');
      return list.find(item => item.id !== session.id) ?? null;
    });
    const childDetails = await h.request('/api/coordination/sessions/' + childSession.id);
    assert(childDetails.tasks.length >= 1, JSON.stringify(childDetails.tasks));
    assert(['awaiting_approval', 'queued', 'running', 'completed', 'accepted'].includes(childDetails.tasks[0].status), childDetails.tasks[0].status);
  } finally {
    delete process.env.FAKE_ACP_DELEGATE;
    await h.close();
  }
});

test('未声明 acceptsMcp 的 ACP 代理不注入委托桥，运行照常走原有审批路径', {timeout: 180000}, async () => {
  delete process.env.FAKE_ACP_DELEGATE;
  const h = await startDelegationFixture();
  try {
    // 同一夹具下登记为「不声明 acceptsMcp」：新运行不应挂载委托桥。
    const {parent, session} = await prepareDelegationProject(h, {acceptsMcp: false});
    const task = await parentTask(h, session.id, parent);
    const details = await until(async () => {
      const page = await h.request('/api/tasks/' + task.id + '/details');
      return page.events.length ? page : null;
    });
    await delay(500);
    const after = await h.request('/api/tasks/' + task.id + '/details');
    assert(!after.events.some(event => event.kind === 'delegation.injected'), JSON.stringify(after.events.map(event => event.kind)));
    // 仍走原有 ACP 审批路径：没有 MCP 工具时夹具只在权限询问处等待，不能自行完成。
    assert(after.runs.length >= 1);
  } finally {
    await h.close();
  }
});
