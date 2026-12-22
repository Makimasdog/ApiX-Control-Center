/**
 * 模型目录发现 - 读取 OpenAI / Anthropic 兼容供应商的模型列表
 *
 * 所属层级：模型层（src/models/）
 * 核心功能：
 *   1. discoverModels 发起一次 GET，把供应商返回的模型目录规范化为 [{id,name,contextWindow?}]
 *   2. 安全限制：只接受 HTTP(S) 地址、不跟随重定向、超时上限、响应大小上限、错误信息不含凭据
 *   3. 无状态：只做一次 HTTP 读取，不读写数据库，也不保存密钥——落库由调用方负责
 * 依赖关系：
 *   - 被 src/models/agent-providers.mjs 的 discover 调用（服务端保存前探一次目录）
 *   - 也被 TUI 客户端直接调用：旧版服务没有 /api/agent-providers/discover，客户端仍可自行读取目录
 *
 * 关键约束：
 *   - 模型 ID 原样保留（只裁剪首尾空白），不改写、不补全、不猜测
 *   - 凭据只出现在请求头里，不出现在 URL、日志或错误信息中
 */
/** 响应里允许出现的原始条目上限，防止供应商用超长数组耗尽内存 */
const MAX_ENTRIES=1000;
/** 规范化后保留的模型数量上限；目录、表单和请求体都要装得下，超出的忽略 */
export const MAX_DISCOVERED_MODELS=200;
/** 响应体字节上限（1MB），与本地模型目录读取保持同一口径 */
const RESPONSE_LIMIT=1024*1024;
/** 默认超时（8 秒）；单次发现必须在这个时间内收尾，避免占住请求线程 */
export const DISCOVERY_TIMEOUT_MS=8000;
/** 上下文窗口下限与上限，与供应商配置校验一致 */
const MIN_WINDOW=4096, MAX_WINDOW=1000000;
/** 各家网关对上下文窗口的字段命名不统一，逐个别名尝试，绝不从模型名推断 */
const WINDOW_FIELDS=['contextWindow','context_window','context_length','contextLength','max_context_length','max_input_tokens','input_token_limit'];

/** clean - 裁剪首尾空白并按长度截断；含控制字符时返回空串表示拒收 */
function clean(value){
  const text=typeof value==='string'?value.trim():'';
  return /[\x00-\x1f\x7f]/.test(text)?'':text;
}

/** modelId - 判断模型 ID 是否可用：非空、不超长、不以短横开头（防止被当成命令行参数） */
function modelId(value){const id=clean(value);return id&&id.length<=200&&!id.startsWith('-')?id:'';}

/** contextWindow - 读取上下文窗口；不在合理范围的字段视为未提供，而不是让整个目录失败 */
function contextWindow(entry){
  for(const field of WINDOW_FIELDS){
    const raw=entry[field];
    if(raw===undefined||raw===null||raw==='')continue;
    const value=typeof raw==='number'?raw:typeof raw==='string'&&/^\d+$/.test(raw.trim())?Number(raw.trim()):NaN;
    if(Number.isSafeInteger(value)&&value>=MIN_WINDOW&&value<=MAX_WINDOW)return value;
  }
  return null;
}

/** normalizeBase - 校验并规范化供应商地址；带凭据、查询或片段的地址一律拒绝 */
function normalizeBase(baseUrl){
  const raw=typeof baseUrl==='string'?baseUrl.trim():'';
  if(!raw||raw.length>1000)throw new Error('供应商地址无效');
  let url;try{url=new URL(raw);}catch{throw new Error('供应商地址无效');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||raw.includes('?')||raw.includes('#'))throw new Error('地址仅支持 HTTP(S)，不能包含凭据、查询或片段');
  return url;
}

/** catalogEndpoint - 按协议拼出模型目录地址；Anthropic 的目录固定在 /v1/models 下 */
function catalogEndpoint(url,apiType){
  const path=url.pathname.replace(/\/+$/,'');
  const endpoint=new URL(url.href);
  endpoint.pathname=apiType==='anthropic-messages'?(/\/v1$/.test(path)?path+'/models':path+'/v1/models'):path+'/models';
  return endpoint;
}

/** authHeaders - 组装鉴权请求头；协议对应的凭据位置不同，缺凭据时不发空头 */
function authHeaders(apiType,apiKey,authHeader){
  const headers={Accept:'application/json'};
  const key=typeof apiKey==='string'?apiKey:'';
  if(apiType==='anthropic-messages'){
    headers['anthropic-version']='2023-06-01';
    if(key)if(authHeader==='bearer')headers.Authorization='Bearer '+key;else headers['x-api-key']=key;
  }else if(key)headers.Authorization='Bearer '+key;
  return headers;
}

/** readBody - 流式读取响应体并卡住字节上限，超限立即失败 */
async function readBody(response){
  const reader=response.body?.getReader();
  if(!reader)throw new Error('供应商没有返回模型目录内容');
  const decoder=new TextDecoder();
  let size=0,raw='';
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>RESPONSE_LIMIT)throw new Error('模型目录响应过大（最大 1MB）');
      raw+=decoder.decode(value,{stream:true});
    }
    raw+=decoder.decode();
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  return raw;
}

/** classify - 把底层网络异常翻译成不含地址与凭据的提示 */
function classify(error,timeoutMs){
  const chain=[];for(let current=error;current&&chain.length<4;current=current.cause)chain.push(String(current.message??''));
  if(error?.name==='TimeoutError'||chain.some(text=>/timeout/i.test(text)))return new Error(`读取模型目录超时（${Math.round(timeoutMs/1000)} 秒）`);
  if(chain.some(text=>/redirect/i.test(text)))return new Error('供应商模型目录发生重定向，已拒绝（避免把凭据发往其他地址）');
  return new Error('无法连接供应商模型目录，请检查地址与网络（不跟随重定向）');
}

/**
 * discoverModels - 读取一次供应商模型目录
 * @param {object} input - {baseUrl,apiType,apiKey,authHeader?,timeoutMs?}
 *   apiType 支持 openai-completions / openai-responses / anthropic-messages；
 *   authHeader 仅 Anthropic 协议有意义：bearer 走 Authorization，default 走 x-api-key
 * @returns {Promise<{id:string,name:string,contextWindow?:number}[]>} 规范化后的模型列表，按供应商顺序去重
 * @throws {Error} 地址/协议/密钥无效、超时、重定向、响应过大或目录为空时抛出（消息里不含凭据）
 */
export async function discoverModels({baseUrl,apiType,apiKey,authHeader,timeoutMs=DISCOVERY_TIMEOUT_MS}={}){
  const protocol=String(apiType??'');
  if(!['openai-completions','openai-responses','anthropic-messages'].includes(protocol))throw new Error('该协议不支持自动读取模型目录，请手动填写模型 ID');
  const key=typeof apiKey==='string'?apiKey:'';
  if(key&&/[\s\x00-\x1f\x7f]/.test(key))throw new Error('API Key 格式无效，请填写完整密钥且不要包含空格或换行');
  const endpoint=catalogEndpoint(normalizeBase(baseUrl),protocol);
  const limit=Number.isSafeInteger(timeoutMs)&&timeoutMs>0?timeoutMs:DISCOVERY_TIMEOUT_MS;
  let response;
  try{
    // redirect:'error' 让任何重定向直接失败，凭据不会被带到别的主机
    response=await fetch(endpoint,{method:'GET',headers:authHeaders(protocol,key,authHeader),signal:AbortSignal.timeout(limit),redirect:'error',cache:'no-store'});
  }catch(error){throw classify(error,limit);}
  if(!response.ok){
    await response.body?.cancel().catch(()=>{});
    throw Object.assign(new Error('供应商返回 HTTP '+response.status+'，无法读取模型目录（请检查密钥与协议）'),{status:response.status});
  }
  let payload;try{payload=JSON.parse(await readBody(response));}catch(error){throw error?.message?.startsWith('模型目录')?error:new Error('模型目录响应不是合法 JSON');}
  const entries=Array.isArray(payload?.data)?payload.data:Array.isArray(payload?.models)?payload.models:null;
  if(!entries)throw new Error('供应商返回的模型目录格式无法识别（缺少 data 列表）');
  if(entries.length>MAX_ENTRIES)throw new Error('供应商返回的模型目录超过 '+MAX_ENTRIES+' 项');
  const models=[],seen=new Set();
  for(const entry of entries){
    if(models.length>=MAX_DISCOVERED_MODELS)break;
    if(!entry||typeof entry!=='object')continue;
    const id=modelId(entry.id);
    if(!id||seen.has(id))continue;
    // Anthropic 用 display_name，OpenAI 用 name；都没有时退回 ID，绝不编造名字
    const name=clean(entry.display_name)||clean(entry.name)||id;
    // 供应商把收到的密钥回显成模型 ID/名称时丢弃该条目，避免密钥随配置落库并出现在接口响应里
    if(key&&(id.includes(key)||name.includes(key)))continue;
    seen.add(id);
    const window=contextWindow(entry);
    models.push(window?{id,name:name.slice(0,200),contextWindow:window}:{id,name:name.slice(0,200)});
  }
  if(!models.length)throw new Error('供应商模型目录里没有可用的模型 ID');
  return models;
}
