import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fetch } from './local-fetch.mjs';
import { startDeliveryFixture } from './delivery-fixture.mjs';

const piEntry = resolve('test/fake-direct-pi.mjs');
const fixture = await startDeliveryFixture({
  name: '外部直聊隔离测试项目',
  runtimeEntries: { APIX_PI_ENTRY: piEntry, APIX_OMP_ENTRY: resolve('test/fake-acp-agent.mjs') },
  startupMs: 45000,
  requestMs: 20000,
});
after(async () => { await fixture.close(); });

async function setPolicy(subject, mode, projectId = fixture.projectId) {
  for (let version = 0; version < 80; version++) {
    try {
      await fixture.request('/api/permissions', { projectId, subject, mode, version });
      return;
    } catch { /* 版本不匹配继续尝试 */ }
  }
  throw new Error(`无法设置权限 ${subject} -> ${mode}`);
}

async function getThread(projectId, threadId) {
  return fixture.request(`/api/projects/${projectId}/direct-chat/threads/${threadId}`);
}

async function waitFor(fn, predicate, timeoutMs = 15000, label = '条件达成') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise(r => setTimeout(r, 60));
  }
  throw new Error(`等待超时：${label}；最后状态 ${JSON.stringify(last)?.slice(0, 1200)}`);
}

async function waitTurn(projectId, threadId, turnId, status, timeoutMs = 15000) {
  return waitFor(
    () => getThread(projectId, threadId),
    state => state.turns.find(t => t.id === turnId)?.status === status ||
      (Array.isArray(status) && status.includes(state.turns.find(t => t.id === turnId)?.status)),
    timeoutMs,
    `turn ${turnId} 进入 ${status}`,
  );
}

async function send(projectId, body, expected = 200) {
  return fixture.request(`/api/projects/${projectId}/direct-chat/messages`, body, expected);
}

function spawnLog(project = fixture.project) {
  const file = join(project, 'direct-pi-spawns.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

test('OMP 直聊走 ACP，流式正文、逐次审批、原生续接、拒绝与停止均不建任务', async () => {
  const { projectId, request } = fixture;
  const agentId = 'runtime:omp';
  const before = await request('/api/snapshot');
  const start = (content, threadId = null) => send(projectId, {agentId, content, threadId, requestId: crypto.randomUUID()});
  const endpoint = turn => `/api/projects/${projectId}/direct-chat/turns/${turn.turnId}`;
  const pending = turn => waitFor(() => getThread(projectId, turn.threadId), state => state.turns.at(-1).permission);
  await setPolicy(agentId, 'ask_approval');
  const first = await start('读取测试');
  assert.equal(first.status, 'awaiting_approval');
  await request(endpoint(first) + '/approval', {approved: true});
  const live = await pending(first);
  const summary = async () => (await request(`/api/projects/${projectId}/direct-chat/threads`)).threads.find(t => t.id === first.threadId);
  assert.equal((await summary()).waitingForPermission, true);
  assert.doesNotMatch(JSON.stringify(await summary()), /run_command|math\.test|隐藏参数/);
  assert.equal(live.messages.at(-1).content, '你好，开始执行');
  const tool = live.messages.at(-1).tools[0];
  assert.deepEqual([tool.name, tool.path, tool.output], ['run_command', 'math.test.mjs', 'node math.test.mjs']);
  assert.doesNotMatch(JSON.stringify(live), /隐藏推理|隐藏参数/);
  const answer = {id: live.turns[0].permission.id, approved: true};
  await request(endpoint(first).replace(projectId, 'other') + '/permission', answer, 404);
  await request(endpoint(first) + '/permission', answer);
  assert.equal((await summary()).waitingForPermission, false);
  const done = await waitTurn(projectId, first.threadId, first.turnId, 'completed');
  assert.equal(done.messages.at(-1).content, '你好，开始执行 通过');
  await request(endpoint(first) + '/permission', answer, 409);
  const next = await start('继续', first.threadId);
  await request(endpoint(next) + '/approval', {approved: true});
  const resumed = await pending(next);
  await request(endpoint(next) + '/permission', {id: resumed.turns.at(-1).permission.id, approved: false});
  const denied = await waitTurn(projectId, first.threadId, next.turnId, 'completed');
  assert.equal(denied.messages.at(-1).content, '延续自 sess-fixture。 被拒绝');
  assert.equal(denied.messages.at(-1).tools[0].status, 'error');
  const last = await start('停止');
  await request(endpoint(last) + '/approval', {approved: true});
  assert.equal((await pending(last)).messages.at(-1).content, '你好，开始执行');
  await request(endpoint(last) + '/stop', {});
  await waitTurn(projectId, last.threadId, last.turnId, 'cancelled');
  await setPolicy(agentId, 'full_access');
  const failed = await start('rpc-error');
  await waitTurn(projectId, failed.threadId, failed.turnId, 'failed');
  const after = await request('/api/snapshot');
  assert.equal(after.tasks.length, before.tasks.length);
  assert.equal(after.conversations.length, before.conversations.length);
});

test('配置型 ACP 使用登记的命令和环境，切换代理后不能误续接', async () => {
  const h = await startDeliveryFixture({legacy: true, startupMs: 45000});
  try {
    const agentId = (await h.request('/api/employees', {name: 'ACP 员工', runtime: 'codex', role: '核查'})).id;
    const base = `/api/employees/${agentId}`;
    const provider = {name: '模拟代理', command: process.execPath, args: [resolve('test/fake-acp-agent.mjs')], env: {FAKE_ACP_FLAG: 'configured'}};
    await h.request(base + '/acp-provider', provider);
    await h.request(base + '/runtime-settings', {expectedVersion: 0, backend: 'acp', acknowledgeExperimental: true});
    await h.request('/api/permissions', {projectId: h.projectId, subject: agentId, mode: 'full_access', version: 0});
    const url = `/api/projects/${h.projectId}/direct-chat`;
    const start = (threadId, code = 200) => h.request(url + '/messages', {agentId, threadId, content: '读取', requestId: crypto.randomUUID()}, code);
    const first = await start(null);
    const done = await waitFor(() => h.request(url + '/threads/' + first.threadId), state => state.turns[0].status === 'completed');
    assert.equal(done.messages.at(-1).content, '你好，开始执行 通过');
    await h.request(base + '/acp-provider', {...provider, args: [...provider.args, '--no-load']});
    await start(first.threadId, 409);
    assert.equal((await h.request(url + '/threads/' + first.threadId)).turns.length, 1);
    const fresh = await start(null);
    await start(fresh.threadId);
    const fallback = await waitFor(() => h.request(url + '/threads/' + fresh.threadId), state => state.turns[1].status === 'completed');
    assert.match(fallback.messages.at(-1).content, /^收到公开历史。/);
  } finally { await h.close(); }
});

test('外部直聊不依赖任务表、连续 20 轮原生续接并跨重启持久化', async () => {
  await setPolicy('apix', 'full_access');
  await setPolicy('runtime:pi', 'full_access');
  const beforeSnapshot = await fixture.request('/api/snapshot');
  const baseTasks = beforeSnapshot.tasks.length, baseConversations = beforeSnapshot.conversations.length;

  const first = await send(fixture.projectId, { threadId: null, agentId: 'runtime:pi', content: '你好', requestId: 'round-1' });
  assert(first.threadId && first.turnId);
  await waitTurn(fixture.projectId, first.threadId, first.turnId, 'completed');

  for (let round = 2; round <= 20; round++) {
    const created = await send(fixture.projectId, { threadId: first.threadId, agentId: 'runtime:pi', content: `第 ${round} 条闲聊，不需要交付物` });
    assert.equal(created.threadId, first.threadId);
    await waitTurn(fixture.projectId, first.threadId, created.turnId, 'completed');
  }

  const state = await getThread(fixture.projectId, first.threadId);
  const users = state.messages.filter(m => m.role === 'user');
  const assistants = state.messages.filter(m => m.role === 'assistant');
  assert.equal(users.length, 20);
  assert.equal(assistants.length, 20);
  assert.equal(state.thread.messageCount, 20);
  users.forEach((m, index) => assert(m.content.includes(`第 ${index + 1} 条` ) || index === 0, `第 ${index + 1} 轮用户消息顺序正确`));
  assert(assistants[0].content.includes('收到第1轮：你好'));
  assert(assistants[19].content.includes('收到第20轮'));
  assistants.forEach(m => assert.equal(m.status, 'done'));

  // 不产生看板任务、旧会话或审批卡。
  const afterSnapshot = await fixture.request('/api/snapshot');
  assert.equal(afterSnapshot.tasks.length, baseTasks);
  assert.equal(afterSnapshot.conversations.length, baseConversations);

  // 预算预留与结算钩子真实运行，且终态后不留 reserved 悬挂。
  const scheduling = await fixture.request(`/api/projects/${fixture.projectId}/scheduling`);
  const reservations = scheduling.ledger.filter(item => item.id.startsWith('apix:direct-chat:'));
  assert(reservations.length >= 20, '至少预留了 20 次预算');
  assert(reservations.every(item => item.state !== 'reserved'), '完成的直聊均已结算释放预留');

  // 原生 Pi 会话参数：无 --no-session，复用同一 --session-id 和隔离 --session-dir。
  const spawns = spawnLog();
  assert(spawns.length >= 20, '真实启动了至少 20 次 fake Pi');
  const directSpawns = spawns.slice(0, 20);
  const sessionIds = new Set(directSpawns.map(s => s.argv[s.argv.indexOf('--session-id') + 1]));
  assert.equal(sessionIds.size, 1, '20 轮共享同一原生 session-id');
  for (const spawn of directSpawns) {
    assert(!spawn.argv.includes('--no-session'));
    assert(spawn.argv.includes('--session-dir'));
    assert(spawn.argv.includes('--no-extensions'));
  }

  // 幂等 requestId 不重复发消息。
  const dup = await send(fixture.projectId, { threadId: first.threadId, agentId: 'runtime:pi', content: '不应重复落库', requestId: 'round-1' });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.turnId, first.turnId);
  assert.equal((await getThread(fixture.projectId, first.threadId)).messages.filter(m => m.role === 'user').length, 20);

  // 重启后消息与轮次原样保留。
  await fixture.restart();
  const restored = await getThread(fixture.projectId, first.threadId);
  assert.equal(restored.messages.length, 40);
  assert.equal(restored.thread.messageCount, 20);
  assert(restored.turns.every(t => t.status === 'completed'));

  // 项目隔离与 strictOwner。
  const otherDir = join(fixture.project, '..', 'project-b');
  mkdirSync(otherDir, { recursive: true });
  const otherProject = await fixture.request('/api/projects', { name: '直聊隔离项目B', path: otherDir });
  await fixture.request(`/api/projects/${otherProject.id}/direct-chat/threads/${first.threadId}`, undefined, 404);
});

test('SSE 实时首段先于完成可见、思考与工具在消息流内且幂等无重复', async () => {
  const { threadId } = await send(fixture.projectId, { threadId: null, agentId: 'runtime:pi', content: '初始化流式测试会话' });
  await waitFor(() => getThread(fixture.projectId, threadId), s => s.turns.some(t => t.status === 'completed'));

  const received = [];
  const controller = new AbortController();
  const response = await fetch(`${fixture.origin}/api/projects/${fixture.projectId}/direct-chat/threads/${threadId}/stream`, { signal: controller.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  const pumpPromise = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let split;
        while ((split = sseBuffer.indexOf('\n\n')) !== -1) {
          const block = sseBuffer.slice(0, split);
          sseBuffer = sseBuffer.slice(split + 2);
          const eventLine = block.split('\n').find(l => l.startsWith('event:'));
          const dataLine = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
          if (eventLine && dataLine) received.push({ event: eventLine.slice(6).trim(), data: JSON.parse(dataLine), at: Date.now() });
        }
      }
    } catch { /* abort */ }
  })();

  try {
    const t0 = Date.now();
    const slow = await send(fixture.projectId, { threadId, agentId: 'runtime:pi', content: 'chat-slow 请慢慢说' });
    await waitTurn(fixture.projectId, threadId, slow.turnId, 'completed', 15000);
    await new Promise(r => setTimeout(r, 150));
    const firstVisible = received.find(e => e.event === 'message' && e.data.content.includes('第一段已经实时可见'));
    const completedTurn = received.find(e => e.event === 'turn' && e.data.id === slow.turnId && e.data.status === 'completed');
    assert(firstVisible, 'SSE 推送了首段增量正文');
    assert(completedTurn, 'SSE 推送了完成状态；实际收到 ' + JSON.stringify(received.map(e => [e.event, e.data.status, e.data.id?.slice(0,6)])));
    assert(firstVisible.at < completedTurn.at, '首段正文在整轮完成前推送');
    assert(firstVisible.at - t0 < 1000, `首段延迟 ${firstVisible.at - t0}ms 应小于 1s`);
    const finalMessage = (await getThread(fixture.projectId, threadId)).messages.find(m => m.id === slow.assistantMessageId);
    assert.equal(finalMessage.content, '第一段已经实时可见；第二段继续生成；第三段马上完成。', 'message_end 不重复拼接增量正文');
    assert.equal(finalMessage.thinking, '已收到模型处理信号');
    assert.doesNotMatch(JSON.stringify(received.filter(e => e.data.role === 'assistant')), /先想|慢慢说|内部片段/);

    const toolSend = await send(fixture.projectId, { threadId, agentId: 'runtime:pi', content: 'chat-tool 帮我读一下文件' });
    await waitTurn(fixture.projectId, threadId, toolSend.turnId, 'completed');
    const toolState = await getThread(fixture.projectId, threadId);
    const toolMessage = toolState.messages.find(m => m.id === toolSend.assistantMessageId);
    assert.equal(toolMessage.tools.length, 1, 'start/update/end 合并为同一个工具条目');
    assert.equal(toolMessage.tools[0].name, 'read');
    assert.equal(toolMessage.tools[0].status, 'done');
    assert(toolMessage.tools[0].output.includes('README 内容摘要'));
    assert.equal(toolMessage.tools[0].path, 'README.md');
    assert.doesNotMatch(JSON.stringify(toolMessage), /先理解用户意思|隐藏推理|隐藏输出|"args"|"rawInput"/);
    assert(toolMessage.content.includes('chat-tool'), '正文保留且不混入工具原始 JSON');
  } finally {
    controller.abort();
    await pumpPromise;
  }
});

test('停止、失败重试、空回复与畸形 Pi 事件均不锁后续对话', async () => {
  const { threadId, turnId: holdTurnId, assistantMessageId: holdAssistantId } = await send(fixture.projectId, { threadId: null, agentId: 'runtime:pi', content: 'chat-hold 先说一句然后停住' });
  const runningState = await waitFor(() => getThread(fixture.projectId, threadId), s => s.turns.find(t => t.id === holdTurnId)?.status === 'running' && s.messages.find(m => m.id === holdAssistantId)?.content.includes('已输出第一段'));
  assert(runningState.messages.find(m => m.id === holdAssistantId && m.role === 'assistant').content.includes('已输出第一段'));

  await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/turns/${holdTurnId}/stop`, {});
  const stopped = await waitTurn(fixture.projectId, threadId, holdTurnId, 'cancelled');
  assert(stopped.turns.find(t => t.id === holdTurnId).stopEvidence, '有真实退出证据');

  const next = await send(fixture.projectId, { threadId, agentId: 'runtime:pi', content: '停止后立刻继续聊天' });
  await waitTurn(fixture.projectId, threadId, next.turnId, 'completed');

  const failCreated = await send(fixture.projectId, { threadId, agentId: 'runtime:pi', content: 'chat-fail-once:retryA 测试失败恢复' });
  const failedState = await waitTurn(fixture.projectId, threadId, failCreated.turnId, 'failed');
  assert(failedState.turns.find(t => t.id === failCreated.turnId).error.includes('模拟模型服务繁忙'));

  const retried = await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/turns/${failCreated.turnId}/retry`, {});
  assert.notEqual(retried.turnId, failCreated.turnId);
  await waitTurn(fixture.projectId, threadId, retried.turnId, 'completed');
  const afterRetry = await getThread(fixture.projectId, threadId);
  assert(afterRetry.messages.find(m => m.id === retried.assistantMessageId).content.includes('重试后成功回复'));
  assert.equal(afterRetry.messages.filter(m => m.role === 'user' && m.content.includes('chat-fail-once:retryA')).length, 1, '重试不重复用户气泡');

  const empty = await send(fixture.projectId, { threadId, agentId: 'runtime:pi', content: 'chat-empty 没有任何文字交付' });
  await waitTurn(fixture.projectId, threadId, empty.turnId, 'completed');

  const weird = await send(fixture.projectId, { threadId, agentId: 'runtime:pi', content: 'chat-weird 畸形帧测试' });
  await waitTurn(fixture.projectId, threadId, weird.turnId, 'completed');
  const noise = await send(fixture.projectId, { threadId, agentId: 'runtime:pi', content: 'chat-noise 整段事件测试' });
  await waitTurn(fixture.projectId, threadId, noise.turnId, 'completed');
  const finalState = await getThread(fixture.projectId, threadId);
  assert.equal(finalState.messages.find(m => m.id === weird.assistantMessageId).content, '异常事件后的正常增量');
  const mixed = finalState.messages.find(m => m.id === noise.assistantMessageId);
  assert.equal(mixed.content,'整段消息正文没有增量也能显示');
  assert.equal(mixed.thinking,'');
  assert.doesNotMatch(JSON.stringify(mixed),/隐藏|只发整段事件时的思考|tool_use|reasoning_content/);

  const last = await send(fixture.projectId, { threadId, agentId: 'runtime:pi', content: '最后一轮依然能发' });
  await waitTurn(fixture.projectId, threadId, last.turnId, 'completed');
});

test('审批不被绕过、审批前不 spawn、只读拒绝与运行中权限收紧穿透', async () => {
  await setPolicy('runtime:pi', 'full_access');
  await setPolicy('apix', 'ask_approval');
  const spawnsForThread = tid => spawnLog().filter(s => { const i = s.argv.indexOf('--session-dir'); return i >= 0 && String(s.argv[i + 1]).endsWith(tid); }).length;
  const pending = await send(fixture.projectId, { threadId: null, agentId: 'runtime:pi', content: '审批模式下才准运行' });
  assert.equal(pending.status, 'awaiting_approval');
  await new Promise(r => setTimeout(r, 400));
  assert.equal(spawnsForThread(pending.threadId), 0, '审批前绝未启动本对话 CLI 进程');

  const approved = await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/turns/${pending.turnId}/approval`, { approved: true });
  assert.equal(approved.status, 'queued');
  await waitTurn(fixture.projectId, pending.threadId, pending.turnId, 'completed');
  assert.equal(spawnsForThread(pending.threadId), 1);

  const rejected = await send(fixture.projectId, { threadId: pending.threadId, agentId: 'runtime:pi', content: 'chat-fail-once:retryB 这条将被拒绝' });
  await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/turns/${rejected.turnId}/approval`, { approved: false });
  await waitTurn(fixture.projectId, pending.threadId, rejected.turnId, 'cancelled');
  assert.equal(spawnsForThread(pending.threadId), 1, '拒绝的轮次没有启动进程');

  const path = turn => `/api/projects/${fixture.projectId}/direct-chat/turns/${turn.turnId}`;
  const attempts = await Promise.allSettled([1, 2].map(() => fixture.request(path(rejected) + '/retry', {})));
  const accepted = attempts.filter(a => a.status === 'fulfilled');
  assert.equal(accepted.length, 1);
  const second = accepted[0].value;
  assert.equal(second.status, 'awaiting_approval');
  assert.equal(spawnsForThread(pending.threadId), 1);
  await fixture.request(path(second) + '/approval', {approved: true});
  await waitTurn(fixture.projectId, pending.threadId, second.turnId, 'failed');
  await fixture.request(path(rejected) + '/retry', {}, 409);
  const third = await fixture.request(path(second) + '/retry', {});
  assert.equal(third.status, 'awaiting_approval');
  assert.equal(spawnsForThread(pending.threadId), 2);
  await fixture.request(path(third) + '/approval', {approved: true});
  await waitTurn(fixture.projectId, pending.threadId, third.turnId, 'completed');
  await fixture.request(path(second) + '/retry', {}, 409);
  assert.equal(spawnsForThread(pending.threadId), 3);

  // 恢复 allow 后启动 hold，再把 Agent 权限收紧为只读，看门狗应终止运行。
  await setPolicy('apix', 'full_access');
  const live = await send(fixture.projectId, { threadId: pending.threadId, agentId: 'runtime:pi', content: 'chat-hold 权限收紧测试' });
  await waitFor(() => getThread(fixture.projectId, pending.threadId), s => s.turns.find(t => t.id === live.turnId)?.status === 'running');
  await setPolicy('runtime:pi', 'read_only');
  await waitFor(() => getThread(fixture.projectId, pending.threadId), s => ['cancelled', 'unknown', 'failed'].includes(s.turns.find(t => t.id === live.turnId)?.status), 10000, '权限收紧后停止运行');
  await setPolicy('runtime:pi', 'full_access');

  await setPolicy('apix', 'read_only');
  await send(fixture.projectId, { threadId: null, agentId: 'runtime:pi', content: '只读下不应发送' }, 400);
  await setPolicy('apix', 'full_access');

  // 清理本组遗留的审批待办轮次，避免后续用例排队等待。
  const state = await getThread(fixture.projectId, pending.threadId);
  for (const t of state.turns.filter(t => t.status === 'awaiting_approval')) {
    await fixture.request(`/api/projects/${fixture.projectId}/direct-chat/turns/${t.id}/approval`, { approved: false });
  }
});

test('修复 Pi runtime_consumer_error（字符串 content / 畸形帧）且老 unknown 不阻塞新直聊', async () => {
  await setPolicy('apix', 'full_access');
  await setPolicy('runtime:pi', 'full_access');
  // 1) 旧任务路径也修复：字符串 content 与 null 帧不再触发 runtime_consumer_error。
  const legacyStr = await fixture.request('/api/agent-sessions/turns', { projectId: fixture.projectId, conversationId: null, agentId: 'runtime:pi', prompt: 'chat-string-content 旧路径测试' });
  await waitFor(
    () => fixture.request(`/api/tasks/${legacyStr.taskId}/details`),
    d => ['completed', 'failed', 'unknown'].includes(d.task.status),
    20000,
    '旧路径字符串 content 任务结束',
  );
  const legacyStrDetails = await fixture.request(`/api/tasks/${legacyStr.taskId}/details`);
  assert.equal(legacyStrDetails.task.status, 'completed', JSON.stringify(legacyStrDetails.task));
  assert(legacyStrDetails.task.result.includes('字符串正文同样正常收口'));
  assert(!legacyStrDetails.events.some(e => e.kind === 'runtime_consumer_error'), '无 runtime_consumer_error');

  const legacyWeird = await fixture.request('/api/agent-sessions/turns', { projectId: fixture.projectId, conversationId: null, agentId: 'runtime:pi', prompt: 'chat-weird' });
  await waitFor(() => fixture.request(`/api/tasks/${legacyWeird.taskId}/details`), d => ['completed', 'failed', 'unknown'].includes(d.task.status), 20000);
  const weirdDetails = await fixture.request(`/api/tasks/${legacyWeird.taskId}/details`);
  assert.equal(weirdDetails.task.status, 'completed');
  assert(!weirdDetails.events.some(e => e.kind === 'runtime_consumer_error'));

  await fixture.request(`/api/projects/${fixture.projectId}/execution`, { version: 0, projectLimit: 8, employeeLimit: 4, paused: false });
  // 2) 制造真实服务重启导致的旧任务 unknown 与直聊 unknown。
  const legacyHold = await fixture.request('/api/agent-sessions/turns', { projectId: fixture.projectId, conversationId: null, agentId: 'runtime:pi', prompt: 'chat-hold 旧任务重启未知' });
  await waitFor(() => fixture.request(`/api/tasks/${legacyHold.taskId}/details`), d => d.runs.some(r => r.status === 'running'), 20000, '旧任务进入 running');
  const dcHold = await send(fixture.projectId, { threadId: null, agentId: 'runtime:pi', content: 'chat-hold 直聊重启未知' });
  await waitFor(() => getThread(fixture.projectId, dcHold.threadId), s => s.turns.find(t => t.id === dcHold.turnId)?.status === 'running' && s.messages.find(m => m.id === dcHold.assistantMessageId)?.content.includes('已输出第一段'), 20000, '直聊进入 running 且首段已落库');

  await fixture.restart();

  const legacyAfter = await fixture.request(`/api/tasks/${legacyHold.taskId}/details`);
  assert.equal(legacyAfter.task.status, 'unknown', '重启后旧任务诚实标记 unknown');
  const dcAfter = await getThread(fixture.projectId, dcHold.threadId);
  assert.equal(dcAfter.turns.find(t => t.id === dcHold.turnId).status, 'unknown');
  assert(dcAfter.messages.find(m => m.id === dcHold.assistantMessageId).content.includes('已输出第一段'), 'unknown 前已收到的流式正文仍保留');

  // 老 unknown 不自动重放，且可以直接开新直聊正常聊天。
  const spawnsBefore = spawnLog().length;
  await new Promise(r => setTimeout(r, 500));
  assert.equal(spawnLog().length, spawnsBefore, '重启后未自动重放 unknown 运行');

  const fresh = await send(fixture.projectId, { threadId: null, agentId: 'runtime:pi', content: '开启新对话不受老 unknown 影响' });
  assert.notEqual(fresh.threadId, dcHold.threadId);
  await waitTurn(fixture.projectId, fresh.threadId, fresh.turnId, 'completed');

  // 同一直聊线程里的 unknown（原进程已随重启消失）也可继续发送或安全重试。
  const inSameThread = await send(fixture.projectId, { threadId: dcHold.threadId, agentId: 'runtime:pi', content: '同线程继续也不会被锁死' });
  await waitTurn(fixture.projectId, dcHold.threadId, inSameThread.turnId, 'completed', 20000);
});
