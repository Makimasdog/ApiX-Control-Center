import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {openAcpRuntime} from '../dist/src/agents/acp-backend.js';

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

test('ACP backend reports resume as incompatible when the agent cannot load sessions, and refuses steering', {timeout: 30000}, async () => {
  const handle = openAcpRuntime(input('普通任务', ['--no-load']));
  try {
    await assert.rejects(handle.send({messageId: 'm1', content: '指导', mode: 'steer'}), e => e.code === 'RUNTIME_UNSUPPORTED');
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
