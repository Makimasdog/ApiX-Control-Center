import {createAcpTransport} from './acp-client.js';
import {stopRuntimeTree} from './native-runtime.js';
import type {Command} from './runtime-adapters.js';

/**
 * ACP 会话列表：导入历史前由宿主亲自查询，客户端只从这份结果里挑。
 *
 * 与 acp-backend 的差别：这里只做 initialize → session/list，随后终止进程；
 * 不加载会话、不消费历史，所以不会把过去的内容当成本轮输出。
 * 只保留 cwd 与本次运行完全一致的会话；代理返回的其他目录一律丢弃。
 */
export interface ListedSession {sessionId:string;title:string;updatedAt:string|null}

export async function listAcpSessions(input:{command:Command;cwd:string;env:NodeJS.ProcessEnv;timeoutMs?:number;signal?:AbortSignal}):Promise<{sessions:ListedSession[];loadSession:boolean}>{
  const {signal}=input;
  signal?.throwIfAborted();
  const timeout=input.timeoutMs??60000;
  const transport=createAcpTransport({
    command:input.command,cwd:input.cwd,env:input.env,
    // 列表阶段不该出现宿主请求；收到就明确拒绝，避免代理等待超时。
    onRequest:(id)=>transport.respondError(id,-32601,'Unsupported host request'),
  });
  const abort=()=>transport.close();
  signal?.addEventListener('abort',abort,{once:true});
  try{
    const initialized=await transport.request('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}},timeout);
    const listed=await transport.request('session/list',{cwd:input.cwd},timeout);
    const sessions=(Array.isArray(listed?.sessions)?listed.sessions:[]).flatMap((item:any)=>{
      if(!item||typeof item.sessionId!=='string'||!item.sessionId||String(item.cwd??'')!==input.cwd)return [];
      return [{sessionId:item.sessionId,title:String(item.title??'').slice(0,200),updatedAt:typeof item.updatedAt==='string'?item.updatedAt:null}];
    });
    return {sessions,loadSession:initialized?.agentCapabilities?.loadSession===true};
  }finally{
    await stopRuntimeTree(transport.child);
    signal?.removeEventListener('abort',abort);
    if(!signal?.aborted)transport.close();
    signal?.throwIfAborted();
  }
}
