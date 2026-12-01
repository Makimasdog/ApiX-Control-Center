// ACP 协议夹具：模拟一个最小 ACP stdio 代理，用于 transport/backend/controller 的真实进程测试。
// 行为：initialize -> session/new(或 session/load) -> session/prompt，流式文本 + 一次工具调用 + 一次审批。
// 审批结果由外层测试通过 answer() 决定；prompt 含 "cancel" 时返回 cancelled，含 "exit" 时进程直接退出。
import {createInterface} from 'node:readline';

const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
let pendingPromptId = null;
let pendingPermissionId = null;
let sessionId = 'sess-fixture';
const loadSession = !process.argv.includes('--no-load');

for await (const line of createInterface({input: process.stdin})) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  const update = (body) => send({jsonrpc: '2.0', method: 'session/update', params: {sessionId, update: body}});

  if (message.method === 'initialize') {
    send({jsonrpc: '2.0', id: message.id, result: {protocolVersion: 1, agentInfo: {name: 'fake-acp', version: '0.0.1'}, agentCapabilities: {loadSession}}});
  } else if (message.method === 'session/new') {
    send({jsonrpc: '2.0', id: message.id, result: {sessionId}});
  } else if (message.method === 'session/load') {
    if (!loadSession) {
      send({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'session/load unsupported'}});
    } else {
      sessionId = message.params.sessionId ?? sessionId;
      send({jsonrpc: '2.0', id: message.id, result: {}});
    }
  } else if (message.method === 'session/prompt') {
    const text = message.params.prompt[0].text;
    if (text.includes('exit')) {
      process.exit(3);
    }
    if (text.includes('rpc-error')) {
      send({jsonrpc: '2.0', id: message.id, error: {code: -32002, message: 'Internal error', data: {reason: 'fixture failure'}}});
      continue;
    }
    pendingPromptId = message.id;
    update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '你好，'}});
    update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '开始执行'}});
    update({sessionUpdate: 'tool_call', toolCallId: 't1', name: 'run_command', status: 'pending', title: 'node math.test.mjs'});
    pendingPermissionId = 9000 + text.length;
    send({jsonrpc: '2.0', id: pendingPermissionId, method: 'session/request_permission', params: {sessionId, toolCall: {toolCallId: 't1', name: 'run_command', title: 'node math.test.mjs'}, options: [{optionId: 'allow', name: 'Allow', kind: 'allow_once'}, {optionId: 'deny', name: 'Deny', kind: 'reject_once'}]}});
  } else if (pendingPermissionId !== null && message.id === pendingPermissionId && message.result) {
    const chosen = message.result.outcome?.optionId;
    update({sessionUpdate: 'tool_call_update', toolCallId: 't1', name: 'run_command', status: chosen === 'allow' ? 'completed' : 'failed', title: 'node math.test.mjs'});
    update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: chosen === 'allow' ? ' 通过' : ' 被拒绝'}});
    const cancel = message.result.__cancel === true;
    send({jsonrpc: '2.0', id: pendingPromptId, result: {stopReason: cancel ? 'cancelled' : 'end_turn', usage: {inputTokens: 11, outputTokens: 7, cachedReadTokens: 3, cachedWriteTokens: 0}}});
    pendingPermissionId = null;
    pendingPromptId = null;
  } else if (message.method === 'session/cancel') {
    if (pendingPromptId !== null) {
      send({jsonrpc: '2.0', id: pendingPromptId, result: {stopReason: 'cancelled', usage: {inputTokens: 1, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0}}});
      pendingPromptId = null;
    }
  } else if (message.method && message.id !== undefined) {
    send({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'unsupported'}});
  }
}
