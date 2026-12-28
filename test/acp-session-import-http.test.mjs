import {test} from 'node:test';
import assert from 'node:assert/strict';
import {realpathSync,existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {startDeliveryFixture} from './delivery-fixture.mjs';

async function until(check) {
  for (let i = 0; i < 400; i++) {
    const result = await check();
    if (result) return result;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('ACP 续跑夹具超时');
}

// 默认模式（APIX_LEGACY_API 不开启）：只用非 legacy 的 /api/projects/:id/acp-session-tasks 入口。
// 入口复用 createTask/审批/预算/全授权，会话来自宿主真实 session/list，启动前再二次核对。
// 全程不读 legacy CLI：APIX_CODEX_ENTRY 指向夹具，但 ACP 员工压根不走那条命令。
async function prepareAcpEmployee(h, name, {acceptsMcp = false, holdList = false} = {}) {
  const employee = (await h.request('/api/employees', {name, runtime: 'codex', role: '只读核查'})).id;
  await h.request('/api/employees/' + employee + '/acp-provider', {name: '本地 ACP 夹具', command: process.execPath, args: [resolve('test/fake-acp-agent.mjs'), '--echo-load', ...(holdList ? ['--hold-list-once'] : [])], env: {FAKE_ACP_FLAG: '1'}, capabilities: {acceptsMcp}});
  await h.request('/api/employees/' + employee + '/runtime-settings', {expectedVersion: 0, backend: 'acp', acknowledgeExperimental: true});
  await h.request('/api/permissions', {projectId: h.projectId, subject: employee, mode: 'full_access', version: 0});
  return employee;
}

test('急停中断进行中的 ACP 历史查询，恢复后新查询可完成', async t => {
  const h = await startDeliveryFixture({startupMs:45000, requestMs:30000});
  t.after(()=>h.close());
  const employee = await prepareAcpEmployee(h, '挂起查询夹具', {holdList:true});
  const path = '/api/projects/'+h.projectId+'/acp-sessions?employeeId='+employee;
  const marker = resolve(h.project,'list-started');
  const pending = h.request(path,undefined,400);
  await until(()=>existsSync(marker));
  const pid = Number(readFileSync(marker,'utf8'));
  const stop = await h.request('/api/execution-control/stop',{});
  await h.request('/api/execution-control/resume',{revision:stop.revision});
  assert.match((await pending).error,/全局紧急停止/);
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  assert.equal((await h.request(path)).sessions.length,1);
});

test('ACP session resume runs through the non-legacy project entry and loads history', {timeout: 150000}, async () => {
  const h = await startDeliveryFixture({legacy: false, startupMs: 30000});
  try {
    const project = realpathSync.native(h.project);
    const employee = await prepareAcpEmployee(h, 'ACP 续跑员工');
    const projectApi = `/api/projects/${h.projectId}`;
    const history = `${projectApi}/acp-sessions?employeeId=${employee}`;
    const stopped = await h.request('/api/execution-control/stop', {});
    assert.match((await h.request(history, undefined, 400)).error, /全局紧急停止/);
    await h.request('/api/execution-control/resume', {revision: stopped.revision});
    const access = (await h.request(projectApi + '/workflow')).executors.find(e => e.id === employee);
    const binding = {id: employee, identity: access.identity, version: access.version};
    await h.request(projectApi + '/executors', {...binding, authorized: false});
    assert.match((await h.request(history, undefined, 400)).error, /未获本项目执行授权/);
    await h.request(projectApi + '/executors', {...binding, authorized: true, version: access.version + 1});
    const options = await h.request(`/api/projects/${h.projectId}/acp-employees`);
    assert.deepEqual(options.employees.map(e => e.id), [employee]);
    assert.equal(options.cwd, project);

    // 默认模式下通用旧 /api/tasks 仍被拒绝：证明续跑入口不是 legacy 通道。
    await h.request('/api/tasks', {projectId: h.projectId, employeeId: employee, prompt: '旧入口'}, 409);

    const listed = await h.request(`/api/projects/${h.projectId}/acp-sessions?employeeId=${employee}`);
    assert.equal(listed.loadSession, true);
    assert.equal(listed.cwd, project);
    assert.equal(listed.sessions.length, 1);
    const sessionId = listed.sessions[0].sessionId;

    // 伪造会话 ID 一律拒绝，客户端不能任意注入。
    await h.request(`/api/projects/${h.projectId}/acp-session-tasks`, {employeeId: employee, prompt: '伪造', sessionId: 'forged-session-id'}, 409);

    const created = await h.request(`/api/projects/${h.projectId}/acp-session-tasks`, {employeeId: employee, prompt: '继续历史会话', sessionId, acpContinuation:true, autoRun:true});
    assert.equal(created.status,'awaiting_approval');
    assert.equal(created.sessionId, sessionId);
    assert(created.taskId && created.approvalId && created.conversationId);
    const details = await h.request(`/api/tasks/${created.taskId}/details`);
    assert.equal(details.acpSessionImport.sessionId, sessionId);

    const {runId} = await h.request('/api/approvals/' + created.approvalId, {approved: true});
    const base = '/api/runs/' + runId;
    // 默认全自动：夹具的权限请求由 ApiX 代答 allow_once，不再等人工点。
    const finished = await until(async () => {
      const d = await h.request('/api/tasks/' + created.taskId + '/details');
      return d.task.status === 'completed' && d;
    });
    // 夹具在 load 后的回合回显被加载的会话 ID，证明真的走了 session/load 而不是新建会话。
    assert(finished.task.result.includes(sessionId), finished.task.result);
    const info = await h.request(base + '/runtime');
    assert.equal(info.backend, 'acp');
    assert.equal(info.stopEvidence, 'quiescent');

    const turn = prompt => h.request('/api/agent-sessions/turns', {projectId:h.projectId, conversationId:created.conversationId, agentId:employee, prompt, autoRun:true});
    const auto = await turn('自动继续已导入的会话');
    assert.equal(auto.status,'queued');
    assert.equal(auto.conversationId,created.conversationId);
    const continued = await until(async()=>{
      const d=await h.request(`/api/tasks/${auto.taskId}/details`);
      return d.task.status==='completed' && d;
    });
    assert.equal(continued.acpSessionImport.sessionId,sessionId);
    assert(continued.task.result.includes(sessionId));
    await h.request('/api/permissions',{projectId:h.projectId,subject:employee,mode:'ask_approval',version:1});
    const next = await turn('在已导入的会话中继续');
    assert.equal(next.status,'awaiting_approval');
    assert.equal(next.conversationId,created.conversationId);
    const nextTask = await h.request(`/api/tasks/${next.taskId}/details`);
    assert.equal(nextTask.acpSessionImport.sessionId,sessionId);
    await h.request(`/api/approvals/${next.approvalId}`, {approved:false});
    await h.request('/api/permissions',{projectId:h.projectId,subject:employee,mode:'full_access',version:2});
    const rejected=await h.request(`/api/projects/${h.projectId}/acp-session-tasks`,{employeeId:employee,sessionId,prompt:'拒绝首次导入'});
    await h.request(`/api/approvals/${rejected.approvalId}`,{approved:false});
    const blocked=await h.request('/api/agent-sessions/turns',{projectId:h.projectId,conversationId:rejected.conversationId,agentId:employee,prompt:'禁止绕过导入审批'},400);
    assert.match(blocked.error,/重新导入/);
  } finally {
    await h.close();
  }
});

test('ACP history imported outside a confirmed plan does not receive the delegation bridge', {timeout: 120000}, async () => {
  const h = await startDeliveryFixture({startupMs: 30000, serverEnv: {FAKE_ACP_DELEGATE: '1'}});
  try {
    const {projectId, request} = h;
    const employeeId = await prepareAcpEmployee(h, 'ACP 委托续跑员工', {acceptsMcp: true});
    const manager = await request(`/api/permissions?projectId=${projectId}&subject=apix`);
    const employee = await request(`/api/permissions?projectId=${projectId}&subject=${employeeId}`);
    await request(`/api/projects/${projectId}/workflow`, {
      version: 0, enabled: true, approved: true, managerVersion: manager.version,
      employees: [{id: employeeId, version: employee.version}],
    });
    await request(`/api/projects/${projectId}/autonomy`, {
      version: 0, enabled: true, approved: true, maxRepairs: 0, maxMinutes: 10, maxRunMinutes: 5,
      checkpointMinutes: 4, autoReassign: false, taskCapMinor: null,
      checks: [{id: 'unit', args: ['check.cjs'], timeoutMs: 5000}],
    });

    const {sessions} = await request(`/api/projects/${projectId}/acp-sessions?employeeId=${employeeId}`);
    const {taskId, approvalId} = await request(`/api/projects/${projectId}/acp-session-tasks`, {
      employeeId, sessionId: sessions[0].sessionId, prompt: '续跑并检查是否提供委托桥',
    });
    await request(`/api/approvals/${approvalId}`, {approved: true});
    const finished = await until(async () => {
      const details = await request(`/api/tasks/${taskId}/details`);
      return details.task.status === 'completed' && details;
    });
    assert.match(finished.task.result, /"delegation":"not-injected"/);
  } finally {
    await h.close();
  }
});

// ACP 运行不经过旧 CLI：codex CLI 入口指向一个「一旦被启动就报错」的桩。
// 如果续跑错误地走了 codex CLI，运行会失败；实际完成且输出来自 ACP 夹具，证明只用 ACP 代理。
// 注意：员工注册仍要求本机存在受管的运行时（本次用 codex 桩占位），这是既有产品约束，不在本切片放宽。
test('ACP resume runs without invoking the legacy codex CLI binary', {timeout: 120000}, async () => {
  const h = await startDeliveryFixture({legacy: false, startupMs: 30000, runtimeEntries: {APIX_CODEX_ENTRY: resolve('test/fake-codex-unused.mjs')}});
  try {
    const employee = await prepareAcpEmployee(h, 'ACP 独立员工');
    const options = await h.request(`/api/projects/${h.projectId}/acp-employees`);
    assert.deepEqual(options.employees.map(e => e.id), [employee]);
    const listed = await h.request(`/api/projects/${h.projectId}/acp-sessions?employeeId=${employee}`);
    assert.equal(listed.sessions.length, 1);
    const sessionId = listed.sessions[0].sessionId;
    const created = await h.request(`/api/projects/${h.projectId}/acp-session-tasks`, {employeeId: employee, prompt: '无 CLI 续跑', sessionId});
    const {runId} = await h.request('/api/approvals/' + created.approvalId, {approved: true});
    // 夹具会请求一次审批：默认全自动下由 ApiX 代答，不再等人工点。
    const base = '/api/runs/' + runId;
    const finished = await until(async () => {
      const d = await h.request('/api/tasks/' + created.taskId + '/details');
      return d.task.status === 'completed' && d;
    });
    assert(finished.task.result.includes(sessionId), finished.task.result);
    // 桩被启动会写入标记文本；任务结果里不应出现。
    assert(!finished.task.result.includes('LEGACY-CLI-WAS-INVOKED'), finished.task.result);
  } finally {
    await h.close();
  }
});
