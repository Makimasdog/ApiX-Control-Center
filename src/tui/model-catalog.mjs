import {safe} from './layout.mjs';

const base=url=>String(url||'').replace(/\/+$/,'');
function category(model,efforts){
  if(efforts.length||/推理/.test(model.description||''))return '推理';
  if(/编程|代码/.test(model.description||''))return '代码';
  return '对话';
}

export async function modelCatalog(client,current,connections){
  const [{providers:presets},profiles,{supportedEfforts}]=await Promise.all([
    client.get('/api/manager/providers'),connections??client.get('/api/agent-providers'),
    import('../../dist/src/models/conversation-models.js'),
  ]);
  const settings=current.settings;
  const active=presets.find(p=>base(settings.baseUrl)?base(p.baseUrl)===base(settings.baseUrl):settings.provider&&p.id===settings.provider);
  const models=[];
  const clean=value=>safe(client.safe?client.safe(value??''):value).replace(/\s+/gu,' ').trim();
  function add(provider,model,route,reason='',profile=null,isCurrent=false){
    const efforts=isCurrent?current.efforts??[]:supportedEfforts({...route,model:model.id});
    const id=clean(model.id);
    if(!id)return;
    const binding=profile&&current.supportsProviderSelection?{providerId:profile.id,providerVersion:profile.version}:{};
    // 当前连接的补充目录共享管理分组，只有连接本身声明的模型携带保存绑定。
    const group=profile??(route===settings?selected:null);
    models.push({provider:clean(provider),id,name:clean(model.name||id),description:clean(model.description),
      category:category(model,efforts),contextWindow:model.contextWindow??null,efforts,
      suggested:route===settings&&!isCurrent&&Boolean(active?.models?.some(m=>m.id===model.id)),
      onConnection:route===settings||profile===selected,current:isCurrent,effort:isCurrent?settings.reasoningEffort||'':'',available:!reason,reason,
      preset:!profile&&route!==settings,profileId:group?.id,profileVersion:group?.version,target:{model:model.id,...binding}});
  }
  const matched=profiles.agents?.find(a=>a.id==='apix')?.providerId;
  const selected=profiles.providers.find(p=>current.followsManager?p.id===matched:
    p.id===current.selectedProviderId&&p.version===current.selectedProviderVersion);
  // 当前会话可能已冻结旧版本，不能只凭模型名把它归到同名新连接。
  const seen=new Set([selected?.model,...(selected?.models??[]).map(m=>m.id)]);
  for(const item of [{id:settings.model},...(current.models??[]),...(active?.models??[])]){
    if(!item.id||seen.has(item.id))continue;
    seen.add(item.id);
    const meta=active?.models?.find(m=>m.id===item.id)??current.models?.find(m=>m.id===item.id)??item;
    const isCurrent=item.id===settings.model;
    add(selected?.name||current.providerName||active?.name||'当前连接',{...meta,contextWindow:isCurrent?settings.contextWindow??meta.contextWindow:meta.contextWindow},settings,
      settings.baseUrl||active?'':'请先配置服务地址',null,isCurrent);
  }
  const configured=new Set();
  for(const profile of profiles.providers){
    const preset=presets.find(p=>base(p.baseUrl)===base(profile.baseUrl));
    const compatible=profiles.protocols?.apix?.includes(profile.apiType)&&profile.authHeader!=='bearer';
    const reason=!current.supportsProviderSelection&&profile!==selected?'旧服务不支持切换连接，请升级并重启 ApiX 服务':
      !compatible?'协议与 ApiX 不兼容，请检查 /providers':
      typeof profile.id!=='string'||!profile.id.trim()||!Number.isSafeInteger(profile.version)||profile.version<0?'连接信息失效，请刷新 /providers':'';
    const ids=new Set();
    for(const model of [...(profile.models??[]),{id:profile.model}]){
      if(!model.id||ids.has(model.id))continue;
      ids.add(model.id);
      configured.add(JSON.stringify([base(profile.baseUrl),model.id]));
      const meta=preset?.models?.find(m=>m.id===model.id);
      add(profile.name,{...meta,...model,contextWindow:model.contextWindow??(model.id===profile.model?profile.contextWindow:null)??meta?.contextWindow},profile,reason,profile,
        profile===selected&&model.id===settings.model);
    }
  }
  for(const preset of presets){
    if(preset===active)continue;
    for(const model of preset.models){
      if(configured.has(JSON.stringify([base(preset.baseUrl),model.id])))continue;
      add(preset.name,model,preset,'请在 /providers 用 Ctrl+A 添加供应商');
    }
  }
  return models;
}
