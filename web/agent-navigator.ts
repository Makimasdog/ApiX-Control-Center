import {html} from './html.js';

type Project = {id:string;name:string};
type Conversation = {id:string;project_id:string;title:string;updated_at:string};
type Thread = Conversation & {kind:'assistant'|'coordination';status:string;archived_at:string|null;deleted_at:string|null};
type Task = {project_id:string;conversation_id:string|null;employee_name:string|null;runtime:string;status:string};
type Snapshot = {projects:Project[];conversations:Conversation[];tasks:Task[]};
type Entry = Conversation & {kind:Thread['kind']|'workspace';project:string;agent:string;status:string};
const statuses:Record<string,string> = {
  idle:'等待消息',waiting_user:'等待回答',waiting_agents:'员工执行中',attention:'需检查',stopped:'已停止',
  clarifying:'澄清中',ready:'待确认需求',plan_review:'待审计划',awaiting_acceptance:'待验收',empty:'尚未提交'
};

async function history(project:Project,signal:AbortSignal) {
  const response=await fetch(`/api/chat-history?projectId=${encodeURIComponent(project.id)}&view=active`,{
    signal:AbortSignal.any([signal,AbortSignal.timeout(10000)])
  });
  if(!response.ok)throw new Error('历史读取失败');
  const rows:Thread[]=await response.json();
  return rows.filter(t=>t.project_id===project.id && !t.archived_at && !t.deleted_at &&
    (t.kind==='assistant'||t.kind==='coordination')).map(t=>({...t,project:project.name,agent:t.kind==='assistant'?'ApiX 主对话':'协作进度'}));
}

function conversations(data:Snapshot):Entry[] {
  const projects=new Map(data.projects.map(p=>[p.id,p.name]));
  // 快照按时间倒序，与 Agent 会话侧栏取同一轮任务。
  const latest=new Map<string,Task>();
  for(const task of data.tasks)if(task.conversation_id&&!latest.has(task.conversation_id))latest.set(task.conversation_id,task);
  return data.conversations.flatMap(c=>{
    const project=projects.get(c.project_id);
    if(project===undefined)return [];
    const task=latest.get(c.id);
    const recent=task?.project_id===c.project_id?task:null;
    return [{...c,kind:'workspace',project,agent:`Agent 会话 ${recent?.employee_name??recent?.runtime??''}`,status:recent?.status??'empty'}];
  });
}

export function mountAgentNavigator(snapshot:()=>Snapshot, labels:Record<string,string>, jump:(entry:Entry)=>void) {
  const trigger=document.querySelector<HTMLButtonElement>('#agent-navigator-open')!;
  const dialog=document.createElement('dialog');
  dialog.id='agent-navigator';
  dialog.setAttribute('aria-labelledby','navigator-title');
  dialog.innerHTML=`<header><strong id="navigator-title">Agent 与会话</strong><button type="button" class="text-action">关闭</button></header>
    <div class="navigator-controls"><input autofocus type="text" role="combobox" aria-label="搜索项目、Agent 或会话" placeholder="搜索项目、Agent 或会话" aria-controls="navigator-list" aria-expanded="true" autocomplete="off">
    <select aria-label="会话状态"></select></div><p role="status"></p>
    <div id="navigator-list" role="listbox" aria-label="会话结果"></div>
    <small>↑ ↓ 选择 · Enter 打开 · Esc 关闭</small>`;
  document.body.append(dialog);
  const input=dialog.querySelector('input')!, filter=dialog.querySelector('select')!;
  const list=dialog.querySelector<HTMLElement>('[role=listbox]')!, note=dialog.querySelector('p')!;
  const label=(status:string)=>statuses[status]??labels[status]??status;
  let entries:Entry[]=[], matches:Entry[]=[], index=0, failed=0, busy=false;
  let request:AbortController|undefined;
  let scope:Project[]=[];
  function select(next:number) {
    list.children[index]?.setAttribute('aria-selected','false');
    index=next;
    const option=list.children[index];
    if(!option){input.removeAttribute('aria-activedescendant');return;}
    option.setAttribute('aria-selected','true');
    input.setAttribute('aria-activedescendant',option.id);
    option.scrollIntoView({block:'nearest'});
  }
  function render() {
    const words=input.value.trim().toLowerCase().split(/\s+/);
    matches=entries.filter(e=>{
      if(filter.value && filter.value!==e.status)return false;
      const text=`${e.project} ${e.agent} ${e.title}`.toLowerCase();
      return words.every(word=>text.includes(word));
    });
    note.textContent=(matches.length?`${matches.length} 条会话`:'没有匹配的会话')+(failed?` · ${failed} 个项目的对话历史不可用`:'');
    list.innerHTML=matches.map((e,i)=>html`<div role="option" id="navigator-${i}" aria-selected="false"><div><strong>${e.title}</strong><small>${e.project} · ${e.agent}</small></div><span>${label(e.status)}</span></div>`).join('');
    select(0);
  }
  function clear() {
    request?.abort();scope=[];input.readOnly=false;filter.disabled=false;
    entries=[];matches=[];input.value='';filter.replaceChildren();list.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    note.textContent='';
  }
  async function open() {
    if(document.querySelector('dialog[open]'))return;
    clear();
    request=new AbortController();
    const {signal}=request;
    busy=true;failed=0;
    note.textContent='正在读取会话…';
    dialog.showModal();
    scope=snapshot().projects;
    const results=await Promise.allSettled(scope.map(p=>history(p,signal)));
    if(signal.aborted||!dialog.open)return;
    entries=conversations(snapshot());
    for(const result of results){
      if(result.status==='fulfilled')entries.push(...result.value);
      else failed++;
    }
    entries.sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
    filter.innerHTML='<option value="">全部状态</option>'+[...new Set(entries.map(e=>e.status))].map(s=>html`<option value="${s}">${label(s)}</option>`).join('');
    busy=false;render();
  }
  async function choose(entry?:Entry) {
    if(!entry||busy||!request)return;
    const {signal}=request;
    busy=true;input.readOnly=true;filter.disabled=true;
    note.textContent='正在确认会话…';
    try {
      const project=snapshot().projects.find(p=>p.id===entry.project_id);
      const rows=project && (entry.kind==='workspace'?conversations(snapshot()):await history(project,signal));
      if(signal.aborted||!dialog.open)return;
      if(rows?.some(r=>r.id===entry.id && r.kind===entry.kind && r.project_id===entry.project_id)) {
        dialog.close();jump(entry);return;
      }
      entries=entries.filter(e=>e!==entry);
      render();
      note.textContent='会话已不可用，请重新选择。';
    } catch {
      if(signal.aborted||!dialog.open)return;
      entries=entries.filter(e=>e.project_id!==entry.project_id||e.kind==='workspace');
      failed++;render();
      note.textContent='无法确认会话，已隐藏该项目的对话历史。请重新打开导航重试。';
    } finally {
      if(!signal.aborted){busy=false;input.readOnly=false;filter.disabled=false;}
    }
  }
  dialog.addEventListener('close',()=>{if(!dialog.open)clear();});
  dialog.querySelector('button')!.onclick=()=>dialog.close();
  trigger.onclick=()=>void open();
  document.addEventListener('keydown',event=>{
    if(event.defaultPrevented||event.isComposing||event.altKey||event.shiftKey||!(event.ctrlKey||event.metaKey)||event.key.toLowerCase()!=='k')return;
    if(!dialog.open&&document.querySelector('dialog[open]'))return;
    event.preventDefault();if(!event.repeat)void open();
  });
  document.addEventListener('apix:snapshot',()=>{
    if(!dialog.open)return;
    const visible=new Set(snapshot().projects.map(p=>p.id));
    if(scope.some(p=>!visible.has(p.id)))dialog.close();
    else if(!scope.length && visible.size){dialog.close();void open();}
  });
  input.oninput=()=>{if(!busy)render();};
  filter.onchange=()=>{if(!busy)render();input.focus();};
  input.onkeydown=event=>{
    if(event.isComposing||busy||!matches.length)return;
    if(event.key==='Enter'){event.preventDefault();void choose(matches[index]);}
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();select((index+(event.key==='ArrowDown'?1:-1)+matches.length)%matches.length);
    }
  };
  list.onclick=event=>{
    const option=(event.target as Element).closest('[role=option]');
    if(option)void choose(matches[Array.from(list.children).indexOf(option)]);
  };
}
