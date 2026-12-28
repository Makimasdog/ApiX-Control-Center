// ACP 协议夹具：模拟一个最小 ACP stdio 代理，用于 transport/backend/controller 的真实进程测试。
// 行为：initialize -> session/new(或 session/load) -> session/prompt，流式文本 + 一次工具调用 + 一次审批。
//
// 委托链路夹具（A2）：prompt 含 "delegation:" 时，经 ACP 下发的 mcpServers 启动 ApiX MCP 桥，
// 自己作为 MCP 客户端把真实工具调用透传给桥，走一遍 delegate -> delegation_status -> report。
// 来源：test/fake-acp-agent.mjs
import {createInterface} from 'node:readline';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
let pendingPromptId = null;
let pendingPermissionId = null;
let sessionId = 'sess-fixture';
let activeSessionMd = null;
// 延续时记录被加载的会话，供测试断言 session/load 真正发生。
let resumed = null;
const loadSession = !process.argv.includes('--no-load');
const echoLoad = process.argv.includes('--echo-load');

/** 把 ACP 下发的 mcpServers 转成 MCP 客户端 transport：env 是 {name,value} 数组。 */
function mcpEnv(server) {
  const env = {};
  for (const entry of server.env ?? []) env[entry.name] = entry.value;
  return env;
}

/** 委托夹具：真实拉起 ACP 下发的 MCP 桥，调用 list_agents/delegate/status/report 并回显结果。 */
async function runDelegation() {
  if (!activeSessionMd?.length) return JSON.stringify({delegation: 'not-injected'});
  const server = activeSessionMd[0];
  const client = new Client({name: 'fake-acp-agent', version: '0.0.1'});
  await client.connect(new StdioClientTransport({command: server.command, args: server.args, env: {...process.env, ...mcpEnv(server)}}));
  try {
    const tools = await client.listTools();
    const agentsRaw = await client.callTool({name: 'list_agents', arguments: {}});
    const agents = JSON.parse(agentsRaw.content[0].text);
    if (agentsRaw.isError || !Array.isArray(agents.agents)) throw new Error('list_agents 失败：' + agentsRaw.content[0].text.slice(0, 600));
    const target = agents.agents.find(agent => agent.id !== process.env.APIX_AGENT_ID && agent.delegatable);
    const args = {employeeId: target?.id ?? 'missing', task: '受托子任务：在独立工作区写 note.txt', idempotencyKey: 'fixture-delegate-1', writePaths: ['note.txt']};
    const first = JSON.parse((await client.callTool({name: 'delegate', arguments: args})).content[0].text);
    const status = JSON.parse((await client.callTool({name: 'delegation_status', arguments: {handle: first.handle}})).content[0].text);
    const reported = JSON.parse((await client.callTool({name: 'report', arguments: {handle: first.handle, note: '父代理已收到句柄并继续自己的工作', status: 'progress'}})).content[0].text);
    const duplicate = JSON.parse((await client.callTool({name: 'delegate', arguments: args})).content[0].text);
    return JSON.stringify({tools: tools.tools.map(tool => tool.name), first, status, reported, duplicate, target: target?.id ?? null});
  } finally {
    await client.close();
  }
}

for await (const line of createInterface({input: process.stdin})) {
  if (!line.trim()) continue;
  const message = JSON.parse(line);
  const update = (body) => send({jsonrpc: '2.0', method: 'session/update', params: {sessionId, update: body}});

  if (message.method === 'initialize') {
    send({jsonrpc: '2.0', id: message.id, result: {protocolVersion: 1, agentInfo: {name: 'fake-acp', version: '0.0.1'}, agentCapabilities: {loadSession}}});
  } else if (message.method === 'session/new') {
    activeSessionMd = message.params.mcpServers ?? [];
    send({jsonrpc: '2.0', id: message.id, result: {sessionId}});
  } else if (message.method === 'session/list') {
    if (process.argv.includes('--hold-list-once')) {
      const {existsSync,writeFileSync} = await import('node:fs');
      if (!existsSync('list-started')) {
        writeFileSync('list-started',String(process.pid));
        continue;
      }
    }
    // 只返回请求 cwd 下的会话，模拟真实代理按工作目录过滤。
    send({jsonrpc: '2.0', id: message.id, result: {sessions: [{sessionId, cwd: message.params?.cwd ?? process.cwd(), title: '夹具会话', updatedAt: '2026-12-01T00:00:00.000Z'}]}});
  } else if (message.method === 'session/load') {
    if (!loadSession) {
      send({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'session/load unsupported'}});
    } else {
      sessionId = message.params.sessionId ?? sessionId;
      activeSessionMd = message.params.mcpServers ?? [];
      resumed = sessionId;
      send({jsonrpc: '2.0', id: message.id, result: {}});
    }
  } else if (message.method === 'session/prompt') {
    const prompt = message.params.prompt[0].text;
    if (prompt.includes('exit')) {
      process.exit(3);
    }
    if (prompt.includes('rpc-error')) {
      send({jsonrpc: '2.0', id: message.id, error: {code: -32002, message: 'Internal error', data: {reason: 'fixture failure'}}});
      continue;
    }
    if (process.env.FAKE_ACP_DELEGATE === '1') {
      pendingPromptId = message.id;
      update({sessionUpdate: 'tool_call', toolCallId: 'mcp-delegate', name: 'apix.delegate', status: 'in_progress', title: 'apix delegate'});
      try {
        const json = await runDelegation();
        update({sessionUpdate: 'tool_call_update', toolCallId: 'mcp-delegate', name: 'apix.delegate', status: 'completed', title: 'apix delegate'});
        update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '委托结果：' + json}});
        send({jsonrpc: '2.0', id: pendingPromptId, result: {stopReason: 'end_turn', usage: {inputTokens: 3, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0}}});
      } catch (error) {
        update({sessionUpdate: 'tool_call_update', toolCallId: 'mcp-delegate', name: 'apix.delegate', status: 'failed', title: 'apix delegate'});
        update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '委托失败：' + error.message}});
        send({jsonrpc: '2.0', id: pendingPromptId, result: {stopReason: 'end_turn', usage: {inputTokens: 3, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0}}});
      }
      pendingPromptId = null;
      continue;
    }
    pendingPromptId = message.id;
    if (process.env.APIX_DIRECT_CHAT === '1') {
      if (activeSessionMd.length || (process.env.FAKE_ACP_FLAG !== 'configured' && (!process.argv.includes('--mode') || !process.argv.includes('acp')))) throw new Error('OMP 直聊启动配置错误');
      update({sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: '隐藏推理'}});
      if (!loadSession && prompt.includes('用户最新消息：')) update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '收到公开历史。'}});
    }
    if ((echoLoad || process.env.APIX_DIRECT_CHAT === '1') && resumed) {
      // 仅当测试显式要求时回显被加载的会话 ID，用于断言真的走了 session/load。
      update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '延续自 ' + resumed + '。'}});
    } else {
      update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '你好，'}});
      update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '开始执行'}});
    }
    update({sessionUpdate: 'tool_call', toolCallId: 't1', name: 'run_command', locations: [{path: 'math.test.mjs'}], rawInput: {secret: '隐藏参数'}, status: 'pending', title: 'node math.test.mjs'});
    pendingPermissionId = 9000 + prompt.length;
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
