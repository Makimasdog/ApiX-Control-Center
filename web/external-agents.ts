import type {Provider} from '../src/agents/external-usage.js';
import {html} from './html.js';

type Report={asOf:string;days:number;providers:Provider[]};
type Connection={id:string;name:string;runtime:string;available:boolean;modelConfigured:boolean;backend:string};
type Runtime={id:string;name:string;managed:boolean;available:boolean;stateSource?:string};
type Actions={
  state:()=>{selectedProjectId:string|null;runtimes:Runtime[];agentConnections:Connection[]};
  api:(path:string,body:{days:number;refresh:boolean})=>Promise<Report>;
  canStartSession:(agent:Connection)=>boolean;
  scanAgents:()=>Promise<void>;
  start:(id:string)=>void;
  configure:(id:string)=>void;
  adapter:()=>void;
};
const statuses={ok:'已读取',empty:'暂无记录',partial:'部分数据',unsupported:'暂不支持',error:'读取失败'};
const count=(value:number|null)=>value?.toLocaleString('zh-CN')??'未知';
const time=(value:string|null)=>value && Number.isFinite(Date.parse(value))?new Date(value).toLocaleString('zh-CN'):'未知';

function latestWindows(provider:Provider){
  const latest=new Map<string,Provider['windows'][number]>();
  for(const w of provider.windows){
    const previous=latest.get(w.label);
    if(!Number.isFinite(Date.parse(w.observedAt)))continue;
    if(!previous || Date.parse(previous.observedAt)<=Date.parse(w.observedAt))latest.set(w.label,w);
  }
  return [...latest.values()].sort((a,b)=>Date.parse(b.observedAt)-Date.parse(a.observedAt));
}

export function mountExternalAgents(actions:Actions){
  const trigger=document.querySelector<HTMLButtonElement>('#external-agents-open')!;
  const activity=document.querySelector<HTMLButtonElement>('#activity-external')!;
  const dialog=document.createElement('dialog');
  dialog.id='external-agents';
  dialog.setAttribute('aria-labelledby','external-title');
  dialog.innerHTML=html`<header><strong id="external-title">接入</strong><button data-close>关闭</button></header>
    <nav aria-label="接入视图"><button aria-pressed="false" aria-controls="external-guide">快速开始</button><button aria-pressed="true" aria-controls="external-usage">用量与额度</button><button aria-pressed="false" aria-controls="external-connections">接入管理</button></nav>
    <section id="external-guide" hidden>
      <h2>从哪里开始？</h2>
      <p>随时从「接入 → 快速开始」回来。</p>
      <article class="external-row"><div><strong>先体验一下</strong><small>使用示例，无需账号或密钥。</small></div><button data-trial>离线试用</button></article>
      <article class="external-row"><div><strong>选择工作目录</strong><small>打开后请核对项目权限。</small></div><button data-project>打开项目</button></article>
      <article class="external-row"><div><strong>选择对话方式</strong><small>已有 CLI 和模型 API 任选一种。</small></div><button data-agents>已有 Agent</button><button data-model>配置模型</button></article>
      <article class="external-row"><div><strong>问第一个问题</strong><small>切到内置助手的新对话，保留已有草稿，不自动发送。</small></div><button data-question>准备首问</button></article>
      <p role="status"></p><button data-skip>跳过引导</button>
    </section>
    <section id="external-usage">
      <p>点击读取后才会查看本机用量日志。各来源的记录可能与项目统计重叠，缓存已包含在总量内。缺失值显示为未知。</p>
      <div class="external-row"><label>统计范围 <select><option value="1">今日</option><option value="7">近 7 日</option><option value="30">近 30 日</option></select></label><button data-read>读取本机用量</button></div>
      <p role="status"></p><div data-report></div>
    </section>
    <section id="external-connections" hidden>
      <p>重扫只检查本机 CLI 文件，不执行命令、不联网。已发现不代表已登录。选择外部 Agent 只会预填会话。发送和执行仍需遵守原有权限与审批规则。</p>
      <details><summary>安装指引</summary><p>从客户端官网安装 CLI，在终端完成登录，确认命令可用后重新扫描。如果刚更新了 PATH，请重启 ApiX。其他客户端可通过「接入自定义 CLI」配置。</p></details>
      <div class="external-row"><button data-scan>重新扫描</button><button data-policy>项目执行方式与授权</button><button data-adapter>接入自定义 CLI</button></div>
      <p role="status"></p><div data-list></div>
    </section>`;
  document.body.append(dialog);
  const button=(key:string)=>dialog.querySelector<HTMLButtonElement>(`[data-${key}]`)!;
  const range=dialog.querySelector('select')!;
  const read=button('read'),scan=button('scan');
  const status=dialog.querySelector('#external-usage [role=status]')!;
  const scanStatus=dialog.querySelector('#external-connections [role=status]')!;
  const details=dialog.querySelector('[data-report]')!,list=dialog.querySelector<HTMLElement>('[data-list]')!;
  let report:Report|undefined,expiry:number|undefined;

  function renderUsage(){
    if(!report)return;
    clearTimeout(expiry);
    const now=Date.now();
    const hints:{at:number;text:string}[]=[];
    let next=Infinity;
    const unsupported=report.providers.filter(p=>p.status==='unsupported' && !p.windows.length).map(p=>p.name);
    const cards=report.providers.filter(p=>p.status!=='unsupported' || p.windows.length).sort((a,b)=>
      Number(b.windows.length>0)-Number(a.windows.length>0) || (b.total??-1)-(a.total??-1)
    ).map(p=>{
      let hint:typeof hints[number]|undefined;
      const windows=latestWindows(p).map(w=>{
        const reset=Date.parse(w.resetAt??'');
        const valid=reset>now && Date.parse(w.observedAt)<=now && Number.isFinite(w.usedPercent);
        const remaining=`${w.label} 剩余 ${Math.max(0,100-w.usedPercent).toFixed(1).replace(/\.0$/,'')}%`;
        if(valid){
          next=Math.min(next,reset);
          hint??={at:Date.parse(w.observedAt),text:`${p.name} · ${remaining}`};
        }
        return html`<div class="external-window"><strong>${valid?remaining:reset<=now?`${w.label} 已过期`:`${w.label} 有效期未知`}</strong>`+
          (valid?html`<meter min="0" max="100" value="${100-w.usedPercent}" aria-label="${remaining}"></meter>`:'')+
          html`<small>采样 ${time(w.observedAt)} · 有效至 ${time(w.resetAt)}</small></div>`;
      }).join('');
      if(hint)hints.push(hint);
      return html`<article><div class="external-row"><strong>${p.name}</strong><span>${statuses[p.status]}</span></div>`+windows+
        html`<p>总量 ${count(p.total)} Token · 请求 ${count(p.requests)} 次</p><small>输入 ${count(p.input)} · 输出 ${count(p.output)} · 缓存 ${count(p.cached)}</small>
        <small>最近记录 ${time(p.updatedAt)} · ${p.note}</small></article>`;
    }).join('');
    details.innerHTML=html`<p>本地快照 ${time(report.asOf)} · ${report.days===1?'今日':`近 ${report.days} 日`}。额度以各窗口最后一次采样为准。</p>`+(cards||'<p>暂无来源记录</p>')+
      (unsupported.length?html`<small>暂不支持读取本机历史用量的来源有 ${unsupported.join('、')}。在 ApiX 内执行的任务可到「活动与用量」查看已上报的数据。</small>`:'');
    const lines=hints.sort((a,b)=>b.at-a.at).map(h=>h.text);
    if(!lines.length)lines.push('暂无有效额度');
    trigger.querySelector('span')!.textContent=lines.slice(0,2).join('\n')+(lines.length>2?` +${lines.length-2}`:'');
    trigger.title=[`本地快照 ${time(report.asOf)}`,...lines].join('\n');
    trigger.setAttribute('aria-label',`接入，本机 CLI、连接、用量与直聊，${trigger.title}`);
    if(Number.isFinite(next))expiry=window.setTimeout(renderUsage,Math.min(next-now,2147483647));
  }
  async function load(refresh:boolean){
    const days=Number(range.value);
    read.disabled=range.disabled=true;
    status.textContent='正在读取本机用量…';
    try{
      const result=await actions.api('/api/external-agents/usage',{days,refresh});
      if(result.days!==days || !Array.isArray(result.providers))throw new Error('用量快照范围不匹配');
      report=result;
      renderUsage();
      read.textContent='刷新用量';
      status.textContent='';
    }catch(error){
      if(report)range.value=String(report.days);
      status.textContent=`读取失败，${report?'保留上次快照。':''}${error instanceof Error?error.message:error}`;
    }finally{read.disabled=range.disabled=false;}
  }
  read.onclick=()=>void load(!!report);
  range.onchange=()=>{if(report)void load(false);};
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)renderUsage();});

  let previousList='',policyProject:string|null=null,requestVersion=0;
  type Executor={id:string;authorized:boolean;available:boolean;source:string};
  let policyStatus='项目授权未核实';
  let executors:Executor[]=[];
  async function loadPolicy(){
    const version=++requestVersion;
    policyProject=actions.state().selectedProjectId;
    executors=[];
    policyStatus='正在核实项目授权';
    button('policy').disabled=!policyProject;
    connections();
    if(!policyProject)return;
    try{
      const response=await fetch('/api/projects/'+encodeURIComponent(policyProject)+'/workflow',{cache:'no-store'});
      if(version!==requestVersion)return;
      if(response.status===403){policyStatus='无权限查看项目授权';return;}
      if(!response.ok)throw Error();
      const data=await response.json();
      if(version!==requestVersion)return;
      policyStatus='项目授权未核实';
      if(Array.isArray(data.executors))executors=data.executors.filter((e:Executor)=>typeof e?.authorized==='boolean'&&typeof e.available==='boolean');
    }catch{if(version===requestVersion)policyStatus='授权读取失败，未核实';}
    finally{if(version===requestVersion)connections();}
  }
  button('policy').onclick=()=>{
    leave();
    document.querySelector<HTMLButtonElement>('[data-page-target="settings"]')!.click();
    document.dispatchEvent(new CustomEvent('apix:settings-section',{detail:'execution'}));
    const section=document.querySelector<HTMLElement>('#desktop-workflow')!;
    document.querySelector<HTMLButtonElement>('#settings-tab-execution')?.focus();
    section.scrollIntoView({block:'start'});
  };
  function connections(){
    const {runtimes,agentConnections:all,selectedProjectId}=actions.state();
    const agentConnections=all.filter(a=>a.id==='runtime:'+a.runtime);
    const rows=[...agentConnections].sort((a,b)=>Number(b.available)-Number(a.available)).map(agent=>{
      const runtime=runtimes.find(r=>r.id===agent.runtime);
      const executor=executors.find(e=>e.id===agent.id);
      const canStart=selectedProjectId&&executor?.authorized&&executor.available&&agent.available&&actions.canStartSession(agent);
      const permission=!selectedProjectId?'未选项目':!executor?policyStatus:!executor.authorized?(executor.source==='changed'?'身份已变，需重新授权':'项目未授权'):canStart?'项目已授权，可开始会话':'项目已授权，当前不可直聊';
      const source=agent.backend==='cli'?runtime?.stateSource:undefined;
      const protocol=source?.endsWith(' ACP')?'ACP':agent.backend;
      const limit=source?.startsWith('Amp CLI')?'仅适用于已授权全自动的任务':protocol==='ACP'?'不支持只读任务':'';
      return html`<article class="external-row"><div><strong>${agent.name}</strong><small>${agent.runtime==='antigravity'?'agy':agent.runtime} · ${protocol} · ${runtime?.available?'已发现':runtime?'未发现 CLI':'安装未知'}</small>`+
        html`<small>登录未核实 · ${agent.modelConfigured?'模型已配置':'模型沿用客户端，具体值未知'} · ${agent.available?'连接已配置，推理未验证':'连接未就绪'} · ${permission}</small>
        <small>${agent.available&&selectedProjectId&&!executor?'请核对项目访问权限后重新扫描。':agent.available&&executor&&!executor.authorized?'请到项目执行方式核对并授权。':agent.available?'请在客户端确认登录及模型权限。':runtime?.available||agent.backend!=='cli'?'请检查连接是否启用及适配器配置。':'请安装 CLI 并检查 PATH 后重扫。'}</small>`+
        (limit?html`<small>${limit}</small>`:'')+'</div>'+
        (canStart?html`<button data-start="${agent.id}">进入会话</button>`:'')+
        html`<button data-configure="${agent.id}">配置连接</button></article>`;
    }).join('')+runtimes.filter(r=>!agentConnections.some(a=>a.runtime===r.id)).map(r=>
      html`<article>${r.name} · ${r.available?'已发现，暂无连接':r.managed?'未发现，请检查安装':'桌面应用未扫描，登录和模型未知，暂不可直聊'}</article>`).join('');
    const markup=(selectedProjectId?'':'<p>选择项目后可进入会话。</p>')+(rows||'<p>暂无连接，请重新扫描。</p>');
    if(markup!==previousList){
      list.innerHTML=markup;
      previousList=markup;
    }
  }
  scan.onclick=async()=>{
    scan.disabled=true;
    ++requestVersion;
    executors=[];
    policyStatus='项目授权未核实';
    connections();
    scanStatus.textContent='正在扫描…';
    try{await actions.scanAgents();await loadPolicy();scanStatus.textContent='已重新扫描本机 CLI';}
    catch{scanStatus.textContent='扫描失败，保留上次结果。请检查本地服务后重试。';}
    finally{scan.disabled=false;}
  };
  function leave(){dialog.close();activity.closest('dialog')!.close();}
  button('adapter').onclick=()=>{leave();actions.adapter();};
  list.onclick=event=>{
    const target=(event.target as Element).closest('button');
    if(!target)return;
    const {start,configure}=target.dataset;
    leave();
    if(start)actions.start(start);
    else if(configure)actions.configure(configure);
  };
  const tabs=dialog.querySelectorAll('nav button');
  function show(id:string){
    for(const tab of tabs)tab.setAttribute('aria-pressed',String(tab.getAttribute('aria-controls')===id));
    for(const section of dialog.querySelectorAll('section'))section.hidden=section.id!==id;
    if(id==='external-connections')void loadPolicy();
  }
  for(const tab of tabs)tab.addEventListener('click',()=>show(tab.getAttribute('aria-controls')!));
  document.addEventListener('apix:snapshot',()=>{if(dialog.open && !list.closest('section')!.hidden){
    if(policyProject!==actions.state().selectedProjectId)void loadPolicy();else connections();
  }});
  const guideStatus=dialog.querySelector('#external-guide [role=status]')!;
  const seen='apix.quickStart.seen';
  function guide(){
    guideStatus.textContent='';
    show('external-guide');
    if(!dialog.open)dialog.showModal();
    dialog.scrollTop=0;
    localStorage.setItem(seen,'1');
  }
  document.addEventListener('apix:quick-start',guide);
  document.addEventListener('apix:snapshot',()=>{
    // 深链同时带团队视图时让自主开发控制台独占首个弹窗；快速开始仍可从「接入」手动打开。
    if(new URLSearchParams(location.search).has('team'))return;
    if(location.hash==='#quick-start'){
      history.replaceState(history.state,'',location.pathname+location.search);
      guide();
      return;
    }
    if(!localStorage.getItem(seen)&&!actions.state().selectedProjectId&&!document.querySelector('dialog[open]'))guide();
  },{once:true});
  button('skip').onclick=()=>dialog.close();
  button('project').onclick=()=>{leave();document.querySelector<HTMLButtonElement>('#sidebar-add-project')!.click();};
  button('model').onclick=()=>{leave();document.querySelector<HTMLButtonElement>('#top-model-button')!.click();};
  button('agents').onclick=()=>show('external-connections');
  button('trial').onclick=()=>location.assign('/sandbox.html#quick-start');
  button('question').onclick=()=>{
    if(!actions.state().selectedProjectId){guideStatus.textContent='请先打开项目，再回来准备首问。';return;}
    if(document.dispatchEvent(new CustomEvent('apix:prepare-first-question',{detail:actions.state().selectedProjectId,cancelable:true}))){
      guideStatus.textContent='暂时无法切换，请等待提交完成或处理附件后再试。';return;
    }
    leave();
    document.querySelector<HTMLButtonElement>('#brand-home')!.click();
    document.querySelector<HTMLTextAreaElement>('#assistant-input')!.focus();
  };
  button('close').onclick=()=>dialog.close();
  trigger.onclick=activity.onclick=()=>{show('external-usage');renderUsage();dialog.showModal();dialog.scrollTop=0;};
}
