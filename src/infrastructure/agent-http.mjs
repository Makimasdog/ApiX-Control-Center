import {rejectUnsupportedLimits} from '../../dist/src/execution/task-limits.js';
import { ToolError } from '../../dist/src/assistant/tool-governance.js';
import { readBody } from './http-body.mjs';

export async function handleAgentRequest({ request, pathname, send }, agent) {
  const { authenticateAgent, agentTeam, receiveAgentMessages, invokeAgentTool,
    sendAgentMessage, superviseWorkerMessage, handleAgentMessage } = agent;
  const workerIdentity=()=>{try{return authenticateAgent(request.headers.authorization);}catch(error){if(pathname.startsWith('/api/agent/tools/'))throw new ToolError('AGENT_UNAUTHORIZED','运行凭据无效或已结束','request_owner',{},401);throw error;}};
  let actor = workerIdentity();
  if (pathname === '/api/agent/team' && request.method === 'GET') { send(200, agentTeam(actor.project_id,actor.task_id)); return; }
  if (pathname === '/api/agent/messages' && request.method === 'GET') { send(200, receiveAgentMessages(actor)); return; }
  if (request.method !== 'POST' || request.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('Unsupported request');
  const body=await readBody(request,30000);
  // 收 body 期间已经 await 过,令牌或其授权状态可能在这段空档里变化,动手前再校验一次(TOCTOU 防护)。
  const input = JSON.parse(body || '{}');
  rejectUnsupportedLimits(input);
  actor = workerIdentity();
  if(/^\/api\/agent\/tools\/[a-zA-Z]\w{0,119}$/.test(pathname)){send(200,await invokeAgentTool(actor,pathname.split('/')[4],input));return;}
  if (pathname === '/api/agent/messages') {
    const message = sendAgentMessage(actor,input);
    send(200,message);
    void superviseWorkerMessage(message.id).catch(error => process.stderr.write(`ApiX guidance: ${error.message}\n`));
    return;
  }
  const match = /^\/api\/agent\/messages\/([^/]+)\/(ack|complete|nack)$/.exec(pathname);
  if (match) { send(200,handleAgentMessage(actor,match[1],match[2],input)); return; }
  if(pathname.startsWith('/api/agent/tools/'))throw new ToolError('TOOL_NOT_FOUND','工具路径无效','correct_input',{},404);
  throw new Error('Unknown Agent operation');
}
