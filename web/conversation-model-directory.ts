type Model={id:string;name:string};
export type SavedProvider={id:string;version:number;name:string;baseUrl:string;apiType:string;authHeader?:string;model:string;models?:Model[]};
type Catalog={providers:SavedProvider[];protocols:{apix:string[]};agents:{id:string;providerId?:string}[]};
type Current={selectedProviderId?:string;selectedProviderVersion?:number;followsManager?:boolean;settings:{model:string;baseUrl?:string;apiType?:string};models:Model[];providerName:string};

export function openDirectory(input:HTMLInputElement,c:Current,choose:(payload:Record<string,unknown>)=>void){
  const panel=document.createElement('div');
  panel.className='model-directory';panel.popover='auto';panel.role='dialog';panel.setAttribute('aria-label','选择对话模型');
  panel.innerHTML='<input type="search" aria-label="搜索模型或供应商" placeholder="搜索模型或供应商"><div role="status">正在读取模型…</div><small>也可在对话栏直接输入模型 ID，按 Enter 保存</small><div class="model-results"></div><footer><button type="button" hidden>刷新模型</button><button type="button" data-use-global-model>恢复 ApiX 默认模型</button></footer>';
  const search=panel.querySelector('input')!,results=panel.querySelector('.model-results')!,status=panel.querySelector('[role=status]')!;
  const refresh=panel.querySelector('button')!;
  const controller=new AbortController(),{signal}=controller;
  function close(){controller.abort();panel.remove();input.setAttribute('aria-expanded','false');}
  panel.onbeforetoggle=e=>{if((e as ToggleEvent).newState==='closed')close();};
  function select(payload:Record<string,unknown>){if(!signal.aborted){close();choose(payload);}}
  panel.querySelector<HTMLButtonElement>('[data-use-global-model]')!.onclick=()=>select({useGlobal:true});
  document.body.append(panel);panel.showPopover();input.setAttribute('aria-expanded','true');
  function position(){
    const rect=input.getBoundingClientRect();
    panel.style.left=Math.max(8,Math.min(rect.left,innerWidth-panel.offsetWidth-8))+'px';
    const above=rect.top>innerHeight-rect.bottom;
    panel.style.bottom=above?Math.max(8,innerHeight-rect.top+5)+'px':'auto';
    panel.style.top=above?'auto':Math.max(8,rect.bottom+5)+'px';
    panel.style.maxHeight=Math.max(0,(above?rect.top:innerHeight-rect.bottom)-14)+'px';
  }
  position();window.addEventListener('resize',position,{signal});
  input.addEventListener('keydown',e=>{if(e.key==='ArrowDown'){e.preventDefault();search.focus();}},{signal});
  input.addEventListener('input',close,{signal});
  let providers:SavedProvider[]=[],active:SavedProvider|undefined,preview:{models:Model[];previewId:string}|undefined;
  function draw(){
    const query=search.value.trim().toLowerCase(),discovered=new Set(preview?.models);results.replaceChildren();
    function group(name:string,models:Model[],p?:SavedProvider){
      const section=document.createElement('section'),heading=document.createElement('strong');heading.textContent=name;section.append(heading);
      for(const m of models){
        if(!`${name} ${m.id} ${m.name}`.toLowerCase().includes(query))continue;
        const button=document.createElement('button');button.type='button';
        if(p)button.dataset.modelProvider=p.id;
        button.textContent=m.id+(m.name&&m.name!==m.id?' · '+m.name:'');
        button.setAttribute('aria-pressed',String(p===active&&m.id===c.settings.model));
        button.onclick=()=>select({model:m.id,reasoningEffort:'',...(p?{providerId:p.id,providerVersion:p.version,previewId:discovered.has(m)?preview?.previewId:undefined}:{})});
        section.append(button);
      }
      if(section.childElementCount>1)results.append(section);
    }
    if(!active)group(c.providerName,c.models);
    for(const p of providers){
      const models=new Map((p.models??[]).map(m=>[m.id,m]));
      if(!models.has(p.model))models.set(p.model,{id:p.model,name:p.model});
      if(p===active)for(const m of preview?.models??[])models.set(m.id,m);
      group(p.name,[...models.values()],p);
    }
    if(!results.childElementCount)results.textContent='没有匹配项，可在原输入框手填模型 ID';
  }
  search.oninput=draw;
  async function load<T>(body?:unknown):Promise<T>{
    const response=await fetch('/api/agent-providers'+(body?'/preview':''),{signal,...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
    const data=await response.json();if(!response.ok)throw Error(data.error||'读取模型失败');return data;
  }
  async function discover(){
    if(!active||signal.aborted)return;
    const {id,version,baseUrl,apiType,authHeader}=active;
    refresh.disabled=true;status.textContent='正在刷新 '+active.name+'…';
    try{preview=await load({id,version,baseUrl,apiType,authHeader});status.textContent='';draw();}
    catch(e){status.textContent=String(e);}
    finally{refresh.disabled=false;}
  }
  refresh.onclick=discover;
  void load<Catalog>().then(catalog=>{
    providers=catalog.providers.filter(p=>catalog.protocols.apix.includes(p.apiType)&&p.authHeader!=='bearer');
    const id=c.selectedProviderId??(c.followsManager?catalog.agents.find(a=>a.id==='apix')?.providerId:null);
    active=providers.find(p=>p.id===id);status.textContent='';
    if(active){
      refresh.hidden=false;providers=[active,...providers.filter(p=>p!==active)];
      const changed=c.selectedProviderId?active.version!==c.selectedProviderVersion:
        active.model!==c.settings.model||active.baseUrl!==c.settings.baseUrl||active.apiType!==c.settings.apiType;
      if(changed)status.textContent='供应商配置已变化，请确认后重新选择';
      else if((active.models?.length??0)<=1)void discover();
    }
    draw();
  }).catch(e=>{status.textContent=String(e);draw();});
  return close;
}
