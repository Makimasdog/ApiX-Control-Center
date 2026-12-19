import {modelCatalog} from './model-catalog.mjs';

import {createHash} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {dataDirectory} from './client.mjs';

const endpoint='/api/agent-providers';

export async function resolveModelTarget(client,current,wanted){
  const model=String(wanted??'').trim();
  if(!model||model.length>200||/\p{Cc}/u.test(model))throw Error('模型 ID 无效');
  return targetFromCatalog(await modelCatalog(client,current),model);
}

function targetFromCatalog(catalog,model){
  const matches=catalog.filter(m=>m.target.model===model);
  const local=matches.find(m=>m.current)||matches.find(m=>m.onConnection&&m.available);
  if(local?.available)return local.target;
  const available=matches.filter(m=>m.available);
  if(available.length>1)throw Error('多个供应商提供同名模型，请在 /model 中选择具体连接');
  if(available.length)return available[0].target;
  if(matches.length)throw Error(matches[0].reason||'此模型不可用，请检查 /providers');
  return {model};
}

// 只持久化排序指纹。历史记录不能生成保存请求，也不包含明文地址或手填内容。
function recentModels(port,current){
  const file=Number.isInteger(port)&&join(dataDirectory(),`tui-models-${port}.json`);
  let keys=[];
  if(file)try{
    const data=JSON.parse(readFileSync(file,'utf8'));
    if(Array.isArray(data))keys=data.filter(k=>typeof k==='string'&&/^[a-f0-9]{64}$/.test(k)).slice(0,6);
  }catch{/* 首次使用或偏好不可读 */}
  function key(m){
    const {provider,baseUrl,apiType}=current.settings;
    const route=m.profileId?[m.profileId,m.profileVersion]:[provider,baseUrl,apiType];
    return createHash('sha256').update(JSON.stringify([route,m.target.model])).digest('hex');
  }
  return {
    rank:m=>m.available?keys.indexOf(key(m)):-1,
    remember(m){
      if(!file||!m?.available)return;
      const id=key(m);
      try{
        mkdirSync(dataDirectory(),{recursive:true});
        writeFileSync(file,JSON.stringify([id,...keys.filter(k=>k!==id)].slice(0,6)),{mode:0o600});
      }catch{/* 偏好写入失败不影响会话 */}
    },
  };
}

async function add(client,ui,connections){
  const {providers}=await client.get('/api/manager/providers');
  return ui.addProvider(providers,async payload=>{
    if(connections.providers.some(p=>p.name?.trim().toLowerCase()===payload.name.trim().toLowerCase()))
      throw Object.assign(Error('供应商重名'),{code:'DUPLICATE_PROVIDER'});
    if(payload.model)return client.post(endpoint,payload);
    try{
      if(connections.supportsDiscovery)return await client.post(`${endpoint}/discover`,payload,{timeout:30000});
      // 旧服务仅接受一个默认模型，发现列表后仍由原接口保存连接。
      const {discoverModels}=await import('../models/provider-discovery.mjs');
      const models=await discoverModels(payload);
      if(!models[0]?.id)throw Error('无可用模型');
      const saved=await client.post(endpoint,{...payload,model:models[0].id});
      return {...saved,models,legacy:true};
    }catch{
      throw Object.assign(new Error('未能获取模型或保存连接'),{code:'DISCOVERY_FAILED'});
    }
  });
}

export async function manageModels(context,saveModel,applyModel,action=''){
  const {client,state,ui,info,problem}=context;
  if(action==='add'&&!ui.interactive)return problem('添加供应商需要交互终端');
  let quick=!action;
  let notice='',focus='',first=action==='add',showPresets=false;
  const temporary=new Map();
  for(;;){
    const [current,connections]=await Promise.all([client.conversationModel(state.sessionId),client.get(endpoint)]);
    for(const p of connections.providers){
      const temp=temporary.get(p.id);
      if(temp&&temp.version===p.version)p.models=temp.models;
    }
    const catalog=await modelCatalog(client,current,connections);
    for(const m of catalog){
      const temp=temporary.get(m.profileId);
      if(temp&&temp.version===m.profileVersion&&m.target.model!==temp.model){
        m.available=false;
        m.reason='旧服务只保存首个模型，请升级并重启 ApiX 服务';
      }
    }
    const models=showPresets?catalog:catalog.filter(m=>!m.preset);
    const recent=recentModels(context.port??client.port,current);
    for(const m of models)m.recent=recent.rank(m);
    const initialIndex=focus?models.findIndex(m=>m.profileId===focus):-1;
    const legacy=!current.supportsProviderSelection&&models.some(m=>m.profileId&&!m.onConnection);
    const choice=first?{addProvider:true}:await ui.pickModel({quick,models,followsManager:current.followsManager,initialIndex,
      notice:notice||(legacy?'旧服务仅支持当前连接，请升级并重启 ApiX 服务后切换供应商':'')});
    first=false;
    if(!choice)return info(notice||'已取消');
    if(choice.manage||choice.addProvider||choice.togglePresets||choice.refresh||choice.remove)quick=false;
    if(choice.manage)continue;
    if(choice.togglePresets){showPresets=!showPresets;notice=showPresets?'显示内置预设 · × 表示不可选':'仅显示当前配置与已保存连接';continue;}
    if(choice.global)return saveModel(current,{useGlobal:true});
    if(choice.manual){
      const typed=(await ui.ask('输入模型 ID · 未收录的模型使用当前连接'))?.trim();
      if(!typed)return info('已取消');
      // 旧服务重新查询时只返回首个模型，先检查本次发现的完整目录。
      try{targetFromCatalog(catalog,typed);}catch(error){return problem(error.message);}
      const saved=await applyModel(typed,current);
      if(saved?.settings)recent.remember(models.find(m=>m.target.model===saved.settings.model&&
        (m.target.providerId??null)===(saved.selectedProviderId??null)&&
        (m.target.providerVersion??null)===(saved.selectedProviderVersion??null)));
      return saved;
    }
    if(choice.addProvider){
      const saved=await add(client,ui,connections);
      if(!saved){notice='已取消添加';continue;}
      focus=saved.id;
      if(saved.legacy)temporary.set(saved.id,saved);
      notice=`已添加 ${client.safe(saved.name)} · ${saved.models?.length||1} 个模型`+
        (saved.legacy?' · 旧服务只保存首个模型，请升级并重启 ApiX 服务':
          !current.supportsProviderSelection?' · 旧服务不支持切换，请升级并重启 ApiX 服务':' · Enter 选用');
      continue;
    }
    if(choice.remove||choice.refresh){
      const {id,version}=choice.remove||choice.refresh;
      const p=connections.providers.find(item=>item.id===id&&item.version===version);
      if(!p){notice='连接已变化，请重新选择';continue;}
      focus=id;
      if(choice.remove){
        if(current.selectedProviderId===id||connections.agents?.some(a=>a.providerId===id)){
          notice='连接正在使用，请先切换会话、应用默认或员工绑定';continue;
        }
        try{
          await client.post(`${endpoint}/remove`,{id,version});
          notice=`已删除连接 ${client.safe(p.name)}`;focus='';temporary.delete(id);
        }catch(error){notice=error.status===400?'删除失败，连接仍在使用或版本已变更':'删除失败，请检查服务连接';}
      }else if(!connections.supportsDiscovery)notice='当前服务不支持已保存连接刷新，请启动新版 ApiX 服务';
      else{
        info(`正在刷新 ${client.safe(p.name)} 的模型目录…`);
        try{
          const saved=await client.post(`${endpoint}/discover`,{id,version},{timeout:30000});
          notice=`已刷新 ${client.safe(p.name)} · ${saved.models.length} 个模型`;
        }catch{notice='刷新失败，已保留原目录。请检查地址、协议和授权';}
      }
      continue;
    }
    const selected=models[choice.index];
    if(!selected?.available)return problem(selected?.reason||'此模型不可用');
    const saved=await saveModel(current,{...selected.target,reasoningEffort:choice.effort??''});
    if(saved!==false)recent.remember(selected);
    return saved;
  }
}
