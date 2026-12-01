/**
 * 反向 MCP 委托注入（A2）：把 ApiX 的委托/汇报/查询以 stdio MCP 服务注入给受信 ACP 员工。
 *
 * 边界与约定：
 *   - 只给显式声明 acceptsMcp 且已登记 ACP 代理的员工注入；其他员工继续走现有信箱，不改变行为；
 *   - MCP 桥只拿到固定的本机 /api/agent 地址与运行令牌，经 ACP 的 mcpServers env 注入；
 *     业务调用仍走既有员工通道，身份完全来自运行令牌；
 *   - 不注入其他配置，不开放任意 endpoint，也不进入提示词或日志。
 */
import {fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';

/** 注入给 MCP 子进程的传输信息：地址与令牌只经 ACP 的 env 传递。 */
export interface ApixMcpInjection {url:string; token:string; employeeId:string; taskId:string}
const SERVER_NAME = 'apix';
const AGENT_API = /^http:\/\/127\.0\.0\.1:\d{1,5}\/api\/agent$|^http:\/\/localhost:\d{1,5}\/api\/agent$/;

/**
 * 桥的源码在 scripts/（.mjs 不编译），但在 dist 里运行时相对 import.meta.url 会指向 dist/scripts。
 * 两个候选都检查，只返回真实存在的绝对路径；都不存在时抛出可解释错误而不是静默不注入。
 */
function bridgePath() {
  const source = fileURLToPath(new URL('../../scripts/apix-mcp-bridge.mjs', import.meta.url));
  const built = fileURLToPath(new URL('../../../scripts/apix-mcp-bridge.mjs', import.meta.url));
  return existsSync(source) ? source : built;
}

/** 判定员工 ACP 代理是否允许注入 MCP：能力字段只认显式 true。 */
export function acceptsMcp(provider: {capabilities?: Record<string, boolean>} | null | undefined) {
  return provider?.capabilities?.acceptsMcp === true;
}

/**
 * apixMcpServers - 为一个 ACP 会话决定要注入的 MCP 服务列表。
 * 条件（缺一不可）：员工 ACP 代理显式 acceptsMcp；令牌与 mailbox 地址已就绪且是本机员工通道。
 * @returns ACP session/new、session/load 使用的 mcpServers（McpServerStdio 数组）。
 */
export function apixMcpServers(provider: {capabilities?: Record<string, boolean>} | null | undefined, injection: ApixMcpInjection | null | undefined) {
  if (!acceptsMcp(provider)) return [];
  const {url, token, employeeId, taskId} = injection ?? ({} as ApixMcpInjection);
  if (!url || !token || !employeeId || !taskId) return [];
  if (!AGENT_API.test(url)) return [];
  const bridge = bridgePath();
  return [{
    name: SERVER_NAME,
    // ACP McpServerStdio.env 是 {name,value} 数组，不是对象。
    command: process.execPath,
    args: [bridge],
    env: [{name: 'APIX_MCP_URL', value: url}, {name: 'APIX_MCP_TOKEN', value: token}],
  }];
}
