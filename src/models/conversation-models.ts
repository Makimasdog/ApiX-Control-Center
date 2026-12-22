/**
 * 对话模型配置 - 管理不同对话场景的模型参数与思考强度
 *
 * 所属层级：模型层（src/models/）
 * 核心功能：
 *   1. modelCatalog() 根据当前设置匹配提供商并列出可用模型
 *   2. supportedEfforts() 判断当前模型支持的思考强度级别
 *   3. reasoningParameters() 将思考强度转换为各协议的请求参数
 *   4. createConversationModels() 创建对话模型的 CRUD 操作，持久化到 SQLite
 * 依赖关系：
 *   - 依赖 model-providers.ts 获取提供商配置和验证逻辑
 *   - 依赖 model-backend.ts 的 ModelSettings 类型
 *   - 被 src/coordination/ 层调用以管理对话级模型设置
 */
import type {Store} from '../coordination/contracts.js';
import {BUILTIN_PROVIDERS,getProviderConfig,validateModelConfig} from './model-providers.js';
import type {ModelSettings} from './model-backend.js';

import {ensureModuleSchema} from '../infrastructure/schema.js';

/**
 * modelCatalog - 根据当前模型设置匹配提供商，返回可用模型列表
 * @param settings - 当前模型配置
 * @returns { providerName, models } - 提供商名称和模型列表
 */
export function modelCatalog(settings:ModelSettings){
  const preset=getProviderConfig(settings.provider);
  const base=settings.baseUrl||preset?.baseUrl||'';
  let host='';try{host=new URL(base).hostname;}catch{}
  const provider=BUILTIN_PROVIDERS.find(p=>p.id===settings.provider||host==='api.deepseek.com'&&p.id==='deepseek'||p.baseUrl.replace(/\/+$/,'')===base.replace(/\/+$/,''));
  const models=(provider?.models??[]).map(m=>({id:m.id,name:m.name}));
  if(settings.model&&!models.some(m=>m.id===settings.model))models.unshift({id:settings.model,name:settings.model});
  return {providerName:provider?.name??(host||'自定义供应商'),models};
}
/**
 * supportedEfforts - 返回当前模型支持的思考强度级别列表
 * 目前仅 DeepSeek 的特定模型支持思考强度调节
 * @param settings - 当前模型配置
 * @returns 支持的强度级别数组，如 ['none','low','high','max']；不支持则返回空数组
 */
export function supportedEfforts(settings:ModelSettings):string[]{
  let host='';try{host=new URL(settings.baseUrl||getProviderConfig(settings.provider)?.baseUrl||'').hostname;}catch{}
  if(host==='api.deepseek.com'&&['deepseek-flash','deepseek-v4-pro'].includes(settings.model)&&['openai-completions','openai-responses','anthropic-messages'].includes(settings.apiType))return ['none','low','high','max'];
  // Unknown gateways may expose different capabilities; never guess their parameters from a model name.
  return [];
}
/**
 * reasoningParameters - 将思考强度设置转换为各 API 协议的请求参数
 * @param settings - 当前模型配置（含 reasoningEffort）
 * @returns 需要合并到请求体中的参数对象
 */
export function reasoningParameters(settings:ModelSettings):Record<string,unknown>{
  const effort=settings.reasoningEffort;if(!effort)return {};
  if(!supportedEfforts(settings).includes(effort))throw new Error('当前供应商或模型不支持此思考强度');
  if(settings.apiType==='openai-responses')return {reasoning:{effort}};
  if(settings.apiType==='anthropic-messages')return {thinking:{type:effort==='none'?'disabled':'enabled'},...(effort==='none'?{}:{output_config:{effort}})};
  return {thinking:{type:effort==='none'?'disabled':'enabled'},...(effort==='none'?{}:{reasoning_effort:effort})};
}
/**
 * ProviderProfile - 服务端已保存的供应商配置（宿主内部视图）
 * keyRef 只是密钥在凭据存储中的引用名，绝不包含密钥值。
 * models 是服务端读取到的模型目录（手填连接只有它自己那一个模型），会话可从中任选。
 */
export type ProviderProfile={id:string;version:number;name:string;model:string;baseUrl:string;apiType:string;authHeader?:string;contextWindow?:number|null;keyRef?:string|null;models?:{id:string;name:string;contextWindow?:number|null}[]};
/** 供应商选择记录：只记身份与选择时的版本，不记地址与凭据（它们在冻结的设置里）。 */
type ProviderSelection={id:string;version:number};
/** 落库的设置：模型设置加上“本会话明确选中的供应商”元数据。 */
type StoredSettings=ModelSettings&{providerSelection?:ProviderSelection};
/** unwrap - 把落库的设置拆成对外的模型设置和选中供应商身份。 */
function unwrap(stored:StoredSettings){
  if(!stored.providerSelection)return {settings:stored as ModelSettings,selection:null};
  const {providerSelection,...settings}=stored;
  return {settings:settings as ModelSettings,selection:providerSelection};
}
/**
 * createConversationModels - 创建对话模型配置的 CRUD 操作集合
 * 将每个对话的模型设置持久化到 SQLite 的 conversation_models 表
 * @param deps - 数据库存储依赖
 * @param defaults - 获取全局默认模型设置的函数
 * @param provider - 取出一条已保存且与 ApiX 兼容的供应商配置；未注入时不允许按供应商选择
 * @returns { get, save, initialize } 三个操作方法
 */
export function createConversationModels(deps:Store,defaults:()=>ModelSettings,provider?:(id:string,previewId?:string)=>ProviderProfile){
  const {db,row,now}=deps;
  // 创建对话模型配置表，复合主键为 (kind, session_id)
  ensureModuleSchema(db, "models-conversation-models");
  ensureModuleSchema(db, "models-conversation-models-2");

  /**
   * get - 获取指定对话的模型配置，不存在则自动初始化
   * @param kind - 对话类型（如 'session'、'task'）
   * @param id - 会话 ID
   * @returns 模型设置、版本号、提供商名称、可用模型列表，以及本会话明确选中的供应商标识
   */
  function get(kind:string,id:string){
    const read=()=>row<{settings:string;version:number}>('SELECT settings,version FROM conversation_models WHERE kind=? AND session_id=?',kind,id);
    let saved=read();
    if(!saved){initialize(kind,id);saved=read();}
    const followsManager=(kind==='assistant'&&(!saved||saved.version===1))||!!row('SELECT 1 FROM conversation_model_links WHERE kind=? AND session_id=?',kind,id);
    const current=followsManager?defaults():null;
    const currentJson=current?JSON.stringify(current):null;
    if(saved&&currentJson!==null&&saved.settings!==currentJson){
      const version=saved.version+1;
      write(kind,id,currentJson,version,true);
      saved={settings:currentJson,version};
    }
    const stored=saved?JSON.parse(saved.settings) as StoredSettings:current??defaults();
    const {settings,selection}=unwrap(stored);
    return {settings,version:saved?.version??0,...modelCatalog(settings),efforts:supportedEfforts(settings),followsManager,
      // 选中的供应商身份只能由记录提供，不能靠相同模型名反推；沿用全局时为空。
      selectedProviderId:selection?.id??null,selectedProviderVersion:selection?.version??null};
  }

  /**
   * initialize - 为对话初始化默认模型配置（已存在则跳过）
   * @param kind - 对话类型
   * @param id - 会话 ID
   * @param settings - 初始设置，默认使用全局配置
   */
  function initialize(kind:string,id:string,settings=defaults()){if(!settings.model)return;db.prepare('INSERT OR IGNORE INTO conversation_models(kind,session_id,settings,version,updated_at) VALUES (?,?,?,1,?)').run(kind,id,JSON.stringify(settings),now());}
  function write(kind:string,id:string,settings:string,version:number,following:boolean){
    // 版本 1 保留给“沿用全局”的初始化记录（get() 据此判断跟随全局），
    // 因此未初始化的空白会话第一次显式选择必须落在版本 2 以上，否则会被读回全局配置。
    const next=following?version:Math.max(version,2);
    db.exec('SAVEPOINT conversation_model_follow');
    try{
      db.prepare('INSERT INTO conversation_models(kind,session_id,settings,version,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(kind,session_id) DO UPDATE SET settings=excluded.settings,version=excluded.version,updated_at=excluded.updated_at').run(kind,id,settings,next,now());
      if(following)db.prepare('INSERT OR IGNORE INTO conversation_model_links(kind,session_id) VALUES (?,?)').run(kind,id);
      else db.prepare('DELETE FROM conversation_model_links WHERE kind=? AND session_id=?').run(kind,id);
      db.exec('RELEASE conversation_model_follow');
    }catch(error){db.exec('ROLLBACK TO conversation_model_follow;RELEASE conversation_model_follow');throw error;}
  }

  /**
   * saveProvider - 把会话切换到服务端已保存的供应商配置
   *
   * 只接受供应商引用（ID + 版本）和它目录里的模型；服务地址、协议、上下文窗口和
   * 凭据引用全部取自服务端配置，客户端提交的覆盖字段一律拒绝，避免会话被指向
   * 未经保存的连接或凭据。思考强度仍按该连接支持的能力校验。
   */
  function saveProvider(kind:string,id:string,previous:ReturnType<typeof get>,input:Record<string,unknown>){
    if(kind!=='assistant')throw new Error('只有助手会话支持切换已保存的供应商');
    if(!provider)throw new Error('当前服务没有可选的供应商配置来源');
    // 这些字段决定真实发包目标，只能来自服务端保存的供应商配置。
    for(const field of ['baseUrl','apiType','apiKeyEnv','apiKey','keyRef','contextWindow'])if(input[field]!==undefined)throw new Error('服务地址、协议、上下文窗口与凭据只能使用服务端保存的供应商配置');
    if(typeof input.model!=='string'||input.reasoningEffort!==undefined&&typeof input.reasoningEffort!=='string')throw new Error('模型与思考强度必须为字符串');
    if(input.previewId!==undefined&&typeof input.previewId!=='string')throw new Error('模型预览无效，请刷新模型');
    const saved=provider(String(input.providerId),input.previewId);
    if(input.providerVersion!==saved.version)throw new Error('供应商配置已变化，请刷新后重试');
    const model=String(input.model??'').trim()||String(saved.model??'').trim();
    if(!model||model.length>200||/[\x00-\x1f]/.test(model))throw new Error('模型 ID 无效');
    // 目录里的任一模型都可以选；手填连接没有目录，只认它自己保存的模型。
    const catalog=Array.isArray(saved.models)?saved.models:[];
    const chosen=catalog.find(item=>item?.id===model);
    if(!chosen&&(input.previewId!==undefined||model!==String(saved.model??'').trim()))throw new Error('只能选择该供应商保存的模型');
    // 上下文窗口跟着模型走：选了目录里的哪个模型就用它的窗口，其他模型缺省时不继承默认模型的窗口。
    const contextWindow=chosen?.contextWindow??(model===saved.model?saved.contextWindow??null:null);
    const settings:ModelSettings={provider:'apix-custom',model,baseUrl:String(saved.baseUrl??''),apiType:String(saved.apiType??''),apiKeyEnv:String(saved.keyRef??''),contextWindow,reasoningEffort:String(input.reasoningEffort??'').trim()};
    const validation=validateModelConfig(settings);if(!validation.valid)throw new Error(validation.error);
    reasoningParameters(settings);
    // 选中身份与冻结设置一起落库，重新打开时按 selectedProviderId 判断，不靠模型名推断。
    write(kind,id,JSON.stringify({...settings,providerSelection:{id:saved.id,version:saved.version}}),previous.version+1,false);
    return get(kind,id);
  }
  /**
   * save - 保存对话的模型配置，支持“沿用全局”“已保存供应商”和“自定义”三种模式
   * @param kind - 对话类型
   * @param id - 会话 ID
   * @param input - 用户提交的配置变更
   * @returns 更新后的完整配置
   */
  function save(kind:string,id:string,input:Record<string,unknown>){
    const storedVersion=row<{version:number}>('SELECT version FROM conversation_models WHERE kind=? AND session_id=?',kind,id)?.version??0;
    const previous=get(kind,id);
    if(input.version!==previous.version&&!(input.useGlobal===true&&previous.followsManager&&input.version===storedVersion))throw new Error('对话模型配置已变化，请刷新后重试');
    if(input.previewId!==undefined&&(!input.providerId||input.useGlobal===true))throw new Error('模型预览必须指定供应商');
    // 模式一：沿用全局配置
    if(input.useGlobal===true){
      const settings=defaults(),validation=validateModelConfig(settings);
      if(!settings.model||(!settings.baseUrl&&!getProviderConfig(settings.provider)?.baseUrl)||!validation.valid)throw new Error('请先保存有效的应用模型配置');
      write(kind,id,JSON.stringify(settings),previous.version+1,true);
      return get(kind,id);
    }
    // 模式二：从服务端已保存的供应商中选择；不依赖应用全局配置，空白会话也能直接选
    if(input.providerId!==undefined&&input.providerId!==null&&input.providerId!=='')return saveProvider(kind,id,previous,input);
    // 模式三：自定义模型设置
    if(!previous.settings.baseUrl&&!getProviderConfig(previous.settings.provider)?.baseUrl)throw new Error('请先在模型设置中配置供应商 API，再选择对话模型');
    if(typeof input.model!=='string'||input.reasoningEffort!==undefined&&typeof input.reasoningEffort!=='string')throw new Error('模型与思考强度必须为字符串');
    const model=String(input.model??'').trim(),reasoningEffort=String(input.reasoningEffort??'').trim();
    if(!model||model.length>200||/[\x00-\x1f]/.test(model))throw new Error('模型 ID 无效');
    const settings={...previous.settings,model,reasoningEffort,contextWindow:model===previous.settings.model?previous.settings.contextWindow:null};const validation=validateModelConfig(settings);if(!validation.valid)throw new Error(validation.error);
    reasoningParameters(settings);
    const providerSelection=previous.selectedProviderId?{id:previous.selectedProviderId,version:previous.selectedProviderVersion}:undefined;
    write(kind,id,JSON.stringify({...settings,providerSelection}),previous.version+1,false);
    return get(kind,id);
  }
  return {get,save,initialize};
}
