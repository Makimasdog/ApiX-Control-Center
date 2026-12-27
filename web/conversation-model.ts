import {html} from './html.js';
import {openDirectory,type SavedProvider} from './conversation-model-directory.js';
type Config={selectedProviderId?:string;selectedProviderVersion?:number;version:number;settings:{baseUrl?:string;apiType?:string;model:string;reasoningEffort?:string};providerName:string;models:{id:string;name:string}[];efforts:string[];followsManager?:boolean};
const labels:Record<string,string>={none:'关闭思考',low:'低',high:'高',max:'最高'};
export function conversationModelPicker(container:HTMLElement,compact=false){
  let key='',generation=0,config:Config|null=null,saving=false,locked=false,busy=false;
  let closeDirectory:(()=>void)|undefined;
  const pending=new Map<string,{version:number;payload:Record<string,unknown>}>();
  const writes=new Map<string,Promise<Config>>();
  function feedback(message:string){const status=container.querySelector('[role=status]');if(status)status.textContent=message;}
  async function request(path:string,body?:unknown):Promise<Config>{const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const data=await response.json();if(!response.ok)throw new Error(data.error??'模型配置请求失败');return data;}
  function render(){
    closeDirectory?.();
    if(!config)return;
    const c=config, disabled=locked||saving?'disabled':'';
    // 紧凑形态无可见顶标签，与执行方式、发送按钮同一基线；可访问名称由 aria-label 保留。
    const model=compact
      ?html`<label class="conversation-model-inline"><svg class="icon" aria-hidden="true"><use href="#icon-spark"/></svg><input aria-haspopup="dialog" aria-expanded="false" autocomplete="off" aria-label="本对话模型" title="${c.settings.model}" placeholder="模型 ID" value="${c.settings.model}" maxlength="200" ${disabled}></label>`
      :html`<label><span>模型</span><input list="${container.id}-models" aria-label="本对话模型" title="${c.settings.model}" placeholder="选择或输入模型 ID" value="${c.settings.model}" maxlength="200" ${disabled}><datalist id="${container.id}-models">`+c.models.map(m=>html`<option value="${m.id}">${m.name}</option>`).join('')+'</datalist></label>';
    const effort=compact
      ?html`<label class="conversation-model-inline"><svg class="icon" aria-hidden="true"><use href="#icon-activity"/></svg><select aria-label="本对话思考强度" title="${c.efforts.length?'本对话思考强度':'此模型使用供应商默认思考强度'}" ${locked||saving||!c.efforts.length?'disabled':''}><option value="">思考 · 默认</option>`
      :html`<label><span>思考强度</span><select aria-label="本对话思考强度" title="${c.efforts.length?'本对话思考强度':'此模型使用供应商默认思考强度'}" ${locked||saving||!c.efforts.length?'disabled':''}><option value="">供应商默认</option>`;
    const effortOptions=c.efforts.map(e=>html`<option value="${e}" ${c.settings.reasoningEffort===e?'selected':''}>${labels[e]??e}</option>`).join('')+'</select></label>';
    const options=(c.models.length?'':'<button type="button" class="text-action" data-open-provider-center>去供应商中心配置</button>')
      +html`<small>${c.providerName} · ${c.followsManager?'沿用 ApiX 默认模型':'本对话自定义'}</small><button type="button" class="text-action" data-use-global-model ${disabled}>恢复 ApiX 默认模型</button><small>服务：${c.settings.baseUrl||c.providerName}</small>`;
    const picker=html`<label>切换供应商与模型<select data-conversation-provider-model ${disabled} aria-label="切换供应商与模型"><option value="">选择已保存的模型</option></select></label>`;
    const actions=compact?'<details class="conversation-model-options"><summary aria-label="更多模型设置" title="更多模型设置">⋯</summary><div>'+picker+options+'</div></details>':options;
    container.innerHTML='<div class="conversation-model-picker">'+model+effort+effortOptions+actions+'<span role="status" class="conversation-model-feedback"></span></div>';
    if(compact){
      const input=container.querySelector('input')!;
      const open=()=>{
        closeDirectory?.();
        closeDirectory=openDirectory(input,c,payload=>void save(payload,'已保存，下一轮生效'));
      };
      input.title=`${c.settings.model} · 点击或按 ↓ 选择模型，也可输入模型 ID 后按 Enter 保存`;
      input.onclick=open;
      input.onkeydown=event=>{if(event.key==='ArrowDown'&&input.getAttribute('aria-expanded')!=='true'){event.preventDefault();open();document.querySelector<HTMLInputElement>('.model-directory input')?.focus();}};
    }
    const menu=container.querySelector('details');
    let menuRequest=0;
    if(menu)menu.ontoggle=async()=>{
      const serial=++menuRequest;
      if(!menu.open)return;
      const select=menu.querySelector<HTMLSelectElement>('[data-conversation-provider-model]')!;
      try{
        const response=await fetch('/api/agent-providers');
        if(!response.ok)throw Error();
        const catalog:{providers:SavedProvider[];protocols:{apix:string[]}}=await response.json();
        if(serial!==menuRequest||!menu.open||!menu.isConnected)return;
        select.replaceChildren(new Option('选择已保存的模型',''));
        for(const p of catalog.providers){
          if(!catalog.protocols.apix.includes(p.apiType)||p.authHeader==='bearer')continue;
          const group=document.createElement('optgroup');group.label=p.name;
          const models=p.models?.slice()??[];
          if(!models.some(m=>m.id===p.model))models.unshift({id:p.model,name:p.model});
          for(const m of models){
            const item=new Option(p.name+' · '+m.id+(p.model===m.id?'（默认）':''),m.id);
            item.dataset.providerId=p.id;item.dataset.version=String(p.version);
            item.selected=c.selectedProviderId===p.id&&c.settings.model===m.id;
            group.append(item);
          }
          select.append(group);
        }
        if(select.options.length===1)select.options[0]!.text='暂无兼容的供应商';
      }catch{if(serial===menuRequest)select.options[0]!.text='读取失败，请重新打开';}
    };
  }
  container.addEventListener('click',event=>{if(event.target instanceof Element&&event.target.closest('[data-open-provider-center]'))document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')?.click();});
  if(compact)container.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&!event.isComposing&&event.target instanceof HTMLInputElement){event.preventDefault();event.target.blur();}
  });
  (container.closest('form')??container.parentElement)?.addEventListener('submit',event=>{if(saving||writes.has(key)||(!busy&&pending.has(key))){event.preventDefault();event.stopImmediatePropagation();feedback('正在保存模型选择，请稍后发送');}},true);
  function syncDisabled(){
    for(const el of container.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLButtonElement>('input,select,button')){
      el.disabled=locked||saving||(el.matches('select:not([data-conversation-provider-model])')&&!config?.efforts.length);
    }
  }
  async function save(payload:Record<string,unknown>,success:string){
    if(!config||saving||locked)return;
    closeDirectory?.();
    if(busy){
      pending.set(key,{version:config.version,payload});render();showPending();return;
    }
    const version=generation,target=key;
    saving=true;syncDisabled();feedback('正在保存模型…');
    const write=request('/api/conversation-models/'+key,{version:config.version,...payload});
    writes.set(target,write);
    try{
      const value=await write;
      if(version!==generation)return;
      config=value;
    }catch(error){
      success=error instanceof Error?error.message:String(error);
      if(version===generation){try{const latest=await request('/api/conversation-models/'+target);if(version===generation)config=latest;}catch{/* 保留原错误 */}}
    }finally{
      writes.delete(target);
      if(version===generation){
        saving=false;render();feedback(success);
      }
    }
  }
  container.addEventListener('click',event=>{
    if(event.target instanceof Element&&event.target.closest('[data-use-global-model]'))void save({useGlobal:true},'已使用当前应用的服务地址、模型和凭据配置');
  });
  container.addEventListener('change',event=>{
    if(!config||!(event.target instanceof HTMLInputElement||event.target instanceof HTMLSelectElement))return;
    if(event.target instanceof HTMLSelectElement&&event.target.hasAttribute('data-conversation-provider-model')){
      const choice=event.target.selectedOptions[0];
      if(choice?.dataset.providerId)void save({providerId:choice.dataset.providerId,providerVersion:Number(choice.dataset.version),model:choice.value,reasoningEffort:''},'已保存');
      return;
    }
    const model=container.querySelector('input')!.value.trim();
    const reasoningEffort=model!==config.settings.model?'':container.querySelector('select')!.value;
    const manual=model!==config.settings.model&&!config.models.some(entry=>entry.id===model);
    void save({model,reasoningEffort},manual?'已保存手填模型 ID，尚未验证可用性，请核对拼写':'已保存');
  });
  document.addEventListener('apix:model-default-changed',()=>{
    if(!config?.followsManager||saving)return;
    const version=generation;
    void request('/api/conversation-models/'+key).then(value=>{
      if(version===generation&&!saving&&config?.followsManager&&value.version>config.version){config=value;render();}
    }).catch(()=>{});
  });
  function showPending(){
    const choice=pending.get(key);if(!choice||!config)return;
    if(busy){feedback('已预选 '+String(choice.payload.model??'ApiX 默认模型')+'，当前工作结束后生效');return;}
    pending.delete(key);
    if(choice.version!==config.version){feedback('预选已过期，请重新选择模型');return;}
    void save(choice.payload,'已保存，下一轮生效');
  }
  return (kind:string,id:string,running=false)=>{
    const next=kind+'/'+id;busy=compact&&running;locked=!compact&&running;
    if(next===key){syncDisabled();showPending();return;}
    closeDirectory?.();key=next;const version=++generation;saving=false;config=null;container.textContent='';
    if(!id)return;
    container.textContent='正在加载对话模型…';
    void (writes.get(next)??request('/api/conversation-models/'+next)).then(value=>{
      if(version===generation){config=value;render();showPending();}
    }).catch(error=>{if(version===generation){container.textContent=error instanceof Error?error.message:String(error);key='';}});
  };
}
