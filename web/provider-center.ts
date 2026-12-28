import {html} from './html.js';
import {trackSettingsSave} from './application-settings.js';
import {confirmAction} from './ui.js';
import {connectionTestGate,isLoopbackBaseUrl} from './connection-test.js';
type Model={id:string;name:string;contextWindow?:number};
type Provider={models?:Model[];contextWindow?:number|null;id:string;version:number;name:string;model:string;baseUrl:string;apiType:string;authHeader?:string;hasKey:boolean;lastSuccessAt?:string|null;lastSuccessModel?:string|null};
type Agent={id:string;name:string;runtime:string;providerId:string|null;version:number|string;model:string;baseUrl?:string;source:string;configured?:boolean;adoptable?:boolean};
type Catalog={providers:Provider[];agents:Agent[];protocols:Record<string,string[]>};
type Preset={id:string;name:string;baseUrl:string;apiType:string;requiresApiKey:boolean;models:{id:string;name:string}[]};
type ManagerSettings={provider:string;model:string;baseUrl:string;apiType:string;apiKeyEnv:string;contextWindow?:number|null};
type Options={project?:()=>string;routes:HTMLElement;showProviders:()=>void;showRouting:()=>void};
const protocolNames:Record<string,string>={'openai-completions':'OpenAI Chat Completions','openai-responses':'OpenAI Responses（Codex API）','anthropic-messages':'Anthropic Messages（Claude）','google-generative-ai':'Google Gemini','codex-login':'Codex 官方 ChatGPT 登录（本机已有登录）'};
const protocolTags:Record<string,string>={'openai-completions':'Chat Completions','openai-responses':'Responses','anthropic-messages':'Anthropic','google-generative-ai':'Gemini','codex-login':'Codex 登录'};
const runtimeNames:Record<string,string>={apix:'ApiX',codex:'Codex CLI',claude:'Claude Code',pi:'Pi',gemini:'Gemini CLI',opencode:'OpenCode',kimi:'Kimi CLI',omp:'Oh My Pi',amp:'Amp',antigravity:'Antigravity'};
const isLoopback=isLoopbackBaseUrl;
// 校验失败时高亮出错字段；wireInvalidFocus 再把首个无效字段滚进视口中间并聚焦，避免用户对着顶部横幅找不到字段。
function markInvalidField(input:HTMLElement){input.dataset.fieldInvalid='true';input.setAttribute('aria-invalid','true');const label=input.closest('label');if(label)label.dataset.fieldInvalid='true';}
function clearInvalidField(input:HTMLElement){delete input.dataset.fieldInvalid;input.removeAttribute('aria-invalid');const label=input.closest('label');if(label)delete label.dataset.fieldInvalid;}
function wireInvalidFocus(form:HTMLFormElement,announce:(message:string)=>void,prefix:string){
  const queue:HTMLElement[]=[];let pending=false;
  form.addEventListener('invalid',event=>{
    const input=event.target as HTMLInputElement;
    markInvalidField(input);queue.push(input);
    // 一次校验会为每个无效字段各发一个 invalid 事件：只播报第一个，定位也只用第一个。
    if(queue.length===1)announce(prefix+'：'+(input.closest('label')?.childNodes[0]?.textContent?.trim()??input.name)+' — '+input.validationMessage);
    if(pending)return;
    pending=true;
    queueMicrotask(()=>{
      pending=false;const first=queue.shift();queue.length=0;
      if(!first||!first.isConnected)return;
      first.focus({preventScroll:true});
      first.scrollIntoView({block:'center',behavior:'smooth'});
    });
  },true);
  form.addEventListener('input',event=>{const input=event.target as HTMLElement;if(input.dataset&&input.dataset.fieldInvalid)clearInvalidField(input);});
}
// 抽屉草稿：关闭抽屉时暂存表单值，重新打开同一供应商时恢复；仅保存在内存中。
function drawerFormValues(form:HTMLFormElement){return [...form.elements].filter((el): el is HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement=>el instanceof HTMLInputElement||el instanceof HTMLSelectElement||el instanceof HTMLTextAreaElement).map(el=>({t:el.tagName,v:el.value,c:el instanceof HTMLInputElement&&el.checked}));}
function restoreDrawerValues(form:HTMLFormElement,values:{t:string;v:string;c:boolean}[]){const fields=[...form.elements].filter((el): el is HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement=>el instanceof HTMLInputElement||el instanceof HTMLSelectElement||el instanceof HTMLTextAreaElement);values.forEach((value,index)=>{const el=fields[index];if(!el||el.tagName!==value.t)return;if(el instanceof HTMLInputElement&&(el.type==='checkbox'||el.type==='radio'))el.checked=value.c;else el.value=value.v;});}
export function providerCenter(container:HTMLElement,options:Options){
  const root=document.createElement('section');root.className='provider-center surface-card';
  root.innerHTML=html`<div class="provider-heading"><h2>供应商中心</h2><button type="button" class="text-action" data-provider-refresh>刷新</button></div><p role="status" aria-live="polite" data-provider-status>正在读取供应商…</p><button type="button" class="text-action" data-back-chat>返回主对话</button><div data-provider-content></div><dialog class="provider-drawer" data-provider-drawer aria-labelledby="provider-editor-title"></dialog>`;
  container.prepend(root);const status=root.querySelector<HTMLElement>('[data-provider-status]')!,content=root.querySelector<HTMLElement>('[data-provider-content]')!,drawer=root.querySelector<HTMLDialogElement>('[data-provider-drawer]')!;
  const backToChat=()=>document.querySelector<HTMLButtonElement>('[data-page-target="assistant"]')?.click();
  root.querySelector('[data-back-chat]')!.addEventListener('click',backToChat);
  let data:Catalog|null=null;let manager:ManagerSettings|null=null;let presets:Preset[]=[];let editingId='';let applyTarget='';let busy=false;let testPending=false;let restoreControls=()=>{};
  let showEditor=false,showCatalog=false,filter='',editorTrigger='',showActiveEditor=false;
  const routeStatus=document.createElement('p');routeStatus.setAttribute('role','status');options.routes.append(routeStatus);
  const routeDrafts=new Map<string,string>();
  let lastConnection:{version:Agent['version'];text:string;ok:boolean}|undefined;
  const announce=(message:string)=>{status.textContent=routeStatus.textContent=message;const local=drawer.querySelector('[data-drawer-status]');if(local)local.textContent=message;};
  const drawerDrafts=new Map<string,{t:string;v:string;c:boolean}[]>();
  async function request(path='/api/agent-providers',body?:unknown){const response=await fetch(path,body===undefined?{}:{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw Error(result.error??'供应商请求失败');return result;}
  async function load(){const [catalog,settings]=await Promise.all([request('/api/agent-providers'),request('/api/manager/settings')]);const changed=JSON.stringify(manager)!==JSON.stringify(settings);data=catalog as Catalog;manager=settings as ManagerSettings;root.dataset.defaultModel=manager.baseUrl?.trim()?manager.model?.trim()||'':'';root.toggleAttribute('data-needs-model',!root.dataset.defaultModel);if(changed)document.dispatchEvent(new Event('apix:model-default-changed'));}
  async function action(work:()=>Promise<void>,success='角色供应商已应用。'){
    if(busy)return false;
    busy=true;const enabled=[root,options.routes].flatMap(el=>[...el.querySelectorAll<HTMLInputElement|HTMLSelectElement|HTMLButtonElement>('input,select,button')]).filter(el=>!el.disabled);
    enabled.forEach(el=>el.disabled=true);announce('正在处理…');
    try{await work();await load();render();announce(success);return true;}
    catch(error){announce(error instanceof Error?error.message:String(error));return false;}
    finally{busy=false;enabled.forEach(el=>el.disabled=false);restoreControls();}
  }
  function closeEditor(){
    const form=drawer.querySelector<HTMLFormElement>('[data-provider-form]');
    if(form)drawerDrafts.set(editingId,drawerFormValues(form));
    showEditor=false;drawer.close();drawer.replaceChildren();
    ([...content.querySelectorAll<HTMLButtonElement>('[data-provider-edit]')].find(button=>button.dataset.providerEdit===editorTrigger)??content.querySelector<HTMLButtonElement>('[data-provider-add]'))?.focus();
  }
  drawer.addEventListener('cancel',event=>{event.preventDefault();if(!busy)closeEditor();});
  // 卡片第三行优先用真实推理账本自证；账本里没有成功记录时才说“未验证连接”，本次页面的手动测试只作次要信息。
  function connectionText(provider:Provider,tested?:{text:string;ok:boolean}){
    const time=Date.parse(String(provider.lastSuccessAt??''));
    const ledger=Number.isFinite(time)?`最近一次成功推理：${new Date(time).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).replace(/\//g,'-')} · ${provider.lastSuccessModel??provider.model}`:'未验证连接 · 暂无成功推理记录，设为默认仅代表已选用';
    return tested?`${ledger} · 手动测试：${tested.ok?tested.text:'失败'}`:ledger;
  }
  // 连接测试的收费护栏按连接地址与密钥区分：本地回环且无密钥只需一次明确点击，其余仍要勾选批准。
  function testGateHtml(drawerForm:boolean){
    const gate=connectionTestGate(manager!.baseUrl,manager!.apiKeyEnv);
    if(gate.free)return html`<p class="coord-muted" data-test-local-hint>${gate.hint}</p>`;
    return drawerForm
      ? html`<label class="settings-toggle"><input type="checkbox" form="" role="switch" data-test-approved>批准一次连接测试，可能产生模型费用</label>`
      : html`<label class="settings-toggle"><input type="checkbox" role="switch" data-test-approved>批准一次连接测试，可能产生模型费用</label>`;
  }
  function wireConnectionTest(scope:HTMLElement,agent:Agent,providerId?:string,names={button:'[data-test-connection]',result:'[data-test-status]',approval:'[data-test-approved]'}){
    const button=scope.querySelector<HTMLButtonElement>(names.button)!;
    const result=scope.querySelector<HTMLElement>(names.result)!;
    const approved=scope.querySelector<HTMLInputElement>(names.approval);
    button.addEventListener('click',async()=>{
      const project=options.project?.()??'';
      if(!project){result.textContent='请先选择项目，连接测试使用该项目的推理预算。';return;}
      // 本地回环且无密钥：一次明确点击即可测试；远程或带密钥的连接仍必须先勾选收费批准。
      if(connectionTestGate(manager!.baseUrl,manager!.apiKeyEnv).requiresApproval&&!approved?.checked){result.textContent='请先批准这一次可能产生费用的连接测试。';return;}
      if(testPending)return;
      testPending=true;button.disabled=true;button.textContent='正在测试…';result.textContent='正在调用已保存的 ApiX 模型…';
      try{
        const value=await request('/api/manager/test',{projectId:project,settings:manager!,approved:true}) as {durationMs:number};
        lastConnection={version:agent.version,text:`连接成功 · ${value.durationMs} ms`,ok:true};
      }catch(error){
        lastConnection={version:agent.version,text:error instanceof Error?error.message:String(error),ok:false};
      }finally{
        testPending=false;if(approved)approved.checked=false;
        if(button.isConnected){button.disabled=false;button.textContent='测试连接';}
      }
      if(lastConnection){
        result.textContent=lastConnection.text;
        const badge=[...content.querySelectorAll<HTMLElement>('[data-provider-connection]')].find(node=>node.dataset.providerConnection===providerId),tested=data?.providers.find(item=>item.id===providerId);
        if(badge&&tested&&data?.agents.find(item=>item.id==='apix')?.version===agent.version){badge.textContent=connectionText(tested,lastConnection);badge.dataset.connectionState=lastConnection.ok?'ok':'failed';}
      }
    });
  }
  // 当前生效连接：全局 /api/manager/settings 已经生效，但它可能还没收录成供应商卡片。
  // 有了这张卡片，用户永远看得到也改得到正在使用的地址、模型和密钥，并能就地测试连接。
  function activeConnectionHtml(){
    if(!manager?.baseUrl||!manager?.model)return '';
    const apix=data!.agents.find(a=>a.id==='apix'),bound=data!.providers.find(p=>p.id===apix?.providerId);
    const gate=connectionTestGate(manager.baseUrl,manager.apiKeyEnv);
    const key=manager.apiKeyEnv?'环境变量 '+manager.apiKeyEnv:gate.free?'本地回环，无需密钥':'未配置密钥环境变量';
    const protocols=['openai-completions','openai-responses','anthropic-messages'];
    return html`<section class="surface-card provider-active" data-provider-active aria-label="当前生效连接">
      <div class="provider-heading"><h3>当前生效连接</h3><span class="soft-badge" data-provider-active-badge>${bound?'已收录为供应商卡片':'未收录为供应商卡片'}</span></div>
      <dl class="provider-active-facts">
        <div><dt>Base URL</dt><dd data-provider-active-url>${manager.baseUrl}</dd></div>
        <div><dt>模型 ID</dt><dd data-provider-active-model>${manager.model}</dd></div>
        <div><dt>接口协议</dt><dd data-provider-active-api>${protocolNames[manager.apiType]??manager.apiType}</dd></div>
        <div><dt>密钥</dt><dd data-provider-active-key>${key}</dd></div>
      </dl>
      <p class="coord-muted" data-provider-active-note>${bound?'这份全局配置对应“'+bound.name+'”供应商卡片；改地址、模型或密钥请直接编辑该供应商。':'ApiX 正在使用这份全局配置，但它还没收录为供应商卡片。可以直接在这里改地址、模型或密钥环境变量并保存。'}</p>
      <div class="provider-active-actions">
        <button type="button" class="outline-button" data-provider-active-edit>${bound?'编辑对应供应商':'编辑当前连接'}</button>
        ` + (apix?.adoptable?html`<button type="button" class="text-action" data-provider-active-adopt>导入为供应商</button>`:'') + html`
        <button type="button" class="outline-button" data-provider-active-test>${testPending?'正在测试…':'测试连接'}</button>
      </div>
      ` + (gate.free?html`<p class="coord-muted" data-provider-active-gate>${gate.hint}</p>`:html`<label class="settings-toggle"><input type="checkbox" role="switch" data-provider-active-approved>批准一次连接测试，可能产生模型费用</label>`) + html`
      <p role="status" data-provider-active-status></p>
      ` + (showActiveEditor?html`<form class="provider-active-form" data-provider-active-form>
        <label>Base URL<input name="baseUrl" type="url" required value="${manager.baseUrl}" placeholder="http://127.0.0.1:8000/v1"></label>
        <label>模型 ID<input name="model" required maxlength="200" value="${manager.model}" placeholder="该通道支持的完整模型 ID"></label>
        <label>接口协议<select name="apiType">` + protocols.map(type=>html`<option value="${type}" ${manager!.apiType===type?'selected':''}>${protocolNames[type]}</option>`).join('') + html`</select></label>
        <label>API Key 环境变量<input name="apiKeyEnv" pattern="[A-Z_][A-Z0-9_]*" value="${manager.apiKeyEnv??''}" placeholder="例如 DEEPSEEK_API_KEY；本地回环可留空"><small>这里只保存环境变量名，不保存也不回显密钥明文。</small></label>
        <label>更换 API Key（可留空）<input name="apiKey" type="password" autocomplete="new-password" spellcheck="false" placeholder="留空沿用已保存的密钥"></label>
        <div class="provider-active-form-actions"><button type="submit" class="primary-button" data-provider-active-save>保存当前连接</button><button type="button" class="text-action" data-provider-active-cancel>放弃修改</button></div>
      </form>`:'') + html`
    </section>`;
  }
  function wireActiveConnection(apix:Agent){
    const card=content.querySelector<HTMLElement>('[data-provider-active]');
    if(!card)return;
    const bound=data!.providers.find(p=>p.id===apix.providerId);
    card.querySelector('[data-provider-active-edit]')!.addEventListener('click',()=>{
      if(bound){editorTrigger=editingId=bound.id;applyTarget='';showActiveEditor=false;showEditor=true;showCatalog=false;render();const name=drawer.querySelector<HTMLInputElement>('[data-provider-form] [name="name"]')!;name.focus();name.scrollIntoView({block:'nearest'});return;}
      showActiveEditor=!showActiveEditor;render();
      if(showActiveEditor){const input=content.querySelector<HTMLInputElement>('[data-provider-active-form] [name="baseUrl"]');input?.focus();input?.scrollIntoView({block:'nearest'});}
    });
    card.querySelector('[data-provider-active-adopt]')?.addEventListener('click',()=>{void action(async()=>{await request('/api/agent-providers/adopt',{});},'已导入为供应商，ApiX 继续使用当前配置；可在这里编辑、切换或测试。');});
    const form=card.querySelector<HTMLFormElement>('[data-provider-active-form]');
    if(form){
      wireInvalidFocus(form,announce,'请检查当前连接表单');
      card.querySelector('[data-provider-active-cancel]')!.addEventListener('click',()=>{showActiveEditor=false;render();content.querySelector<HTMLButtonElement>('[data-provider-active-edit]')?.focus();});
      form.addEventListener('submit',event=>{
        event.preventDefault();
        const values=Object.fromEntries(new FormData(form)) as Record<string,string>;
        void action(async()=>{
          await request('/api/manager/settings',{provider:manager!.provider,model:values.model,baseUrl:values.baseUrl,apiType:values.apiType,apiKeyEnv:values.apiKeyEnv,apiKey:values.apiKey??'',contextWindow:manager!.contextWindow??null});
          showActiveEditor=false;
        },'当前连接已保存，主对话会立即使用新的地址与模型。');
      });
    }
    wireConnectionTest(card,apix,apix.providerId??undefined,{button:'[data-provider-active-test]',result:'[data-provider-active-status]',approval:'[data-provider-active-approved]'});
  }
  function render(){
    if(!data||!manager)return;
    const apix=data.agents.find(a=>a.id==='apix')!;const bound=data.providers.find(p=>p.id===apix.providerId);
    const editing=data.providers.find(p=>p.id===editingId);
    const apixOptions=data.providers.filter(p=>data!.protocols.apix?.includes(p.apiType)&&p.authHeader!=='bearer').map(p=>html`<option value="${p.id}" ${apix.providerId===p.id?'selected':''}>${p.name} · ${p.model}</option>`).join('');
    const employees=data.agents.filter(a=>a.id!=='apix');
    const current=manager.baseUrl?`${bound?.name??new URL(manager.baseUrl).hostname} · ${manager.model}`:'尚未配置 ApiX 模型通道';
    const orderedProviders=[...data.providers].sort((a,b)=>Number(b.id===apix.providerId)-Number(a.id===apix.providerId));
    content.innerHTML=activeConnectionHtml() + html`
      <div class="provider-toolbar"><input type="search" data-provider-search aria-label="查找供应商" placeholder="查找供应商" value="${filter}" ${showCatalog?'hidden':''}><button type="button" class="text-action" data-provider-import-env title="读取 .env 中已有的供应商密钥，导入为供应商配置">从 .env 导入</button><button type="button" class="${showCatalog?'outline-button':'primary-button'}" data-provider-add aria-expanded="${showCatalog}">${showCatalog?'关闭目录':'添加供应商'}</button></div>
      <div class="provider-cards" ${showCatalog?'hidden':''}>` + (orderedProviders.map(p=>{const isDefault=apix.providerId===p.id;const users=data!.agents.filter(a=>a.providerId===p.id);const tested=isDefault&&lastConnection?.version===apix.version?lastConnection:undefined;return html`<article class="provider-card${isDefault?' is-default':''}" ${isDefault?'data-provider-default':''}><span class="provider-icon" aria-hidden="true">${p.name.slice(0,1).toUpperCase()}</span><div class="provider-identity"><div class="provider-identity-head"><strong>${p.name}</strong>` + (isDefault?html`<span class="soft-badge provider-default-badge" data-provider-default-badge>ApiX 默认</span>`:'') + html`</div><small>${p.baseUrl?new URL(p.baseUrl).hostname:'本机 Codex 登录'} · 默认 ${p.model}</small><small data-provider-count>${p.models?.length||1} 个模型</small></div><div class="provider-usage"><span>${users.map(a=>a.id==='apix'?'ApiX 默认':a.name).join('、')||'未绑定'}</span><small>${p.hasKey?'密钥已保存':p.apiType==='codex-login'?'本机登录':'无需密钥'}</small><small data-provider-connection="${p.id}" data-connection-state="${p.lastSuccessAt?'ok':tested?.ok?'ok':tested?'failed':'unknown'}">${connectionText(p,tested)}</small></div><button type="button" class="text-action" data-provider-edit="${p.id}" aria-label="编辑 ${p.name}">编辑</button></article>`;}).join('')) + html`</div>
      <p class="coord-muted" data-provider-empty hidden></p>
      <section class="provider-catalog" ${showCatalog?'':'hidden'} aria-label="添加供应商">
        <div class="provider-heading"><h3>添加供应商</h3><button type="button" class="text-action" data-provider-template="custom">＋ 自定义供应商</button></div>
        ` + (!apix.configured?'<p>首次配置请在“模型 API”选择供应商，或自定义本地服务。核对地址和模型 ID，远程服务需填写 API Key。应用目标选 ApiX，再点“保存并应用”。应用后返回主对话，按需重试本轮。测试连接和提问都可能收费。</p>':'') + html`
        <h4>订阅登录</h4><div class="provider-templates"><button type="button" class="outline-button" data-provider-template="codex-login">Codex · 本机登录</button></div>
        <h4>模型 API</h4><div class="provider-templates">` + presets.map(p=>html`<button type="button" class="outline-button" data-provider-template="${p.id}">${p.name}</button>`).join('') + html`</div>
      </section>
      <section class="surface-card provider-bindings"><h2>模型与角色路由</h2><section class="provider-apix">
        <h3>ApiX 模型通道</h3><button type="button" class="text-action" data-back-chat>返回主对话</button>
        <p class="provider-current">当前：<strong>${current}</strong></p>
        <p class="coord-muted">${bound?`绑定供应商：${bound.name}`:'当前配置尚未绑定到供应商。'}</p>
        ` + (apix.adoptable?html`<div class="provider-adopt" role="note"><p>检测到现有 ApiX 模型配置尚未纳入供应商中心。导入后可在这里统一编辑、切换和测试。</p><button type="button" class="outline-button" data-provider-adopt>导入为供应商</button></div>`:'') + html`
        <p class="coord-muted">应用仅设置默认值。测试连接和提问可能收费。返回主对话后可重试本轮。</p>
        <form data-agent="apix" data-settings-managed class="provider-agent provider-apix-form"><label>使用供应商<select name="providerId" data-saved-value="${apix.providerId??''}" required ${apixOptions?'':'disabled'}><option value="">选择兼容供应商</option>` + (apixOptions) + html`</select></label><button class="outline-button" ${apixOptions?'':'disabled'}>应用到 ApiX</button></form>` + (!apixOptions?'<p>暂无兼容供应商。<button type="button" class="text-action" data-show-providers>选择并添加供应商</button></p>':'') + html`
        ` + (manager.model&&manager.baseUrl?html`<details class="provider-test" open><summary>测试已保存的 ApiX 连接</summary><p class="coord-muted">使用当前项目预算调用一次模型；无项目工具、不启动角色。90 秒后请求终止；结果不证明工具或角色可用。</p>` + testGateHtml(false) + html`<button type="button" class="outline-button" data-test-connection ${testPending?'disabled':''}>${testPending?'正在测试…':'测试连接'}</button><p data-test-status role="status"></p></details>`:'<p class="coord-muted" data-test-unavailable>保存并应用供应商后，可在这里测试已保存的 ApiX 连接。</p>') + html`
      </section>
      <h3>执行角色绑定</h3>
      <p class="coord-muted">Codex API 使用 Responses，Claude Code 使用 Anthropic Messages。角色切换通道后需重新绑定预算账户和费率。</p>
      <div class="provider-agents">` + (employees.map(a=>{const p=data!.providers.find(p=>p.id===a.providerId);return html`<form data-agent="${a.id}" data-settings-managed class="provider-agent"><h4>${a.name} <small>${runtimeNames[a.runtime]??a.runtime}</small></h4><p>${p?'已应用 ApiX 供应商：':'未绑定 ApiX 供应商：'}${p?p.name+' · '+p.model:a.model||'模型沿用 CLI 配置'}</p><div class="provider-protocols" aria-label="支持的协议">` + (data!.protocols[a.runtime]??[]).map(type=>html`<span title="${protocolNames[type]??type}">${protocolTags[type]??type}</span>`).join('') + html`</div><label>使用供应商<select name="providerId" data-saved-value="${a.providerId??''}"><option value="">${a.runtime==='apix'?'选择供应商（当前应用设置保留）':'沿用本机 CLI 配置'}</option>` + (data!.providers.map(p=>{const compatible=data!.protocols[a.runtime]?.includes(p.apiType)&&(p.authHeader!=='bearer'||a.runtime==='claude');return html`<option value="${p.id}" ${a.providerId===p.id?'selected':''} ${compatible?'':'disabled'}>${p.name} · ${protocolNames[p.apiType]??p.apiType}${compatible?'':'（协议或认证不兼容）'}</option>`;}).join('')) + html`</select></label><button class="outline-button">应用到 ${a.name}</button><button type="button" class="text-action" data-provider-create-for="${a.id}">为此角色配置供应商</button></form>`;}).join('')||'<p class="coord-muted">尚未创建角色。可在“团队”中创建使用 Codex、Claude Code 等外部 Agent 的角色。</p>') + html`</div>
      </section>`;
    const bindings=content.querySelector<HTMLElement>('.provider-bindings')!;
    options.routes.replaceChildren(bindings,routeStatus);
    const editorVisible=showEditor&&!showCatalog;
    if(!editorVisible&&drawer.open)drawer.close();
    if(editorVisible){
      const authHeader=editing?.apiType==='anthropic-messages'?editing.authHeader??'default':'default';
      drawer.innerHTML=html`
        <div class="provider-drawer-head"><h3 id="provider-editor-title">${editing?'编辑供应商':'新建供应商'}</h3><button type="button" class="icon-button" data-provider-close-editor aria-label="关闭编辑抽屉"><svg class="icon" aria-hidden="true"><use href="#icon-close"/></svg></button></div>
        <form data-provider-form>
          <div class="provider-scroll">
            <label>切换供应商<select data-provider-editor form=""><option value="">新建供应商</option>` + (data.providers.map(p=>html`<option value="${p.id}" ${editingId===p.id?'selected':''}>${p.name} · ${p.model}</option>`).join('')) + html`</select></label>
              <label>默认模型 ID（手填或从下方目录选择）<input name="model" maxlength="200" required list="provider-local-models" value="${editing?.model??''}" placeholder="该通道支持的完整模型 ID"></label>
            <section class="provider-connection">
              <h4>连接与认证</h4>
              <label>从内置预设填充<select data-provider-preset><option value="">手动填写</option>` + (presets.map(p=>html`<option value="${p.id}">${p.name} · ${p.baseUrl}</option>`).join('')) + html`</select></label>
              <label>名称<input name="name" maxlength="100" required value="${editing?.name??''}" placeholder="例如：百炼工作通道"></label>
              <label>接口与认证<select name="apiType">` + (Object.entries(protocolNames).map(([value,label])=>html`<option value="${value}" ${editing?.apiType===value?'selected':''}>${label}</option>`).join('')) + html`</select></label>
              <label data-provider-auth-header ${editing?.apiType==='anthropic-messages'?'':'hidden'}>Anthropic 认证方式<select name="authHeader"><option value="default" ${authHeader==='default'?'selected':''}>API Key（x-api-key，标准协议）</option><option value="bearer" ${authHeader==='bearer'?'selected':''}>Bearer Token（仅 Claude 角色）</option></select></label>
              <label data-provider-url ${editing?.apiType==='codex-login'?'hidden':''}>Base URL<input name="baseUrl" type="url" value="${editing?.baseUrl??''}" placeholder="供应商控制台提供的 API 基础地址"></label>
              <label data-provider-key ${editing?.apiType==='codex-login'?'hidden':''}>API Key<input name="apiKey" type="password" autocomplete="new-password" spellcheck="false" placeholder="${editing?.hasKey?'留空保留已保存的密钥':'本地回环服务可留空'}"><small>${editing?.hasKey?'密钥仅保存在本机应用数据目录，不回显；更换地址或协议需要重新填写。':'远程服务必须填写；本地回环服务可留空。'}</small></label>
              <p data-provider-auth-hint class="coord-muted">${editing?.apiType==='codex-login'?'仅供 Codex 角色使用，读取已有 ChatGPT 登录；请填写该订阅支持的模型。不会执行登录、充值或更改本机配置。':''}</p>
            </section>
            <section class="provider-models">
              <h4>可选模型目录</h4>
              <div data-provider-selection role="status"></div>
              <section data-provider-catalog hidden>
                <div class="provider-heading"><strong data-provider-model-count>模型目录</strong><button type="button" class="text-action" data-provider-discover>刷新模型</button></div>
                <p data-provider-discovery-status class="coord-muted" role="status"></p>
                <input type="search" data-provider-model-search aria-label="搜索模型" placeholder="搜索模型名称或 ID" hidden>
                <div data-provider-model-list></div>
              </section>
              <datalist id="provider-local-models"></datalist>
            </section>
            <section class="provider-advanced">
              <h4>高级参数</h4>
              <p>测试连接或发送提问可能产生模型费用。</p>
              <p>${editing?'保存会更新已绑定此供应商的配置。':'“保存供应商”只保存资料，不会切换 ApiX 模型。要用于主对话，请在下方确认应用目标后点击“保存并应用”。'}</p>
              <label>声明的上下文窗口 (Token)<input name="contextWindow" type="number" min="4096" max="1000000" value="${editing?.contextWindow??''}" placeholder="留空使用模型目录或全局值"></label>
            </section>
            ` + (editing&&bound?.id===editing.id&&manager.model&&manager.baseUrl?html`<details class="provider-test"><summary>测试已保存的连接</summary><p class="coord-muted">使用当前项目预算调用一次已保存的默认模型。</p>` + testGateHtml(true) + html`<button type="button" class="outline-button" data-test-connection>测试连接</button><p data-test-status role="status"></p></details>`:'') + html`
            <button class="outline-button" type="button" data-provider-delete ${editing?'':'hidden'}>删除未使用的供应商</button>
          </div>
          <div class="provider-apply-bar">
            <label>应用目标（点击“保存并应用”生效）<select name="applyTarget"><option value="">仅保存，不应用</option>` + (data.agents.map(a=>html`<option value="${a.id}" ${applyTarget===a.id?'selected':''}>${a.id==='apix'?'ApiX':a.name+' · '+(runtimeNames[a.runtime]??a.runtime)}</option>`).join('')) + html`</select></label>
            <p data-provider-target-hint class="coord-muted" role="status"></p>
          </div>
          <footer class="provider-actions">
            <p role="status" data-drawer-status></p>
            <button class="primary-button" data-provider-save-only>保存供应商</button><button type="button" class="text-action" data-provider-discard>放弃修改</button>` + (editing&&bound?.id===editing.id?'<button type="button" class="text-action" data-drawer-back-chat>返回主对话</button>':'') + html`<button type="submit" class="outline-button" data-provider-save-apply>保存并应用</button>
          </footer>
        </form>`;
      if(!drawer.open)drawer.showModal();
      const draft=drawerDrafts.get(editingId);
      if(draft){const form=drawer.querySelector<HTMLFormElement>('[data-provider-form]')!;restoreDrawerValues(form,draft);drawerDrafts.delete(editingId);}
    }
    const updateTestControl=()=>{const test=bindings.querySelector<HTMLButtonElement>('[data-test-connection]');if(test)test.disabled=!manager!.model||!manager!.baseUrl||testPending;};
    restoreControls=updateTestControl;
    const search=content.querySelector<HTMLInputElement>('[data-provider-search]')!,empty=content.querySelector<HTMLElement>('[data-provider-empty]')!;
    const searchProviders=()=>{
      filter=search.value;
      const rows=[...content.querySelectorAll<HTMLElement>('.provider-card')];
      for(const row of rows)row.hidden=!row.textContent!.toLowerCase().includes(filter.trim().toLowerCase());
      empty.hidden=showCatalog||rows.some(row=>!row.hidden);
      empty.textContent=rows.length?'没有匹配的供应商。':'尚未添加供应商；上方“当前生效连接”就是 ApiX 正在使用的配置。';
    };
    search.addEventListener('input',searchProviders);searchProviders();
    wireActiveConnection(apix);
    content.querySelector('[data-provider-add]')!.addEventListener('click',()=>{showCatalog=!showCatalog;render();content.querySelector<HTMLButtonElement>(showCatalog?'[data-provider-template="custom"]':'[data-provider-add]')?.focus();});
    // .env 已经由后端 loadEnvFile 读进 process.env，这里只把“有哪些密钥”变成供应商配置。
    const envButton=content.querySelector<HTMLButtonElement>('[data-provider-import-env]');
    envButton?.addEventListener('click',async()=>{
      if(busy)return;
      envButton.disabled=true;announce('正在读取环境变量…');
      try{
        const detected=await request('/api/agent-providers/env') as {providers:{presetId:string;name:string;model:string;envName:string}[]};
        if(!detected.providers.length){announce('环境变量里没有可导入的供应商密钥（支持 DEEPSEEK_API_KEY、DASHSCOPE_API_KEY、OPENAI_API_KEY 等）。');return;}
        const names=detected.providers.map(item=>`${item.name}（${item.envName} · ${item.model}）`).join('、');
        if(!await confirmAction({title:'从 .env 导入供应商',message:`检测到 ${names}。导入为供应商？导入后仍要选择模型并绑定角色。`,confirmLabel:'确认导入'})){announce('已取消导入。');return;}
        const result=await request('/api/agent-providers/env',{presets:detected.providers.map(item=>item.presetId)}) as {imported:string[];skipped:{name:string;reason:string}[]};
        await load();render();
        announce(`已导入 ${result.imported.length} 个供应商${result.imported.length?'（'+result.imported.join('、')+'）':''}${result.skipped.length?'；跳过：'+result.skipped.map(item=>item.name+'（'+item.reason+'）').join('、'):''}。请选择模型并绑定角色。`);
      }catch(error){announce(error instanceof Error?error.message:String(error));}
      finally{envButton.disabled=false;}
    });
    for(const button of content.querySelectorAll<HTMLButtonElement>('[data-provider-template]'))button.addEventListener('click',()=>{
      editorTrigger='';editingId='';
      applyTarget=!apix.configured&&button.dataset.providerTemplate!=='codex-login'?'apix':'';
      showCatalog=false;showEditor=true;
      // 选择具体模板视为重新开始；仅“自定义供应商”沿用上次未保存的新建草稿。
      if(button.dataset.providerTemplate!=='custom')drawerDrafts.delete('');
      render();
      const form=drawer.querySelector<HTMLFormElement>('[data-provider-form]')!;
      if(button.dataset.providerTemplate==='codex-login'){
        (form.elements.namedItem('name') as HTMLInputElement).value='Codex';
        const protocol=form.elements.namedItem('apiType') as HTMLSelectElement;
        protocol.value='codex-login';protocol.dispatchEvent(new Event('change'));
      }else if(button.dataset.providerTemplate!=='custom'){
        const preset=drawer.querySelector<HTMLSelectElement>('[data-provider-preset]')!;
        preset.value=button.dataset.providerTemplate!;preset.dispatchEvent(new Event('change'));
      }
      (form.elements.namedItem('name') as HTMLInputElement).focus();
    });
    for(const button of content.querySelectorAll<HTMLButtonElement>('[data-provider-edit]'))button.addEventListener('click',()=>{
      editorTrigger=editingId=button.dataset.providerEdit!;applyTarget='';showEditor=true;showCatalog=false;render();
      const name=drawer.querySelector<HTMLInputElement>('[data-provider-form] [name="name"]')!;
      name.focus();name.scrollIntoView({block:'nearest'});
    });
    for(const button of bindings.querySelectorAll<HTMLButtonElement>('[data-provider-create-for]'))button.addEventListener('click',()=>{editorTrigger='';applyTarget=button.dataset.providerCreateFor!;editingId='';showEditor=true;showCatalog=false;options.showProviders();render();const agent=data!.agents.find(a=>a.id===applyTarget)!;const select=drawer.querySelector<HTMLSelectElement>('[data-provider-form] [name="apiType"]')!;select.value=data!.protocols[agent.runtime]?.[0]??'';select.dispatchEvent(new Event('change'));const name=drawer.querySelector<HTMLInputElement>('[data-provider-form] [name="name"]')!;name.value=agent.name+' 供应商';name.focus();name.scrollIntoView({block:'nearest'});});
    wireRouting(bindings,apix);
    if(!editorVisible)return;
    if(drawer.querySelector('[data-test-connection]'))wireConnectionTest(drawer,apix,apix.providerId??undefined);
    const form=drawer.querySelector<HTMLFormElement>('[data-provider-form]')!,editor=drawer.querySelector<HTMLSelectElement>('[data-provider-editor]')!;
    drawer.querySelector('[data-provider-close-editor]')!.addEventListener('click',closeEditor);
    drawer.querySelector('[data-drawer-back-chat]')?.addEventListener('click',()=>{closeEditor();backToChat();});
    drawer.querySelector('[data-provider-discard]')!.addEventListener('click',()=>{
      drawerDrafts.delete(editingId);applyTarget='';render();
      drawer.querySelector<HTMLInputElement>('[name="name"]')?.focus();
    });
    wireInvalidFocus(form,announce,'请检查供应商表单');
    const field=(name:string)=>form.elements.namedItem(name) as HTMLInputElement|HTMLSelectElement;
    const discover=drawer.querySelector<HTMLButtonElement>('[data-provider-discover]')!;
    const panel=form.querySelector<HTMLElement>('[data-provider-catalog]')!;
    const message=panel.querySelector<HTMLElement>('[data-provider-discovery-status]')!;
    const query=panel.querySelector<HTMLInputElement>('[data-provider-model-search]')!;
    const list=panel.querySelector<HTMLElement>('[data-provider-model-list]')!;
    const model=field('model'),context=field('contextWindow'),key=field('apiKey');
    let models:Model[]=[],previewId:string|undefined,timer=0,generation=0,connection='',touched=!!model.value;
    const selection=form.querySelector<HTMLElement>('[data-provider-selection]')!;
    function revealSelected(){
      const selected=list.querySelector<HTMLElement>('[aria-pressed="true"]');
      if(!selected||!list.clientHeight)return;
      const row=selected.getBoundingClientRect(),box=list.getBoundingClientRect();
      if(row.top<box.top||row.bottom>box.bottom)list.scrollTop+=row.top-box.top-(box.height-row.height)/2;
    }
    function drawModels(){
      const current=editing?.model,chosen=model.value.trim();
      selection.textContent=(current?'当前默认 · '+current:'')+
        (current===chosen?'':(current?' → ':'')+(chosen?'待保存 · '+chosen:'请选择或手填模型 ID'))+
        (chosen&&models.length&&!models.some(m=>m.id===chosen)?'（目录外）':'');
      const term=query.value.trim().toLowerCase();
      const visible=models.filter(m=>(m.id+' '+m.name).toLowerCase().includes(term));
      panel.querySelector('[data-provider-model-count]')!.textContent=models.length?(term?visible.length+' / ':'')+models.length+' 个模型':'模型目录';
      query.hidden=!models.length;
      (context as HTMLInputElement).readOnly=!!models.find(m=>m.id===model.value)?.contextWindow;
      const scrollTop=list.scrollTop;
      const focused=list.querySelector<HTMLButtonElement>(':focus')?.dataset.providerModel;
      list.replaceChildren();
      for(const item of visible){
        const button=document.createElement('button');
        button.type='button';button.dataset.providerModel=item.id;
        button.setAttribute('aria-pressed',String(model.value===item.id));
        const info=document.createElement('span');
        info.textContent=item.id;
        const detail=[item.name!==item.id?item.name:'',item.contextWindow?item.contextWindow+' tokens':''].filter(Boolean).join(' · ');
        if(detail){const meta=document.createElement('small');meta.textContent=detail;info.append(meta);}
        button.append(info);
        if(model.value===item.id||editing?.model===item.id){
          const badge=document.createElement('strong');
          badge.textContent=editing?.model===item.id?'当前默认':'已选择';button.append(badge);
        }
        button.onclick=()=>{
          model.value=item.id;model.dispatchEvent(new Event('input'));
          list.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({preventScroll:true});
        };
        list.append(button);
        if(focused===item.id)button.focus({preventScroll:true});
      }
      list.scrollTop=scrollTop;
      if(focused)revealSelected();
      if(term&&!visible.length)list.textContent='没有匹配的模型，可手填 ID。';
    }
    query.oninput=()=>{list.scrollTop=0;drawModels();if(!query.value)revealSelected();};
    query.onkeydown=event=>{if(event.key==='Enter')event.preventDefault();};
    model.addEventListener('input',()=>{
      touched=true;context.value=String(models.find(m=>m.id===model.value)?.contextWindow??'');
      drawModels();
    });
    function syncDiscovery(refresh=false){
      clearTimeout(timer);
      const serial=++generation,apiType=field('apiType').value,baseUrl=field('baseUrl').value.trim();
      const authHeader=apiType==='anthropic-messages'?field('authHeader').value:'default';
      const same=editing&&editing.baseUrl===baseUrl&&editing.apiType===apiType&&(editing.authHeader??'default')===authHeader;
      const identity=JSON.stringify([baseUrl,apiType,authHeader,key.value]);
      if(identity!==connection){
        const connectionChanged=!!connection;
        connection=identity;previewId=undefined;query.value='';models=same&&!key.value?editing?.models??[]:[];
        if(!touched)model.value='';
        if(connectionChanged)context.value='';
        drawModels();
      }
      panel.hidden=!['openai-completions','openai-responses','anthropic-messages'].includes(apiType);
      if(panel.hidden)return;
      if(!refresh)revealSelected();
      discover.disabled=true;
      let url:URL|undefined;try{url=new URL(baseUrl);}catch{}
      if(!url||!/^https?:\/\//i.test(baseUrl)||url.username||url.password||/[?#{}<>]/.test(baseUrl)){
        message.textContent='请填写有效的 HTTP(S) 地址，勿包含凭据或查询参数。';return;
      }
      if(!key.value&&!(same&&editing?.hasKey)&&(!isLoopback(baseUrl)||editing?.hasKey)){
        message.textContent=editing?.hasKey?'连接已变化，请重新填写密钥。':'填写 API Key 后可点击刷新模型。';return;
      }
      discover.disabled=false;
      if(!refresh){message.textContent='点击刷新模型将请求供应商目录，也可直接手填。';return;}
      message.textContent='正在读取模型目录…';
      timer=window.setTimeout(async()=>{
        if(!form.isConnected||!drawer.open||serial!==generation)return;
        try{
          const result=await request('/api/agent-providers/preview',{id:editing?.id,version:editing?.version??0,baseUrl,apiType,authHeader,apiKey:key.value});
          if(serial!==generation||!form.isConnected||!drawer.open)return;
          models=result.models;previewId=result.previewId;
          if(!touched&&!model.value)model.value=models[0]?.id??'';
          const chosen=models.find(m=>m.id===model.value);
          if(chosen?.contextWindow)context.value=String(chosen.contextWindow);
          else if((context as HTMLInputElement).readOnly)context.value='';
          drawModels();
          if(!query.value)revealSelected();
          const savedCount=same?(editing?.models?.length||1):0;
          message.textContent=(chosen?'选择默认模型。':(model.value?'已保留目录外的默认值。':'请手填模型 ID。'))+
            (savedCount?'已保存 '+savedCount+' 个，':'')+'本次探测到 '+models.length+' 个模型，保存后将更新供应商目录。';
        }catch(error){
          if(serial===generation&&form.isConnected)message.textContent=(previewId?'仍沿用上次预览。':'')+'读取失败：'+(error instanceof Error?error.message:String(error))+'。可刷新或手填模型 ID。';
        }
      },0);
    }
    discover.onclick=()=>syncDiscovery(true);
    key.addEventListener('input',()=>syncDiscovery());
    field('authHeader').addEventListener('change',()=>syncDiscovery());
    const auth=()=>{const login=field('apiType').value==='codex-login';drawer.querySelector<HTMLElement>('[data-provider-auth-header]')!.hidden=field('apiType').value!=='anthropic-messages';drawer.querySelector<HTMLElement>('[data-provider-url]')!.hidden=login;drawer.querySelector<HTMLElement>('[data-provider-key]')!.hidden=login;field('baseUrl').required=!login;field('baseUrl').disabled=login;field('apiKey').disabled=login;field('authHeader').disabled=field('apiType').value!=='anthropic-messages';drawer.querySelector<HTMLElement>('[data-provider-auth-hint]')!.textContent=login?'仅供 Codex 角色使用，读取已有 ChatGPT 登录；请填写该订阅支持的模型。不会执行登录、充值或更改本机配置。':'';syncDiscovery();};
    const restoreBase=restoreControls;
    restoreControls=()=>{restoreBase();auth();};
    editor.addEventListener('change',()=>{drawerDrafts.set(editingId,drawerFormValues(form));editingId=editor.value;render();drawer.querySelector<HTMLSelectElement>('[data-provider-editor]')?.focus();});
    const syncTarget=()=>{applyTarget=field('applyTarget').value;const agent=data!.agents.find(a=>a.id===applyTarget),compatible=!!agent&&!!data!.protocols[agent.runtime]?.includes(field('apiType').value)&&(field('authHeader').value!=='bearer'||field('apiType').value!=='anthropic-messages'||agent.runtime==='claude');const saveApply=drawer.querySelector<HTMLButtonElement>('[data-provider-save-apply]')!,saveOnly=drawer.querySelector<HTMLButtonElement>('[data-provider-save-only]')!;saveApply.disabled=busy||!compatible;saveApply.classList.toggle('primary-button',compatible);saveApply.classList.toggle('outline-button',!compatible);saveOnly.classList.toggle('primary-button',!compatible);saveOnly.classList.toggle('outline-button',compatible);drawer.querySelector<HTMLElement>('[data-provider-target-hint]')!.textContent=agent?(compatible?'点击“保存并应用”才会绑定到 '+agent.name+'。':'当前接口或认证与 '+agent.name+' 不兼容；请使用该 CLI 支持的接口。'):'仅保存不会新增绑定。';};
    field('applyTarget').addEventListener('change',syncTarget);field('apiType').addEventListener('change',syncTarget);field('authHeader').addEventListener('change',syncTarget);syncTarget();const restoreAuth=restoreControls;restoreControls=()=>{restoreAuth();syncTarget();};
    field('apiType').addEventListener('change',auth);field('baseUrl').addEventListener('input',()=>{key.value='';syncDiscovery();});auth();
    drawer.querySelector<HTMLSelectElement>('[data-provider-preset]')!.addEventListener('change',event=>{
      const preset=presets.find(p=>p.id===(event.target as HTMLSelectElement).value);if(!preset)return;
      field('name').value=preset.name;field('baseUrl').value=preset.baseUrl;field('model').value=preset.models[0]?.id??'';touched=!!model.value;
      drawer.querySelector<HTMLElement>('#provider-local-models')!.innerHTML=preset.models.map(m=>html`<option value="${m.id}">${m.name}</option>`).join('');
      if([...(field('apiType') as HTMLSelectElement).options].some(option=>option.value===preset.apiType))field('apiType').value=preset.apiType;
      field('apiKey').value='';auth();syncTarget();
    });
    form.addEventListener('submit',event=>{event.preventDefault();const values=Object.fromEntries(new FormData(form)),target=(event.submitter as HTMLElement|null)?.hasAttribute('data-provider-save-apply')?data!.agents.find(a=>a.id===values.applyTarget):null;const current=data!.providers.find(p=>p.id===editingId);void action(async()=>{const saved=await request('/api/agent-providers',{...values,previewId,id:editing?.id,version:editing?.version??0});drawerDrafts.delete(current?.id??'');editingId=saved.id;if(target&&target.providerId!==saved.id){try{await request('/api/agent-providers/bind',{agentId:target.id,version:target.version,providerId:saved.id,providerVersion:saved.version});}catch(e){await load();render();throw Error('供应商已保存，但应用失败：'+(e instanceof Error?e.message:String(e))+'。请处理后在角色卡片重新应用。');}}},target?.id==='apix'?'供应商已保存并应用到 ApiX。返回主对话后可发送消息。':target?'供应商已保存并应用到 '+target.name+'；后续新执行生效。':current?'供应商已保存，已有绑定沿用更新后的配置。':'供应商已保存；未绑定新目标。要用于主对话，请选 ApiX 并点击“保存并应用”。').then(ok=>{
      if(ok&&target){closeEditor();drawerDrafts.delete(editingId);}
    });});
    drawer.querySelector<HTMLButtonElement>('[data-provider-delete]')?.addEventListener('click',()=>{const current=data!.providers.find(p=>p.id===editingId);if(current&&confirm(`删除未使用的供应商“${current.name}”？`))void action(async()=>{await request('/api/agent-providers/remove',{id:current.id,version:current.version});drawerDrafts.delete(current.id);editingId='';},'供应商已删除。');});
  }
  function wireRouting(bindings:HTMLElement,apix:Agent){
    bindings.querySelector('[data-back-chat]')!.addEventListener('click',backToChat);
    bindings.querySelector('[data-show-providers]')?.addEventListener('click',openCatalog);
    bindings.querySelector<HTMLButtonElement>('[data-provider-adopt]')?.addEventListener('click',()=>{void action(async()=>{await request('/api/agent-providers/adopt',{});},'已导入为供应商，ApiX 继续使用当前配置；可在这里编辑、切换或测试。');});
    for(const row of bindings.querySelectorAll<HTMLFormElement>('[data-agent]')){
      const agent=data!.agents.find(item=>item.id===row.dataset.agent)!;
      const select=row.querySelector('select')!;
      const draft=routeDrafts.get(agent.id);
      if(draft!==undefined&&[...select.options].some(option=>option.value===draft&&!option.disabled))select.value=draft;
      select.addEventListener('change',()=>{
        if(select.value===(agent.providerId??''))routeDrafts.delete(agent.id);
        else routeDrafts.set(agent.id,select.value);
      });
      row.addEventListener('submit',event=>{
        event.preventDefault();const id=select.value,p=data!.providers.find(item=>item.id===id);
        trackSettingsSave(row,action(async()=>{
          await request('/api/agent-providers/bind',{agentId:agent.id,version:agent.version,providerId:id||null,providerVersion:p?.version});
          routeDrafts.delete(agent.id);
          document.dispatchEvent(new CustomEvent('apix:settings-saved',{detail:{form:row}}));
        },agent.id==='apix'?'已设为 ApiX 默认模型。沿用默认配置的对话会自动更新。':undefined));
      });
    }
    if(bindings.querySelector('[data-test-connection]'))wireConnectionTest(bindings,apix,apix.providerId??undefined);
  }
  root.querySelector('[data-provider-refresh]')!.addEventListener('click',()=>{void action(async()=>{},'已刷新供应商与角色。供应商真实余额由各平台提供；ApiX 的预算记录不等同于平台余额。');});

  function openCatalog(){
    options.showProviders();
    if(!showCatalog)content.querySelector<HTMLButtonElement>('[data-provider-add]')?.click();
  }
  const ready=Promise.all([load(),request('/api/manager/providers')]).then(([,catalog])=>{presets=(catalog as {providers:Preset[]}).providers;render();status.textContent='';}).catch(error=>{status.textContent='供应商加载失败：'+(error instanceof Error?error.message:String(error));});
  return async()=>{
    await ready;
    if(!data)options.showProviders();
    else if(!data.providers.length&&!data.agents.find(a=>a.id==='apix')?.configured)openCatalog();
    else options.showRouting();
  };
}
