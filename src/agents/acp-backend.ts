import {randomUUID} from 'node:crypto';
import type {RunHandle,RuntimeInput,RuntimeTransportEvent} from './runtime-contract.js';
import {runtimeError} from './runtime-contract.js';
import {nativeQuestions,runtimeChannel,stopRuntimeTree} from './native-runtime.js';
import {createAcpTransport} from './acp-client.js';

/**
 * ACP stdio backend：initialize → session/new（或 session/load）→ session/prompt。
 *
 * 只实现探针实测过的子集：
 *   - 文本流（agent_message_chunk）、工具调用状态、审批（session/request_permission）、
 *     回合用量与终态（stopReason）。
 *   - 宿主不提供 fs/* 与 terminal/*；任何未声明的宿主请求都回 -32601。
 *   - 补充消息只在回合之间排队；没有并发 steering 语义，故 capabilities.steer=false。
 *   - 原生延续走 session/load，加载期间的回放通知丢弃，避免历史被当成新输出。
 *   - mcpServers 只用于注入 ApiX 自己的委托桥（A2）；注入与否由受信 ACP 配置的 acceptsMcp 决定。
 */
export interface AcpProbeSummary{protocolVersion:number|null;agentName:string|null;agentVersion:string|null;loadSession:boolean}
export interface AcpMcpServer{name:string;command:string;args:string[];env:{name:string;value:string}[]}
const TOOL_STATUS:Record<string,string>={pending:'pending',in_progress:'执行中',completed:'completed',failed:'failed'};

export function openAcpRuntime(input:RuntimeInput,onProbe?:(summary:AcpProbeSummary)=>void):RunHandle{
  const channel=runtimeChannel(),questions=nativeQuestions(channel);
  const mcpServers=input.mcpServers??[];
  let sessionId='',turnId='',output='',stopping=false,done=false,loading=false,busy=false;
  const startedTools=new Set<string>(),queued:{messageId:string;content:string}[]=[];
  let closing:Promise<{evidence:'quiescent'|'unknown'}>|undefined;
  const transport=createAcpTransport({
    command:input.command,cwd:input.cwd,env:input.env,
    onStderr:text=>channel.emit({kind:'stderr',text}),
    onNotification:(method,params)=>{
      if(method==='session/update')void handleUpdate(params);
    },
    onRequest:(id,method,params)=>{
      if(method==='session/request_permission'){void handlePermission(id,params);return;}
      transport.respondError(id,-32601,'Unsupported host request');
      channel.runtime('runtime.error',{code:'ACP_UNEXPECTED_REQUEST',message:'ACP 请求了未声明的宿主能力：'+method});
    },
    onExit:(code,signal)=>{
      if(stopping||done)return;
      done=true;questions.cancel();busy=false;
      channel.runtime('runtime.error',{code:'NATIVE_DISCONNECTED',message:'ACP 进程意外退出，执行与后代停止待核对'});
      channel.emit({kind:'closed',code,signal,evidence:'unknown',outcome:'failed'});
    },
    onError:error=>failure(error),
  });
  function failure(error:unknown){
    if(done||stopping)return;
    const code=typeof (error as {code?:unknown})?.code==='number'?'ACP_REQUEST_ERROR':'NATIVE_RUNTIME_ERROR';
    channel.runtime('runtime.error',{code,message:error instanceof Error?error.message:'ACP 运行失败'});
    void finish(false);
  }
  function close(){return closing??=(async()=>{stopping=true;questions.cancel();const evidence=await stopRuntimeTree(transport.child,details=>channel.runtime('runtime.stop',details));done=true;transport.close();return {evidence};})();}
  async function finish(success:boolean){
    if(done)return;
    const result=await close();
    channel.emit({kind:'closed',code:transport.child.exitCode,signal:transport.child.signalCode,evidence:result.evidence,outcome:success?'completed':'failed'});
  }
  async function handleUpdate(params:Record<string,any>){
    if(stopping||done||loading)return;
    if(sessionId&&params.sessionId&&params.sessionId!==sessionId)return;
    const update=params.update??{};
    if(update.sessionUpdate==='agent_message_chunk'){
      const text=textOf(update.content);if(!text)return;
      output+=text;
      channel.runtime('output.delta',{turnId,text,nodeId:String(update.messageId??('acp:'+turnId))});
      return;
    }
    if(update.sessionUpdate==='tool_call'||update.sessionUpdate==='tool_call_update'){
      const id=String(update.toolCallId??'');if(!id)return;
      const status=String(update.status??'pending'),terminal=status==='completed'||status==='failed';
      const base={turnId,toolCallId:id,name:String(update.name??update.kind??'tool').slice(0,200),summary:String(update.title??update.kind??update.name??'').slice(0,1000)};
      if(terminal){startedTools.delete(id);channel.runtime('tool.finished',{...base,status:TOOL_STATUS[status]??status});}
      else if(!startedTools.has(id)){startedTools.add(id);channel.runtime('tool.started',{...base,status:TOOL_STATUS[status]??status});}
    }
  }
  async function handlePermission(id:number|string,params:Record<string,any>){
    if(stopping||done)return;
    if(sessionId&&params.sessionId&&params.sessionId!==sessionId){transport.respond(id,{outcome:{outcome:'cancelled'}});return;}
    const options=(Array.isArray(params.options)?params.options:[]).filter((o:any)=>o&&typeof o.optionId==='string').map((o:any)=>({optionId:String(o.optionId),kind:String(o.kind??''),name:String(o.name??'').slice(0,300)}));
    const tool=params.toolCall??{},summary=String(tool.title??tool.name??tool.kind??'工具操作').slice(0,1000);
    let answer:Record<string,any>;
    try{answer=await questions.ask('approval',{operation:'acp:request_permission',summary,options:options.map(o=>({optionId:o.optionId,name:o.name,kind:o.kind}))});}
    catch{return;}
    if(stopping||done){transport.respond(id,{outcome:{outcome:'cancelled'}});return;}
    // 只接受一次性选项：allow_always / reject_always 会越过宿主逐次审批，回退为当场取消。
    const approved=answer.decision==='approve';
    const chosen=approved?options.find(o=>o.kind==='allow_once'):options.find(o=>o.kind==='reject_once');
    transport.respond(id,chosen?{outcome:{outcome:'selected',optionId:chosen.optionId}}:{outcome:{outcome:'cancelled'}});
  }
  async function startTurn(content:string,messageId?:string){
    if(stopping||done)throw runtimeError('RUN_NOT_ACTIVE','运行已关闭');
    busy=true;turnId=randomUUID();output='';
    channel.runtime('turn.started',{turnId,messageId});
    const result=await transport.request('session/prompt',{sessionId,prompt:[{type:'text',text:content}]},0);
    busy=false;
    if(stopping||done)return;
    if(output)channel.emit({kind:'output',text:output});
    const stopReason=String(result?.stopReason??'end_turn'),usage=result?.usage??{};
    channel.runtime('usage.updated',{turnId,basis:'turn',source:'acp',usage:{input_tokens:usage.inputTokens,output_tokens:usage.outputTokens,cache_read_input_tokens:usage.cachedReadTokens,cache_creation_input_tokens:usage.cachedWriteTokens}});
    const success=stopReason==='end_turn';
    channel.runtime('turn.finished',{turnId,status:success?'completed':stopReason==='cancelled'?'cancelled':'failed'});
    if(success&&queued.length){const next=queued.shift()!;channel.runtime('message.delivery',{messageId:next.messageId,state:'accepted',mode:'queue'});await startTurn(next.content,next.messageId);return;}
    await finish(success);
  }
  /**
   * 会话导入的二次验证：宿主在导入时已用 session/list 查过一次，
   * 这里在真正 load 前再查一次，确认该会话仍由同一代理按同一 cwd 返回。
   * 只接受精确命中的 cwd；代理返回的 cwd 与运行目录不一致即拒绝，不猜。
   */
  async function verifyListed(sessionId:string){
    const listed=await transport.request('session/list',{cwd:input.cwd},60000);
    const match=(Array.isArray(listed?.sessions)?listed.sessions:[]).find((item:any)=>item?.sessionId===sessionId);
    if(!match)throw runtimeError('RUNTIME_INCOMPATIBLE','导入的会话已不在当前工作目录的 ACP 会话列表中，已拒绝延续');
    if(String(match.cwd??'')!==input.cwd)throw runtimeError('RUNTIME_INCOMPATIBLE','导入的会话工作目录与本次运行不一致，已拒绝延续');
  }
  async function initialize(){
    const initialized=await transport.request('initialize',{protocolVersion:1,clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false}},60000);
    const info=initialized?.agentInfo??{},caps=initialized?.agentCapabilities??{};
    channel.runtime('runtime.version',{executorVersion:info.version??null,sdkVersion:info.name??null});
    onProbe?.({protocolVersion:Number.isSafeInteger(initialized?.protocolVersion)?initialized.protocolVersion:null,agentName:info.name??null,agentVersion:info.version??null,loadSession:caps.loadSession===true});
    if(input.resumeSessionId){
      if(caps.loadSession!==true)throw runtimeError('RUNTIME_INCOMPATIBLE','此 ACP 代理未声明会话加载能力，不能原生延续');
      if(input.verifyResumedSession)await verifyListed(input.resumeSessionId);
      loading=true;
      try{await transport.request('session/load',{sessionId:input.resumeSessionId,cwd:input.cwd,mcpServers},60000);}
      finally{loading=false;}
      sessionId=input.resumeSessionId;
      channel.runtime('runtime.bound',{nativeSessionId:sessionId});
    }else{
      const created=await transport.request('session/new',{cwd:input.cwd,mcpServers},60000);
      sessionId=String(created?.sessionId??'');
      if(!sessionId)throw new Error('ACP 会话未返回 sessionId');
      channel.runtime('runtime.bound',{nativeSessionId:sessionId});
    }
    await startTurn(input.prompt);
  }
  void initialize().catch(failure);
  return {
    events:channel.events,
    get pid(){return transport.pid;},
    isActive:()=>!done,
    closeInput:()=>{},
    close,
    answer:questions.answer,
    interrupt(){
      if(stopping||done)return;
      if(sessionId&&busy){try{transport.notify('session/cancel',{sessionId});}catch{/* 进程可能已退出 */}}
      void close().then(result=>channel.emit({kind:'closed',code:transport.child.exitCode,signal:transport.child.signalCode,evidence:result.evidence,outcome:'cancelled'}));
    },
    async send(message){
      if(stopping||done)throw runtimeError('RUN_NOT_ACTIVE','运行已关闭');
      if(message.mode!=='queue')throw runtimeError('RUNTIME_UNSUPPORTED','ACP 接入仅支持排队补充',400);
      queued.push({messageId:message.messageId,content:message.content});
      return {state:'queued'};
    },
  };
}
function textOf(content:unknown):string{
  if(typeof content==='string')return content;
  if(content&&typeof content==='object'&&!Array.isArray(content)){const value=(content as {text?:unknown}).text;return typeof value==='string'?value:'';}
  return '';
}
