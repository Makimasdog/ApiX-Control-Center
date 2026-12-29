import {mountTeamAutonomyHub,renderTeamCenter} from './team-autonomy-hub.js';
import {buildSupersededSet, isTaskNeedsMine, taskStatusLabel} from './task-recovery-model.js';
import {html} from './html.js';

type Project = {id:string;name:string};
type Task = {id:string;project_id:string;plan_id:string|null;conversation_id:string|null;prompt:string;employee_name:string|null;runtime:string;status:string};
type Snapshot = {
  projects:Project[]; tasks:Task[]; employees:{id:string;name:string}[];
  approvals:{id:string;task_id:string;status:string}[];
  runs:{id:string;task_id:string;status:string;runtime_phase:string|null;pending_interactions:number}[];
  messages:{id:string;project_id:string;task_id:string|null;from_agent:string;to_agent:string;payload:unknown;status:string;created_at:string}[];
};
type Action = {id:string;title:string;action:string;interactionId?:string};
type Goal = {plan_id?:string|null;id:string;title:string;derivedStatus:string;discussionIssue?:string};
type Gateway = {unread:number;runs:{id:string;rule_name:string;message:string;read_at:number|null;created_at:number}[]};
type Target = {taskId:string;runId?:string}|{assistant:{id:string;approval:boolean;delivery:boolean}}|{goal:string}|{page:'overview'};
type Row = {needsApproval?:boolean;aggregatePlan?:string;board?:boolean;project:string;title:string;summary:string;target:Target;approval?:string;plan?:boolean;read?:string;};
const actions:Record<string,string>={approve:'操作待审批',answer:'等待回答',inspect:'需检查',review:'交付待审阅',model_config:'模型待配置'};
const goals:Record<string,string>={clarifying:'等待澄清',ready:'需求待确认',plan_review:'计划待审查',awaiting_acceptance:'待验收',attention:'需检查',model_blocked:'模型不可用'};
const gatewayPath=(id:string)=>`/api/projects/${encodeURIComponent(id)}/gateway`;

async function read<T>(url:string){
  const response=await fetch(url,{signal:AbortSignal.timeout(8000)});
  if(!response.ok)throw new Error('读取失败');
  return await response.json() as T;
}

async function projectInbox({id}:Project){
  const query=`projectId=${encodeURIComponent(id)}`;
  const [assistant,coordination,gateway]=await Promise.allSettled([
    read<Action[]>(`/api/assistant/sessions?${query}&view=attention`),
    read<Goal[]>(`/api/coordination/sessions?${query}&summary=1`),
    read<Gateway>(gatewayPath(id)),
  ]);
  const decisions:Row[]=[],messages:Row[]=[];
  // 角色提问和授权已包含在运行的 pending_interactions 中。
  if(assistant.status==='fulfilled')for(const a of assistant.value){
    if(a.interactionId)continue;
    decisions.push({project:id,title:a.title,summary:actions[a.action]??a.action,
      target:{assistant:{id:a.id,approval:a.action==='approve',delivery:a.action==='review'}}});
  }
  if(coordination.status==='fulfilled')for(const goal of coordination.value){
    const summary=goals[goal.discussionIssue??goal.derivedStatus];
    if(summary)decisions.push({project:id,title:goal.title,summary,aggregatePlan:!goal.discussionIssue&&['attention','awaiting_acceptance'].includes(goal.derivedStatus)?goal.plan_id??undefined:undefined,target:{goal:goal.id}});
  }
  if(gateway.status==='fulfilled')for(const run of gateway.value.runs){
    messages.push({project:id,title:run.message,summary:`${run.rule_name} · ${new Date(run.created_at).toLocaleString()}`,
      target:{page:'overview'},read:run.read_at===null?run.id:undefined});
  }
  return {decisions,messages,unread:gateway.status==='fulfilled'?gateway.value.unread:0,
    incomplete:[assistant,coordination,gateway].some(result=>result.status==='rejected')};
}

export function collect(data:Snapshot,inboxes:Map<string,Awaited<ReturnType<typeof projectInbox>>>,labels:Record<string,string>){
  const projects=new Map(data.projects.map(p=>[p.id,p.name]));
  const tasks=new Map(data.tasks.filter(t=>projects.has(t.project_id)).map(t=>[t.id,t]));
  const agents=new Map(data.employees.map(e=>[e.id,e.name]));
  // 服务端按启动时间倒序，状态列表每个任务只展示最近一次运行。
  const runs=new Map<string,Snapshot['runs'][number]>();
  for(const run of data.runs)if(tasks.has(run.task_id)&&!runs.has(run.task_id))runs.set(run.task_id,run);
  const approvals=new Map(data.approvals.filter(a=>a.status==='pending').map(a=>[a.task_id,a.id]));
  const activity:Row[]=[],decisions:Row[]=[],messages:Row[]=[];
  let unread=0;
  const superseded=buildSupersededSet([...tasks.values()]);
  const pendingPlans=new Set<string>();
  const active=(task:Task)=>Number(['running','stopping'].includes(task.status));
  for(const task of [...tasks.values()].sort((a,b)=>active(b)-active(a))){
    const run=runs.get(task.id);
    const summary=[task.employee_name??task.runtime,taskStatusLabel(task.status),
      run&&`Run ${run.id.slice(0,8)} · ${run.status==='completed'?'已结束':labels[run.status]??run.status}`,run?.runtime_phase].filter(Boolean).join(' · ');
    const row={project:task.project_id,title:task.prompt,summary,target:{taskId:task.id}};
    activity.push({...row,target:run&&!task.conversation_id?{taskId:task.id,runId:run.id}:row.target});
    if(!isTaskNeedsMine(task,run,superseded))continue;
    if(task.plan_id)pendingPlans.add(task.plan_id);
    const approval=task.status==='awaiting_approval'?approvals.get(task.id):undefined;
    const count=task.status==='running'?run?.pending_interactions:0;
    decisions.push({...row,board:true,needsApproval:task.status==='awaiting_approval',approval,plan:!!task.plan_id,
      summary:count?summary+' · '+count+' 项待交互':summary});
  }
  for(const m of data.messages){
    if(!projects.has(m.project_id))continue;
    const key=`apix.agentRead.${m.project_id}.${m.id}`;
    const seen=localStorage.getItem(key);
    if(!seen)unread++;
    messages.push({project:m.project_id,title:typeof m.payload==='string'?m.payload:JSON.stringify(m.payload),
      summary:`${agents.get(m.from_agent)??m.from_agent} → ${agents.get(m.to_agent)??m.to_agent} · ${m.status} · ${new Date(m.created_at).toLocaleString()}`,
      read:seen?undefined:key,target:m.task_id&&tasks.get(m.task_id)?.project_id===m.project_id?{taskId:m.task_id}:{page:'overview'}});
  }
  for(const inbox of inboxes.values()){
    decisions.push(...inbox.decisions.filter(row=>!row.aggregatePlan||!pendingPlans.has(row.aggregatePlan)));
    messages.push(...inbox.messages);
    unread+=inbox.unread;
  }
  messages.sort((a,b)=>Number(!!b.read)-Number(!!a.read));
  const pending=decisions.length;
  const approvalsDue=decisions.filter(row=>row.needsApproval||('assistant' in row.target&&row.target.assistant.approval)).length;
  const running=[...tasks.values()].filter(r=>r.status==='running').length;
  return {projects,lists:[activity,decisions,messages],pending,unread,running,approvalsDue};
}

export function mountAgentCenter(labels:Record<string,string>,refresh:()=>Promise<boolean>,api:(path:string,body:object)=>Promise<unknown>,jump:(project:string,target:Target)=>void){
  const trigger=document.querySelector<HTMLButtonElement>('#agent-center-open')!;
  const label=trigger.querySelector('span')!;
  const dialog=document.createElement('dialog');
  dialog.id='agent-center';
  dialog.setAttribute('aria-labelledby','center-title');
  dialog.innerHTML=`<header><strong id="center-title">跨项目 任务中心</strong><button class="text-action" data-refresh>刷新</button><button class="text-action" data-close>关闭</button></header>
    <div class="center-filters"><select data-center-project aria-label="按项目筛选"><option value="">全部项目</option></select><input type="search" data-center-search placeholder="搜索标题或摘要" aria-label="搜索任务或消息"><button type="button" class="text-action" data-team-center>自主任务</button><button type="button" class="outline-button" data-read-all hidden>全部已读</button></div>
    <nav aria-label="中心视图"></nav><small role="status"></small><section aria-label="中心列表"></section><div class="toast" role="alert"></div>`;
  document.body.append(dialog);
  mountTeamAutonomyHub();
  const filters=dialog.querySelector<HTMLDivElement>('.center-filters')!;
  const projectSelect=dialog.querySelector<HTMLSelectElement>('[data-center-project]')!;
  const searchInput=dialog.querySelector<HTMLInputElement>('[data-center-search]')!;
  const readAllButton=dialog.querySelector<HTMLButtonElement>('[data-read-all]')!;
  const nav=dialog.querySelector('nav')!,list=dialog.querySelector('section')!,status=dialog.querySelector('small')!;
  let snapshot:Snapshot|undefined,tab=0,rows:Row[]=[],signature='',scope='',version=0,updated=0;
  let projectFilter='',searchQuery='',readAllBusy=false,readNotice='';
  let inboxes=new Map<string,Awaited<ReturnType<typeof projectInbox>>>();
  function render(){
    if(!snapshot){
      label.textContent='任务中心 · 状态未知';
      delete trigger.dataset.pending;
      filters.hidden=true;
      projectSelect.replaceChildren(new Option('全部项目',''));
      readAllButton.hidden=true;
      list.replaceChildren();nav.replaceChildren();signature='';rows=[];
      status.textContent='快照不可用，正在重试';return;
    }
    const {projects,lists,pending,unread,running,approvalsDue}=collect(snapshot,inboxes,labels);
    const incomplete=inboxes.size!==projects.size||[...inboxes.values()].some(i=>i.incomplete);
    if(incomplete)delete trigger.dataset.pending;
    else trigger.dataset.pending=String(pending);
    label.textContent=['任务中心',pending?'待办 '+pending:'',approvalsDue?'其中待审批 '+approvalsDue:'',unread?'未读 '+unread:'',incomplete?'部分数据':''].filter(Boolean).join(' · ');
    if(!dialog.open)return;
    filters.hidden=false;
    const nextProjects=html`<option value="">全部项目</option>`+[...projects].map(([id,name])=>html`<option value="${id}">${name}</option>`).join('');
    if(projectSelect.dataset.sig!==nextProjects){
      projectSelect.dataset.sig=nextProjects;
      projectSelect.innerHTML=nextProjects;
    }
    if(projectFilter&&!projects.has(projectFilter))projectFilter='';
    if(projectSelect.value!==projectFilter)projectSelect.value=projectFilter;
    renderTeamCenter();
    const tabs=[running?`运行状态 · 执行中 ${running}`:'运行状态',pending?`审批与待办 ${pending}`:'审批与待办',unread?`消息 · 未读 ${unread}`:'消息'].map((label,i)=>html`<button class="${tab===i?'primary-button':'outline-button'}" aria-pressed="${tab===i}" data-tab="${i}" data-count="${[running,pending,unread][i]}">${label}</button>`).join('');
    if(nav.innerHTML!==tabs){
      const focused=nav.contains(document.activeElement);
      nav.innerHTML=tabs;
      if(focused)nav.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus();
    }
    const allRows=lists[tab]!;
    const query=searchQuery.trim().toLowerCase();
    rows=allRows.filter(row=>{
      if(projectFilter&&row.project!==projectFilter)return false;
      if(!query)return true;
      return row.title.toLowerCase().includes(query)||row.summary.toLowerCase().includes(query);
    });
    const hasUnreadVisible=tab===2&&rows.some(row=>Boolean(row.read));
    readAllButton.hidden=!(tab===2&&(readAllBusy||hasUnreadVisible));
    readAllButton.disabled=readAllBusy||!hasUnreadVisible;
    readAllButton.textContent=readAllBusy?'标记中...':'全部已读';
    status.textContent=readNotice||(incomplete?'部分待办或提醒尚不可用，计数仅含已加载项':`全部 ${projects.size} 个项目 · 待办按任务或独立事项计数，待审批含任务启动与主助手操作请求`);
    const next=JSON.stringify([tab,projectFilter,query,rows,[...projects]]);
    if(signature===next)return;
    signature=next;
    const emptyText=allRows.length?'无匹配事项':['暂无任务','暂无待处理事项','暂无消息'][tab]!;
    list.innerHTML=rows.map((row,i)=>{
      const approval=row.plan?html`<button class="primary-button" data-plan-approve="${row.approval}">审查步骤启动请求</button>`:html`<button class="primary-button" data-approve="${row.approval}">审查启动请求</button>`;
      return html`<article><strong>${projects.get(row.project)}</strong> · <small>${row.summary}${tab===2?(row.read?' · 未读':' · 已读'):''}</small><p>${row.title}</p><footer>`
        +(row.approval?approval+html`<button class="outline-button" data-reject="${row.approval}">拒绝</button>`:'')
        +(row.read?html`<button class="outline-button" data-read="${i}">标为已读</button>`:'')
        +html`<button class="text-action" data-jump="${i}">${row.board?'去看板处理':'page' in row.target?'打开项目':'查看详情'}</button></footer></article>`;
    }).join('')||html`<p>${emptyText}</p>`;
  }
  async function load(){
    if(!snapshot)return;
    const current=++version;
    updated=Date.now();
    const results=await Promise.all(snapshot.projects.map(async p=>[p.id,await projectInbox(p)] as const));
    if(current!==version)return;
    inboxes=new Map(results);render();
  }
  projectSelect.addEventListener('change',()=>{projectFilter=projectSelect.value;readNotice='';list.scrollTop=0;render();});
  searchInput.addEventListener('input',()=>{searchQuery=searchInput.value;readNotice='';list.scrollTop=0;render();});
  document.addEventListener('apix:snapshot',((event:CustomEvent<{data:Snapshot}>)=>{
    snapshot=event.detail.data;
    const ids=JSON.stringify(snapshot.projects.map(p=>p.id));
    if(scope!==ids){scope=ids;inboxes.clear();updated=0;}
    if(Date.now()-updated>(dialog.open?10000:60000))void load();
    render();
  }) as EventListener);
  window.addEventListener('storage',event=>{if(event.key?.startsWith('apix.agentRead.'))render();});
  document.addEventListener('apix:snapshot-error',()=>{version++;snapshot=undefined;scope='';inboxes.clear();render();});
  trigger.onclick=()=>{readNotice='';dialog.showModal();render();void refresh();void load();};
  const dismissCenter=()=>{if(dialog.open)dialog.close();};
  document.addEventListener('apix:page',dismissCenter);
  document.addEventListener('apix:workspace-view',dismissCenter);
  // 原生模态遮罩接收外部点击。只转交可见的一级导航，绝不穿透到写操作。
  dialog.addEventListener('click',event=>{
    if(event.target!==dialog||!dialog.open||!event.isTrusted||!event.detail)return;
    const {clientX:x,clientY:y}=event;
    const hit=(el:Element)=>{const r=el.getBoundingClientRect();return x>=r.left&&x<r.right&&y>=r.top&&y<r.bottom;};
    if(hit(dialog))return;
    for(const link of document.querySelectorAll<HTMLButtonElement>('#main-navigation [data-mode-jump], #sidebar-overview-open')){
      if(link.disabled||!hit(link))continue;
      dismissCenter();
      if(link.contains(document.elementFromPoint(x,y)))link.click();
      return;
    }
  });
  dialog.addEventListener('click',async event=>{
    const button=(event.target as Element).closest('button');
    if(!button)return;
    const d=button.dataset;
    if('close' in d)dialog.close();
    if('refresh' in d){
      readNotice='';
      button.disabled=true;
      try{if(await refresh())await load();}finally{button.disabled=false;}
    }
    if(d.tab){readNotice='';tab=Number(d.tab);list.scrollTop=0;render();}
    if(d.jump){const row=rows[Number(d.jump)]!;dialog.close();
      if(row.board&&'taskId' in row.target&&document.getElementById('workspace-views')){
        document.dispatchEvent(new CustomEvent('apix:board-select-task',{detail:{projectId:row.project,taskId:row.target.taskId}}));
      }else jump(row.project,row.target);}
    if('readAll' in d){
      if(readAllBusy)return;
      const targets=rows.filter(row=>row.read);
      if(!targets.length)return;
      readAllBusy=true;readNotice='';
      readAllButton.disabled=true;readAllButton.textContent='标记中...';
      let ok=0,failed=0;
      try{
        for(const row of targets){
          const key=row.read!;
          try{
            if(key.startsWith('apix.agentRead.'))localStorage.setItem(key,'1');
            else await api(`${gatewayPath(row.project)}/runs/${encodeURIComponent(key)}/read`,{});
            ok++;
          }catch{failed++;}
        }
        readNotice=failed?`已标记 ${ok} 条，${failed} 条失败`:`已标记 ${ok} 条`;
        await load();
      }finally{
        readAllBusy=false;
        render();
      }
    }
    if(d.read){
      const row=rows[Number(d.read)]!,key=row.read!;
      readNotice='';
      button.disabled=true;
      try{
        if(key.startsWith('apix.agentRead.'))localStorage.setItem(key,'1');
        else {await api(`${gatewayPath(row.project)}/runs/${encodeURIComponent(key)}/read`,{});await load();}
        render();
      }catch{status.textContent='标记已读失败，请重试';}
      finally{button.disabled=false;}
    }
  });
}
