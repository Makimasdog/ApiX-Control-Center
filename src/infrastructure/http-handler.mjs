import {rejectUnsupportedLimits} from '../../dist/src/execution/task-limits.js';
import { errorInfo, ToolError } from '../../dist/src/assistant/tool-governance.js';
import { readBody } from './http-body.mjs';
import { handleAgentRequest } from './agent-http.mjs';
import { handleProjectTools } from './project-tools-http.mjs';
import { serveStatic } from './static-http.mjs';

function sendJson(request,response,status,value){
  if(!request.complete&&(Number(request.headers['content-length'])>0||request.headers['transfer-encoding'])){response.setHeader("Connection","close");request.resume();}
  response.writeHead(status,{ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

export function createHttpHandler({ root, port, ownerAccess, apiRoutes, agent, projectTools }) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  return async function handleRequest(request, response) {
    let url, pathname;
    try {
      url = new URL(request.url ?? '/', 'http://localhost');
      pathname = decodeURIComponent(url.pathname);
    } catch {
      response.writeHead(400);
      response.end('Bad request');
      return;
    }
    const api = pathname.startsWith('/api/');
    if ((api || pathname === '/' || pathname === '/index.html') && !hosts.has(request.headers.host)) {
      response.writeHead(403);
      response.end('Forbidden host');
      return;
    }
    if (!api) return serveStatic(request, response, pathname, root, ownerAccess);
    const origin = request.headers.origin;
    if (origin && origin !== `http://${request.headers.host}`) { response.writeHead(403); response.end("Forbidden origin"); return; }
    const send=(status,value)=>sendJson(request,response,status,value);
    try {
      if(pathname==='/api/owner/login'&&request.method==='POST'){
        const raw=await readBody(request,1000);
        if(!ownerAccess.equals(JSON.parse(raw).token)){send(401,{error:'需要本机所有者令牌',code:'OWNER_REQUIRED',retryable:false});return;}
        response.setHeader('Set-Cookie',ownerAccess.cookie());send(200,{connected:true});return;
      }
      const context = { request, pathname, query: url.searchParams, send };
      if (pathname.startsWith('/api/agent/')) {
        await handleAgentRequest(context, agent);
        return;
      }
      if (!ownerAccess.authorized(request)) {
        send(401, { error: '需要本机所有者身份', code: 'OWNER_REQUIRED', retryable: false });
        return;
      }
      if (await handleProjectTools(context, projectTools)) return;
      await dispatchRoute(context, response, apiRoutes, ownerAccess);
    // 【统一错误出口】接口处理中任何抛错都在这里收口:数据库/运行时缺陷是 500;ToolError 用自带状态码;其余业务错误 400。
    } catch (error) {
      if(!(error instanceof ToolError)&&(error instanceof TypeError||error instanceof ReferenceError||/^(?:ERR_SQLITE|SQLITE_)/.test(error.code??''))){
        process.stderr.write(`ApiX HTTP: ${error.stack??error.message}\n`);
        send(500,{error:'服务端内部错误，请查看本机日志',code:'INTERNAL_ERROR',retryable:false});
      }else{
        const failure=pathname.startsWith('/api/agent/tools/')&&!(error instanceof ToolError)?new ToolError('INVALID_ARGUMENTS','工具请求格式无效','correct_input'):error;
        if (failure instanceof ToolError) {
          send(failure.status, { error: failure.message, ...errorInfo(failure) });
        } else {
          const status = Number.isInteger(failure?.statusCode) && failure.statusCode >= 400 && failure.statusCode < 500
            ? failure.statusCode
            : 400;
          send(status, {
            error: failure.message,
            ...(typeof failure?.code === 'string' ? { code: failure.code } : {}),
            ...(failure?.details !== undefined ? { details: failure.details } : {}),
          });
        }
      }
    }
  };
}

async function dispatchRoute({ request, pathname, query, send }, response, apiRoutes, ownerAccess) {
  let knownPath = false;
  for (const route of apiRoutes) {
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    knownPath = true;
    if (route.method !== request.method) continue;
    if (route.strictOwner && !ownerAccess.verified(request)) {
      return send(401, {error:'需要本机所有者身份',code:'OWNER_REQUIRED',retryable:false});
    }
    if (route.method === 'POST' && request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return send(405, { error: 'Unsupported request' });
    }
    const raw = route.limit ? await readBody(request, route.limit[0], route.limit[1]) : '';
    if (route.legacy && process.env.APIX_LEGACY_API !== '1') {
      return send(409, { error: '请在 ApiX“主对话”澄清并确认需求后安排任务' });
    }
    const body = route.limit ? JSON.parse(raw || '{}') : undefined;
    route.beforePost?.({req:request,body});
    if (!/^\/api\/assistant\/sessions\/[^/]+\/(?:channel-messages|messages|tasks)$/.test(pathname)) rejectUnsupportedLimits(body);
    const value = await route.handler({
      req: request, res: response, m: match, query, send,
      body,
    });
    if (!route.raw) send(200, value);
    return;
  }
  if (knownPath) send(405, { error: 'Unsupported request' });
  else send(404, { error: 'Not found' });
}
