import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {openAcpRuntime} from '../dist/src/agents/acp-backend.js';
import {acpCapabilities} from '../dist/src/agents/runtime-contract.js';

const input = (prompt, extra = []) => ({command: {executable: process.execPath, prefix: [resolve('test/fake-acp-agent.mjs'), ...extra]}, args: [], cwd: process.cwd(), env: {...process.env}, runtime: 'acp', format: 'jsonl', prompt, runId: 'run-acp'});

test('ACP backend streams text, brackets tool calls and answers permission with the chosen option', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('普通任务'));
  const events = [];
  let toolStarted = false, toolFinished = false;
  try {
    for await (const event of handle.events) {
      events.push(event);
      if (event.kind === 'runtime' && event.name === 'interaction.opened') {
        assert.equal(event.payload.kind, 'approval');
        await handle.answer(event.payload.interactionId, {decision: 'approve'});
      }
      if (event.kind === 'runtime' && event.name === 'tool.started') toolStarted = true;
      if (event.kind === 'runtime' && event.name === 'tool.finished') { toolFinished = true; assert.equal(event.payload.status, 'completed'); }
    }
    assert(toolStarted && toolFinished);
    const output = events.filter(e => e.kind === 'output').map(e => e.text).join('');
    assert(output.includes('你好，开始执行 通过'), output);
    assert(events.some(e => e.kind === 'runtime' && e.name === 'runtime.version' && e.payload.executorVersion === '0.0.1'));
    assert(events.some(e => e.kind === 'runtime' && e.name === 'runtime.bound' && e.payload.nativeSessionId === 'sess-fixture'));
    assert(events.some(e => e.kind === 'runtime' && e.name === 'usage.updated' && e.payload.usage.input_tokens === 11 && e.payload.usage.cache_read_input_tokens === 3));
    const end = events.at(-1);
    assert.equal(end.kind, 'closed');
    assert.equal(end.outcome, 'completed');
    assert.equal(end.evidence, 'quiescent');
    assert.equal(handle.isActive(), false);
  } finally {
    await handle.close();
  }
});

test('ACP backend turns a denied permission into a failed tool and still completes the turn', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('拒绝任务'));
  const events = [];
  try {
    for await (const event of handle.events) {
      events.push(event);
      if (event.kind === 'runtime' && event.name === 'interaction.opened') await handle.answer(event.payload.interactionId, {decision: 'deny'});
    }
    const finished = events.find(e => e.kind === 'runtime' && e.name === 'tool.finished');
    assert.equal(finished.payload.status, 'failed');
    assert(events.some(e => e.kind === 'output' && e.text.includes('被拒绝')));
    assert.equal(events.at(-1).outcome, 'completed');
  } finally {
    await handle.close();
  }
});

test('ACP backend maps cancel to a cancelled outcome and never reports completion', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('普通任务'));
  const events = [];
  try {
    for await (const event of handle.events) {
      events.push(event);
      if (event.kind === 'runtime' && event.name === 'interaction.opened') handle.interrupt();
    }
    assert.equal(events.at(-1).outcome, 'cancelled');
    assert.equal(events.at(-1).evidence, 'quiescent');
    assert(!events.some(e => e.kind === 'closed' && e.outcome === 'completed'));
  } finally {
    await handle.close();
  }
});

test('ACP JSON-RPC prompt error is failed with the adapter code preserved, never completed', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('rpc-error 任务'));
  const events = [];
  try {
    for await (const event of handle.events) events.push(event);
    const failure = events.find(e => e.kind === 'runtime' && e.name === 'runtime.error');
    assert.equal(failure.payload.code, 'ACP_REQUEST_ERROR');
    assert(failure.payload.message.includes('Internal error'), failure.payload.message);
    assert(failure.payload.message.includes('-32002'), failure.payload.message);
    assert(!events.some(e => e.kind === 'runtime' && e.name === 'turn.finished'));
    assert.equal(events.at(-1).outcome, 'failed');
    assert.equal(events.at(-1).evidence, 'quiescent');
  } finally {
    await handle.close();
  }
});

test('ACP backend preserves unknown stop evidence when the process exits before finishing', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('exit'));
  const events = [];
  try {
    for await (const event of handle.events) events.push(event);
    assert.equal(events.at(-1).evidence, 'unknown');
    assert.equal(events.at(-1).outcome, 'failed');
    assert(events.some(e => e.kind === 'runtime' && e.name === 'runtime.error' && e.payload.code === 'NATIVE_DISCONNECTED'));
  } finally {
    await handle.close();
  }
});

test('ACP backend reports resume as incompatible when the agent cannot load sessions', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('普通任务', ['--no-load']));
  try {
    for await (const event of handle.events) {
      if (event.kind === 'runtime' && event.name === 'interaction.opened') await handle.answer(event.payload.interactionId, {decision: 'deny'});
    }
  } finally {
    await handle.close();
  }
  const resumed = openAcpRuntime({...input('续聊任务', ['--no-load']), resumeSessionId: 'sess-before'});
  const events = [];
  try {
    for await (const event of resumed.events) events.push(event);
    assert(events.some(e => e.kind === 'runtime' && e.name === 'runtime.error' && String(e.payload.message).includes('会话加载')));
    assert.equal(events.at(-1).outcome, 'failed');
  } finally {
    await resumed.close();
  }
});

test('ACP backend steers by cancelling the running turn and reopening it with the new prompt', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('普通任务'));
  const events = [];
  let steered = false;
  try {
    for await (const event of handle.events) {
      events.push(event);
      if (event.kind === 'runtime' && event.name === 'interaction.opened') {
        if (!steered) {
          steered = true;
          // 回合进行中才能运行中指导：ACP 只能取消当前回合再重开。
          assert.equal((await handle.send({messageId: 'm-steer', content: '改用新指令', mode: 'steer'})).state, 'queued');
        } else {
          await handle.answer(event.payload.interactionId, {decision: 'approve'});
        }
      }
    }
    const started = events.filter(e => e.kind === 'runtime' && e.name === 'turn.started');
    assert.equal(started.length, 2);
    assert.equal(started[1].payload.messageId, 'm-steer');
    assert(events.some(e => e.kind === 'runtime' && e.name === 'turn.finished' && e.payload.status === 'cancelled'));
    assert(events.some(e => e.kind === 'runtime' && e.name === 'message.delivery' && e.payload.messageId === 'm-steer' && e.payload.mode === 'steer'));
    assert.equal(events.at(-1).outcome, 'completed');
  } finally {
    await handle.close();
  }
});

// 能力矩阵只写本文件里真进程验证过的项：上面各用例分别跑通了审批、用量、排队与运行中指导。
// questions 保持 false——ACP 子集没有向宿主提问的方法；resume 取决于对端声明，不在此写死。
test('ACP declared capabilities match what the real process exercises', () => {
  assert.equal(acpCapabilities.steer, true);
  assert.equal(acpCapabilities.queue, true);
  assert.equal(acpCapabilities.approvals, true);
  assert.equal(acpCapabilities.usage, true);
  assert.equal(acpCapabilities.questions, false);
  assert.equal(acpCapabilities.resume, false);
});

test('ACP backend refuses to steer when no turn is running instead of inventing one', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('普通任务'));
  try {
    await assert.rejects(handle.send({messageId: 'm-late', content: '太晚了', mode: 'steer'}), e => e.code === 'STALE_TURN');
    for await (const event of handle.events) {
      if (event.kind === 'runtime' && event.name === 'interaction.opened') await handle.answer(event.payload.interactionId, {decision: 'approve'});
    }
  } finally {
    await handle.close();
  }
});

test('ACP backend replays a prior session through session/load and does not turn replay into output', {timeout: 30000}, async () => {
  const handle = openAcpRuntime({...input('续聊任务'), resumeSessionId: 'sess-before'});
  const events = [];
  try {
    for await (const event of handle.events) {
      events.push(event);
      if (event.kind === 'runtime' && event.name === 'interaction.opened') await handle.answer(event.payload.interactionId, {decision: 'approve'});
    }
    assert(events.some(e => e.kind === 'runtime' && e.name === 'runtime.bound' && e.payload.nativeSessionId === 'sess-before'));
    const output = events.filter(e => e.kind === 'output').map(e => e.text).join('');
    assert.equal(output, '你好，开始执行 通过');
  } finally {
    await handle.close();
  }
});
