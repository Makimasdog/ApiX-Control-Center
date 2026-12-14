import type {Provider} from '../src/agents/external-usage.js';
import {html} from './html.js';

type Report={asOf:string;days:number;providers:Provider[]};
type Connection={id:string;name:string;runtime:string;available:boolean;backend:string};
type Runtime={id:string;name:string;managed:boolean;available:boolean;stateSource?:string};
type Actions={
  state:()=>{selectedProjectId:string|null;runtimes:Runtime[];agentConnections:Connection[]};
  api:(path:string,body:{days:number;refresh:boolean})=>Promise<Report>;
  canStartSession:(agent:Connection)=>boolean;
  scanAgents:()=>Promise<void>;
  start:(id:string)=>void;
  configure:(id:string)=>void;
  bind:(runtime:string)=>void;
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
  dialog.innerHTML=html`<header><strong id="external-title">本机 Agent</strong><button data-close>关闭</button></header>
    <nav aria-label="本机 Agent 视图"><button aria-pressed="true" aria-controls="external-usage">用量与额度</button><button aria-pressed="false" aria-controls="external-connections">接入管理</button></nav>
    <section id="external-usage">
      <p>点击读取后才会查看本机用量日志。各来源的记录可能与项目统计重叠，缓存已包含在总量内。缺失值显示为未知。</p>
      <div class="external-row"><label>统计范围 <select><option value="1">今日</option><option value="7">近 7 日</option><option value="30">近 30 日</option></select></label><button data-read>读取本机用量</button></div>
      <p role="status"></p><div data-report></div>
    </section>
    <section id="external-connections" hidden>
      <p>选择 Agent 只会预填会话。发送和执行仍需遵守原有权限与审批规则。</p>
      <div class="external-row"><button data-scan>重新扫描</button><button data-adapter>接入自定义 CLI</button></div>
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
    trigger.setAttribute('aria-label',`本机 Agent 用量与接入，${trigger.title}`);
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

  let previousList='';
  function connections(){
    const {runtimes,agentConnections,selectedProjectId}=actions.state();
    const rows=[...agentConnections].sort((a,b)=>Number(b.available)-Number(a.available)).map(agent=>{
      const runtime=runtimes.find(r=>r.id===agent.runtime);
      const source=agent.backend==='cli'?runtime?.stateSource:undefined;
      const protocol=source?.endsWith(' ACP')?'ACP':agent.backend;
      const limit=source?.startsWith('Amp CLI')?'仅适用于已授权全自动的任务':protocol==='ACP'?'不支持只读任务':'';
      return html`<article class="external-row"><div><strong>${agent.name}</strong><small>${agent.runtime==='antigravity'?'agy':agent.runtime} · ${protocol} · ${agent.available?'已发现':'未就绪'}</small>`+
        (limit?html`<small>${limit}</small>`:'')+'</div>'+
        (selectedProjectId && actions.canStartSession(agent)?html`<button data-start="${agent.id}">进入会话</button>`:'')+
        (agent.id.startsWith('runtime:') && runtime?.managed && runtime.available?html`<button data-bind="${runtime.id}">创建绑定员工</button>`:'')+
        html`<button data-configure="${agent.id}">配置连接</button></article>`;
    }).join('')+runtimes.filter(r=>!agentConnections.some(a=>a.runtime===r.id)).map(r=>
      html`<article>${r.name} · ${r.available?'已发现，暂无连接':'未安装或未发现'}</article>`).join('');
    const markup=(selectedProjectId?'':'<p>选择项目后可进入会话。</p>')+(rows||'<p>暂无连接，请重新扫描。</p>');
    if(markup!==previousList){
      list.innerHTML=markup;
      previousList=markup;
    }
  }
  scan.onclick=async()=>{
    scan.disabled=true;
    scanStatus.textContent='正在扫描…';
    try{await actions.scanAgents();connections();scanStatus.textContent='已重新扫描本机 Agent';}
    catch(error){scanStatus.textContent=`扫描失败，${error instanceof Error?error.message:error}`;}
    finally{scan.disabled=false;}
  };
  function leave(){dialog.close();activity.closest('dialog')!.close();}
  button('adapter').onclick=()=>{leave();actions.adapter();};
  list.onclick=event=>{
    const target=(event.target as Element).closest('button');
    if(!target)return;
    const {start,bind,configure}=target.dataset;
    leave();
    if(start)actions.start(start);
    else if(bind)actions.bind(bind);
    else if(configure)actions.configure(configure);
  };
  const tabs=dialog.querySelectorAll('nav button');
  function show(id:string){
    for(const tab of tabs)tab.setAttribute('aria-pressed',String(tab.getAttribute('aria-controls')===id));
    for(const section of dialog.querySelectorAll('section'))section.hidden=section.id!==id;
    if(id==='external-connections')connections();
  }
  for(const tab of tabs)tab.addEventListener('click',()=>show(tab.getAttribute('aria-controls')!));
  document.addEventListener('apix:snapshot',()=>{if(dialog.open && !list.closest('section')!.hidden)connections();});
  button('close').onclick=()=>dialog.close();
  trigger.onclick=activity.onclick=()=>{show('external-usage');renderUsage();dialog.showModal();dialog.scrollTop=0;};
}
