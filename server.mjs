import { attachWorkspaceTerminal } from './src/infrastructure/workspace-terminal.mjs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hasUpdateBlockingWork, interactiveCommand, terminalDirectory, knowledgeBase, toolGovernance, toolProgress, invokeAgentTool, authenticateAgent, agentTeam,
  superviseWorkerMessage, receiveAgentMessages, sendAgentMessage, handleAgentMessage,
  closeAgentRuntimes, closeMcpConnections, assistantChannels, assistantGateway, botAutomations,
} from './control-plane.mjs';
import { createOwnerAccess } from './src/infrastructure/owner-access.mjs';
import { get } from './src/infrastructure/route-definition.mjs';
import { apiRoutes } from './src/infrastructure/api-routes.mjs';
import { createHttpHandler } from './src/infrastructure/http-handler.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const port = Number.parseInt(process.env.PORT ?? "4173", 10);
const ownerAccess = createOwnerAccess(port);
const handler = createHttpHandler({
  root, port, ownerAccess, apiRoutes: [
    get(/^\/api\/app-update-activity$/,()=>({tasks:hasUpdateBlockingWork(),terminals:stopTerminals.hasActiveSessions()})),
    ...apiRoutes,
  ],
  agent: { authenticateAgent, agentTeam, superviseWorkerMessage, receiveAgentMessages,
    sendAgentMessage, handleAgentMessage, invokeAgentTool },
  projectTools: { knowledgeBase, toolGovernance, toolProgress },
});

const server = createServer(handler).listen(port, "127.0.0.1", () => {
  const standalone=process.argv.includes('--gateway');
  assistantGateway.start(standalone?'standalone':'embedded');
  botAutomations.start();
  if(standalone)assistantChannels.start(process.env.APIX_MESSAGE_CHANNELS??'');
  process.stdout.write(`ApiX Web: http://127.0.0.1:${port}\n`);
});
const stopTerminals = attachWorkspaceTerminal(server,port,ownerAccess,terminalDirectory,interactiveCommand);
// ===== 优雅退出 =====
// SIGINT（Ctrl+C）或 SIGTERM 信号触发：
// 1. 同时关闭外部 MCP 连接与新后端运行，保留旧 CLI 的恢复语义
// 2. 10 秒兜底定时器避免关闭无限等待；未确认的运行在重启后仍按 unknown 处理（unref 不阻塞进程退出）
// shuttingDown 标志防止信号重复触发导致多次退出
let shuttingDown=false;
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{if(shuttingDown)return;shuttingDown=true;assistantGateway.stop();botAutomations.stop();server.close();setTimeout(()=>process.exit(0),10000).unref();void Promise.allSettled([stopTerminals(),assistantChannels.stop(),closeMcpConnections(),closeAgentRuntimes()]).finally(()=>process.exit(0));});
// ===== 未捕获错误兜底 =====
// 此前没有任何兜底：漏一个 .catch 就会按 Node 默认行为直接杀进程，
// 所有在跑的 Agent 会留在无法核对的中间态，而 stderr 里什么都没有。
// 区分处理：
//   - unhandledRejection 只记录。拒绝是请求级的，进程状态仍然可信，继续服务。
//   - uncaughtException 记录后走正常退出流程。此时进程状态已不可信，
//     继续服务比重启更危险；退出后重启会把未完成的 Run 按 unknown 收口。
const reportFatal = (label, value) => process.stderr.write(`ApiX ${label}: ${value instanceof Error ? (value.stack ?? value.message) : String(value)}\n`);
process.on('unhandledRejection', reason => reportFatal('unhandled rejection', reason));
process.on('uncaughtException', error => {
  reportFatal('uncaught exception', error);
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  setTimeout(() => process.exit(1), 10000).unref();
  void Promise.allSettled([stopTerminals(), closeMcpConnections(), closeAgentRuntimes()]).finally(() => process.exit(1));
});
