import {spawn,type ChildProcess} from 'node:child_process';
import type {Command} from './runtime-adapters.js';

/**
 * ACP (Agent Client Protocol) 传输层：JSON-RPC over stdio，一行一帧。
 *
 * 只负责进程、分帧和请求/响应配对；语义（initialize / session/*）由 acp-backend 组装。
 * 未声明的宿主请求（fs/*、terminal/*）一律由 backend 回 -32601。
 */
export interface AcpTransportOptions {
  command:Command;cwd:string;env:NodeJS.ProcessEnv;
  onNotification?:(method:string,params:Record<string,any>)=>void;
  onRequest?:(id:number|string,method:string,params:Record<string,any>)=>void;
  onStderr?:(text:string)=>void;
  onExit?:(code:number|null,signal:NodeJS.Signals|null)=>void;
  onError?:(error:Error)=>void;
}
const MAX_FRAME_BYTES=2_000_000;

export function createAcpTransport({command,cwd,env,onNotification,onRequest,onStderr,onExit,onError}:AcpTransportOptions){
  const child:ChildProcess=spawn(command.executable,command.prefix,{cwd,env,windowsHide:true,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe']});
  const pending=new Map<string,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:ReturnType<typeof setTimeout>}>();
  let sequence=0,buffer='',ended=false;
  const fail=(error:Error)=>{for(const entry of pending.values()){if(entry.timer)clearTimeout(entry.timer);entry.reject(error);}pending.clear();};
  function write(value:unknown){if(ended||!child.stdin?.writable)throw new Error('ACP 连接已关闭');child.stdin.write(JSON.stringify(value)+'\n');}
  function request(method:string,params:unknown,timeoutMs=30000):Promise<any>{
    return new Promise((resolve,reject)=>{
      if(ended){reject(new Error('ACP 连接已关闭'));return;}
      const id=++sequence,key=String(id),entry:{resolve:(value:any)=>void;reject:(error:Error)=>void;timer?:ReturnType<typeof setTimeout>}={resolve,reject};
      if(timeoutMs>0)entry.timer=setTimeout(()=>{pending.delete(key);reject(new Error('ACP 请求超时：'+method));},timeoutMs);
      pending.set(key,entry);
      try{write({jsonrpc:'2.0',id,method,params});}catch(error){if(entry.timer)clearTimeout(entry.timer);pending.delete(key);reject(error as Error);}
    });
  }
  function notify(method:string,params:unknown){write({jsonrpc:'2.0',method,params});}
  function respond(id:number|string,result:unknown){write({jsonrpc:'2.0',id,result});}
  function respondError(id:number|string,code:number,message:string){write({jsonrpc:'2.0',id,error:{code,message}});}
  function settle(value:any){
    if(value.id===undefined)return false;
    const entry=pending.get(String(value.id));if(!entry)return false;
    if(entry.timer)clearTimeout(entry.timer);pending.delete(String(value.id));
    // 适配器的 JSON-RPC error 带 code 与 data，只留 message 会丢失区分额度、会话缺失的线索。
    if(value.error)entry.reject(acpRequestError(value.error));
    else entry.resolve(value.result);
    return true;
  }
  child.stdout?.setEncoding('utf8');child.stderr?.setEncoding('utf8');
  child.stdout?.on('data',(chunk:string)=>{
    buffer+=chunk;
    if(Buffer.byteLength(buffer)>MAX_FRAME_BYTES){onError?.(new Error('ACP 单帧超过 2MB'));return;}
    let index:number;
    while((index=buffer.indexOf('\n'))!==-1){
      const line=buffer.slice(0,index);buffer=buffer.slice(index+1);
      if(!line.trim())continue;
      let value:any;try{value=JSON.parse(line);}catch{onError?.(new Error('ACP 返回无效协议事件'));continue;}
      if(settle(value))continue;
      if(typeof value.method==='string'&&value.id!==undefined)onRequest?.(value.id,value.method,value.params??{});
      else if(typeof value.method==='string')onNotification?.(value.method,value.params??{});
    }
  });
  child.stderr?.on('data',(text:string)=>onStderr?.(String(text).slice(-4000)));
  child.stdin?.on('error',(error:Error)=>onError?.(error));
  child.on('error',(error:Error)=>onError?.(error));
  child.on('close',(code,signal)=>{ended=true;fail(new Error('ACP 连接已关闭'));onExit?.(code,signal);});
  return {
    child,
    get pid(){return child.pid??null;},
    request,notify,respond,respondError,
    close(){ended=true;fail(new Error('ACP 连接已关闭'));try{child.stdin?.end();}catch{/* 连接可能已被对端关闭 */}},
  };
}
export type AcpTransport=ReturnType<typeof createAcpTransport>;

/** ACP 适配器返回的 JSON-RPC error：保留数字 code，并把 data 摘成短串供诊断。 */
export class AcpRequestError extends Error{
  code:number|null;data:string|null;
  constructor(message:string,code:number|null,data:string|null){super(message);this.name='AcpRequestError';this.code=code;this.data=data;}
}
function acpRequestError(error:any):AcpRequestError{
  const message=String(error?.message??'ACP 请求被拒绝');
  const code=Number.isSafeInteger(error?.code)?error.code:null;
  let data:string|null=null;
  if(error?.data!==undefined){try{data=JSON.stringify(error.data).slice(0,600);}catch{data=null;}}
  return new AcpRequestError(code===null?message:`${message}（code ${code}）`,code,data);
}
