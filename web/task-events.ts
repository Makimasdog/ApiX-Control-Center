/**
 * task-events.ts - 任务详情里的运行事件
 *
 * 所属层级：Web 界面
 * 核心功能：按 Run 分组展示事件；kind 白名单折叠为过程组，异常常驻可见。
 * 约束：过滤与搜索先作用于源事件，再分组；显示条数与分组条数守恒。
 */
import {html} from './html.js';
import {groupRunEvents,type RunEvent} from './agent-run-model.js';
import {runGroupsView} from './run-group-view.js';
import {emptyState} from './ui.js';

type TaskEvent={id?:number;run_id?:string;kind:string;created_at:string;payload:unknown};

function payloadText(payload:unknown){return typeof payload==='string'?payload:JSON.stringify(payload,null,2)??'';}

function asRunEvent(event:TaskEvent,index:number):RunEvent{
  const id=typeof event.id==='number'&&Number.isSafeInteger(event.id)?event.id:index+1;
  return {id,runId:String(event.run_id??''),kind:event.kind,occurredAt:event.created_at,payload:event.payload&&typeof event.payload==='object'?event.payload as Record<string,any>:{value:event.payload}};
}

export function taskEventList(events:TaskEvent[],filter='',query=''){
  const matches=events.filter(e=>(!filter||e.kind===filter)&&(!query||`${e.kind} ${payloadText(e.payload)}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())));
  const count=html`<p class="task-event-count" role="status">显示 ${matches.length} / ${events.length} 条已加载事件 · 按运行时序分组</p>`;
  if(!matches.length)return count+emptyState('没有符合条件的事件','调整事件类型或搜索词后再试。');
  const byRun=new Map<string,RunEvent[]>();
  matches.forEach((event,index)=>{const mapped=asRunEvent(event,index),list=byRun.get(mapped.runId)??[];list.push(mapped);byRun.set(mapped.runId,list);});
  return count+[...byRun.entries()].map(([runId,list])=>{
    const grouping=groupRunEvents(runId,list);
    return html`<section class="task-run-events" data-run="${runId}">`+(byRun.size>1?html`<h3>Run ${runId.slice(0,8)||'未知'}</h3>`:'')+runGroupsView(grouping)+html`</section>`;
  }).join('');
}

export function showTaskEvents(container:HTMLElement,task:{prompt:string;result?:string;employee_name?:string;runtime:string;status:string},events:TaskEvent[],status:string,runs:{id:string;runtimeInfo?:{backend:string}}[]=[]){
  const guidance:Record<string,string>={unknown:'上次运行的退出状态未确认，请先到看板核实进程。',failed:'运行失败，请核对角色报告后再决定是否重试。',blocked:'任务受阻，请在看板查看原因。',queued:'正在排队，条件满足后自动执行。',awaiting_approval:'请在看板批准或拒绝启动。',completed:'已完成，等待验收。',accepted:'已通过验收。',running:'正在运行，可在看板查看进度和待回答的问题。'};
  const loaded=events.slice(-100).reverse();container.innerHTML=html`<section class="task-event-overview"><span class="task-event-kind">${status}</span><strong>${task.employee_name??task.runtime}</strong><p>${task.prompt}</p><p data-run-summary><strong>运行摘要</strong> · 共 ${runs.length} 次运行，已载入 ${loaded.length} 条事件。${guidance[task.status] ?? ('当前状态为' + status + '。')}</p>` + (task.result?html`<details><summary>角色报告</summary><pre>${task.result}</pre></details>`:'') + html`</section><div class="task-event-toolbar"><label>事件类型 <select aria-label="筛选事件类型"><option value="">全部类型</option>` + ([...new Set(loaded.map(e=>e.kind))].sort().map(k=>html`<option value="${k}">${k}</option>`).join('')) + html`</select></label><label>搜索 <input type="search" placeholder="搜索日志内容" aria-label="搜索事件内容"></label><small>最近最多 100 条，按过程组展开查看原始内容</small></div><div class="task-event-list"></div>`;
  const buttons=document.createElement('div');container.prepend(buttons);for(const run of runs){const button=document.createElement('button');button.type='button';button.className='outline-button';button.textContent='查看 Run '+run.id.slice(0,8)+' · '+(run.runtimeInfo?.backend??'旧 CLI');button.addEventListener('click',()=>document.dispatchEvent(new CustomEvent('apix:open-agent-run',{detail:{runId:run.id,taskId:(task as any).id}})));buttons.append(button);}
  const list=container.querySelector<HTMLElement>('.task-event-list')!,select=container.querySelector('select')!,input=container.querySelector('input')!;const render=()=>{list.innerHTML=taskEventList(loaded,select.value,input.value);};select.addEventListener('change',render);input.addEventListener('input',render);render();
}
