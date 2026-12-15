import type {ActivityReport} from '../src/agents/activity-insights.js';
import {html} from './html.js';

type State={projects:{id:string;name:string}[];selectedProjectId:string|null};
type Target={taskId:string;runId?:string}|{assistant:string};
const kinds={task:'创建任务',run:'启动运行',ended:'运行结束',approval:'发起审批',api:'API 请求',settlement:'费用登记'};
const number=(n:number|null)=>n===null?'未知':n.toLocaleString();
const money=(n:number|null,currency:string|null)=>n===null?'未知':`${currency??'币种未知'} ${number(n)} 最小单位`;

export function estimateCost(t:ActivityReport['totals'],input:number,output:number){
  if(!t.eligible || !Number.isFinite(input) || !Number.isFinite(output) || input<0 || output<0)return null;
  const amount=(t.estimateInput*input+t.estimateOutput*output)/1_000_000;
  return Number.isFinite(amount)?amount:null;
}

function summary({totals:t,costs}:ActivityReport){
  const total=t.calls+t.runs;
  const metrics=[['输入',t.input,t.inputs],['输出',t.output,t.outputs],['缓存分项',t.cached,t.caches]] as const;
  return html`<p>运行 ${t.runs} 次 · API 请求 ${t.calls} 次 · 失败 ${t.failures} 次</p><div class="activity-metrics">`+
    metrics.map(([name,value,count])=>html`<div>${name} Token<strong>${number(value)}</strong><small>已观测 ${count} / ${total}</small></div>`).join('')+
    html`</div><p>已结算小计 · ${costs.map(c=>money(c.actual,c.currency)).join('，')||'未知'}</p>
      <small>已关联运行 ${t.priced} / ${t.runs}，另含未关联结算 ${costs.reduce((n,c)=>n+c.unlinked,0)} 笔。按启动时间计量，缓存不另加，缺失未补零。</small>`;
}

function timeline(report:ActivityReport,labels:Record<string,string>){
  return report.events.map((e,index)=>{
    const action=e.taskId?(e.kind==='run'||e.kind==='ended'?'查看运行':'查看任务'):e.sessionId?'查看对话':'';
    const detail=e.kind==='run'||e.kind==='api'?html`<p>输入 ${number(e.input)} · 输出 ${number(e.output)} · 缓存 ${number(e.cached)} · 费用 ${money(e.actual,e.currency)}</p>`:
      e.kind==='settlement'?html`<p>${money(e.actual,e.currency)}</p>`:'';
    return html`<article><small>${new Date(e.at).toLocaleString()} · ${kinds[e.kind]} · ${e.status==='settled'?'已结算':labels[e.status]??e.status}</small>
      <div><strong>${e.label}</strong> ${e.source??''}</div>`+detail+html`<small>${e.id}</small>`+
      (action?html`<button data-trace="${index}">${action}</button>`:html`<small> · 无可用跳转</small>`)+html`</article>`;
  }).join('')||html`<p>所选范围暂无活动。</p>`;
}

export function mountActivity(state:()=>State,labels:Record<string,string>,open:(project:string,target:Target)=>Promise<void>){
  const dialog=document.createElement('dialog');
  dialog.id='activity-insights';
  dialog.setAttribute('aria-labelledby','activity-title');
  dialog.innerHTML=html`<header><strong id="activity-title">活动与用量</strong><button id="activity-external" aria-haspopup="dialog">接入 · 本机 CLI 与用量</button><button id="activity-close">关闭</button></header>
    <div class="activity-filters"><label>项目<select></select></label><label>从<input type="date"></label><label>至（含当天）<input type="date"></label><button id="activity-refresh">刷新</button></div>
    <div role="status"></div>
    <details><summary>自定义单价估算（可选）</summary>
      <p>统一单价，美元 / 百万 Token。仅估算输入输出齐全且费用未知的记录。项目有未关联结算时跳过 API 请求，估算不计入结算。</p>
      <div class="activity-filters"><label>输入单价<input type="number" min="0" step="any"></label><label>输出单价<input type="number" min="0" step="any"></label></div>
      <output></output></details>
    <footer><strong>活动时间线</strong><button id="activity-prev">上一页</button><span></span><button id="activity-next">下一页</button></footer>
    <section aria-label="活动时间线"></section>`;
  document.body.append(dialog);
  const project=dialog.querySelector('select')!,list=dialog.querySelector('section')!,status=dialog.querySelector('[role=status]')!;
  const [start,end,input,output]=Array.from(dialog.querySelectorAll('input')) as [HTMLInputElement,HTMLInputElement,HTMLInputElement,HTMLInputElement];
  const prev=dialog.querySelector<HTMLButtonElement>('#activity-prev')!,next=dialog.querySelector<HTMLButtonElement>('#activity-next')!;
  let report:ActivityReport|undefined,request:AbortController|undefined;
  function estimate(){
    const result=dialog.querySelector('output')!;
    if(!report){result.textContent='';return;}
    const t=report.totals,amount=estimateCost(t,input.valueAsNumber,output.valueAsNumber);
    result.textContent=!t.eligible?'没有可估算的记录':amount===null?'请输入两项非负单价':`估算 ${amount.toLocaleString('zh-CN',{maximumSignificantDigits:10})} 美元 · ${t.eligible} 条`;
  }
  async function load(page=1){
    request?.abort();
    const controller=request=new AbortController();
    report=undefined;
    estimate();
    list.replaceChildren();
    prev.disabled=next.disabled=true;
    const counter=dialog.querySelector('footer span')!;
    counter.textContent='';
    if(!project.value){status.textContent='请先创建项目。';return;}
    if(!start.validity.valid||!end.validity.valid||(start.value&&end.value&&start.value>end.value)){
      status.textContent='请选择有效日期，结束日期不能早于开始日期。';return;
    }
    status.textContent='正在读取活动…';
    try{
      const query=new URLSearchParams({projectId:project.value,page:String(page)});
      if(start.value)query.set('from',new Date(start.value+'T00:00').toISOString());
      if(end.value){const until=new Date(end.value+'T00:00');until.setDate(until.getDate()+1);query.set('to',until.toISOString());}
      const response=await fetch('/api/activity-insights?'+query,{signal:controller.signal});
      if(!response.ok)throw new Error('读取失败');
      const data:ActivityReport=await response.json();
      if(controller.signal.aborted)return;
      report=data;
      status.innerHTML=summary(data);
      estimate();
      list.innerHTML=timeline(data,labels);
      list.scrollTop=0;
      counter.textContent=`第 ${page} 页 · 共 ${data.totals.count} 条`;
      prev.disabled=page===1;
      next.disabled=page*data.size>=data.totals.count;
    }catch{if(!controller.signal.aborted)status.textContent='活动读取失败，请刷新重试。';}
  }
  document.querySelector('#activity-open')!.addEventListener('click',()=>{
    const {projects,selectedProjectId}=state();
    project.replaceChildren(...projects.map(p=>new Option(p.name,p.id,false,p.id===selectedProjectId)));
    dialog.showModal();void load();
  });
  dialog.onclose=()=>request?.abort();
  dialog.querySelector('#activity-close')!.addEventListener('click',()=>dialog.close());
  dialog.querySelector('#activity-refresh')!.addEventListener('click',()=>void load());
  project.onchange=start.onchange=end.onchange=()=>void load();
  input.oninput=output.oninput=estimate;
  prev.onclick=()=>void load(report!.page-1);
  next.onclick=()=>void load(report!.page+1);
  list.onclick=event=>{
    const button=(event.target as Element).closest<HTMLButtonElement>('[data-trace]');
    if(!button)return;
    const e=report!.events[Number(button.dataset.trace)]!;
    dialog.close();
    void open(project.value,e.sessionId?{assistant:e.sessionId}:{taskId:e.taskId!,runId:e.kind==='run'||e.kind==='ended'?e.id:undefined});
  };
}
