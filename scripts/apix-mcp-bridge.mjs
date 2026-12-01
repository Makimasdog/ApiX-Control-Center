/**
 * apix-mcp-bridge.mjs - ApiX 反向 MCP 桥（stdio）
 *
 * 所属层级：脚本层（被受信 ACP 代理作为 MCP 子进程拉起）
 * 核心功能：
 *   1. 向运行中的员工暴露 delegate / delegation_status / report / list_agents 四个工具；
 *   2. 只与固定的 APIX_MCP_URL（本机 /api/agent）通信，身份用 APIX_MCP_TOKEN（Bearer）；
 *   3. 令牌只从环境读取，不回显、不写日志、不进入工具输出。
 *
 * 依赖关系：
 *   - 由 src/agents/mcp-delegation.ts 通过 ACP 的 mcpServers 注入启动；
 *   - 服务端身份完全来自运行令牌，模型无法指定 projectId/agentId。
 *
 * 用底层 Server + 原生 JSON Schema，避免直接依赖 zod（它只是 MCP SDK 的传递依赖）。
 */
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {ListToolsRequestSchema, CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';

const URL_BASE = String(process.env.APIX_MCP_URL ?? '').replace(/\/+$/, '');
const TOKEN = String(process.env.APIX_MCP_TOKEN ?? '');

/** 只调用 APIX_MCP_URL 下的固定路径；路径都是字面量，不接受调用方传入的地址。 */
async function call(path, body) {
  if (!URL_BASE || !TOKEN) throw new Error('ApiX MCP 桥缺少地址或令牌，未连接');
  const response = await fetch(URL_BASE + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {'Authorization': 'Bearer ' + TOKEN, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    signal: AbortSignal.timeout(120000),
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = {error: 'ApiX 返回了非 JSON 结果'}; }
  if (!response.ok) {
    const failure = new Error(`${data.code ?? 'MCP_ERROR'}: ${data.error ?? ('HTTP ' + response.status)}`);
    failure.code = data.code ?? 'MCP_ERROR';
    throw failure;
  }
  return data;
}

const text = (description, extra = {}) => ({type: 'string', description, ...extra});
const TOOLS = [
  {
    name: 'delegate',
    title: '发起受控委托',
    description: '向本项目已授权员工异步发起一次子任务，立即返回 taskHandle。子任务在独立工作区运行并经宿主审批与验收；本工具不等待完成。',
    inputSchema: {
      type: 'object',
      properties: {
        employeeId: text('目标员工 ID，来自 list_agents', {maxLength: 100}),
        task: text('任务文本。子代理看不到当前对话，必须写全上下文、输入、交付物与验收期望', {maxLength: 10000}),
        idempotencyKey: text('本次委托的唯一键；重试必须用同一个键', {minLength: 8, maxLength: 200}),
        writePaths: {type: 'array', items: {type: 'string'}, maxItems: 30, description: '预期写入的项目内相对路径（说明用，非授权）'},
        scope: text('范围与边界', {maxLength: 4000}),
        constraints: text('约束', {maxLength: 4000}),
        deliverable: text('交付物', {maxLength: 4000}),
        acceptance: text('验收标准', {maxLength: 4000}),
      },
      required: ['employeeId', 'task', 'idempotencyKey'],
    },
    annotations: {openWorldHint: false, readOnlyHint: false},
    run: input => call('/tools/delegate', input),
  },
  {
    name: 'delegation_status',
    title: '查询委托状态',
    description: '按句柄读取委托的子流程、计划与任务状态。',
    inputSchema: {type: 'object', properties: {handle: text('delegate 返回的 taskHandle', {maxLength: 100})}, required: ['handle']},
    annotations: {openWorldHint: false, readOnlyHint: true},
    run: input => call('/tools/delegation_status', input),
  },
  {
    name: 'report',
    title: '汇报委托说明',
    description: '为委托记录一条有界说明（进度/阻塞/完成/失败）。只记事实，不改变子任务结果，也不能授权。',
    inputSchema: {
      type: 'object',
      properties: {
        handle: text('delegate 返回的 taskHandle', {maxLength: 100}),
        note: text('说明内容', {maxLength: 4000}),
        status: {type: 'string', enum: ['progress', 'blocked', 'completed', 'failed'], description: '说明类型'},
      },
      required: ['handle', 'note'],
    },
    annotations: {openWorldHint: false, readOnlyHint: false},
    run: input => call('/tools/report', input),
  },
  {
    name: 'list_agents',
    title: '列出可委托员工',
    description: '列出本项目中已授权自动协作的员工及当前是否可作为委托目标。',
    inputSchema: {type: 'object', properties: {}},
    annotations: {openWorldHint: false, readOnlyHint: true},
    run: () => call('/tools/list_agents', {}),
  },
];

const server = new Server({name: 'apix', version: '0.1.0'}, {
  capabilities: {tools: {}},
  instructions: 'ApiX 委托通道：delegate 只发起本项目内已授权员工的受控子任务，立即返回句柄；用 delegation_status 查询，report 记录说明。' +
    '子代理看不到当前对话，委托任务文本必须自带上下文。委托的审批、预算、隔离与验收仍由 ApiX 宿主执行，工具不能授予权限、不能等待子任务结束。',
});

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: TOOLS.map(({run, ...definition}) => definition),
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  const tool = TOOLS.find(item => item.name === request.params.name);
  if (!tool) return {content: [{type: 'text', text: `未知工具：${request.params.name}`}], isError: true};
  try {
    const value = await tool.run(request.params.arguments ?? {});
    return {content: [{type: 'text', text: JSON.stringify(value)}]};
  } catch (error) {
    // 错误只回结构化码与说明；令牌与地址从不出现在输出里。
    return {content: [{type: 'text', text: JSON.stringify({error: String(error?.message ?? error), code: error?.code ?? null})}], isError: true};
  }
});

await server.connect(new StdioServerTransport());
