import {html} from './html.js';

export interface MonitorRun {
  id:string; task_id:string; status:string; started_at:string; ended_at:string|null;
  runtime_phase:string|null; pending_interactions:number; health_state:string|null;
  probe_count:number|null; last_activity_at:string|null;
  cost_state:string|null; actual_minor:number|null; reserved_minor:number|null; cost_currency:string|null;
}
interface Task {
  id:string; project_id:string; employee_name?:string; runtime?:string; status:string; prompt:string;
  workspace_path?:string; repository_id?:string; automatic_wait?:boolean;
}
export interface MonitorEvent {
  run_id:string; source:string; kind:string;
  payload?:{item?:{type?:string; status?:string; changes?:{path?:string}[]}};
}
export interface Budget {policy:{limitMinor:number|null;currency:string|null};committedMinor:number|null}

function duration(start:string|null, end:number){
  const seconds=Math.floor((end-Date.parse(start??''))/1000);
  if(!Number.isFinite(seconds)||seconds<0)return '未知';
  return `${Math.floor(seconds/60)} 分 ${seconds%60} 秒`;
}
function cost(run?:MonitorRun){
  if(!run?.cost_currency)return '结算未知';
  const unit=` ${run.cost_currency} 最小单位`;
  if(run.cost_state==='settled'&&run.actual_minor!=null)return `已结算 ${run.actual_minor}${unit}`;
  if(['reserved','unmeasured'].includes(run.cost_state??'')&&run.reserved_minor!=null)return `结算未知，预留 ${run.reserved_minor}${unit}`;
  return '结算未知';
}
export function budgetLine(data?:Budget){
  if(!data)return '项目预算与占用未知';
  const {policy:{limitMinor:limit,currency},committedMinor:used}=data;
  const warning=limit!=null&&used!=null&&currency&&used>=limit*0.8;
  const label=warning?(used>=limit?'预算已达上限':'预算预警（≥80%）'):'项目预算';
  return `${label} · 已结算及预留 ${used??'未知'} / 上限 ${limit??'未设置'} ${currency??'币种未知'} 最小单位`;
}

// Only match completed edits in the same repository, never filenames mentioned in output.
function editedPaths(task:Task, events:MonitorEvent[]){
  const paths=new Set<string>();
  const root=task.workspace_path?.replaceAll('\\','/').replace(/\/$/,'');
  for(const event of events){
    const item=event.payload?.item;
    if(event.source!=='codex-jsonl'||event.kind!=='item.completed'||item?.type!=='file_change'||item.status!=='completed'||!Array.isArray(item.changes))continue;
    for(const change of item.changes){
      if(typeof change?.path!=='string')continue;
      let path=change.path.replaceAll('\\','/').replace(/^\.\//,'');
      if(root&&path.startsWith(root+'/'))path=path.slice(root.length+1);
      if(path&&!/^(?:\/|[A-Za-z]:)/.test(path)&&!path.split('/').includes('..'))paths.add(path);
    }
  }
  return paths;
}
const phases:Record<string,string>={waiting_input:'等待回答',waiting_approval:'等待批准',starting:'启动中',running:'执行中',stopping:'正在停止'};
const monitored=new Set(['running','stopping','queued','awaiting_approval','unknown','blocked','failed','needs_revision','completed']);

export function monitorRows(project:string,tasks:Task[],runs:MonitorRun[],events:MonitorEvent[],now:number){
  // Snapshot order is newest first, including retries with identical timestamps.
  const history=new Map<string,MonitorRun[]>();
  for(const run of runs){
    const list=history.get(run.task_id)??[];
    list.push(run);
    history.set(run.task_id,list);
  }
  const files=new Map<string,Set<string>>();
  const rows=tasks.filter(t=>t.project_id===project&&monitored.has(t.status)).map(task=>{
    const attempts=history.get(task.id)??[];
    const run=attempts[0];
    const live=!!run&&!run.ended_at&&['running','stopping'].includes(task.status)&&['starting','running','stopping'].includes(run.status);
    const phase=live?run.runtime_phase??run.status:'';
    const waiting=live&&(task.automatic_wait||run.pending_interactions>0||['waiting_input','waiting_approval'].includes(phase));
    const elapsed=run?duration(run.started_at,run.ended_at?Date.parse(run.ended_at):live?now:NaN):'未知';
    const signals:string[]=[];
    if(task.status==='failed'&&attempts[0]?.status==='failed'&&attempts[1]?.status==='failed')signals.push('最近两次运行均失败');
    if(live&&task.status==='running'&&run.status==='running'){
      if(!waiting&&run.health_state==='suspected'&&(run.probe_count??0)>=2){
        signals.push(`疑似停滞 · 已探测 ${run.probe_count} 次，距上次活动 ${duration(run.last_activity_at,now)}`);
      }
      for(const path of editedPaths(task,events.filter(event=>event.run_id===run.id))){
        const key=JSON.stringify([task.repository_id??null,path]);
        const owners=files.get(key)??new Set<string>();
        owners.add(task.id);
        files.set(key,owners);
      }
    }
    return {task,run,elapsed,phase:waiting&&!phase.startsWith('waiting_')?'等待交互':phases[phase]??phase,signals};
  });
  const byId=new Map(rows.map(row=>[row.task.id,row]));
  for(const [key,owners] of files){
    if(owners.size<2)continue;
    for(const id of owners)byId.get(id)!.signals.push(`文件重叠 · ${owners.size} 个运行任务改过 ${JSON.parse(key)[1]}`);
  }
  return rows.sort((a,b)=>b.signals.length-a.signals.length||Number(b.task.status==='running')-Number(a.task.status==='running'));
}
export function monitorMarkup(rows:ReturnType<typeof monitorRows>,labels:Record<string,string>){
  if(!rows.length)return '<p class="overview-placeholder">暂无进行中或待处理任务。</p>';
  return rows.map(({task,run,phase,elapsed,signals})=>html`<button type="button" class="overview-action" data-overview-task="${task.id}"><span class="overview-action-dot"></span><span><strong>${task.employee_name||task.runtime||'角色未知'} · ${task.prompt.slice(0,80)}</strong><small>${[labels[task.status]??task.status,phase].filter((v,i,a)=>v&&a.indexOf(v)===i).join(' · ')} · 最近运行 ${run?.id.slice(0,8)??'无记录'} · 耗时 ${elapsed} · ${cost(run)}</small>`+
    signals.map(signal=>html`<small class="monitor-warning">${signal}</small>`).join('')+html`</span><span>核查 →</span></button>`).join('');
}
