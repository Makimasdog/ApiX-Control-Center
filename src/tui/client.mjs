import {readFileSync} from 'node:fs';
import {turnFrames} from './turn-stream.mjs';
import {homedir} from 'node:os';
import {join} from 'node:path';

export const DEFAULT_PORT=4173;
const SECRET_NAME=/KEY|TOKEN|SECRET|PASSWORD/i;
const TOKEN_PATTERN=/^[a-zA-Z0-9_-]{32,128}$/;

export class ApiError extends Error{
  constructor(message,{status=0,code='',retryable=false}={}){
    super(message);
    this.name='ApiError';
    this.status=status;
    this.code=code;
    this.retryable=retryable;
  }
}

export function redactSecrets(text,env=process.env){
  let result=String(text??'');
  for(const [name,value] of Object.entries(env))
    if(SECRET_NAME.test(name)&&typeof value==='string'&&value.length>=6)result=result.split(value).join('<redacted>');
  return result.replace(/Bearer\s+[^\s"']+|\bsk-[\w-]{8,}|\b[\da-f]{64}\b/gi,'<redacted>')
    .replace(/([\w-]*(?:token|api[_-]?key|secret|password)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi,'$1<redacted>');
}

export function dataDirectory(env=process.env){
  return env.APIX_DATA_DIR||join(homedir(),'.apix-agent-os');
}

export function readOwnerToken(env=process.env){
  const fromEnv=env.APIX_OWNER_TOKEN;
  if(typeof fromEnv==='string'&&TOKEN_PATTERN.test(fromEnv))return fromEnv;
  try{
    const saved=JSON.parse(readFileSync(join(dataDirectory(env),'owner-access.json'),'utf8')).token;
    return typeof saved==='string'&&TOKEN_PATTERN.test(saved)?saved:null;
  }catch{return null;}
}

export function createClient({port=DEFAULT_PORT,timeoutMs=60000}={}){
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('端口无效');
  const origin=`http://127.0.0.1:${port}`;
  let token=null;

  async function once(method,url,body,timeout,signal){
    const headers={Accept:'application/json'};
    if(body!==undefined)headers['Content-Type']='application/json';
    if(token)headers.Authorization=`Bearer ${token}`;
    const response=await fetch(url,{method,headers,redirect:'error',signal:AbortSignal.any([AbortSignal.timeout(timeout),...(signal?[signal]:[])]),
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    const raw=await response.text();
    let data;
    try{
      data=raw?JSON.parse(raw):null;
    }catch{throw new ApiError('ApiX 未返回有效 JSON');}
    return {response,data};
  }

  async function request(method,path,{body,query,timeout=timeoutMs,signal}={}){
    const url=new URL(path,origin);
    if(url.origin!==new URL(origin).origin)throw new Error('仅支持本机 ApiX');
    for(const [name,value] of Object.entries(query??{}))
      if(value!==undefined&&value!==null&&value!=='')url.searchParams.set(name,String(value));
    let result;
    try{
      result=await once(method,url,body,timeout,signal);
      if(result.response.status===401&&result.data?.code==='OWNER_REQUIRED'&&!token){
        token=readOwnerToken();
        if(token)result=await once(method,url,body,timeout,signal);
      }
    }catch(error){
      if(error instanceof ApiError)throw error;
      if(error.name==='TimeoutError')throw new ApiError('ApiX 服务响应超时');
      throw new ApiError(`无法连接 ApiX 服务（${origin}）`);
    }
    if(!result.response.ok){
      const detail=typeof result.data?.error==='string'&&result.data.error?result.data.error:`ApiX 服务返回 HTTP ${result.response.status}`;
      throw new ApiError(redactSecrets(detail),{status:result.response.status,code:String(result.data?.code??''),retryable:result.data?.retryable===true});
    }
    return result.data;
  }

  const get=(path,query,signal)=>request('GET',path,{query,signal});
  const post=(path,body,options={})=>request('POST',path,{body:body??{},...options});
  const segment=value=>encodeURIComponent(String(value));

  return {
    port,
    origin,
    safe:text=>redactSecrets(token?String(text??'').replaceAll(token,'<redacted>'):text),
    get,
    post,
    async probe(){
      try{
        const response=await fetch(new URL('/api/manager/providers',origin),{headers:{Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(1500)});
        const data=await response.json();
        if(response.ok&&Array.isArray(data?.providers)||response.status===401&&data?.code==='OWNER_REQUIRED')return {up:true};
        return {up:false,code:'INVALID_SERVICE'};
      }catch(error){return {up:false,code:String(error?.cause?.code??error?.name??'CONNECTION_ERROR')};}
    },
    async projects(){
      const data=await get('/api/snapshot');
      if(!Array.isArray(data?.projects))throw new Error('ApiX 快照无效');
      return data.projects;
    },
    createProject:input=>post('/api/projects',input),
    sessions:projectId=>get('/api/assistant/sessions',{projectId}),
    session:(id,signal)=>get(`/api/assistant/sessions/${segment(id)}`,null,signal),
    async streamTurn(id,{projectId,version,signal,onFrame}){
      const url=new URL(`/api/assistant/sessions/${segment(id)}/stream`,origin);
      url.searchParams.set('projectId',projectId);url.searchParams.set('version',String(version));
      const controller=new AbortController();
      const combined=signal?AbortSignal.any([controller.signal,signal]):controller.signal;
      const headers={Accept:'text/event-stream'};
      let timer;
      const activity=()=>{clearTimeout(timer);timer=setTimeout(()=>controller.abort(),23000);};
      const open=()=>{
        if(token)headers.Authorization=`Bearer ${token}`;
        return fetch(url,{headers,redirect:'error',signal:combined});
      };
      try{
        timer=setTimeout(()=>controller.abort(),4500);
        let response=await open();
        if(response.status===401&&!token&&(await response.json()).code==='OWNER_REQUIRED'){
          token=readOwnerToken();
          if(token)response=await open();
        }
        if(!response.ok||!/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type')??''))
          throw new ApiError('当前服务未提供会话事件流',{status:response.status});
        activity();
        for await(const frame of turnFrames(response.body,version,combined,activity))await onFrame(frame);
        if(controller.signal.aborted&&!signal?.aborted)throw new ApiError('会话流心跳超时');
      }finally{clearTimeout(timer);controller.abort();}
    },
    events:(id,before,signal)=>get(`/api/assistant/sessions/${segment(id)}/events`,{before},signal),
    createSession:input=>post('/api/assistant/sessions',input),
    sendMessage:(id,content,requestId)=>post(`/api/assistant/sessions/${segment(id)}/messages`,{content,...(requestId?{requestId}:{})}),
    reply:(id,body)=>post(`/api/assistant/sessions/${segment(id)}/reply`,body),
    stopSession:id=>post(`/api/assistant/sessions/${segment(id)}/stop`),
    resumeSession:(id,body)=>post(`/api/assistant/sessions/${segment(id)}/resume`,body),
    compactSession:(id,body)=>post(`/api/assistant/sessions/${segment(id)}/compact`,body,{timeout:600000}),
    switchBot:(id,body)=>post(`/api/assistant/sessions/${segment(id)}/bot`,body),
    setWorkMode:(id,body)=>post(`/api/assistant/sessions/${segment(id)}/work-mode`,body),
    conversationModel:(id,signal)=>get(`/api/conversation-models/assistant/${segment(id)}`,null,signal),
    saveConversationModel:(id,body)=>post(`/api/conversation-models/assistant/${segment(id)}`,body),
    bots:()=>get('/api/bots'),
    teamRoles:()=>get('/api/team-roles'),
    skills:projectId=>get(`/api/projects/${segment(projectId)}/agent-skills`),
    setSkillEnabled:(projectId,skillId,body)=>post(`/api/projects/${segment(projectId)}/agent-skills/${segment(skillId)}/enabled`,body),
    gitStatus:projectId=>get(`/api/projects/${segment(projectId)}/git/status`),
    gitDiff:(projectId,{path,scope='unstaged'}={})=>get(`/api/projects/${segment(projectId)}/git/diff`,{path,scope}),
    gitLog:(projectId,{limit=20}={})=>get(`/api/projects/${segment(projectId)}/git/log`,{limit}),
    gitStage:(projectId,paths)=>post(`/api/projects/${segment(projectId)}/git/stage`,{paths}),
    gitUnstage:(projectId,paths)=>post(`/api/projects/${segment(projectId)}/git/unstage`,{paths}),
    gitCommit:(projectId,{message,expectedState})=>post(`/api/projects/${segment(projectId)}/git/commit`,{message,expectedState}),
    gitBranch:(projectId,{action,name})=>post(`/api/projects/${segment(projectId)}/git/branches`,{action,name}),
  };
}
